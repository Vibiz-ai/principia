/**
 * hive.db (read-only) -> a reviewable migration plan. `buildImport` returns the full drafts (projects, routines, agent
 * presets, env key names) plus a review list of what maps cleanly and what needs a human; `plan` returns the
 * protocol's ImportPlan for `import.plan`. Nothing here writes anywhere.
 */
import type { z } from 'zod'
import { ImportPlan, ImportPlanItem, RoutineTrigger, type AgentCli, type MissedPolicy, type OverlapPolicy } from '@principia/protocol'
import { readV1, type V1CompanyAgent, type V1Repo, type V1Schedule, type V1Snapshot } from './v1.ts'
import { convertWorkflow, type Blocker } from './workflow.ts'

export interface PathMap {
  /** a v1 (Mac) path prefix, e.g. /Users/me/Projects */
  from: string
  /** what it is on the server, e.g. /home/me/projects */
  to: string
}

export interface PlanOptions {
  /** rewrites v1 repo paths (the Mac's) to where the repos live on the server */
  pathMap?: PathMap[]
  now?: Date
}

export interface ProjectDraft {
  /** stable within one plan: the v1 company id, or the v1 repo id for a repo outside any company */
  key: string
  slug: string
  name: string
  /** the repo path on the server (after pathMap); null when the company has no repo or several */
  repoPath: string | null
  v1CompanyId: string | null
  v1RepoIds: string[]
  /** names only: values move in a separate explicit step, never through the plan */
  envKeys: string[]
  /** markdown to add to the project's NOTES.md: the v1 agents of this project as presets */
  notes: string
  warnings: string[]
  blockers: Blocker[]
}

/** routine.create args (protocol) minus projectId, which the owner picks when moving it. */
export interface RoutineInputDraft {
  name: string
  prompt: string
  trigger: RoutineTrigger
  cli: AgentCli
  model?: string
  missedPolicy: MissedPolicy
  overlapPolicy: OverlapPolicy
  worktree: boolean
  limits?: { wallTimeMin?: number }
  enabled: boolean
}

export interface RoutineDraft {
  v1ScheduleId: string
  name: string
  projectSlug: string | null
  enabledInV1: boolean
  /** v1's last fire: the move operation hands it to v2 as lastRunAt so a missed-run catch-up does not repeat it */
  lastFireAt: string | null
  nextFireAt: string | null
  /** null when the trigger or prompt cannot be built */
  input: RoutineInputDraft | null
  warnings: string[]
  blockers: Blocker[]
}

export interface AgentPreset {
  v1Id: string
  name: string
  projectSlug: string | null
  cli: AgentCli | null
  model: string | null
  autonomy: string | null
  wallTimeMin: number | null
  instructions: string
  warnings: string[]
}

export type ReviewKind = 'schedule' | 'workflow' | 'agent' | 'repo' | 'secret' | 'company'
export type ReviewStatus = 'clean' | 'needs_human' | 'skip'
export interface ReviewItem {
  kind: ReviewKind
  v1Id: string
  name: string
  status: ReviewStatus
  /** blockers (needs_human), or why it is skipped */
  reasons: string[]
  warnings: string[]
}

export interface ImportResult {
  plan: ImportPlan
  projects: ProjectDraft[]
  routines: RoutineDraft[]
  agentPresets: AgentPreset[]
  review: ReviewItem[]
}

const V2_CLI: Record<string, AgentCli | undefined> = { claude: 'claude', codex: 'codex' }
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/

export function slugify(s: string): string {
  const out = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '')
  return out || 'project'
}

export function mapPath(p: string, map: readonly PathMap[] = []): { path: string; mapped: boolean } {
  for (const m of map) {
    const from = m.from.replace(/\/+$/, '')
    if (p === from || p.startsWith(`${from}/`)) return { path: m.to.replace(/\/+$/, '') + p.slice(from.length), mapped: true }
  }
  return { path: p, mapped: false }
}

/** Reads hive.db read-only and returns the protocol ImportPlan (`import.plan`). */
export function plan(hiveDbPath: string, opts: PlanOptions = {}): ImportPlan {
  return buildImport(hiveDbPath, opts).plan
}

