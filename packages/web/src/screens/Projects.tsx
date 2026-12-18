import type { Project } from '@principia/protocol'
import { useRef, useState } from 'react'
import { useAction, useQuery } from '../lib/hooks.tsx'
import { Empty, ErrorBar, Section } from '../lib/ui.tsx'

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
      <textarea aria-label="Task" placeholder="What should the agent do?" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <div className="form-row">
        <input aria-label="Agent name" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <select aria-label="CLI" value={cli} onChange={(e) => setCli(e.target.value as 'claude' | 'codex')}>
          <option value="claude">claude</option>
          <option value="codex">codex</option>
        </select>
        <button className="btn primary" type="submit" disabled={!prompt.trim() || action.busy(intent)}>
          Launch
        </button>
      </div>
      <ErrorBar error={action.error} onClose={action.clearError} />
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
      className="form"
      onSubmit={(e) => {
        e.preventDefault()
        void add()
      }}
    >
      <div className="form-row">
        <input aria-label="Project name" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
        <input aria-label="Git URL or server path" placeholder="git URL or /path on the server" value={source} onChange={(e) => setSource(e.target.value)} />
        <button className="btn primary" type="submit" disabled={!name.trim() || !source.trim() || action.busy(intent)}>
          Add
        </button>
      </div>
      <ErrorBar error={action.error} onClose={action.clearError} />
    </form>
  )
}

export function Projects({ go }: { go: (path: string) => void }) {
  const projects = useQuery('project.list', {})
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const items = projects.data?.items ?? []
  return (
    <div>
      <ErrorBar error={projects.error} />
      <Section
        title="Projects"
        right={
          <button className="btn small" onClick={() => setAdding((a) => !a)}>
            {adding ? 'Cancel' : 'Add'}
          </button>
        }
      >
        {adding ? <AddProject onAdded={() => (setAdding(false), projects.reload())} /> : null}
        {items.length === 0 && !projects.loading ? <Empty>No projects yet.</Empty> : null}
        <ul className="list">
          {items.map((p) => (
            <li key={p.id} className="card">
              <div className="row-main">
                <strong>{p.name}</strong>
                <span className="muted mono">
                  {p.defaultBranch} · {p.repoUrl ?? p.repoPath}
                </span>
                <span className="muted">{p.envKeys.length ? `env: ${p.envKeys.join(', ')}` : 'no env vars'}</span>
              </div>
              <div className="actions">
                <button className="btn small" onClick={() => setOpen(open === p.id ? null : p.id)}>
                  {open === p.id ? 'Close' : 'New agent'}
                </button>
              </div>
              {open === p.id ? <LaunchForm project={p} onLaunched={(id) => go(`agents/${id}`)} /> : null}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}
