/**
 * Sessions (docs/SESSIONS.md, Clients): every Claude Code and Codex session the server knows, searched as you type,
 * filtered by CLI or machine. A row opens the conversation; Continue turns it into a Principia agent.
 */
import { TERMINAL_AGENT_STATES, type SessionHit } from '@principia/protocol'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useAction, useQuery } from '../lib/hooks.tsx'
import { BackIcon, Button, Empty, ErrorLine, SearchIcon, Tile, Title, XIcon, colors } from './kit.tsx'
import {
  ALL,
  CLI_LABEL,
  SEARCH_DEBOUNCE_MS,
  conflictAgentId,
  isSubmitKey,
  machineLabel,
  placeOf,
  sameFilter,
  searchArgs,
  sessionRoute,
  snippetSegments,
  timeAgo,
  turnsText,
  type SessionFilter,
} from './sessions.ts'

/** while the server's first index runs, look again this often */
const INDEXING_POLL_MS = 3000

/** The snippet with its [[hits]] in bold, as React text (never HTML). */
export function Snippet({ text }: { text: string }) {
  const parts = useMemo(() => snippetSegments(text), [text])
  return (
    <>
      {parts.map((p, i) => (p.hit ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>))}
    </>
  )
}

function meta(s: SessionHit): string {
  return [placeOf(s), machineLabel(s.machine), CLI_LABEL[s.cli], turnsText(s.turns)].filter(Boolean).join(' · ')
}

