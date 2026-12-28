/**
 * Wide screens: every chat in the sidebar, one compact row each. The ones that need you first, then pinned, working
 * and recent; finished ones are folded away. Each chat shows once.
 */
import { isIdleNotice } from '@principia/link/live'
import { TERMINAL_AGENT_STATES, type Agent, type InboxItem } from '@principia/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAction } from '../lib/hooks.tsx'
import { useChatData } from './chatData.ts'
import { CheckIcon, ChevronIcon, ErrorLine, PencilIcon, SearchIcon, STATE_COLOR, STATE_LABEL, StateTile, XIcon, ago } from './kit.tsx'
import { splitPinned } from './pins.ts'

const FINISHED_MAX = 60

/** "claude-opus-5-6" → "opus-5-6": the maker is said by the CLI's name already */
export const shortModel = (m: string): string => m.replace(/^claude-/, '')

export function ChatSidebar({ agentId, onNavigate }: { agentId: string | null; onNavigate: () => void }) {
  const d = useChatData()
  const action = useAction()
  const [query, setQuery] = useState('')
  const [finished, setFinished] = useState(false)
  const search = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return
      // in the terminal, ctrl-k belongs to the shell
      if (e.ctrlKey && (e.target as Element | null)?.closest?.('.term-wrap')) return
      e.preventDefault()
      search.current?.focus()
      search.current?.select()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])

  const { asks, others } = useMemo(() => {
    const asks = new Map<string, { items: InboxItem[]; approval: string | null }>()
    /** asks that belong to no chat (a coworker's request) */
    let others = 0
    const of = (id: string) => asks.get(id) ?? (asks.set(id, { items: [], approval: null }), asks.get(id)!)
    const pending = new Set<string>()
    for (const a of d.approvals.data?.items ?? []) {
      pending.add(a.id)
      if (a.agentId && d.agents.has(a.agentId)) of(a.agentId).approval ??= a.title
      else others++
    }
    for (const i of d.inbox.data?.items ?? []) {
      if (i.approvalId && pending.has(i.approvalId)) continue
      if (i.agentId && d.agents.has(i.agentId)) of(i.agentId).items.push(i)
      else others++
    }
    return { asks, others }
  }, [d.approvals.data, d.inbox.data, d.agents])

  const q = query.trim().toLowerCase()
  const all = [...d.agents.values()].filter((a) => !q || `${a.name} ${d.names.get(a.projectId) ?? ''}`.toLowerCase().includes(q)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const isWorking = (a: Agent) => a.state === 'busy' || a.state === 'compacting'
  const needs = all.filter((a) => asks.has(a.id) && !isWorking(a))
  const { pinned, rest } = splitPinned(all.filter((a) => !needs.includes(a)))
  // a worker shows under its own name only when it needs you, is pinned, or is searched for
  const top = rest.filter((a) => q || !a.parentId)
  const working = top.filter(isWorking)
  // marked done here or on the phone: with the finished ones until something new happens in it
  const finishedNow = (a: Agent) => TERMINAL_AGENT_STATES.includes(a.state) || !!a.clearedAt
  const recent = top.filter((a) => !isWorking(a) && !finishedNow(a))
  const done = top.filter((a) => !isWorking(a) && finishedNow(a))

  const clear = async (a: Agent) => {
    await action.run(`clear:${a.id}`, 'agent.clear', { agentId: a.id })
    d.inbox.reload()
    d.list.reload()
  }

  const row = (a: Agent) => {
    const ask = isWorking(a) ? undefined : asks.get(a.id)
    const first = ask?.items[0]
    const failed = first?.kind === 'failed'
    const why = !ask ? null : ask.approval ? 'Approval' : failed ? 'Failed' : first && first.kind === 'needs_input' && !isIdleNotice(first.body) ? 'Question' : 'Your turn'
    return (
      <li key={a.id} className={`tl${a.id === agentId ? ' on' : ''}${ask ? ' tl-ask' : ''}`}>
        <a className="tl-link" href={`#/agents/${a.id}`} aria-current={a.id === agentId ? 'page' : undefined} onClick={onNavigate}>
          <span className="tl-top">
            <StateTile state={a.state} size={7} />
            <span className="clip">{d.names.get(a.projectId) ?? '…'}</span>
            <span className="grow" />
            <span className="tl-time">{ago(a.lastEventAt ?? a.updatedAt)}</span>
          </span>
          <span className="tl-name clip">{a.name}</span>
          <span className="tl-meta">
            <span className={why ? 'tl-why' : undefined} style={why ? (failed ? { color: STATE_COLOR.failed } : undefined) : { color: STATE_COLOR[a.state] }}>
              {why ?? STATE_LABEL[a.state]}
            </span>
            <span className="clip">
              {a.cli}
              {a.model ? `/${shortModel(a.model)}` : ''}
              {a.costUsdToday > 0 ? ` $${a.costUsdToday.toFixed(2)}` : ''}
            </span>
          </span>
        </a>
        {!isWorking(a) && !ask?.approval && (ask || (!a.pinnedAt && !finishedNow(a))) ? (
          <button type="button" className="tl-clear" aria-label={`Done: ${a.name}`} title="Done: moves to Finished until something new happens" disabled={action.busy(`clear:${a.id}`)} onClick={() => void clear(a)}>
            <CheckIcon size={14} width={2.2} />
          </button>
        ) : null}
      </li>
    )
  }
  const group = (label: string, items: Agent[], extra?: ReactNode) =>
    items.length || extra ? (
      <section aria-label={label}>
        <h2 className="tl-head">
          {label} <span className="tl-count">{items.length || ''}</span>
          {extra}
        </h2>
        <ul className="tl-list">{items.map(row)}</ul>
      </section>
    ) : null

  return (
    <div className="chats-side">
      <div className="side-tools">
        <label className="side-search">
          <SearchIcon size={16} />
          <input ref={search} type="search" aria-label="Search chats" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQuery(''), e.currentTarget.blur())} />
          {query ? (
            <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <XIcon size={14} />
            </button>
          ) : (
            <kbd aria-hidden="true">⌘K</kbd>
          )}
        </label>
        <a className="side-new" href="#/" aria-label="New chat" title="New chat" onClick={onNavigate}>
          <PencilIcon size={18} />
        </a>
      </div>
      <nav className="tl-scroll" aria-label="Chats">
        <ErrorLine text={d.list.error ?? d.inbox.error ?? d.approvals.error ?? action.error} onClose={action.error ? action.clearError : undefined} />
        {d.queue.data?.paused ? (
          <a className="tl-note" href="#/inbox" onClick={onNavigate}>
            Queue paused: nothing new starts
          </a>
        ) : null}
        {others > 0 ? (
          <a className="tl-note" href="#/inbox" onClick={onNavigate}>
            {others} more {others === 1 ? 'request needs' : 'requests need'} you
          </a>
        ) : null}
        {group(
          'Needs you',
          needs,
          needs.length ? (
            <a className="tl-all" href="#/inbox" onClick={onNavigate}>
              View all
            </a>
          ) : undefined,
        )}
        {group('Pinned', pinned)}
        {group('Working', working)}
        {group('Recent', recent)}
        {q ? group('Finished', done.slice(0, FINISHED_MAX)) : null}
        {q && !all.length ? <p className="tl-empty">Nothing matches.</p> : null}
        {d.list.data && !d.agents.size ? <p className="tl-empty">No chats yet.</p> : null}
        {!q && finished ? <ul className="tl-list tl-done">{done.slice(0, FINISHED_MAX).map(row)}</ul> : null}
      </nav>
      {!q && done.length ? (
        <button type="button" className={`tl-fold${finished ? ' open' : ''}`} aria-expanded={finished} onClick={() => setFinished((f) => !f)}>
          <span>Finished</span>
          <span className="grow" />
          <span className="tl-count">{done.length}</span>
          <ChevronIcon size={14} />
        </button>
      ) : null}
    </div>
  )
}
