import { TERMINAL_AGENT_STATES, writerId, type Agent, type TranscriptItem } from '@principia/protocol'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { errorText, useAction, useClient, useEvents } from '../lib/hooks.tsx'
import { ErrorBar, StatePill, ago } from '../lib/ui.tsx'

const TerminalView = lazy(() => import('./Terminal.tsx').then((m) => ({ default: m.TerminalView })))

const PAGE = 500
const MAX_PAGES = 20

export function Transcript({ items }: { items: TranscriptItem[] }) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [items.length])
  if (items.length === 0) return <p className="empty">No messages yet.</p>
  return (
    <div className="transcript">
      {items.map((it) =>
        it.role === 'tool_use' || it.role === 'tool_result' ? (
          <details key={it.seq} className={`msg msg-${it.role}`}>
            <summary>
              {it.role === 'tool_use' ? '→' : '←'} {it.toolName ?? 'tool'}
            </summary>
            <pre>{it.text}</pre>
          </details>
        ) : (
          <div key={it.seq} className={`msg msg-${it.role}`}>
            <div className="bubble">{it.text}</div>
          </div>
        ),
      )}
      <div ref={end} />
    </div>
  )
}

export function AgentDetail({ agentId }: { agentId: string }) {
  const client = useClient()
  const action = useAction()
  const [agent, setAgent] = useState<Agent | null>(null)
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat')
  const [draft, setDraft] = useState('')
  const draftNo = useRef(0)
  const [writer, setWriter] = useState<string | null>(null)
  const lastSeq = useRef(-1)
  const loadingMore = useRef(false)

  const loadAgent = useCallback(() => {
    client.cmd('agent.get', { agentId }).then(
      (r) => r.status === 'ok' && setAgent(r.result),
      (e: unknown) => setError(errorText(e)),
    )
  }, [client, agentId])

  const loadMore = useCallback(async () => {
    if (loadingMore.current) return
    loadingMore.current = true
    try {
      for (let i = 0; i < MAX_PAGES; i++) {
        const r = await client.cmd('agent.read', { agentId, after: lastSeq.current, limit: PAGE })
        if (r.status !== 'ok') break
        const fresh = r.result.items.filter((it) => it.seq > lastSeq.current)
        if (fresh.length) {
          lastSeq.current = fresh[fresh.length - 1]!.seq
          setItems((old) => [...old, ...fresh])
        }
        if (r.result.items.length < PAGE) break
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      loadingMore.current = false
    }
  }, [client, agentId])

  useEffect(() => {
    lastSeq.current = -1
    setItems([])
    setAgent(null)
    setWriter(null)
    loadAgent()
    void loadMore()
    // who writes the terminal right now (later changes come as terminal.writer events)
    client.cmd('terminal.get', { agentId }).then(
      (r) => r.status === 'ok' && setWriter(r.result.writer),
      () => undefined,
    )
  }, [client, agentId, loadAgent, loadMore])

  useEvents((e) => {
    if (!e) {
      loadAgent()
      void loadMore()
      return
    }
    const b = e.body
    if ((b.type === 'agent.updated' || b.type === 'agent.created') && b.agent.id === agentId) setAgent(b.agent)
    if (b.type === 'agent.transcript' && b.agentId === agentId && b.lastSeq > lastSeq.current) void loadMore()
    if (b.type === 'terminal.writer' && b.agentId === agentId) setWriter(b.writer)
  })

  const send = async () => {
    const text = draft.trim()
    if (!text) return
    const r = await action.run(`send:${agentId}:${draftNo.current}`, 'agent.send', { agentId, text })
    if (r && r.status === 'ok') {
      draftNo.current++
      setDraft('')
      setAgent(r.result.agent)
    }
  }

  const takeNo = useRef(0)
  const take = async () => {
    const connId = client.stream.connId()
    if (!connId) return
    // each click is its own action (a later take must not replay an earlier one)
    const r = await action.run(`take:${agentId}:${connId}:${takeNo.current++}`, 'terminal.take', { agentId, connId })
    if (r && r.status === 'ok') setWriter(r.result.writer)
  }

  const stop = async () => {
    const r = await action.run(`stop:${agentId}`, 'agent.stop', { agentId })
    if (r && r.status === 'ok') setAgent(r.result)
  }
  const resume = async () => {
    const r = await action.run(`resume:${agentId}`, 'agent.resume', { agentId })
    if (r && r.status === 'ok') setAgent(r.result)
  }

  const myConn = client.stream.connId()
  const isWriter = writer !== null && myConn !== null && writer === writerId.conn(myConn)
  const ended = agent ? TERMINAL_AGENT_STATES.includes(agent.state) : false

  return (
    <div className="agent">
      <a className="back" href="#/agents">
        ‹ Agents
      </a>
      <header className="agent-head">
        <div>
          <h2>{agent?.name ?? '…'}</h2>
          {agent ? (
            <p className="muted">
              {agent.cli}
              {agent.model ? ` · ${agent.model}` : ''} · ${agent.costUsdToday.toFixed(2)} today · {ago(agent.lastEventAt ?? agent.updatedAt)}
            </p>
          ) : null}
          {agent?.stateDetail ? <p className="state-detail">{agent.stateDetail}</p> : null}
          {agent?.report ? <pre className="detail">{agent.report}</pre> : null}
        </div>
        <div className="row-side">
          {agent ? <StatePill state={agent.state} /> : null}
          {agent && !ended ? (
            <button className="btn small" disabled={action.busy(`stop:${agentId}`)} onClick={() => void stop()}>
              Stop
            </button>
          ) : null}
          {agent && ended ? (
            <button className="btn small" disabled={action.busy(`resume:${agentId}`)} onClick={() => void resume()}>
              Resume
            </button>
          ) : null}
        </div>
      </header>
      <ErrorBar error={error ?? action.error} onClose={() => (setError(null), action.clearError())} />
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'chat'} className={tab === 'chat' ? 'on' : ''} onClick={() => setTab('chat')}>
          Chat
        </button>
        <button role="tab" aria-selected={tab === 'terminal'} className={tab === 'terminal' ? 'on' : ''} onClick={() => setTab('terminal')}>
          Terminal
        </button>
      </div>
      {tab === 'chat' ? (
        <>
          <Transcript items={items} />
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            <textarea
              aria-label="Message"
              placeholder={agent?.state === 'busy' ? 'Queued until the agent finishes its turn' : 'Message the agent'}
              value={draft}
              rows={2}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            <button className="btn primary" type="submit" disabled={!draft.trim() || action.busy(`send:${agentId}:${draftNo.current}`)}>
              Send
            </button>
          </form>
        </>
      ) : (
        <div className="term-wrap">
          <div className="term-bar">
            <span className="muted">{isWriter ? 'You are typing in this terminal' : writer ? 'Someone else is the writer; you are watching' : 'Watching'}</span>
            {!isWriter ? (
              <button className="btn small" disabled={action.busy(`take:${agentId}`)} onClick={() => void take()}>
                Take over
              </button>
            ) : null}
          </div>
          <Suspense fallback={<p className="empty">Loading terminal…</p>}>
            <TerminalView agentId={agentId} isWriter={isWriter} />
          </Suspense>
        </div>
      )}
    </div>
  )
}