/** Reads hive.db read-only and returns every draft plus the review list. */
export function buildImport(hiveDbPath: string, opts: PlanOptions = {}): ImportResult {
  return buildFromSnapshot(readV1(hiveDbPath, opts.now), opts)
}

export function buildFromSnapshot(v1: V1Snapshot, opts: PlanOptions = {}): ImportResult {
  const now = opts.now ?? new Date()
  const profiles = new Map(v1.profiles.map((p) => [p.id, p]))
  const repos = new Map(v1.repos.map((r) => [r.id, r]))
  const workflows = new Map(v1.workflows.map((w) => [w.id, w]))
  const agentsById = new Map(v1.agents.map((a) => [a.id, a]))
  const review: ReviewItem[] = []
  const items: z.input<typeof ImportPlanItem>[] = []

  // ---- projects: one per live company, plus one per company-less repo something still uses ----
  const projects: ProjectDraft[] = []
  const projectByKey = new Map<string, ProjectDraft>()
  const usedSlugs = new Set<string>()
  const uniqueSlug = (base: string): string => {
    let s = base
    for (let i = 2; usedSlugs.has(s); i++) s = `${base.slice(0, 60)}-${i}`
    usedSlugs.add(s)
    return s
  }
  const repoPathFor = (r: V1Repo, warnings: string[]): string => {
    const m = mapPath(r.path, opts.pathMap)
    if (!m.mapped) warnings.push(`repo path ${r.path} is the v1 machine's; give a path map or set the server path`)
    return m.path
  }
  const addProject = (p: Omit<ProjectDraft, 'slug' | 'envKeys' | 'notes'> & { slugBase: string }): ProjectDraft => {
    const { slugBase, ...rest } = p
    const d: ProjectDraft = { ...rest, slug: uniqueSlug(slugBase), envKeys: [], notes: '' }
    projects.push(d)
    projectByKey.set(d.key, d)
    return d
  }

  for (const c of v1.companies) {
    const own = v1.repos.filter((r) => r.companyId === c.id)
    if (c.archived) {
      review.push({ kind: 'company', v1Id: c.id, name: c.name, status: 'skip', reasons: ['archived in v1'], warnings: [] })
      continue
    }
    const warnings: string[] = []
    const blockers: Blocker[] = []
    let repoPath: string | null = null
    if (own.length === 1) repoPath = repoPathFor(own[0]!, warnings)
    else if (own.length === 0) blockers.push({ field: 'project', message: 'company has no repo in v1; a v2 project needs one' })
    else blockers.push({ field: 'project', message: `company has ${own.length} repos; a v2 project has one: pick it, or make one project per repo` })
    if (c.system === 'personal') warnings.push('the v1 Personal company')
    const d = addProject({ key: c.id, slugBase: c.slug ? slugify(c.slug) : slugify(c.name), name: c.name.slice(0, 80), repoPath, v1CompanyId: c.id, v1RepoIds: own.map((r) => r.id), warnings, blockers })
    review.push({ kind: 'company', v1Id: c.id, name: c.name, status: blockers.length ? 'needs_human' : 'clean', reasons: blockers.map((b) => b.message), warnings: [...warnings, `becomes project "${d.slug}"`] })
  }
  const liveCompanyProject = (companyId: string | null | undefined): ProjectDraft | null => (companyId ? (projectByKey.get(companyId) ?? null) : null)

  // company-less repos become their own project only when a schedule or agent uses them
  const usedRepoIds = new Set<string>()
  const repoProject = (repoId: string): ProjectDraft | null => {
    const r = repos.get(repoId)
    if (!r) return null
    if (r.companyId) return liveCompanyProject(r.companyId)
    usedRepoIds.add(repoId)
    const existing = projectByKey.get(r.id)
    if (existing) return existing
    const warnings: string[] = ['repo is in no v1 company']
    return addProject({ key: r.id, slugBase: slugify(r.name), name: r.name.slice(0, 80), repoPath: repoPathFor(r, warnings), v1CompanyId: null, v1RepoIds: [r.id], warnings, blockers: [] })
  }

  // ---- schedules -> routines ----
  const routines: RoutineDraft[] = []
  const schedulesByWorkflow = new Map<string, string[]>()
  for (const s of v1.schedules) {
    const d = scheduleToRoutine(s, { now, profiles, repos, workflows, agentsById, liveCompanyProject, repoProject })
    routines.push(d)
    if (s.target?.kind === 'workflow') schedulesByWorkflow.set(s.target.workflowId, [...(schedulesByWorkflow.get(s.target.workflowId) ?? []), s.name])
    // enabled schedules are moved (clean or after a human decision); disabled ones stay behind unless asked for
    const status: ReviewStatus = !s.enabled || (!d.input && d.blockers.length === 0) ? 'skip' : d.blockers.length ? 'needs_human' : 'clean'
    const skipWhy = !s.enabled ? 'disabled in v1; not moved unless you ask for it' : 'nothing to move'
    review.push({ kind: 'schedule', v1Id: s.id, name: s.name, status, reasons: status === 'skip' ? [skipWhy, ...d.blockers.map((b) => b.message)] : d.blockers.map((b) => b.message), warnings: d.warnings })
    items.push({
      kind: 'schedule',
      v1Id: s.id,
      name: s.name,
      action: status === 'skip' ? 'skip' : 'routine',
      enabledInV1: s.enabled,
      routine: d.input ? { name: d.input.name, trigger: d.input.trigger, prompt: d.input.prompt, projectSlug: d.projectSlug } : null,
      warnings: [...d.blockers.map((b) => `needs human: ${b.message}`), ...d.warnings, ...(s.enabled ? [] : ['disabled in v1'])],
    })
  }

  // ---- workflows: they live on only as the prompts of the routines that use them ----
  for (const w of v1.workflows) {
    const users = schedulesByWorkflow.get(w.id) ?? []
    const used = users.length > 0
    review.push({ kind: 'workflow', v1Id: w.id, name: w.name, status: used ? 'clean' : 'skip', reasons: used ? [] : ['no schedule runs it; v2 has no workflow library'], warnings: used ? [`prompt of ${users.length} routine(s)`] : [] })
    items.push({ kind: 'workflow', v1Id: w.id, name: w.name, action: used ? 'routine' : 'skip', enabledInV1: null, routine: null, warnings: used ? [`becomes the prompt of: ${users.join(', ')}`] : ['no schedule runs it'] })
  }

  // ---- company agents -> presets in the project's NOTES.md ----
  const agentPresets: AgentPreset[] = []
  for (const a of v1.agents) {
    if (a.archived) {
      review.push({ kind: 'agent', v1Id: a.id, name: a.name, status: 'skip', reasons: ['archived in v1'], warnings: [] })
      items.push({ kind: 'agent', v1Id: a.id, name: a.name, action: 'skip', enabledInV1: null, routine: null, warnings: ['archived in v1'] })
      continue
    }
    const p = agentToPreset(a, { profiles, workflows, liveCompanyProject, repoProject })
    agentPresets.push(p)
    const blockers = p.projectSlug ? [] : ['its company is not a v2 project']
    review.push({ kind: 'agent', v1Id: a.id, name: a.name, status: blockers.length ? 'needs_human' : 'clean', reasons: blockers, warnings: p.warnings })
    items.push({ kind: 'agent', v1Id: a.id, name: a.name, action: 'notes', enabledInV1: null, routine: null, warnings: [...blockers.map((b) => `needs human: ${b}`), ...p.warnings] })
  }
  for (const proj of projects) {
    const mine = agentPresets.filter((p) => p.projectSlug === proj.slug)
    if (mine.length) proj.notes = presetsMarkdown(mine)
  }

  // ---- repos ----
  for (const r of v1.repos) {
    const proj = r.companyId ? liveCompanyProject(r.companyId) : projectByKey.get(r.id)
    if (proj) {
      review.push({ kind: 'repo', v1Id: r.id, name: r.name, status: proj.blockers.length ? 'needs_human' : 'clean', reasons: proj.blockers.map((b) => b.message), warnings: [`path of project "${proj.slug}"`] })
      items.push({ kind: 'repo', v1Id: r.id, name: r.name, action: 'project', enabledInV1: null, routine: null, warnings: [`project "${proj.slug}"`, ...proj.blockers.map((b) => `needs human: ${b.message}`), ...proj.warnings] })
    } else {
      const why = r.companyId ? 'its v1 company is archived' : 'in no v1 company and nothing scheduled uses it'
      review.push({ kind: 'repo', v1Id: r.id, name: r.name, status: 'skip', reasons: [why], warnings: [] })
      items.push({ kind: 'repo', v1Id: r.id, name: r.name, action: 'skip', enabledInV1: null, routine: null, warnings: [why] })
    }
  }

  // ---- secrets: names only ----
  for (const s of v1.secrets) {
    const id = `${s.companyId ?? 'shared'}:${s.name}`
    const warnings: string[] = []
    if (!SECRET_NAME.test(s.name)) warnings.push('not a valid env var name')
    if (s.companyId === null) {
      review.push({ kind: 'secret', v1Id: id, name: s.name, status: 'needs_human', reasons: ['shared v1 key: choose which projects get it'], warnings })
      items.push({ kind: 'secret', v1Id: id, name: s.name, action: 'env_key', enabledInV1: null, routine: null, warnings: ['needs human: shared v1 key, choose which projects get it', ...warnings] })
      continue
    }
    const proj = liveCompanyProject(s.companyId)
    if (proj) {
      if (!proj.envKeys.includes(s.name)) proj.envKeys.push(s.name)
      review.push({ kind: 'secret', v1Id: id, name: s.name, status: warnings.length ? 'needs_human' : 'clean', reasons: warnings, warnings: [`env key of project "${proj.slug}"`] })
      items.push({ kind: 'secret', v1Id: id, name: s.name, action: 'env_key', enabledInV1: null, routine: null, warnings: [`project "${proj.slug}"`, ...warnings] })
    } else {
      review.push({ kind: 'secret', v1Id: id, name: s.name, status: 'skip', reasons: ['its v1 company is archived or gone'], warnings })
      items.push({ kind: 'secret', v1Id: id, name: s.name, action: 'skip', enabledInV1: null, routine: null, warnings: ['its v1 company is archived or gone'] })
    }
  }

  // every plan item carries its review status; companies (which become projects) are plan items too
  const statusOf = new Map(review.map((r) => [`${r.kind}:${r.v1Id}`, r.status]))
  for (const it of items) it.status = statusOf.get(`${it.kind}:${it.v1Id}`) ?? 'clean'
  for (const r of review) {
    if (r.kind !== 'company') continue
    items.push({ kind: 'company', v1Id: r.v1Id, name: r.name, action: r.status === 'skip' ? 'skip' : 'project', enabledInV1: null, routine: null, warnings: [...r.reasons.map((m) => `needs human: ${m}`), ...r.warnings], status: r.status })
  }
  const importPlan = ImportPlan.parse({
    source: v1.source,
    readAt: v1.readAt,
    counts: {
      schedules: v1.schedules.length,
      enabledSchedules: v1.schedules.filter((s) => s.enabled).length,
      workflows: v1.workflows.length,
      agents: v1.agents.length,
      repos: v1.repos.filter((r) => r.companyId !== null).length,
      secrets: v1.secrets.filter((s) => s.companyId !== null).length,
    },
    items,
  })
  return { plan: importPlan, projects, routines, agentPresets, review }
}

