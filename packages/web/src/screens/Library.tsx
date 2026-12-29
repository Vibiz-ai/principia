/**
 * The Library (the phone's library.tsx): what agents produced, newest first, by day. Each finished agent's report
 * (first lines) with the links it left (pull requests, issues, pages) as chips that open in a new tab; the row opens
 * the chat. Filter by project; Load more pages back.
 */
import { chatStatus } from '@principia/link/status'
import type { LibraryItem } from '@principia/protocol'
import { useMemo, useState } from 'react'
import { errorText, useClient, useEvents, useQuery } from '../lib/hooks.tsx'
import { Button, Empty, ErrorLine, Kicker, StatusIcon, Title, clock } from './kit.tsx'
import { byDay, groupByAgent, preview } from './library.ts'

const PAGE = 40

export function Library() {
  const client = useClient()
  const [projectId, setProjectId] = useState<string | null>(null)
  const projects = useQuery('project.list', {})
  const first = useQuery('library.list', { limit: PAGE, ...(projectId ? { projectId } : {}) })
  const [more, setMore] = useState<{ key: string | null; items: LibraryItem[]; next: string | null } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)

  // an agent that just finished shows up at the top
  useEvents((e) => {
    if (!e || (e.body.type === 'agent.updated' && (e.body.agent.state === 'done' || e.body.agent.state === 'failed') && e.body.agent.endedAt)) first.reload()
  })

  const names = useMemo(() => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])), [projects.data])
  // pages loaded for another filter do not count
  const extra = more && more.key === projectId ? more : null
  const items = useMemo(() => [...(first.data?.items ?? []), ...(extra?.items ?? [])], [first.data, extra])
  const next = extra ? extra.next : (first.data?.next ?? null)
  const sections = useMemo(() => byDay(groupByAgent(items)), [items])

  const loadMore = async () => {
    if (!next || loadingMore) return
    setLoadingMore(true)
    setMoreError(null)
    try {
      const r = await client.cmd('library.list', { limit: PAGE, before: next, ...(projectId ? { projectId } : {}) })
      if (r.status === 'ok') setMore({ key: projectId, items: [...(extra?.items ?? []), ...r.result.items], next: r.result.next })
    } catch (e) {
      setMoreError(errorText(e))
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <div className="page">
      <Title sub="What your agents made: reports, pull requests, links.">Library</Title>
      <div className="chips" role="radiogroup" aria-label="Project">
        <button type="button" role="radio" aria-checked={projectId === null} className={`chip${projectId === null ? ' chip-strong' : ''}`} onClick={() => setProjectId(null)}>
          All
        </button>
        {(projects.data?.items ?? []).map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={projectId === p.id} className={`chip${projectId === p.id ? ' chip-strong' : ''}`} onClick={() => setProjectId(p.id)}>
            {p.name}
          </button>
        ))}
      </div>
      <ErrorLine text={first.error ?? moreError} />
      {sections.map((sec) => (
        <section key={sec.title} aria-label={sec.title}>
          <Kicker text={sec.title} />
          <ul className="rows">
            {sec.data.map((e) => (
              <li key={e.agentId} className="lib-row">
                <StatusIcon status={chatStatus({ state: e.state })} />
                <div className="lib-main">
                  <a className="row-line" href={`#/agents/${e.agentId}`}>
                    <span className="row-title">{e.agentName}</span>
                    <span className="muted small">{clock(e.at)}</span>
                  </a>
                  <span className="row-sub small clip">
                    {names.get(e.projectId) ?? ''}
                    {e.branch ? ` · ${e.branch}` : ''}
                    {e.state === 'failed' ? ' · failed' : ''}
                  </span>
                  {e.report ? <p className="lib-report">{preview(e.report)}</p> : null}
                  {e.links.length ? (
                    <div className="lib-links">
                      {e.links.map((l) => (
                        <a key={l.url} className="lib-link" href={l.url} target="_blank" rel="noopener noreferrer" title={l.url}>
                          {l.title}
                        </a>
                      ))}
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {first.data && sections.length === 0 ? <Empty>Nothing yet. Finished agents’ reports and links show here.</Empty> : null}
      {next ? (
        <div className="actions">
          <Button small disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
