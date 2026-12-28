/** Wide screens' home: one big message box in the middle that starts a chat. */
import { AGENT_CLIS_AND_MODELS, type LaunchChoice } from './models.ts'
import type { PermissionMode } from '@principia/protocol'
import { useEffect, useRef, useState } from 'react'
import { useAction, useQuery } from '../lib/hooks.tsx'
import { ErrorLine, IconButton, SendIcon } from './kit.tsx'
import { AttachButton, imageHandlers, ImageTray, useImages } from './Images.tsx'
import { MicButton, useVoice, VoiceBar } from './Voice.tsx'

const KEY = 'principia.newChat'
interface Saved {
  projectId?: string
  choice?: string
  permission?: string
  worktree?: 'new' | 'main'
}
function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved
  } catch {
    return {}
  }
}

const PERMISSIONS: [PermissionMode | '', string][] = [
  ['', 'Default'],
  ['auto', 'Auto'],
  ['default', 'Ask first'],
  ['acceptEdits', 'Accept edits'],
  ['plan', 'Plan only'],
  ['bypassPermissions', 'Full access'],
]

export function NewChat({ go }: { go: (path: string) => void }) {
  const action = useAction()
  const projects = useQuery('project.list', {})
  const [saved, setSaved] = useState(load)
  const [text, setText] = useState('')
  const n = useRef(0)
  const box = useRef<HTMLTextAreaElement>(null)
  const voice = useVoice((said) => setText((t) => (t.trim() ? `${t.trimEnd()} ${said}` : said)))
  const save = (s: Saved) => {
    const next = { ...saved, ...s }
    setSaved(next)
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      // private window: the choices last as long as the page
    }
  }
  const items = projects.data?.items ?? []
  const project = items.find((p) => p.id === saved.projectId) ?? items[0]
  const choice: LaunchChoice = AGENT_CLIS_AND_MODELS.find((c) => c.id === saved.choice) ?? AGENT_CLIS_AND_MODELS[0]!
  const permission = PERMISSIONS.find(([p]) => p === saved.permission)?.[0] ?? ''
  const worktree = saved.worktree === 'main' ? 'main' : 'new'
  const intent = `launch:new:${n.current}`
  const busy = action.busy(intent)
  // after a voice note the box is back: carry on typing in it
  useEffect(() => {
    if (voice.state === 'idle') box.current?.focus()
  }, [voice.state])

  const [error, setError] = useState<string | null>(null)
  const images = useImages(setError)
  const ready = (!!text.trim() || images.drafts.length > 0) && !images.sending && !!project && !busy
  const launch = async () => {
    if (!ready || !project) return
    const r = await action.run(intent, 'agent.launch', {
      projectId: project.id,
      prompt: images.message(text),
      cli: choice.cli,
      ...(choice.model ? { model: choice.model } : {}),
      ...(permission && choice.cli === 'claude' ? { permissionMode: permission } : {}),
      worktree,
    })
    if (r && r.status === 'ok') {
      n.current++
      setText('')
      images.clear()
      go(`agents/${r.result.id}`)
    }
  }

  return (
    <div className="new-chat">
      <h1 className="new-title">
        What should we build
        {project ? (
          <>
            {' '}
            in{' '}
            <span className="new-project">
              <span aria-hidden="true">{project.name}</span>
              <select aria-label="Project" value={project.id} onChange={(e) => save({ projectId: e.target.value })}>
                {items.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </span>
          </>
        ) : null}
        ?
      </h1>
      <p className="muted new-sub">{projects.data && !project ? <a href="#/projects">Add a project first</a> : <a href="#/projects">or add another project</a>}</p>
      <form
        className="composer composer-big"
        {...imageHandlers(images)}
        onSubmit={(e) => {
          e.preventDefault()
          void launch()
        }}
      >
        {voice.state !== 'idle' ? (
          <VoiceBar voice={voice} />
        ) : (
          <>
            <ImageTray images={images} />
            <textarea
              ref={box}
              aria-label="Task"
              placeholder="Describe the task. Enter sends, Shift+Enter adds a line."
              rows={3}
              autoFocus
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void launch()
                }
              }}
            />
            <span className="composer-meta">
              <select className="mini" aria-label="Model" value={choice.id} onChange={(e) => save({ choice: e.target.value })}>
                {AGENT_CLIS_AND_MODELS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </span>
            <AttachButton images={images} />
            <MicButton voice={voice} />
            <IconButton label="Start" filled size={40} type="submit" disabled={!ready}>
              <SendIcon size={18} width={2.4} />
            </IconButton>
          </>
        )}
      </form>
      <div className="new-options">
        <select className="mini" aria-label="Where it works" value={worktree} onChange={(e) => save({ worktree: e.target.value as 'new' | 'main' })}>
          <option value="new">New worktree</option>
          <option value="main">Main checkout</option>
        </select>
        {project ? <span className="mono clip">{project.defaultBranch}</span> : null}
        <span className="grow" />
        {choice.cli === 'claude' ? (
          <label className="new-perm">
            Permissions
            <select className="mini" aria-label="Permissions" value={permission} onChange={(e) => save({ permission: e.target.value })}>
              {PERMISSIONS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <ErrorLine text={error ?? action.error ?? projects.error} onClose={error || action.error ? () => (setError(null), action.clearError()) : undefined} />
    </div>
  )
}
