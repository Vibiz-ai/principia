/**
 * Home (the phone's index.tsx): every agent is a chat. "Needs you" on top with one action per item (Approve,
 * Answer or Clear), then the pinned chats, then the agents by status: Working, then Earlier. A row's preview is what the agent does now.
 * Opening an ask shows it in full (approvals as cards with a note and Deny). Seen asks are marked read.
 */
import { isIdleNotice, stateNote } from '@principia/link/live'
import { TERMINAL_AGENT_STATES, type Agent, type Approval, type InboxItem, type InboxKind } from '@principia/protocol'
import { useEffect, useMemo, useRef, useState } from 'react'
import { newIdempotencyKey } from '../lib/client.ts'
import { useAction, useClient, useConnection, useEvents, useQuery } from '../lib/hooks.tsx'
import { ApprovalCard, needsPhone } from './Approval.tsx'
import { Avatar, Button, Empty, ErrorLine, Kicker, PlusIcon, SearchIcon, STATE_COLOR, STATE_LABEL, XIcon, ago } from './kit.tsx'
import { splitPinned } from './pins.ts'
import { loadServerInfo } from './serverInfo.ts'

/** Inbox kinds that ask for a decision or an answer: a white chip. */
const ASKS: InboxKind[] = ['approval', 'needs_input', 'peer_request']

type Need =
  | { kind: 'approval'; key: string; approval: Approval; agent: Agent | undefined; at: string }
  | { kind: 'item'; key: string; item: InboxItem; agent: Agent | undefined; at: string }

