/**
 * One agent as a chat (the phone's agent/[id].tsx): your messages, its text, tool steps folded into one line,
 * approvals as cards right in the thread (a typed note turns Deny into "Deny and send"), messages that show at once
 * (Sending / Queued / Not sent, retry), the live terminal behind the header toggle, Stop / Resume, rename and picture,
 * pin, Repeat (turn the chat into a routine) and Send later (the clock next to Send; pending ones show as bubbles).
 */
import { reporter } from '@principia/link/reporter'
import { chatStatus } from '@principia/link/status'
import { isIdleNotice, mergeLive, visibleLive, whyStopped } from '@principia/link/live'
import { TERMINAL_AGENT_STATES, isRetryable, PrincipiaError, writerId, type Agent, type Later, type LiveMessage, type TranscriptItem } from '@principia/protocol'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { newIdempotencyKey } from '../lib/client.ts'
import { errorText, useAction, useClient, useEvents, useQuery, useReconnect, useWide, useConnection } from '../lib/hooks.tsx'
import { ApprovalCard } from './Approval.tsx'
import { fileToAvatar } from './avatar.ts'
import {
  Avatar,
  BackIcon,
  Button,
  ChatIcon,
  ChevronIcon,
  ClockIcon,
  DownIcon,
  ErrorLine,
  IconButton,
  ListIcon,
  MoreIcon,
  SendIcon,
  StateText,
  StatusIcon,
  TerminalIcon,
} from './kit.tsx'
import { laterLabel, quickPicks } from './later.ts'
import { shortModel } from './ChatSidebar.tsx'
import { useChatView, type ChatView } from '../lib/prefs.ts'
import { reportShown } from '../lib/report.ts'
import { AttachButton, imageHandlers, ImageTray, MessageBody, useImages } from './Images.tsx'
import { Markdown } from './Markdown.tsx'
import { localId as newLocalId, outbox as boxes, pendingOutgoing, useOutbox, type Outgoing } from './outbox.ts'
import { RepeatDialog } from './Repeat.tsx'
import { SubagentStrip } from './Subagents.tsx'
import { sameBlock, stepFailed, stepLine, toThread, type ThreadBlock } from './thread.ts'
import { MicButton, useVoice, VoiceBar } from './Voice.tsx'

const TerminalView = lazy(() => import('./Terminal.tsx').then((m) => ({ default: m.TerminalView })))

const PAGE = 500
const MAX_PAGES = 20

