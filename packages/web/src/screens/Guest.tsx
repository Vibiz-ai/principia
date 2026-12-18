import { type Agent, type TranscriptItem } from '@principia/protocol'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { errorText, useAction, useClient, useConnection, useEvents } from '../lib/hooks.tsx'
import { ErrorBar, StatePill, ago } from '../lib/ui.tsx'
import { Transcript } from './AgentDetail.tsx'

const TerminalView = lazy(() => import('./Terminal.tsx').then((m) => ({ default: m.TerminalView })))

const PAGE = 500
const MAX_PAGES = 20

/**
 * A guest link: `/guest/s/<shareId>#<token>`. The token stays in the fragment, so it never reaches a server log or a
 * Referer. Returns null for any other address.
 */
export function parseGuestLink(loc: { pathname: string; hash: string }): { shareId: string; token: string } | null {
  const m = /^\/guest\/s\/(shr_[0-9A-Za-z]+)\/?$/.exec(loc.pathname)
  const token = loc.hash.replace(/^#/, '')
  if (!m || !/^[A-Za-z0-9_-]{16,}$/.test(token)) return null
  return { shareId: m[1]!, token }
}

type Self = { shareId: string; mode: 'watch' | 'work'; expiresAt: string; agent: Agent }

/**
 * What someone with a share link sees: one agent's live conversation and terminal, nothing else. Watch is read-only;
 * Work here may also send that agent messages. The terminal is always view-only for guests.
 */
export function GuestView() {
  const client = useClient()
  const action = useAction()
  const conn = useConnection()
  const [self, setSelf] = useState<Self | null>(null)
  const [agent, setAgent] = useState<Agent | null>(null)
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [gone, setGone] = useState(false)
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat')
  const [draft, setDraft] = useState('')
  const draftNo = useRef(0)
  const lastSeq = useRef(-1)
  const loadingMore = useRef(false)
  const agentId = self?.agent.id ?? null

  const fail = useCallback((e: unknown) => {
    const text = errorText(e)
    if (/revoked|unknown token|expired/i.test(text) || (e as { code?: string })?.code === 'unauthorized' || (e as { code?: string })?.code === 'revoked') setGone(true)
    else setError(text)
  }, [])

  const loadSelf = useCallback(() => {
    client.cmd('share.self', {}).then((r) => {
      if (r.status !== 'ok') return
      setSelf(r.result)
      setAgent(r.result.agent)
    }, fail)
  }, [client, fail])

  const loadMore = useCallback(async () => {
    if (!agentId || loadingMore.current) return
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
      fail(e)
    } finally {
      loadingMore.current = false
    }
  }, [client, agentId, fail])

  useEffect(() => loadSelf(), [loadSelf])
  useEffect(() => {
    void loadMore()
  }, [loadMore])

  useEvents((e) => {
    if (!agentId) return
    if (!e) {
      loadSelf()
      void loadMore()
      return
    }
    const b = e.body
    if ((b.type === 'agent.updated' || b.type === 'agent.created') && b.agent.id === agentId) setAgent(b.agent)
    if (b.type === 'agent.transcript' && b.agentId === agentId && b.lastSeq > lastSeq.current) void loadMore()
  })

  const send = async () => {
    const text = draft.trim()
    if (!text || !agentId) return
    const r = await action.run(`send:${agentId}:${draftNo.current}`, 'agent.send', { agentId, text })
    if (r && r.status === 'ok') {
      draftNo.current++
      setDraft('')
      setAgent(r.result.agent)
    }
  }

  if (gone) {
    return (
      <div className="connect">
        <h1 className="brand">Principia</h1>
        <p>This link was revoked or has expired. Ask the person who shared it for a new one.</p>
      </div>
    )
  }

  const work = self?.mode === 'work'
  return (
    <div className="app guest">
      <header className="top">
        <span className="brand">Principia</span>
        <span className={`dot dot-${conn}`} title={`live updates: ${conn}`} aria-label={`connection ${conn}`} />
        {self ? <span className="badge-mode">{work ? 'Work here' : 'Watch'}</span> : null}
      </header>
      <main className="main">
        <div className="agent">
          <header className="agent-head">
            <div>
              <h2>{agent?.name ?? '…'}</h2>
              <p className="muted">
                Shared with you{agent ? ` · ${ago(agent.lastEventAt ?? agent.updatedAt)}` : ''}
                {self ? ` · link valid until ${new Date(self.expiresAt).toLocaleString()}` : ''}
              </p>
              {agent?.stateDetail ? <p className="state-detail">{agent.stateDetail}</p> : null}
            </div>
            <div className="row-side">{agent ? <StatePill state={agent.state} /> : null}</div>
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
              {work && agentId ? (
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
              ) : self ? (
                <p className="muted">Watch only: you can follow along but not send messages.</p>
              ) : null}
            </>
          ) : agentId ? (
            <div className="term-wrap">
              <div className="term-bar">
                <span className="muted">Watching (guests never type in the terminal)</span>
              </div>
              <Suspense fallback={<p className="empty">Loading terminal…</p>}>
                <TerminalView agentId={agentId} isWriter={false} />
              </Suspense>
            </div>
          ) : null}
        </div>
      </main>
    </div>
  )
}
