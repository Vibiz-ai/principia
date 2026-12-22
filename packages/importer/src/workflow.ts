/**
 * v1 workflow -> one v2 routine prompt. v1 ran a DAG of nodes (agent, room, check, shell, wait, notify), each its own
 * process; v2 runs one agent per routine run. The converter writes the DAG as ordered steps for that one agent and
 * says what was lost on the way: warnings for lossy-but-workable, blockers for what a human must decide.
 */
import type { V1Adapter, V1Node, V1Profile, V1Repo, V1Workflow } from './v1.ts'

/** The part of a v2 routine a blocker is about; an override of that field in the move operation clears it. */
export type BlockerField = 'prompt' | 'trigger' | 'cli' | 'project'
export interface Blocker {
  field: BlockerField
  message: string
}

export interface ConvertContext {
  profiles: ReadonlyMap<string, V1Profile>
  repos: ReadonlyMap<string, V1Repo>
}

export interface Converted {
  prompt: string
  cli: 'claude' | 'codex' | null
  model: string | null
  /** v1 repo ids the workflow works in (resolved from node cwd, the worktree spec and repo inputs) */
  repoIds: string[]
  /** absolute paths the workflow uses that are not a known v1 repo */
  otherPaths: string[]
  /** sum of node timeouts, as a wall-time hint */
  wallTimeMin: number | null
  warnings: string[]
  blockers: Blocker[]
}

const V2_CLI: Partial<Record<V1Adapter, 'claude' | 'codex'>> = { claude: 'claude', codex: 'codex' }

/** Nodes in dependency order (stable: ties keep the workflow's own order). Returns null on a cycle or unknown id. */
export function topoOrder(nodes: readonly V1Node[]): V1Node[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const done = new Set<string>()
  const out: V1Node[] = []
  while (out.length < nodes.length) {
    const next = nodes.find((n) => !done.has(n.id) && (n.after ?? []).every((a) => done.has(a) || !byId.has(a)))
    if (!next) return null
    done.add(next.id)
    out.push(next)
  }
  return out
}

const TEMPLATE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

