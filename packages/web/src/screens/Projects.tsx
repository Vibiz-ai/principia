/** The projects on the server, with what runs in each; add a project, or start a new agent in one. */
import { TERMINAL_AGENT_STATES, type Project } from '@principia/protocol'
import { useMemo, useRef, useState } from 'react'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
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
  const [name, setName] = useState('')
  const [source, setSource] = useState('')
  const n = useRef(0)
  const intent = `project.add:${n.current}`
  const add = async () => {
    const s = source.trim()
    if (!name.trim() || !s) return
    const isPath = s.startsWith('/')
    const r = await action.run(intent, 'project.add', { name: name.trim(), ...(isPath ? { path: s } : { repoUrl: s }) })
    if (r) {
      n.current++
      setName('')
      setSource('')
      onAdded()
    }
  }
  return (
    <form
      className="card form"
      onSubmit={(e) => {
        e.preventDefault()
        void add()
      }}
    >
      <div className="form-row">
        <input className="input" aria-label="Project name" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="input" aria-label="Git URL or server path" placeholder="Git URL or /path on the server" value={source} onChange={(e) => setSource(e.target.value)} />
        <Button kind="primary" type="submit" disabled={!name.trim() || !source.trim() || action.busy(intent)}>
          Add
        </Button>
      </div>
      <ErrorLine text={action.error} onClose={action.clearError} />
    </form>
  )
}

export function Projects({ go }: { go: (path: string) => void }) {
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
        <Kicker id="k-projects" text={`${items.length} on this server`} />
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