interface ScheduleCtx {
  now: Date
  profiles: Map<string, V1Snapshot['profiles'][number]>
  repos: Map<string, V1Repo>
  workflows: Map<string, V1Snapshot['workflows'][number]>
  agentsById: Map<string, V1CompanyAgent>
  liveCompanyProject(id: string | null | undefined): ProjectDraft | null
  repoProject(id: string): ProjectDraft | null
}

export function scheduleToRoutine(s: V1Schedule, ctx: ScheduleCtx): RoutineDraft {
  const warnings: string[] = []
  const blockers: Blocker[] = []
  const base = { v1ScheduleId: s.id, name: s.name.slice(0, 120) || s.id, enabledInV1: s.enabled, lastFireAt: s.lastFireAt, nextFireAt: s.nextFireAt }
  if (s.parseError || !s.target || !s.when) {
    blockers.push({ field: 'prompt', message: s.parseError ?? 'schedule has no target or no time' })
    return { ...base, projectSlug: null, input: null, warnings, blockers }
  }

  // trigger
  let trigger: RoutineTrigger | null = null
  if (s.when.kind === 'cron') {
    if (!s.when.tz) blockers.push({ field: 'trigger', message: 'cron has no time zone in v1' })
    const t = RoutineTrigger.safeParse({ kind: 'cron', cron: s.when.cron, tz: s.when.tz || 'UTC' })
    if (t.success) trigger = t.data
    else blockers.push({ field: 'trigger', message: `cron "${s.when.cron}" / zone "${s.when.tz ?? ''}" is not valid in v2` })
  } else if (s.when.kind === 'at') {
    const past = Date.parse(s.when.at) <= ctx.now.getTime()
    if (past || !s.enabled) return { ...base, projectSlug: null, input: null, warnings: [`one-off run at ${s.when.at}${past ? ', already past' : ''}`], blockers }
    blockers.push({ field: 'trigger', message: `one-off run at ${s.when.at}: v2 routines are cron only` })
  } else {
    blockers.push({ field: 'trigger', message: `unknown v1 time kind "${(s.when as { kind: string }).kind}"` })
  }

  // agent seat (v1 'task' mode): its instructions lead the prompt
  let preamble = ''
  if (s.target.mode === 'task') warnings.push("v1 'task' mode: the board card is gone; each run is a plain routine run")
  const seatId = s.target.agentId ?? null
  if (seatId) {
    const seat = ctx.agentsById.get(seatId)
    if (seat) preamble = `You are ${seat.name}.${seat.instructions.trim() ? `\n${seat.instructions.trim()}` : ''}\n\n`
    else warnings.push(`v1 agent ${seatId} it was assigned to no longer exists`)
  }

  // prompt, cli and project
  let prompt = ''
  let cli: AgentCli | null = null
  let model: string | null = null
  let project: ProjectDraft | null = null
  let wallTimeMin: number | null = null
  if (s.target.kind === 'prompt') {
    prompt = s.target.prompt ?? ''
    if (!prompt.trim()) blockers.push({ field: 'prompt', message: 'prompt is empty' })
    const p = ctx.profiles.get(s.target.profileId)
    if (!p) blockers.push({ field: 'cli', message: `v1 profile ${s.target.profileId} no longer exists` })
    else if (!V2_CLI[p.adapter]) blockers.push({ field: 'cli', message: `v1 profile uses ${p.adapter}; v2 runs claude or codex` })
    else [cli, model] = [V2_CLI[p.adapter]!, p.model]
    if (s.target.repoId) {
      project = ctx.repoProject(s.target.repoId)
      if (!project) warnings.push(`v1 repo ${s.target.repoId} is gone or its company is archived`)
    }
    if (s.target.secretNames?.length) warnings.push(`v1 gave it the keys ${s.target.secretNames.join(', ')}: make sure the project has them`)
  } else if (s.target.kind === 'workflow') {
    const wf = ctx.workflows.get(s.target.workflowId)
    if (!wf) {
      blockers.push({ field: 'prompt', message: `workflow ${s.target.workflowId} no longer exists in v1` })
    } else {
      const c = convertWorkflow(wf, s.target.inputs ?? {}, { profiles: ctx.profiles, repos: ctx.repos })
      prompt = c.prompt
      cli = c.cli
      model = c.model
      wallTimeMin = c.wallTimeMin
      warnings.push(...c.warnings)
      blockers.push(...c.blockers)
      const projs = [...new Map(c.repoIds.map((id) => ctx.repoProject(id)).filter((p): p is ProjectDraft => p !== null).map((p) => [p.slug, p])).values()]
      const home = ctx.liveCompanyProject(s.companyId) ?? ctx.liveCompanyProject(wf.companyId)
      if (projs.length === 1) project = projs[0]!
      else if (projs.length > 1) {
        project = home && projs.includes(home) ? home : null
        const msg = `workflow works in ${projs.length} projects (${projs.map((p) => p.slug).join(', ')})`
        if (project) warnings.push(`${msg}; it goes to "${project.slug}"`)
        else blockers.push({ field: 'project', message: `${msg}: pick one` })
      }
    }
  } else {
    blockers.push({ field: 'prompt', message: `unknown v1 target kind "${(s.target as { kind: string }).kind}"` })
  }
  if (!project && !blockers.some((b) => b.field === 'project')) project = ctx.liveCompanyProject(s.companyId)
  if (!project && !blockers.some((b) => b.field === 'project')) blockers.push({ field: 'project', message: 'no live v1 company or repo to place it in: pick a project' })
  if (project?.blockers.length) warnings.push(`its project "${project.slug}" needs a decision first`)
  // a cli blocker keeps the draft (claude as a stand-in); the move refuses it until the cli is overridden
  cli ??= 'claude'

  const fullPrompt = `${preamble}${prompt}`.slice(0, 100_000)
  const input: RoutineInputDraft | null =
    trigger && fullPrompt.trim()
      ? {
          name: base.name,
          prompt: fullPrompt,
          trigger,
          cli,
          ...(model ? { model } : {}),
          missedPolicy: 'run_once',
          overlapPolicy: 'skip',
          worktree: true,
          ...(wallTimeMin ? { limits: { wallTimeMin: Math.min(Math.max(wallTimeMin, 1), 7 * 24 * 60) } } : {}),
          enabled: true,
        }
      : null
  return { ...base, projectSlug: project?.slug ?? null, input, warnings, blockers }
}