export function convertWorkflow(wf: V1Workflow, inputs: Readonly<Record<string, string>>, ctx: ConvertContext): Converted {
  const warnings: string[] = []
  const blockers: Blocker[] = []
  const repoIds = new Set<string>()
  const otherPaths = new Set<string>()

  if (wf.parseError) blockers.push({ field: 'prompt', message: `workflow ${wf.parseError}` })
  if (wf.nodes.length === 0) blockers.push({ field: 'prompt', message: 'workflow has no nodes' })

  const ordered = topoOrder(wf.nodes)
  if (!ordered) blockers.push({ field: 'prompt', message: 'workflow steps have a dependency cycle' })
  const nodes = ordered ?? wf.nodes
  const stepNo = new Map(nodes.map((n, i) => [n.id, i + 1]))
  const stepName = (id: string): string => {
    const n = nodes.find((x) => x.id === id)
    return n ? `step ${stepNo.get(id)} (${n.label || n.id})` : `"${id}"`
  }

  // inputs: the schedule's values over the workflow's defaults
  const values = new Map<string, string>()
  for (const i of wf.inputs) {
    const v = inputs[i.name] ?? i.default
    if (v !== undefined) values.set(i.name, v)
    else warnings.push(`input "${i.name}" has no value in the schedule and no default`)
    if (i.type === 'repo' && v) {
      if (ctx.repos.has(v)) repoIds.add(v)
      else warnings.push(`input "${i.name}" names repo ${v}, which v1 no longer has`)
    }
    if (i.name === 'dry_run' && v === 'true') warnings.push('dry_run=true: v1 blocked git push for this run; v2 does not enforce that, the prompt says it')
  }
  const inputText = (name: string): string => {
    const v = values.get(name)
    if (v === undefined) return `(input ${name}: no value)`
    const repo = ctx.repos.get(v)
    return repo ? `${repo.name} (${repo.path})` : v
  }
  const unresolved = new Set<string>()
  const render = (s: string): string =>
    s.replace(TEMPLATE, (whole, head: string, field: string) => {
      if (head === 'inputs') return inputText(field)
      if (stepNo.has(head) && field === 'output') return `[the result of ${stepName(head)}]`
      unresolved.add(whole)
      return whole
    })

  const resolveCwd = (cwd: string | null | undefined): string => {
    if (!cwd) return 'a scratch folder'
    const r = render(cwd)
    const direct = ctx.repos.get(cwd) ?? ctx.repos.get(values.get(/^\{\{\s*inputs\.(\w+)\s*\}\}$/.exec(cwd)?.[1] ?? '') ?? '')
    if (direct) {
      repoIds.add(direct.id)
      return `the ${direct.name} repo`
    }
    const byPath = [...ctx.repos.values()].find((x) => x.path === r)
    if (byPath) {
      repoIds.add(byPath.id)
      return `the ${byPath.name} repo`
    }
    if (r.startsWith('/')) otherPaths.add(r)
    return r
  }

  if (wf.worktree?.repo) {
    const repo = ctx.repos.get(wf.worktree.repo) ?? ctx.repos.get(values.get(/^\{\{\s*inputs\.(\w+)\s*\}\}$/.exec(wf.worktree.repo)?.[1] ?? '') ?? '')
    if (repo) repoIds.add(repo.id)
    else warnings.push('workflow worktree repo could not be resolved')
    if (wf.worktree.pushBranches?.length) warnings.push(`v1 limited pushes to ${wf.worktree.pushBranches.join(', ')}; v2 does not enforce that`)
  }

  const clis = new Map<'claude' | 'codex', { count: number; model: string | null }>()
  const useProfile = (profileId: string | null | undefined, where: string): void => {
    if (!profileId) return
    const p = ctx.profiles.get(profileId)
    if (!p) {
      blockers.push({ field: 'cli', message: `${where}: v1 profile ${profileId} no longer exists` })
      return
    }
    const cli = V2_CLI[p.adapter]
    if (!cli) {
      blockers.push({ field: 'cli', message: `${where}: v1 profile uses ${p.adapter}, which v2 does not run (only claude, codex)` })
      return
    }
    const prev = clis.get(cli)
    clis.set(cli, { count: (prev?.count ?? 0) + 1, model: prev?.model ?? p.model })
  }

  const steps: string[] = []
  let wall = 0
  let anyTimeout = false
  for (const n of nodes) {
    const no = stepNo.get(n.id)!
    const head = `${no}. ${n.label || n.id}`
    const where = `step "${n.label || n.id}"`
    const after = (n.after ?? []).filter((a) => stepNo.has(a))
    const dir = n.type === 'notify' ? null : resolveCwd(n.cwd)
    const inDir = dir ? ` Work in ${dir}${n.isolate === 'worktree' ? ' (your worktree)' : ''}.` : ''
    const waits = after.length > 1 ? ` Do this after ${after.map(stepName).join(' and ')}.` : ''
    if (typeof n.timeoutMin === 'number' && n.timeoutMin > 0 && n.type !== 'notify') {
      wall += n.timeoutMin
      anyTimeout = true
    }
    switch (n.type) {
      case 'agent':
        useProfile(n.profileId, where)
        if (!n.prompt?.trim()) blockers.push({ field: 'prompt', message: `${where}: agent step has no prompt` })
        steps.push(`${head}.${inDir}${waits}\n${render(n.prompt ?? '')}`)
        break
      case 'shell': {
        const lang = n.lang ?? 'sh'
        const runner = lang === 'python' ? 'Save this as a Python script and run it with python3' : lang === 'node' ? 'Save this as a script and run it with node' : 'Run this shell command'
        if (!n.command?.trim()) blockers.push({ field: 'prompt', message: `${where}: shell step has no command` })
        steps.push(`${head}.${inDir}${waits} ${runner}; if it fails, stop and report the error.\n\`\`\`${lang === 'sh' ? 'sh' : lang}\n${render(n.command ?? '')}\n\`\`\``)
        break
      }
      case 'check': {
        const target = n.target ? stepName(n.target) : 'the previous step'
        const tries = typeof n.maxRetries === 'number' ? n.maxRetries : 0
        if (n.command) {
          steps.push(`${head}.${inDir} Check ${target}: run \`${render(n.command)}\`; it passes when it exits 0. If it fails, fix the work of ${target} and check again (at most ${tries} retries); if it still fails, stop and report.`)
        } else {
          useProfile(n.profileId, where)
          steps.push(`${head}. Review ${target} critically against these criteria:\n${render(n.criteria ?? '')}\nIf it does not pass, redo ${target} with what you found (at most ${tries} retries); if it still fails, stop and report.`)
        }
        warnings.push(`${where}: v1's separate reviewer became a self-check by the same agent`)
        break
      }
      case 'wait': {
        const until = n.until === 'match' ? `its output matches /${n.pattern ?? ''}/` : 'it exits 0'
        const onTimeout = n.onTimeout === 'continue' ? 'continue anyway' : 'stop and report'
        steps.push(`${head}.${inDir} Run \`${render(n.command ?? '')}\` every ${n.intervalSec ?? 60} seconds until ${until}, for at most ${n.timeoutMin ?? 30} minutes; then ${onTimeout}.`)
        break
      }
      case 'notify': {
        steps.push(`${head}. Finish by reporting done with this summary.\nTitle: ${render(n.title ?? '')}\n${render(n.message ?? '')}`)
        if (n.slack) warnings.push(`${where}: v1 also posted to Slack; v2 has no built-in Slack, the report goes to the inbox`)
        break
      }
      case 'room': {
        const who = (n.participants ?? []).map((p) => {
          useProfile(p.profileId, where)
          return p.label
        })
        steps.push(
          `${head}.${inDir} Think this through from each of these perspectives in turn (${who.join(', ')}), for ${n.rounds ?? 1} round(s), then write ${n.final === 'summary' ? 'a summary of the conclusion' : 'the final answer'}:\n${render(n.topic ?? '')}`,
        )
        blockers.push({ field: 'prompt', message: `${where}: v1 room (${who.length} agents debating) has no v2 equivalent; the draft prompt has one agent play every part` })
        break
      }
      default:
        blockers.push({ field: 'prompt', message: `${where}: unknown v1 node type "${n.type}"` })
    }
  }
  for (const u of unresolved) warnings.push(`template ${u} has no v2 meaning and was left as text`)

  if (clis.size > 1) warnings.push(`workflow mixes ${[...clis.keys()].join(' and ')} steps; the routine runs them all in one ${pickCli(clis)} agent`)
  const cli = clis.size ? pickCli(clis) : null
  if (!cli && !blockers.some((b) => b.field === 'cli')) {
    // shell/notify-only workflow: any agent can run the commands
    warnings.push('workflow had no agent step; an agent now runs its commands')
  }
  if (repoIds.size > 1) warnings.push(`workflow touches ${repoIds.size} repos; the routine runs in one project's worktree`)
  if (otherPaths.size) warnings.push(`workflow uses paths outside any v1 repo: ${[...otherPaths].join(', ')}`)

  const intro = [`Imported from the Principia v1 workflow "${wf.name}".`, wf.description.trim() ? wf.description.trim() : null, 'Do these steps in order.'].filter(Boolean).join(' ')
  const dry = values.get('dry_run') === 'true' ? '\nThis is a dry run: do not push to any git remote.' : ''
  return {
    prompt: `${intro}${dry}\n\n${steps.join('\n\n')}`,
    cli,
    model: cli ? (clis.get(cli)?.model ?? null) : null,
    repoIds: [...repoIds],
    otherPaths: [...otherPaths],
    wallTimeMin: anyTimeout ? wall : null,
    warnings,
    blockers,
  }
}

function pickCli(clis: Map<'claude' | 'codex', { count: number }>): 'claude' | 'codex' {
  let best: 'claude' | 'codex' = 'claude'
  let n = -1
  for (const [k, v] of clis) if (v.count > n) [best, n] = [k, v.count]
  return best
}