export function Sessions() {
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [filter, setFilter] = useState<SessionFilter>(ALL)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [query])
  const args = searchArgs(debounced, filter)
  const search = useQuery('session.search', args)
  const machines = useQuery('session.machines', {})
  const indexing = search.data?.indexing ?? false
  // results grow while the first index runs
  useEffect(() => {
    if (!indexing) return
    const t = setTimeout(search.reload, INDEXING_POLL_MS)
    return () => clearTimeout(t)
  }, [indexing, search.data])

  const chips: Array<{ label: string; filter: SessionFilter }> = [
    { label: 'All', filter: ALL },
    { label: CLI_LABEL.claude, filter: { kind: 'cli', cli: 'claude' } },
    { label: CLI_LABEL.codex, filter: { kind: 'cli', cli: 'codex' } },
    ...(machines.data?.items ?? []).map((m) => ({ label: machineLabel(m.machine), filter: { kind: 'machine', machine: m.machine } as SessionFilter })),
  ]
  const items = search.data?.items ?? []

  return (
    <div className="page">
      <Title sub="Every Claude Code and Codex session: search, read, continue.">Sessions</Title>
      <div className="toolbar">
        <label className="search">
          <SearchIcon size={17} />
          <input
            type="search"
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
          {query ? (
            <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <XIcon size={15} />
            </button>
          ) : null}
        </label>
      </div>
      <div className="chips" role="radiogroup" aria-label="Filter">
        {chips.map((c) => {
          const on = sameFilter(filter, c.filter)
          return (
            <button key={`${c.filter.kind}:${c.label}`} type="button" role="radio" aria-checked={on} className={`chip${on ? ' chip-strong' : ''}`} onClick={() => setFilter(c.filter)}>
              {c.label}
            </button>
          )
        })}
      </div>
      <ErrorLine text={search.error} />
      {indexing ? (
        <div className="live-step" role="status">
          <Tile color={colors.run} running />
          <span className="soft">Still reading sessions…</span>
        </div>
      ) : null}
      <ul className="rows" aria-label="Sessions">
        {items.map((s) => (
          <li key={s.key}>
            <a className="row row-link" href={`#/${sessionRoute(s.key)}`}>
              <span className="row-text">
                <span className="row-line">
                  <span className="row-title">{s.title || 'Untitled session'}</span>
                  <span className="muted small">{timeAgo(s.updatedAt)}</span>
                </span>
                {s.snippet ? (
                  <span className="row-sub soft clamp2">
                    <Snippet text={s.snippet} />
                  </span>
                ) : null}
                <span className="row-sub small clip">{meta(s)}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
      {search.data && items.length === 0 && !indexing ? (
        args.query ? (
          <Empty>No sessions match “{args.query}”.</Empty>
        ) : (
          <Empty>No sessions yet. Claude Code and Codex sessions on the server, and those the Mac app sends, show here.</Empty>
        )
      ) : null}
    </div>
  )
}

/** One session's conversation, with a composer that continues it as a new agent. */
export function SessionDetail({ sessionKey, go }: { sessionKey: string; go: (path: string) => void }) {
  const got = useQuery('session.get', { key: sessionKey })
  const s = got.data?.session ?? null
  const agentId = s?.agentId ?? null
  const agent = useQuery('agent.get', agentId ? { agentId } : null)
  const live = !!agent.data && !TERMINAL_AGENT_STATES.includes(agent.data.state)
  const needsProject = !!s && s.projectId === null
  const projects = useQuery('project.list', needsProject ? {} : null)
  const action = useAction()
  const [prompt, setPrompt] = useState('')
  const [projectId, setProjectId] = useState('')
  const n = useRef(0)
  const intent = `session.continue:${sessionKey}:${n.current}`
  const end = useRef<HTMLDivElement>(null)

  // a single project is the obvious pick
  const projectItems = projects.data?.items ?? []
  useEffect(() => {
    if (needsProject && !projectId && projectItems.length === 1) setProjectId(projectItems[0]!.id)
  }, [needsProject, projectItems.length])

  // open at the newest message
  useEffect(() => end.current?.scrollIntoView?.({ block: 'end' }), [got.data])

  const canContinue = !!s && !!prompt.trim() && (!needsProject || !!projectId) && !action.busy(intent)
  const cont = async () => {
    if (!canContinue) return
    const r = await action.run(intent, 'session.continue', { key: sessionKey, prompt: prompt.trim(), ...(needsProject ? { projectId } : {}) })
    if (r && r.status === 'ok') {
      n.current++
      setPrompt('')
      go(`agents/${r.result.id}`)
    }
  }
  const conflictAgent = action.errorCode === 'conflict' ? conflictAgentId(action.error, agentId) : null
  const messages = got.data?.messages ?? []

  return (
    <div className="chat">
      <header className="chat-head">
        <a className="icon-btn" href="#/sessions" aria-label="Back to sessions" title="Back to sessions">
          <BackIcon size={20} width={2} />
        </a>
        <div className="chat-title">
          <h1 className="chat-name">{s ? s.title || 'Untitled session' : 'Session'}</h1>
          {s ? (
            <p className="muted small clip">
              {meta(s)}
              {s.updatedAt ? ` · ${timeAgo(s.updatedAt)}` : ''}
            </p>
          ) : null}
        </div>
        {agentId ? (
          <a className="btn btn-secondary btn-small" href={`#/agents/${agentId}`}>
            Open chat
          </a>
        ) : null}
      </header>
      <ErrorLine text={got.error} />
      <div className="chat-body">
        {got.data?.truncated ? (
          <div className="live-step">
            <span className="muted small">Older messages are left out; this shows the newest {messages.length}.</span>
          </div>
        ) : null}
        <div className="thread">
          {messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="bubble-row">
                <div className="bubble">{m.text}</div>
              </div>
            ) : (
              <div key={i} className="said">
                {m.text}
              </div>
            ),
          )}
        </div>
        {got.data && messages.length === 0 ? <Empty>No messages in this session.</Empty> : null}
        <div ref={end} />
      </div>
      {s && live && agentId ? (
        <div className="live-step composer-note">
          <span className="muted">It is running as agent {agent.data?.name ?? agentId}.</span>
          <a className="btn btn-primary btn-small" href={`#/agents/${agentId}`}>
            Open chat
          </a>
        </div>
      ) : s ? (
        <>
          {needsProject ? (
            <div className="form-row composer-note">
              <span className="muted small">No project matches this session. Run it in</span>
              <select className="input input-small" aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">Pick a project</option>
                {projectItems.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {!s.resumable ? <p className="muted small composer-note">From {machineLabel(s.machine)}: a new agent starts with this conversation as context.</p> : null}
          {action.error ? (
            <div className="composer-note">
              <ErrorLine text={action.error} onClose={action.clearError} />
              {conflictAgent ? (
                <a className="btn btn-secondary btn-small" href={`#/agents/${conflictAgent}`}>
                  Open chat
                </a>
              ) : null}
            </div>
          ) : null}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault()
              void cont()
            }}
          >
            <textarea
              aria-label="What should it do next?"
              placeholder="What should it do next?"
              value={prompt}
              rows={1}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (isSubmitKey({ key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing })) {
                  e.preventDefault()
                  void cont()
                }
              }}
            />
            <Button kind="primary" small type="submit" disabled={!canContinue}>
              {action.busy(intent) ? 'Continuing…' : 'Continue'}
            </Button>
          </form>
        </>
      ) : null}
    </div>
  )
}
