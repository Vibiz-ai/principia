import { chatStatus } from '@principia/link/status'
import { isIdleNotice } from '@principia/link/live'
import { type Agent } from '@principia/protocol'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { errorText, useAction, useClient, useConnection, useEvents, useReconnect } from '../lib/hooks.tsx'
import { Thread, useAgentThread } from './AgentDetail.tsx'
import { ArchMark, Avatar, ChatIcon, ErrorLine, IconButton, SendIcon, StateText, StatusIcon, TerminalIcon, Tile, ago, colors } from './kit.tsx'

const TerminalView = lazy(() => import('./Terminal.tsx').then((m) => ({ default: m.TerminalView })))

export { parseGuestLink } from '../lib/guest.ts'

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
  const [error, setError] = useState<string | null>(null)
  const [gone, setGone] = useState(false)
  const [view, setView] = useState<'chat' | 'terminal'>('chat')
  const [draft, setDraft] = useState('')
  const draftNo = useRef(0)
  const agentId = self?.agent.id ?? null

  const unreached = useRef(false)

  const fail = useCallback((e: unknown) => {
    const text = errorText(e)
    if ((e as { code?: string })?.code === 'unavailable') unreached.current = true
    if (/revoked|unknown token|expired/i.test(text) || (e as { code?: string })?.code === 'unauthorized' || (e as { code?: string })?.code === 'revoked') setGone(true)
    else setError(text)
  }, [])

  const { items, live, loadMore, lastSeq } = useAgentThread(agentId, fail)

  const loadSelf = useCallback(() => {
    client.cmd('share.self', {}).then((r) => {
      if (r.status !== 'ok') return
      setSelf(r.result)
      setAgent(r.result.agent)
    }, fail)
  }, [client, fail])

  useEffect(() => loadSelf(), [loadSelf])
  // what failed to load while the server was out of reach is loaded once it is back
  useReconnect(() => {
    if (!unreached.current) return
    unreached.current = false
    setError(null)
    loadSelf()
    void loadMore()
  })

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
      <main className="connect">
        <ArchMark size={44} />
        <h1 className="display">Principia</h1>
        <p className="soft">This link was revoked or has expired. Ask the person who shared it for a new one.</p>
      </main>
    )
  }

  const work = self?.mode === 'work'
  return (
    <div className="guest">
      <div className="chat">
        <header className="chat-head">
          <ArchMark size={28} />
          {agent ? <Avatar name={agent.name} image={agent.avatar} status={chatStatus(agent)} size={38} /> : null}
          <div className="chat-title">
            <h1 className="chat-name">{agent?.name ?? '…'}</h1>
            <p className="muted small clip">
              {agent ? <StateText agent={agent} /> : null}
              {agent ? ` · ${ago(agent.lastEventAt ?? agent.updatedAt)} ago` : ''}
              {self ? ` · link valid until ${new Date(self.expiresAt).toLocaleString()}` : ''}
            </p>
          </div>
          {self ? <span className="tag">{work ? 'Work here' : 'Watch'}</span> : null}
          <Tile color={conn === 'open' ? colors.ok : conn === 'connecting' ? colors.run : colors.fail} running={conn === 'connecting'} label={`connection ${conn}`} />
          <IconButton label={view === 'chat' ? 'Show terminal' : 'Show chat'} aria-pressed={view === 'terminal'} onClick={() => setView((v) => (v === 'chat' ? 'terminal' : 'chat'))}>
            {view === 'chat' ? <TerminalIcon size={18} /> : <ChatIcon size={18} />}
          </IconButton>
        </header>
        <ErrorLine text={error ?? action.error} onClose={() => (setError(null), action.clearError())} />
        {view === 'chat' ? (
          <div className="chat-body" aria-live="polite" aria-relevant="additions">
            <Thread items={items} live={live} />
            {agent && items.length === 0 ? <p className="empty">No messages yet.</p> : null}
            {agent && (agent.state === 'busy' || agent.state === 'compacting' || agent.state === 'needs_input') && agent.stateDetail && !isIdleNotice(agent.stateDetail) ? (
              <div className="live-step">
                <StatusIcon status={chatStatus(agent)} />
                <span className="soft">{agent.stateDetail}</span>
              </div>
            ) : null}
          </div>
        ) : agentId ? (
          <div className="term-wrap">
            <div className="term-bar">
              <span className="muted small">Watching (guests never type in the terminal)</span>
            </div>
            <Suspense fallback={<p className="empty">Loading terminal…</p>}>
              <TerminalView agentId={agentId} isWriter={false} />
            </Suspense>
          </div>
        ) : null}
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
              placeholder={agent?.state === 'busy' ? 'Message (sent when its turn ends)' : 'Message the agent'}
              value={draft}
              rows={1}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            <IconButton label="Send" filled size={40} type="submit" disabled={!draft.trim() || action.busy(`send:${agentId}:${draftNo.current}`)}>
              <SendIcon size={18} width={2.4} />
            </IconButton>
          </form>
        ) : self ? (
          <p className="muted composer-note">Watch only: you can follow along but not send messages.</p>
        ) : null}
      </div>
    </div>
  )
}