export function Chats() {
  const client = useClient()
  const conn = useConnection()
  const action = useAction()
  const inbox = useQuery('inbox.list', { unresolvedOnly: true, limit: 200 })
  const approvals = useQuery('approval.list', { status: ['pending'], limit: 200 })
  const list = useQuery('agent.list', { limit: 200 })
  // pinned chats stay on top however old they are
  const pinnedList = useQuery('agent.list', { pinned: true, limit: 200 })
  const projects = useQuery('project.list', {})
  const queue = useQuery('queue.status', {})
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map())
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const serverName = loadServerInfo().serverName ?? 'Principia'

  useEffect(() => {
    if (list.data) setAgents(new Map([...(pinnedList.data?.items ?? []), ...list.data.items].map((a) => [a.id, a])))
  }, [list.data, pinnedList.data])

  useEvents((e) => {
    if (!e) {
      inbox.reload()
      approvals.reload()
      list.reload()
      pinnedList.reload()
      projects.reload()
      queue.reload()
      return
    }
    const b = e.body
    if (b.type.startsWith('approval.')) {
      approvals.reload()
      inbox.reload()
    }
    if (b.type.startsWith('inbox.')) inbox.reload()
    if (b.type === 'queue.updated') queue.reload()
    if (b.type === 'agent.created' || b.type === 'agent.updated') setAgents((m) => new Map(m).set(b.agent.id, b.agent))
  })

  // seen on screen = read (the count in the sidebar is what is still unresolved)
  const marked = useRef(new Set<string>())
  useEffect(() => {
    const unread = (inbox.data?.items ?? []).filter((i) => !i.readAt && !marked.current.has(i.id)).map((i) => i.id)
    if (unread.length === 0) return
    for (const id of unread) marked.current.add(id)
    client.cmd('inbox.read', { itemIds: unread }, { idempotencyKey: newIdempotencyKey() }).catch(() => undefined)
  }, [inbox.data, client])

  const names = useMemo(() => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])), [projects.data])
  const match = (t: string) => !query.trim() || t.toLowerCase().includes(query.trim().toLowerCase())

  const needs = useMemo(() => {
    const pending = approvals.data?.items ?? []
    const pendingIds = new Set(pending.map((a) => a.id))
    const out: Need[] = []
    for (const a of pending) {
      const agent = a.agentId ? agents.get(a.agentId) : undefined
      if (match(`${a.title} ${a.detail ?? ''} ${agent?.name ?? ''}`)) out.push({ kind: 'approval', key: a.id, approval: a, agent, at: a.requestedAt })
    }
    for (const i of inbox.data?.items ?? []) {
      // an approval's own item shows as the approval
      if (i.approvalId && pendingIds.has(i.approvalId)) continue
      const agent = i.agentId ? agents.get(i.agentId) : undefined
      if (match(`${i.title} ${i.body} ${agent?.name ?? ''}`)) out.push({ kind: 'item', key: i.id, item: i, agent, at: i.createdAt })
    }
    const strong = (n: Need) => n.kind === 'approval' || ASKS.includes(n.item.kind)
    return out.sort((a, b) => Number(strong(b)) - Number(strong(a)) || b.at.localeCompare(a.at))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvals.data, inbox.data, agents, query])

  const all = [...agents.values()]
  const workers = new Map<string, number>()
  for (const a of all) if (a.parentId && !TERMINAL_AGENT_STATES.includes(a.state)) workers.set(a.parentId, (workers.get(a.parentId) ?? 0) + 1)
  const matching = all.filter((a) => match(`${a.name} ${names.get(a.projectId) ?? ''} ${a.stateDetail ?? ''}`))
  // a pinned chat shows in Pinned only; the rest by status below
  const { pinned } = splitPinned(matching)
  // a chat that needs you shows once, up there (again below only while it works)
  const asking = new Set(needs.map((n) => n.agent?.id))
  const top = matching.filter((a) => !a.parentId && !a.pinnedAt && (!asking.has(a.id) || a.state === 'busy' || a.state === 'compacting'))
  const live = top.filter((a) => !TERMINAL_AGENT_STATES.includes(a.state) && a.state !== 'idle').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const rest = top
    .filter((a) => TERMINAL_AGENT_STATES.includes(a.state) || a.state === 'idle')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 30)
  const working = all.filter((a) => a.state === 'busy' || a.state === 'compacting').length
  const spent = all.reduce((n, a) => n + a.costUsdToday, 0)

  const resolve = async (item: InboxItem) => {
    const r = await action.run(`resolve:${item.id}`, 'inbox.resolve', { itemId: item.id })
    if (r) inbox.reload()
  }
  const approve = async (a: Approval) => {
    const r = await action.run(`decide:${a.id}:approve`, 'approval.decide', { approvalId: a.id, decision: 'approve' })
    if (r) {
      approvals.reload()
      inbox.reload()
    }
  }

  const renderNeed = (n: Need) => {
    const agent = n.agent
    const title = n.kind === 'approval' ? n.approval.title : n.item.title
    const name = agent?.name ?? title
    const what = n.kind === 'approval' ? (agent ? n.approval.title : (n.approval.detail ?? n.approval.kind.replace('_', ' '))) : isIdleNotice(n.item.body) ? 'Finished its turn, waiting for you' : agent ? n.item.title : n.item.body || n.item.kind.replace('_', ' ')
    const strong = n.kind === 'approval' || ASKS.includes(n.item.kind)
    const state = agent?.state ?? (n.kind === 'item' && n.item.kind === 'failed' ? 'failed' : 'needs_input')
    const isOpen = open === n.key
    let chip: { label: string; run?: () => void; href?: string; busy?: boolean; disabled?: boolean; title?: string }
    if (n.kind === 'approval') {
      chip = needsPhone(n.approval)
        ? { label: 'Approve on phone', disabled: true, title: 'Risky actions need Face ID on your phone' }
        : { label: 'Approve', run: () => void approve(n.approval), busy: action.busy(`decide:${n.approval.id}:approve`) }
    } else if (n.item.kind === 'needs_input' || n.item.kind === 'peer_request') {
      chip = n.item.agentId ? { label: 'Answer', href: `#/agents/${n.item.agentId}` } : { label: 'Answer', run: () => setOpen(n.key) }
    } else chip = { label: 'Clear', run: () => void resolve(n.item), busy: action.busy(`resolve:${n.item.id}`) }
    const chipClass = `chip${strong ? ' chip-strong' : ''}`
    return (
      <li key={n.key} className={`need${n.kind === 'item' && !n.item.readAt ? ' unread' : ''}`}>
        <div className="row">
          <button type="button" className="row-main-btn" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : n.key)}>
            <Avatar name={name} image={agent?.avatar} state={state} />
            <span className="row-text">
              <span className="row-line">
                <span className="row-title">{name}</span>
                <span className="muted small">{ago(n.at)}</span>
              </span>
              <span className={`row-sub clamp2${strong ? ' soft' : ''}`}>{what}</span>
            </span>
          </button>
          {chip.href ? (
            <a className={chipClass} href={chip.href} aria-label={`${chip.label}: ${title}`}>
              {chip.label}
            </a>
          ) : (
            <button type="button" className={chipClass} aria-label={`${chip.label}: ${title}`} title={chip.title} disabled={chip.disabled || chip.busy} onClick={chip.run}>
              {chip.busy ? '…' : chip.label}
            </button>
          )}
        </div>
        {isOpen ? (
          n.kind === 'approval' ? (
            <ApprovalCard
              approval={n.approval}
              onDone={() => {
                setOpen(null)
                approvals.reload()
                inbox.reload()
              }}
            />
          ) : (
            <article className="card" aria-label={n.item.title}>
              <h3 className="card-title">{n.item.title}</h3>
              {n.item.body ? <pre className="detail">{n.item.body}</pre> : null}
              <div className="actions">
                {n.item.agentId ? (
                  <a className="btn btn-secondary btn-small" href={`#/agents/${n.item.agentId}`}>
                    Open chat
                  </a>
                ) : null}
                <Button small disabled={action.busy(`resolve:${n.item.id}`)} onClick={() => void resolve(n.item)}>
                  Done
                </Button>
              </div>
            </article>
          )
        ) : null}
      </li>
    )
  }

  const renderAgent = (a: Agent) => {
    const now = stateNote(a)
    const w = workers.get(a.id) ?? 0
    return (
      <li key={a.id}>
        <a className="row row-link" href={`#/agents/${a.id}`}>
          <Avatar name={a.name} image={a.avatar} state={a.state} />
          <span className="row-text">
            <span className="row-line">
              <span className="row-title">{a.name}</span>
              <span className="muted small">{ago(a.lastEventAt ?? a.updatedAt)}</span>
            </span>
            <span className="row-sub clip">
              <span style={{ color: STATE_COLOR[a.state] }}>{STATE_LABEL[a.state]}</span>
              {now ? ' · ' : ''}
              <span className={a.state === 'busy' ? 'mono' : undefined}>{now}</span>
            </span>
            <span className="row-sub small clip">
              {names.get(a.projectId) ?? ''}
              {a.origin.kind === 'routine' ? ' · routine' : ''}
              {a.sandboxed ? ' · sandboxed' : ''}
              {w ? ` · ${w} worker${w > 1 ? 's' : ''}` : ''}
              {a.costUsdToday > 0 ? ` · $${a.costUsdToday.toFixed(2)}` : ''}
            </span>
          </span>
        </a>
      </li>
    )
  }

  const q = queue.data
  const loaded = !!list.data || !!inbox.data
  return (
    <div className="page">
      <div className="toolbar">
        <label className="search">
          <SearchIcon size={17} />
          <input type="search" aria-label="Search" placeholder="Search agents and asks" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query ? (
            <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setQuery('')}>
              <XIcon size={15} />
            </button>
          ) : null}
        </label>
        <a className="icon-btn icon-btn-filled" href="#/projects" aria-label="New agent" title="New agent">
          <PlusIcon size={20} width={2.2} />
        </a>
      </div>
      <header className="page-head page-head-row">
        <h1 className="display">{serverName}</h1>
        <p className="muted small">{conn === 'closed' ? 'offline' : `${working} working${spent > 0 ? ` · $${spent.toFixed(2)} today` : ''}`}</p>
      </header>
      {q?.paused ? (
        <div className="banner" role="status">
          <span>
            Queue paused{q.reason ? ` (${q.reason.replace('_', ' ')})` : ''}
            {q.resumeAt ? `, resumes ${ago(q.resumeAt)}` : ''}. Running agents continue; nothing new starts.
          </span>
          <Button small disabled={action.busy('queue.resume')} onClick={() => void action.run('queue.resume', 'queue.resume', {}).then((r) => r && queue.reload())}>
            Resume
          </Button>
        </div>
      ) : null}
      <ErrorLine text={approvals.error ?? inbox.error ?? list.error ?? action.error} onClose={action.error ? action.clearError : undefined} />
      {needs.length ? (
        <section aria-labelledby="k-needs">
          <Kicker id="k-needs" text={`Needs you · ${needs.length}`} />
          <ul className="rows">{needs.map(renderNeed)}</ul>
        </section>
      ) : null}
      {pinned.length ? (
        <section aria-labelledby="k-pinned">
          <Kicker id="k-pinned" text={`Pinned · ${pinned.length}`} />
          <ul className="rows">{pinned.map(renderAgent)}</ul>
        </section>
      ) : null}
      {live.length ? (
        <section aria-labelledby="k-live">
          <Kicker id="k-live" text={`Working · ${live.length}`} />
          <ul className="rows">{live.map(renderAgent)}</ul>
        </section>
      ) : null}
      {rest.length ? (
        <section aria-labelledby="k-rest">
          <Kicker id="k-rest" text="Earlier" />
          <ul className="rows">{rest.map(renderAgent)}</ul>
        </section>
      ) : null}
      {loaded && !needs.length && !pinned.length && !live.length && !rest.length ? <Empty>{query ? 'Nothing matches.' : 'Nothing needs you. No agents yet: start one from Projects.'}</Empty> : null}
    </div>
  )
}
