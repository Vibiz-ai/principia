/** Every chat with what it waits for, kept up to date: the chat list (narrow screens) and the sidebar (wide ones) draw it. */
import type { Agent } from '@principia/protocol'
import { useEffect, useMemo, useState } from 'react'
import { useEvents, useQuery } from '../lib/hooks.tsx'

export function useChatData() {
  const inbox = useQuery('inbox.list', { unresolvedOnly: true, limit: 200 })
  const approvals = useQuery('approval.list', { status: ['pending'], limit: 200 })
  const list = useQuery('agent.list', { limit: 200 })
  // pinned chats stay on top however old they are
  const pinnedList = useQuery('agent.list', { pinned: true, limit: 200 })
  const projects = useQuery('project.list', {})
  const queue = useQuery('queue.status', {})
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map())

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

  const names = useMemo(() => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])), [projects.data])
  return { inbox, approvals, list, projects, queue, agents, names }
}