function Steps({ block }: { block: Extract<ThreadBlock, { kind: 'steps' }> }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<number | null>(null)
  return (
    <div className="steps">
      <button type="button" className="steps-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ListIcon size={15} />
        <span>
          {block.summary}
          {block.failed ? ' · a step failed' : ''}
        </span>
        {open ? <DownIcon size={12} width={2.2} /> : <ChevronIcon size={12} width={2.2} />}
      </button>
      {open ? (
        <ul className="steps-list">
          {block.steps.map((st, i) => {
            const shown = detail === i
            const cls = stepFailed(st) ? 'step step-failed' : st.role === 'tool_use' ? 'step step-use' : 'step'
            return (
              <li key={i}>
                <button type="button" className={cls} aria-expanded={shown} onClick={() => setDetail(shown ? null : i)}>
                  {shown ? <pre>{`${st.toolName ?? st.role}\n${st.text}`}</pre> : <span className="clip">{stepLine(st)}</span>}
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

const Row = memo(
  function Row({ b }: { b: ThreadBlock }) {
    if (b.kind === 'text') return <Markdown text={b.text} />
    if (b.kind === 'steps') return <Steps block={b} />
    return (
      <div className="bubble-row">
        <div className="bubble">
          <MessageBody text={b.text} />
        </div>
      </div>
    )
  },
  (x, y) => sameBlock(x.b, y.b),
)

/** The conversation: messages, text and folded tool steps. Also used by the guest view. */
export const Thread = memo(function Thread({ items, live = [] }: { items: TranscriptItem[]; live?: LiveMessage[] }) {
  const blocks = useMemo(() => toThread(items), [items])
  if (blocks.length === 0 && live.length === 0) return null
  return (
    <div className="thread">
      {blocks.map((b) => (
        <Row key={b.key} b={b} />
      ))}
      {live.map((l) => (
        <Markdown key={`live-${l.messageId}`} text={l.text} live={!l.final} />
      ))}
    </div>
  )
})

/** Loads an agent and its transcript, and keeps both live from the stream. */
export function useAgentThread(agentId: string | null, onError: (e: unknown) => void) {
  const client = useClient()
  const [items, setItems] = useState<TranscriptItem[]>([])
  const [live, setLive] = useState<LiveMessage[]>([])
  const lastSeq = useRef(-1)
  const loading = useRef(false)
  const again = useRef(false)
  const errRef = useRef(onError)
  errRef.current = onError
  const loadMore = useCallback(async () => {
    if (!agentId) return
    // news that comes during a load is loaded right after it, never dropped
    if (loading.current) {
      again.current = true
      return
    }
    loading.current = true
    again.current = false
    try {
      for (let i = 0; i < MAX_PAGES; i++) {
        const r = await client.cmd('agent.read', { agentId, after: lastSeq.current, limit: PAGE })
        if (r.status !== 'ok') break
        const fresh = r.result.items.filter((it) => it.seq > lastSeq.current)
        if (fresh.length) {
          lastSeq.current = fresh[fresh.length - 1]!.seq
          setItems((old) => [...old, ...fresh])
        }
        if (r.result.items.length < PAGE && !again.current) break
        again.current = false
      }
    } catch (e) {
      errRef.current(e)
    } finally {
      loading.current = false
    }
  }, [client, agentId])
  useEffect(() => {
    lastSeq.current = -1
    setItems([])
    setLive([])
    void loadMore()
  }, [loadMore])
  useEffect(() => client.stream.onLive((l) => l.agentId === agentId && setLive((list) => mergeLive(list, l))), [client, agentId])
  const writing = useMemo(() => visibleLive(live, items), [live, items])
  return { items, live: writing, loadMore, lastSeq }
}

/** The clock next to Send: In 1 hour, Tonight 21:00, Tomorrow 9:00, or a day and time picked by hand. */
function LaterMenu({ disabled, busy, onPick }: { disabled: boolean; busy: boolean; onPick: (at: Date) => void }) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState('')
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const click = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.('.later-wrap')) setOpen(false)
    }
    document.addEventListener('keydown', key)
    document.addEventListener('mousedown', click)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('mousedown', click)
    }
  }, [open])
  const pick = (at: Date) => {
    setOpen(false)
    setCustom('')
    onPick(at)
  }
  const customAt = custom ? new Date(custom) : null
  const customOk = !!customAt && !Number.isNaN(customAt.getTime()) && customAt.getTime() > Date.now()
  return (
    <div className="menu-wrap later-wrap">
      <IconButton label="Send later" size={40} aria-haspopup="menu" aria-expanded={open} disabled={disabled || busy} onClick={() => setOpen((o) => !o)}>
        <ClockIcon size={18} />
      </IconButton>
      {open ? (
        <div className="menu menu-up" role="menu" aria-label="Send later">
          {quickPicks(new Date()).map((p) => (
            <button key={p.label} type="button" role="menuitem" onClick={() => pick(p.at)}>
              {p.label}
            </button>
          ))}
          <form
            className="menu-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (customOk) pick(customAt!)
            }}
          >
            <input className="input input-small" type="datetime-local" aria-label="Pick a day and time" value={custom} onChange={(e) => setCustom(e.target.value)} />
            <Button small kind="primary" type="submit" disabled={!customOk}>
              Schedule
            </Button>
          </form>
        </div>
      ) : null}
    </div>
  )
}

