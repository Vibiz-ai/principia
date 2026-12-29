/**
 * The subagents Claude Code or Codex started inside a chat: how many run, their tokens and time, in one line above the
 * message box that opens the list. It keeps its own state, so its clock never draws the messages again.
 */
import type { ChatStatus } from '@principia/link/status'
import { duration, ranFor, shortTokens } from '@principia/link/subagents'
import { PrincipiaError, type ResultOf, type Subagent } from '@principia/protocol'
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useClient, useEvents, useReconnect } from '../lib/hooks.tsx'
import { ChevronIcon, DownIcon, StatusIcon } from './kit.tsx'
import { shortModel } from './ChatSidebar.tsx'
import { subagentCount } from './subagents.ts'

const POLL_MS = 3_000
const LIMIT = 100

const ICON: Record<Subagent['status'], ChatStatus> = { running: 'working', done: 'done', stopped: 'stopped' }

const pageVisible = () => globalThis.document?.visibilityState !== 'hidden'
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(pageVisible)
  useEffect(() => {
    const on = () => setVisible(pageVisible())
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  return visible
}

/** The answer of agent.subagents, kept fresh; null while there is none (also on a server that does not know it). */
function useSubagents(agentId: string, announced: number, visible: boolean): ResultOf<'agent.subagents'> | null {
  const client = useClient()
  const [data, setData] = useState<ResultOf<'agent.subagents'> | null>(null)
  const [unknown, setUnknown] = useState(false)
  const alive = useRef(true)
  const loading = useRef(false)
  const again = useRef(false)
  const load = useCallback(async () => {
    // news that comes during a load is loaded right after it
    if (loading.current) {
      again.current = true
      return
    }
    loading.current = true
    do {
      again.current = false
      try {
        const r = await client.cmd('agent.subagents', { agentId, limit: LIMIT })
        if (!alive.current) return
        if (r.status === 'ok') setData(r.result)
        setUnknown(false)
      } catch (e) {
        if (!alive.current) return
        const { code } = PrincipiaError.from(e)
        // an older server: ask again only after a reconnect. Anything else: keep what is shown, the next load may work
        if (code === 'unknown_command' || code === 'not_found') {
          setData(null)
          setUnknown(true)
          again.current = false
        }
      }
    } while (again.current)
    loading.current = false
  }, [client, agentId])

  useEffect(() => {
    alive.current = true
    loading.current = false
    void load()
    return () => {
      alive.current = false
    }
  }, [load])
  useEvents((e) => {
    if (!e) void load()
    else if (!unknown && e.body.type === 'agent.updated' && e.body.agent.id === agentId) void load()
  })
  useReconnect(() => void load())

  const poll = visible && !unknown && (announced > 0 || (data?.running ?? 0) > 0)
  const wasVisible = useRef(visible)
  useEffect(() => {
    // back to the page: what it shows is old
    if (poll && !wasVisible.current) void load()
    wasVisible.current = visible
    if (!poll) return
    const t = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(t)
  }, [poll, visible, load])
  return data
}

function Item({ s, now }: { s: Subagent; now: number }) {
  // what matters first: a narrow window cuts the end
  const facts = [`${shortTokens(s.tokens)} tokens`, `${s.toolUses} tool use${s.toolUses === 1 ? '' : 's'}`, s.model && shortModel(s.model), s.kind]
  return (
    <li className="sub">
      <StatusIcon status={ICON[s.status]} />
      <span className="sub-text">
        <span className="sub-line">
          <span className="sub-name clip" title={s.name}>
            {s.name}
          </span>
          <span className="visually-hidden">, {s.status}, </span>
          <span className="sub-time">{duration(ranFor(s, now))}</span>
        </span>
        <span className="sub-facts clip">{facts.filter(Boolean).join(' · ')}</span>
        {s.status === 'running' && s.now ? <span className="sub-now clip">{s.now}</span> : null}
      </span>
    </li>
  )
}

export const SubagentStrip = memo(function SubagentStrip({ agentId, announced }: { agentId: string; announced: number }) {
  const visible = usePageVisible()
  const data = useSubagents(agentId, announced, visible)
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const listId = useId()
  const ticking = visible && (data?.running ?? 0) > 0
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking])
  if (!data || (data.total === 0 && data.running === 0)) return null

  const active = data.items.filter((s) => s.status === 'running')
  const items = [...active, ...data.items.filter((s) => s.status !== 'running')]
  const stopped = data.items.filter((s) => s.status === 'stopped').length
  const working = data.running > 0
  const finished = data.total - stopped
  const what = working
    ? `${subagentCount(data.running)} running`
    : finished > 0
      ? `${subagentCount(finished)} done${stopped ? `, ${stopped} stopped` : ''}`
      : `${subagentCount(stopped)} stopped`
  const tokens = `${shortTokens(working ? active.reduce((n, s) => n + s.tokens, 0) : data.tokens)} tokens`
  const longest = Math.max(0, ...active.map((s) => ranFor(s, now)))
  return (
    <section className={`subs${working ? '' : ' subs-quiet'}`} aria-label="Subagents">
      {/* the clock is left out of the label: a name that changes every second is read out again and again */}
      <button type="button" className="subs-head" aria-expanded={open} aria-controls={open ? listId : undefined} aria-label={`${what}, ${tokens}`} onClick={() => setOpen((o) => !o)}>
        <StatusIcon status={working ? 'working' : finished > 0 ? 'done' : 'stopped'} />
        <span className="clip">
          {what} · {tokens}
          {active.length ? ` · ${duration(longest)}` : ''}
        </span>
        {open ? <DownIcon size={12} width={2.2} /> : <ChevronIcon size={12} width={2.2} />}
      </button>
      {open ? (
        <div className="subs-list" id={listId} tabIndex={0} role="group" aria-label="Subagent list">
          <ul>
            {items.map((s) => (
              <Item key={s.id} s={s} now={now} />
            ))}
          </ul>
          {data.total > items.length ? <p className="subs-more">The latest {items.length} of {data.total}</p> : null}
        </div>
      ) : null}
    </section>
  )
})