function agentToPreset(
  a: V1CompanyAgent,
  ctx: Pick<ScheduleCtx, 'profiles' | 'workflows' | 'liveCompanyProject' | 'repoProject'>,
): AgentPreset {
  const warnings: string[] = []
  let cli: AgentCli | null = null
  let model: string | null = null
  if (a.kind === 'profile') {
    const p = ctx.profiles.get(a.refId)
    if (!p) warnings.push(`v1 profile ${a.refId} no longer exists`)
    else if (!V2_CLI[p.adapter]) warnings.push(`v1 profile uses ${p.adapter}; v2 runs claude or codex`)
    else [cli, model] = [V2_CLI[p.adapter]!, p.model]
  } else if (a.kind === 'workflow') {
    const wf = ctx.workflows.get(a.refId)
    warnings.push(wf ? `a v1 workflow agent ("${wf.name}"): it lives on as that workflow's routine` : `v1 workflow ${a.refId} no longer exists`)
  } else warnings.push(`unknown v1 agent kind "${a.kind}"`)
  if (a.paused) warnings.push('paused in v1')
  const project = (a.defaultRepoId ? ctx.repoProject(a.defaultRepoId) : null) ?? ctx.liveCompanyProject(a.companyId)
  const persona = [a.persona?.personality, a.persona?.bio].filter((x): x is string => typeof x === 'string' && x.trim() !== '').join('\n')
  return {
    v1Id: a.id,
    name: a.name,
    projectSlug: project?.slug ?? null,
    cli,
    model,
    autonomy: a.autonomy,
    wallTimeMin: a.runMinutes,
    instructions: [persona, a.instructions.trim()].filter(Boolean).join('\n\n'),
    warnings,
  }
}

function presetsMarkdown(ps: readonly AgentPreset[]): string {
  const parts = ['## Agents (imported from Principia v1)', '', 'Launch one with `principia agent launch` and paste its instructions as the first message.']
  for (const p of ps) {
    const meta = [p.cli ? `CLI: ${p.cli}${p.model ? ` (${p.model})` : ''}` : null, p.autonomy ? `v1 autonomy: ${p.autonomy}` : null, p.wallTimeMin ? `run limit: ${p.wallTimeMin} min` : null]
      .filter(Boolean)
      .join(' · ')
    parts.push('', `### ${p.name}`, ...(meta ? ['', meta] : []), ...(p.instructions ? ['', p.instructions] : []))
  }
  return `${parts.join('\n')}\n`
}
