/**
 * Wide screens: every chat in the sidebar, one compact row each. The ones that need you first, then pinned, working
 * and done; the ones you put away and the ended ones are folded. Each chat shows once.
 */
import { chatStatus, isFinishedNews, STATUS_COLOR, STATUS_LABEL } from '@principia/link/status'
import { TERMINAL_AGENT_STATES, type Agent, type InboxItem } from '@principia/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useAction } from '../lib/hooks.tsx'
import { useChatData } from './chatData.ts'
import { CheckIcon, ChevronIcon, ErrorLine, PencilIcon, SearchIcon, StatusIcon, XIcon, ago } from './kit.tsx'
import { splitPinned } from './pins.ts'
import { RowMenu } from './RowMenu.tsx'
import { subagentCount } from './subagents.ts'

const FINISHED_MAX = 60

/** "claude-opus-5-6" → "opus-5-6": the maker is said by the CLI's name already */
export const shortModel = (m: string): string => m.replace(/^claude-/, '')

export function ChatSidebar({ agentId, onNavigate }: { agentId: string | null; onNavigate: () => void }) {
  const d = useChatData()
  const action = useAction()
  const [query, setQuery] = useState('')
  const [finished, setFinished] = useState(false)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  /** the chat that was right-clicked, and where */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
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
  const inTurn = (a: Agent) => a.state === 'busy' || a.state === 'compacting'
  /** in its turn, or its subagents still are */
  const isWorking = (a: Agent) => chatStatus(a) === 'working'
  /** something to answer or look at; a finished turn is not, and an old failure of a chat that went on is not either */
  const needsYou = (a: Agent) => {
    if (inTurn(a)) return false
    const ask = asks.get(a.id)
    const status = chatStatus(a)
    return !!ask?.approval || !!ask?.items.some((i) => !isFinishedNews(i) && (i.kind !== 'failed' || status === 'failed')) || (status === 'reply' && !a.clearedAt)
  }
  const needs = all.filter(needsYou)
  const { pinned, rest } = splitPinned(all.filter((a) => !needs.includes(a)))
  // a worker shows under its own name only when it needs you, is pinned, or is searched for
  const top = rest.filter((a) => q || !a.parentId)
  const working = top.filter(isWorking)
  // marked done here or on the phone: with the older ones until something new happens in it
  const finishedNow = (a: Agent) => TERMINAL_AGENT_STATES.includes(a.state) || !!a.clearedAt
  const ready = top.filter((a) => !isWorking(a) && !finishedNow(a))
  const done = top.filter((a) => !isWorking(a) && finishedNow(a))

  const clear = async (a: Agent, cleared = true) => {
    await action.run(`clear:${a.id}`, 'agent.clear', { agentId: a.id, cleared })
    d.inbox.reload()
    d.list.reload()
  }
  const pin = async (a: Agent) => {
    if (await action.run(`pin:${a.id}`, 'agent.pin', { agentId: a.id, pinned: !a.pinnedAt })) d.list.reload()
  }
  const askOf = (a: Agent) => (isWorking(a) && !needsYou(a) ? undefined : asks.get(a.id))
  const canClear = (a: Agent) => {
    const ask = askOf(a)
    return (!isWorking(a) || !!ask) && !ask?.approval && (!!ask || (!a.pinnedAt && !finishedNow(a)))
  }

  /** the field closes once: taking it away blurs it, which would save after Escape or twice after Enter */
  const editing = useRef(false)
  const edit = (a: Agent) => {
    editing.current = true
    setRenaming({ id: a.id, name: a.name })
  }
  const stopEditing = () => {
    editing.current = false
    setRenaming(null)
  }
  const rename = async (a: Agent) => {
    if (!editing.current || renaming?.id !== a.id) return
    const name = renaming.name.trim()
    stopEditing()
    if (!name || name === a.name) return
    if (await action.run(`rename:${a.id}:${name}`, 'agent.update', { agentId: a.id, name })) d.list.reload()
  }

  const openMenu = (e: MouseEvent<HTMLElement>, a: Agent) => {
    e.preventDefault()
    // the keyboard's menu key has no pointer: open under the row
    const r = e.currentTarget.getBoundingClientRect()
    setMenu({ id: a.id, x: e.clientX || r.left + 38, y: e.clientY || r.bottom })
  }
  const closeMenu = useCallback(() => setMenu(null), [])
  const menuChat = menu ? d.agents.get(menu.id) : undefined

  const row = (a: Agent) => {
    const ask = askOf(a)
    const status = ask?.approval ? 'reply' : chatStatus(a)
    const open = renaming?.id === a.id
    return (
      <li key={a.id} className={`tl${a.id === agentId ? ' on' : ''}${ask ? ' tl-ask' : ''}${open ? ' tl-editing' : ''}${menu?.id === a.id ? ' tl-menu' : ''}`}>
        {open ? (
          <input
            className="tl-rename"
            aria-label={`New name for ${a.name}`}
            value={renaming.name}
            maxLength={80}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setRenaming({ id: a.id, name: e.target.value })}
            onBlur={() => void rename(a)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') void rename(a)
              else if (e.key === 'Escape') stopEditing()
            }}
          />
        ) : null}
        <a className="tl-link" href={`#/agents/${a.id}`} aria-current={a.id === agentId ? 'page' : undefined} onClick={onNavigate} onContextMenu={(e) => openMenu(e, a)}>
          <span className="tl-status">
            <StatusIcon status={status} size={17} />
          </span>
          <span className="tl-top">
            <span className="clip">{d.names.get(a.projectId) ?? '…'}</span>
            <span className="grow" />
            <span className="tl-time">{ago(a.lastEventAt ?? a.updatedAt)}</span>
          </span>
          <span className="tl-name clip" title={a.name} onDoubleClick={() => edit(a)}>
            {a.name}
          </span>
          <span className="tl-meta">
            <span style={{ color: STATUS_COLOR[status] }}>{ask?.approval ? 'Needs your OK' : STATUS_LABEL[status]}</span>
            {a.subagentsRunning > 0 ? <span className="tl-subs">{subagentCount(a.subagentsRunning)}</span> : null}
            <span className="clip">
              {a.cli}
              {a.model ? `/${shortModel(a.model)}` : ''}
              {a.costUsdToday > 0 ? ` $${a.costUsdToday.toFixed(2)}` : ''}
            </span>
          </span>
        </a>
        {canClear(a) ? (
          <button type="button" className="tl-clear" aria-label={`Done: ${a.name}`} title="Done: moves to Older until something new happens" disabled={action.busy(`clear:${a.id}`)} onClick={() => void clear(a)}>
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
        {group('Done', ready)}
        {q ? group('Older', done.slice(0, FINISHED_MAX)) : null}
        {q && !all.length ? <p className="tl-empty">Nothing matches.</p> : null}
        {d.list.data && !d.agents.size ? <p className="tl-empty">No chats yet.</p> : null}
        {!q && finished ? <ul className="tl-list tl-done">{done.slice(0, FINISHED_MAX).map(row)}</ul> : null}
      </nav>
      {!q && done.length ? (
        <button type="button" className={`tl-fold${finished ? ' open' : ''}`} aria-expanded={finished} onClick={() => setFinished((f) => !f)}>
          <span>Older</span>
          <span className="grow" />
          <span className="tl-count">{done.length}</span>
          <ChevronIcon size={14} />
        </button>
      ) : null}
      {menu && menuChat ? (
        <RowMenu
          key={`${menu.id}:${menu.x}:${menu.y}`}
          label={`Options for ${menuChat.name}`}
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          items={[
            { label: 'Rename', run: () => edit(menuChat) },
            { label: menuChat.pinnedAt ? 'Unpin' : 'Pin', run: () => void pin(menuChat) },
            ...(menuChat.clearedAt ? [{ label: 'Back to the list', run: () => void clear(menuChat, false) }] : canClear(menuChat) ? [{ label: 'Done', run: () => void clear(menuChat) }] : []),
          ]}
        />
      ) : null}
    </div>
  )
}
