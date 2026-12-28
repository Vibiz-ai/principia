/** The projects on the server, with what runs in each; add a project, or start a new agent in one. */
import { TERMINAL_AGENT_STATES, type Project } from '@principia/protocol'
import { useMemo, useRef, useState } from 'react'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
import { useWhere } from '../lib/servers.tsx'
import { offers, type Offer, repoName } from '../lib/newProject.ts'
import { Avatar, Button, Empty, ErrorLine, Kicker, Title } from './kit.tsx'

function LaunchForm({ project, onLaunched }: { project: Project; onLaunched: (agentId: string) => void }) {
  const action = useAction()
  const [prompt, setPrompt] = useState('')
  const [name, setName] = useState('')
  const [cli, setCli] = useState<'claude' | 'codex'>('claude')
  const n = useRef(0)
  const intent = `launch:${project.id}:${n.current}`
  const launch = async () => {
    if (!prompt.trim()) return
    const r = await action.run(intent, 'agent.launch', {
      projectId: project.id,
      prompt: prompt.trim(),
      cli,
      ...(name.trim() ? { name: name.trim() } : {}),
    })
    if (r && r.status === 'ok') {
      n.current++
      setPrompt('')
      setName('')
      onLaunched(r.result.id)
    }
  }
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        void launch()
      }}
    >
      <textarea className="input" aria-label="Task" placeholder="What should the agent do?" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <div className="form-row">
        <input className="input" aria-label="Agent name" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <select className="input" aria-label="CLI" value={cli} onChange={(e) => setCli(e.target.value as 'claude' | 'codex')}>
          <option value="claude">claude</option>
          <option value="codex">codex</option>
        </select>
        <Button kind="primary" type="submit" disabled={!prompt.trim() || action.busy(intent)}>
          Launch
        </Button>
      </div>
      <ErrorLine text={action.error} onClose={action.clearError} />
    </form>
  )
}

function AddProject({ onAdded }: { onAdded: () => void }) {
  const action = useAction()
  const repos = useQuery('github.repos', { limit: 100 })
  const [text, setText] = useState('')
  const n = useRef(0)
  const intent = `project.add:${n.current}`
  const list = offers(repos.data?.items ?? [], text)
  const pick = async (o: Offer) => {
    if (o.kind === 'repo' && o.repo.projectId) return onAdded()
    const args =
      o.kind === 'repo'
        ? { name: repoName(o.repo.fullName), repoUrl: o.repo.url }
        : o.kind === 'clone'
          ? { name: o.name, repoUrl: o.url }
          : o.kind === 'path'
            ? { name: o.name, path: o.path }
            : { name: o.name, empty: true }
    const r = await action.run(intent, 'project.add', args)
    if (r) {
      n.current++
      setText('')
      onAdded()
    }
  }
  const busy = action.busy(intent)
  return (
    <div className="card form">
      <input
        className="input"
        aria-label="Search repos or name a project"
        placeholder={repos.data?.loggedIn === false ? 'Name a new project, owner/repo, or a /path that is already there' : 'Search your repos, or name a new project'}
        value={text}
        onChange={(e) => setText(e.target.value)}
        autoFocus
      />
      {repos.data?.loggedIn === false ? <p className="small muted">Sign in to GitHub first (Connections → Logins) to pick from your repos.</p> : null}
      {repos.loading && !repos.data ? <p className="small muted">Loading your repos…</p> : null}
      <ul className="rows">
        {list.map((o) => {
          const k = o.kind === 'repo' ? o.repo.url : `${o.kind}:${o.kind === 'clone' ? o.url : o.kind === 'path' ? o.path : o.name}`
          const title = o.kind === 'repo' ? o.repo.fullName : o.kind === 'clone' ? `Clone ${o.name}` : o.kind === 'path' ? `Use folder ${o.path}` : `Start “${o.name}” empty`
          const sub =
            o.kind === 'repo'
              ? [o.repo.projectId ? 'Already a project' : null, o.repo.private ? 'private' : null, o.repo.description].filter(Boolean).join(' · ')
              : o.kind === 'clone'
                ? o.url
                : o.kind === 'path'
                  ? 'A folder that is already there'
                  : 'A new folder, no GitHub needed'
          return (
            <li key={k}>
              <button type="button" className="row-main-btn row-link" disabled={busy} onClick={() => void pick(o)} aria-label={title}>
                <span className="row-text">
                  <span className="row-title">{title}</span>
                  {sub ? <span className="row-sub clip">{sub}</span> : null}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {busy ? <p className="small muted">Adding…</p> : null}
      <ErrorLine text={action.error ?? repos.error} onClose={action.clearError} />
    </div>
  )
}

export function Projects({ go }: { go: (path: string) => void }) {
  const where = useWhere()
  const projects = useQuery('project.list', {})
  const agents = useQuery('agent.list', { limit: 200 })
  const routines = useQuery('routine.list', {})
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  useEvents((e) => {
    if (!e) {
      projects.reload()
      agents.reload()
      routines.reload()
      return
    }
    if (e.body.type === 'agent.created' || e.body.type === 'agent.updated') agents.reload()
    if (e.body.type.startsWith('routine.')) routines.reload()
  })
  const counts = useMemo(() => {
    const m = new Map<string, { live: number; routines: number }>()
    const get = (id: string) => m.get(id) ?? (m.set(id, { live: 0, routines: 0 }), m.get(id)!)
    for (const a of agents.data?.items ?? []) if (!TERMINAL_AGENT_STATES.includes(a.state) && a.state !== 'idle') get(a.projectId).live++
    for (const r of routines.data?.items ?? []) if (r.enabled) get(r.projectId).routines++
    return m
  }, [agents.data, routines.data])
  const items = projects.data?.items ?? []
  return (
    <div className="page">
      <div className="page-head page-head-row">
        <h1 className="display">Projects</h1>
        <Button small kind={adding ? 'secondary' : 'primary'} onClick={() => setAdding((a) => !a)}>
          {adding ? 'Cancel' : 'Add'}
        </Button>
      </div>
      <ErrorLine text={projects.error} />
      {adding ? <AddProject onAdded={() => (setAdding(false), projects.reload())} /> : null}
      <section aria-labelledby="k-projects">
        <Kicker id="k-projects" text={`${items.length} on ${where}`} />
        {items.length === 0 && !projects.loading ? <Empty>No projects yet. Add one above, or with principia project add.</Empty> : null}
        <ul className="rows">
          {items.map((p) => {
            const c = counts.get(p.id) ?? { live: 0, routines: 0 }
            return (
              <li key={p.id} className="project">
                <div className="row">
                  <Avatar name={p.name} />
                  <div className="row-text">
                    <h3 className="row-title">{p.name}</h3>
                    <span className="row-sub small mono clip">
                      {(p.repoUrl ?? p.repoPath).replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')} · {p.defaultBranch}
                    </span>
                    <span className="row-sub small">
                      {c.live} working · {c.routines} routine{c.routines === 1 ? '' : 's'} · {p.envKeys.length ? `env: ${p.envKeys.join(', ')}` : 'no env vars'}
                    </span>
                  </div>
                  <Button small kind={open === p.id ? 'secondary' : 'primary'} aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>
                    {open === p.id ? 'Close' : 'New agent'}
                  </Button>
                </div>
                {open === p.id ? <LaunchForm project={p} onLaunched={(id) => go(`agents/${id}`)} /> : null}
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}