function LaterBubble({ l, busy, onCancel }: { l: Later; busy: boolean; onCancel: () => void }) {
  return (
    <div className="bubble-row outgoing">
      <div className="bubble bubble-later">
        <MessageBody text={l.text} />
      </div>
      <span className="bubble-status">
        Later · {laterLabel(l.at)}
        {l.status === 'pending' ? (
          <>
            {' '}
            ·{' '}
            <button type="button" className="link" disabled={busy} aria-label={`Cancel the message for ${laterLabel(l.at)}`} onClick={onCancel}>
              Cancel
            </button>
          </>
        ) : (
          ' · Sending…'
        )}
      </span>
    </div>
  )
}

export function AgentDetail({ agentId }: { agentId: string }) {
  const client = useClient()
  const action = useAction()
  const [agent, setAgent] = useState<Agent | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pref] = useChatView()
  /** what the header button chose for this chat, over the setting */
  const [picked, setView] = useState<ChatView | null>(null)
  // an agent that is not running has no terminal to show
  const view: ChatView = picked ?? (agent?.procId ? pref : 'chat')
  const [text, setText] = useState('')
  const outbox = useOutbox(agentId)
  const setOutbox = (next: (o: Outgoing[]) => Outgoing[]) => boxes.set(agentId, next)
  /** the message whose answer is awaited, and how much of the thread was there before it */
  const asked = useRef<{ at: number; items: number; what: string } | null>(null)
  const keys = useRef(new Map<string, string>())
  const [now, setNow] = useState(() => Date.now())
  const [writer, setWriter] = useState<string | null>(null)
  const [menu, setMenu] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [repeat, setRepeat] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const wide = useWide()
  const end = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  /** follow the newest text, unless the reader scrolled up */
  const follow = useRef(true)
  const voice = useVoice((said) => setText((t) => (t.trim() ? `${t.trimEnd()} ${said}` : said)))

  /** the chat could not be loaded because the server was out of reach: loaded again once it is back */
  const unreached = useRef(false)
  const loadFailed = (e: unknown) => {
    if (PrincipiaError.from(e).code === 'unavailable') unreached.current = true
    setError(errorText(e))
  }
  const { items, live, loadMore, lastSeq } = useAgentThread(agentId, (e) => loadFailed(e))
  const pending = useQuery('approval.list', { status: ['pending'], limit: 200 })
  const project = useQuery('project.get', agent ? { projectId: agent.projectId } : null)
  const laters = useQuery('agent.later.list', { agentId })
  const approvals = (pending.data?.items ?? []).filter((a) => a.agentId === agentId)

  const loadAgent = useCallback(() => {
    client.cmd('agent.get', { agentId }).then(
      (r) => r.status === 'ok' && setAgent(r.result),
      (e: unknown) => loadFailed(e),
    )
  }, [client, agentId])
  useReconnect(() => {
    if (!unreached.current) return
    unreached.current = false
    setError(null)
    loadAgent()
    void loadMore()
  })

  useEffect(() => {
    setAgent(null)
    setWriter(null)
    loadAgent()
    // who writes the terminal right now (later changes come as terminal.writer events)
    client.cmd('terminal.get', { agentId }).then(
      (r) => r.status === 'ok' && setWriter(r.result.writer),
      () => undefined,
    )
  }, [client, agentId, loadAgent])

  useEvents((e) => {
    if (!e) {
      loadAgent()
      void loadMore()
      pending.reload()
      return
    }
    const b = e.body
    if ((b.type === 'agent.updated' || b.type === 'agent.created') && b.agent.id === agentId) setAgent(b.agent)
    if (b.type === 'agent.transcript' && b.agentId === agentId && b.lastSeq > lastSeq.current) void loadMore()
    if (b.type === 'terminal.writer' && b.agentId === agentId) setWriter(b.writer)
    if (b.type.startsWith('approval.')) pending.reload()
    if (b.type === 'later.updated' && b.later.agentId === agentId) laters.reload()
  })

  // your message shows at once; it leaves the outbox when the transcript has it
  const unsent = useMemo(() => pendingOutgoing(outbox, items, now), [outbox, items, now])
  // left and opened again: only what the transcript still lacks comes back
  const unsentRef = useRef(unsent)
  unsentRef.current = unsent
  useEffect(() => {
    const first = boxes.get(agentId).find((o) => o.first)
    if (first) asked.current = { at: first.at, items: 0, what: 'first reply in a new chat' }
    return () => {
      const keep = new Set(unsentRef.current.map((o) => o.localId))
      // one sent in this very moment has not been drawn yet
      boxes.set(agentId, (l) => l.filter((o) => keep.has(o.localId) || o.status === 'sending').map(({ first: _, ...o }) => o))
    }
  }, [agentId])
  useEffect(() => {
    const a = asked.current
    if (!a || !(live.length || items.slice(a.items).some((i) => i.role !== 'user'))) return
    asked.current = null
    reporter.add('timing', a.what, { ms: Date.now() - a.at })
  }, [items, live])
  useEffect(() => {
    if (!outbox.length) return
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [outbox.length])
  const liveLength = live.reduce((n, l) => n + l.text.length, 0)
  useEffect(() => {
    if (follow.current) end.current?.scrollIntoView?.({ block: 'end' })
  }, [items.length, unsent.length, approvals.length, liveLength, view])

  // the subagents line or a longer message takes room from the messages: the newest text stays in sight
  useEffect(() => {
    const el = body.current
    if (!el || !globalThis.ResizeObserver) return
    const ro = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [view])

  const patch = (localId: string, p: Partial<Outgoing>) => setOutbox((o) => o.map((x) => (x.localId === localId ? { ...x, ...p } : x)))
  const deliver = async (localId: string, body: string) => {
    patch(localId, { status: 'sending', at: Date.now() })
    // one key per message, reused when it is sent again after a dropped connection
    let key = keys.current.get(localId)
    if (!key) {
      key = newIdempotencyKey()
      keys.current.set(localId, key)
    }
    try {
      const r = await client.cmd('agent.send', { agentId, text: body }, { idempotencyKey: key })
      keys.current.delete(localId)
      if (r.status === 'ok') {
        setAgent(r.result.agent)
        if (r.result.delivery === 'queued') asked.current = null
        patch(localId, { status: r.result.delivery === 'queued' ? 'queued' : 'sent' })
      } else patch(localId, { status: 'sent' })
    } catch (e) {
      if (!isRetryable(PrincipiaError.from(e).code)) keys.current.delete(localId)
      patch(localId, { status: 'failed', error: errorText(e) })
    }
  }
  const images = useImages(setError)
  const ready = (!!text.trim() || images.drafts.length > 0) && !images.sending
  const send = () => {
    if (!ready) return
    const body = images.message(text)
    const localId = newLocalId()
    const at = Date.now()
    setOutbox((o) => [...o, { localId, text: body, at, status: 'sending' }])
    asked.current = { at, items: items.length, what: 'first reply' }
    if (view === 'chat') reportShown(localId, at)
    setText('')
    images.clear()
    follow.current = true
    void deliver(localId, body)
  }

  const later = async (at: Date) => {
    if (!ready) return
    const body = images.message(text)
    const r = await action.run(`later:${agentId}:${at.getTime()}:${body.length}`, 'agent.later', { agentId, at: at.toISOString(), text: body })
    if (r && r.status === 'ok') {
      setText('')
      images.clear()
      laters.reload()
    }
  }
  const cancelLater = async (l: Later) => {
    const r = await action.run(`later-cancel:${l.id}`, 'agent.later.cancel', { laterId: l.id })
    if (r) laters.reload()
  }
  const pin = async (pinned: boolean) => {
    const r = await action.run(`pin:${agentId}:${pinned}`, 'agent.pin', { agentId, pinned })
    if (r && r.status === 'ok') setAgent(r.result)
  }

  const stop = async () => {
    const r = await action.run(`stop:${agentId}`, 'agent.stop', { agentId })
    if (r && r.status === 'ok') setAgent(r.result)
  }
  const resume = async () => {
    const r = await action.run(`resume:${agentId}`, 'agent.resume', { agentId })
    if (r && r.status === 'ok') setAgent(r.result)
  }
  const update = async (p: { name?: string; avatar?: string | null }) => {
    const r = await action.run(`update:${agentId}:${p.name ?? ''}:${p.avatar === undefined ? '-' : (p.avatar?.length ?? 'none')}`, 'agent.update', { agentId, ...p })
    if (r && r.status === 'ok') setAgent(r.result)
    return !!r
  }
  const pickPicture = async (file: File | undefined) => {
    if (!file) return
    try {
      await update({ avatar: await fileToAvatar(file) })
    } catch (e) {
      setError(`Picture not changed: ${e instanceof Error ? e.message : String(e)}`)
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

  // the window in front drives the terminal: typing works at once and the text fits this window
  const connected = useConnection() === 'open'
  const showsTerminal = view === 'terminal' && !!agent?.procId
  useEffect(() => {
    if (!showsTerminal || !connected) return
    const grab = () => {
      const connId = client.stream.connId()
      if (!connId || !document.hasFocus()) return
      client.cmd('terminal.take', { agentId, connId }, { idempotencyKey: newIdempotencyKey() }).then(
        (r) => r.status === 'ok' && setWriter(r.result.writer),
        // Take over is still there
        () => undefined,
      )
    }
    grab()
    globalThis.addEventListener('focus', grab)
    return () => globalThis.removeEventListener('focus', grab)
  }, [client, agentId, showsTerminal, connected])

  // close the menu on Escape or a click elsewhere
  useEffect(() => {
    if (!menu) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false)
    const click = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.('.menu-wrap')) setMenu(false)
    }
    document.addEventListener('keydown', key)
    document.addEventListener('mousedown', click)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('mousedown', click)
    }
  }, [menu])

  const myConn = client.stream.connId()
  const isWriter = writer !== null && myConn !== null && writer === writerId.conn(myConn)
  const ended = agent ? TERMINAL_AGENT_STATES.includes(agent.state) : false
  const working = agent?.state === 'busy' || agent?.state === 'compacting'
  const asks = agent?.state === 'needs_input' && !isIdleNotice(agent.stateDetail)
  const asksInTerminal = asks && approvals.length === 0 && !!agent?.procId

  const bubble = (o: Outgoing) => (
    <div key={o.localId} data-out={o.localId} className="bubble-row outgoing">
      <div className={`bubble${o.status === 'failed' ? ' bubble-failed' : ''}${o.status === 'sending' ? ' bubble-sending' : ''}`}><MessageBody text={o.text} /></div>
      {o.status === 'failed' ? (
        <span className="bubble-status fail">
          Not sent{o.error ? ` (${o.error.slice(0, 80)})` : ''} ·{' '}
          <button type="button" className="link" onClick={() => void deliver(o.localId, o.text)}>
            Retry
          </button>{' '}
          ·{' '}
          <button type="button" className="link" onClick={() => setOutbox((l) => l.filter((x) => x.localId !== o.localId))}>
            Remove
          </button>
        </span>
      ) : (
        <span className="bubble-status">{o.status === 'sending' ? 'Sending…' : o.status === 'queued' ? 'Queued · goes in when its turn ends' : 'Sent'}</span>
      )}
    </div>
  )

  return (
    <div className="chat">
      <header className="chat-head">
        <a className="icon-btn chat-back" href="#/" aria-label="Back to chats" title="Back to chats">
          <BackIcon size={20} width={2} />
        </a>
        {agent ? <Avatar name={agent.name} image={agent.avatar} status={chatStatus(agent)} size={38} /> : null}
        <div className="chat-title">
          {renaming !== null ? (
            <form
              className="rename"
              onSubmit={(e) => {
                e.preventDefault()
                const n = renaming.trim()
                if (!n || n === agent?.name) return setRenaming(null)
                void update({ name: n.slice(0, 80) }).then((ok) => ok && setRenaming(null))
              }}
            >
              <input className="input input-small" aria-label="Chat name" value={renaming} maxLength={80} autoFocus onChange={(e) => setRenaming(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setRenaming(null)} />
              <Button small kind="primary" type="submit">
                Save
              </Button>
              <Button small onClick={() => setRenaming(null)}>
                Cancel
              </Button>
            </form>
          ) : (
            <>
              <div className="chat-line">
                {wide && project.data ? <span className="crumb">{project.data.name} /</span> : null}
                <h1 className="chat-name">
                  {agent ? (
                    <button type="button" className="chat-rename" title="Rename" onClick={() => setRenaming(agent.name)}>
                      {agent.name}
                    </button>
                  ) : (
                    'Agent'
                  )}
                </h1>
              </div>
              <p className="muted small clip">
                {agent ? <StateText agent={agent} status={chatStatus(agent)} /> : null}
                {project.data && !wide ? ` · ${project.data.name}` : ''}
                {agent ? ` · ${agent.cli}${agent.model ? ` · ${agent.model}` : ''}` : ''}
                {agent && agent.costUsdToday > 0 ? ` · $${agent.costUsdToday.toFixed(2)} today` : ''}
              </p>
            </>
          )}
        </div>
        {agent && !ended ? (
          <Button small disabled={action.busy(`stop:${agentId}`)} onClick={() => void stop()}>
            Stop
          </Button>
        ) : null}
        {agent && ended ? (
          <Button small disabled={action.busy(`resume:${agentId}`)} onClick={() => void resume()}>
            Resume
          </Button>
        ) : null}
        <IconButton label={view === 'chat' ? 'Show terminal' : 'Show chat'} aria-pressed={view === 'terminal'} onClick={() => setView(view === 'chat' ? 'terminal' : 'chat')}>
          {view === 'chat' ? <TerminalIcon size={18} /> : <ChatIcon size={18} />}
        </IconButton>
        {agent ? (
          <div className="menu-wrap">
            <IconButton label="Chat options" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              <MoreIcon size={18} />
            </IconButton>
            {menu ? (
              <div className="menu" role="menu" aria-label="Chat options">
                <button type="button" role="menuitem" onClick={() => (setMenu(false), void pin(!agent.pinnedAt))}>
                  {agent.pinnedAt ? 'Unpin' : 'Pin'}
                </button>
                <button type="button" role="menuitem" onClick={() => (setMenu(false), setRepeat(true))}>
                  Repeat…
                </button>
                <button type="button" role="menuitem" onClick={() => (setMenu(false), setRenaming(agent.name))}>
                  Rename
                </button>
                <button type="button" role="menuitem" onClick={() => (setMenu(false), fileInput.current?.click())}>
                  {agent.avatar ? 'Change picture' : 'Add picture'}
                </button>
                {agent.avatar ? (
                  <button type="button" role="menuitem" onClick={() => (setMenu(false), void update({ avatar: null }))}>
                    Remove picture
                  </button>
                ) : null}
                {agent.origin.kind === 'routine' ? <p className="menu-note">The picture carries over to this routine’s next runs.</p> : null}
              </div>
            ) : null}
            <input
              ref={fileInput}
              type="file"
              accept="image/*"
              className="visually-hidden"
              aria-label="Picture for this chat"
              tabIndex={-1}
              onChange={(e) => {
                void pickPicture(e.target.files?.[0])
                e.target.value = ''
              }}
            />
          </div>
        ) : null}
      </header>
      <ErrorLine text={error ?? action.error} onClose={() => (setError(null), action.clearError())} />
      {view === 'chat' ? (
        <div
          ref={body}
          className="chat-body"
          aria-live="polite"
          aria-relevant="additions"
          onScroll={(e) => {
            const b = e.currentTarget
            follow.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
          }}
        >
          <Thread items={items} live={live} />
          {agent && items.length === 0 && unsent.length === 0 ? <p className="empty">No messages yet.</p> : null}
          {unsent.map(bubble)}
          {(laters.data?.items ?? []).map((l) => (
            <LaterBubble key={l.id} l={l} busy={action.busy(`later-cancel:${l.id}`)} onCancel={() => void cancelLater(l)} />
          ))}
          {agent?.report ? (
            <section className="card report" aria-label="Report">
              <span className="kicker-text kicker-inline">Report</span>
              <Markdown text={agent.report} />
            </section>
          ) : null}
          {approvals.map((a) => (
            <ApprovalCard key={a.id} approval={a} onDone={pending.reload} />
          ))}
          {agent && (working || asks) && agent.stateDetail ? (
            <div className="live-step">
              <StatusIcon status={chatStatus(agent)} />
              <span className={agent.state === 'needs_input' ? '' : 'soft'}>{agent.stateDetail}</span>
            </div>
          ) : null}
          {working && !agent?.stateDetail && !live.some((l) => !l.final) ? (
            <div className="live-step">
              <StatusIcon status="working" />
              <span className="muted">{agent!.state === 'compacting' ? 'Tidying up its memory…' : 'Working…'}</span>
            </div>
          ) : null}
          {agent && whyStopped(agent) ? (
            <div className="live-step">
              <StatusIcon status={chatStatus(agent)} />
              <span>{whyStopped(agent)}</span>
            </div>
          ) : null}
          {asksInTerminal ? (
            <div className="live-step">
              <span className="muted">It asks something in its terminal.</span>
              <Button small onClick={() => setView('terminal')}>
                Open terminal
              </Button>
            </div>
          ) : null}
          <div ref={end} />
        </div>
      ) : (
        <div className="term-wrap">
          <div className="term-bar">
            <span className="muted small">{!agent?.procId ? 'Not running. A message starts it again.' : isWriter ? 'Click the terminal to type in it' : writer ? 'Open on another device; you are watching' : 'Watching'}</span>
            {!isWriter && agent?.procId ? (
              <Button small onClick={() => void take()}>
                Take over
              </Button>
            ) : null}
          </div>
          <Suspense fallback={<p className="empty">Loading terminal…</p>}>
            <TerminalView agentId={agentId} isWriter={isWriter} />
          </Suspense>
          {approvals.length || unsent.some((o) => o.status !== 'sent') ? (
            <div className="term-notes">
              {approvals.map((a) => (
                <ApprovalCard key={a.id} approval={a} onDone={pending.reload} />
              ))}
              {unsent.filter((o) => o.status !== 'sent').map(bubble)}
            </div>
          ) : null}
        </div>
      )}
      <SubagentStrip agentId={agentId} announced={agent?.subagentsRunning ?? 0} />
      <form
        className="composer"
        {...imageHandlers(images)}
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        {voice.state !== 'idle' ? <VoiceBar voice={voice} /> : (
        <>
        <ImageTray images={images} />
        <textarea
          aria-label="Message"
          placeholder={ended ? 'Message (resumes it)' : working ? 'Message (sent when its turn ends)' : `Message ${agent?.name ?? ''}`}
          value={text}
          rows={1}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send()
            }
          }}
        />
        <span className="composer-meta composer-info" aria-hidden="true">
          {agent ? `${agent.cli}${agent.model ? `/${shortModel(agent.model)}` : ''}${agent.permissionMode ? ` · ${agent.permissionMode}` : ''}` : ''}
        </span>
        <AttachButton images={images} />
        <MicButton voice={voice} />
        {text.trim() || images.drafts.length ? <LaterMenu disabled={!ready} busy={false} onPick={(at) => void later(at)} /> : null}
        {text.trim() || images.drafts.length || !working ? (
          <IconButton label="Send" filled size={40} type="submit" disabled={!ready}>
            <SendIcon size={18} width={2.4} />
          </IconButton>
        ) : (
          <IconButton label="Stop the agent" filled size={40} onClick={() => void stop()}>
            <span className="stop-square" aria-hidden="true" />
          </IconButton>
        )}
        </>
        )}
      </form>
      {repeat && agent ? (
        <RepeatDialog
          agent={agent}
          items={items}
          projectName={project.data?.name ?? null}
          onClose={() => setRepeat(false)}
          onCreated={() => {
            setRepeat(false)
            globalThis.location.hash = '#/schedule'
          }}
        />
      ) : null}
    </div>
  )
}
