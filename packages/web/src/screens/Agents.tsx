import { ATTENTION_AGENT_STATES, TERMINAL_AGENT_STATES, type Agent } from '@principia/protocol'
import { useEffect, useMemo, useState } from 'react'
import { useEvents, useQuery } from '../lib/hooks.tsx'
import { Empty, ErrorBar, Section, StatePill, ago } from '../lib/ui.tsx'

function rank(a: Agent): number {
  if (ATTENTION_AGENT_STATES.includes(a.state)) return 0
  if (!TERMINAL_AGENT_STATES.includes(a.state)) return 1
  return 2
}

export function Agents() {
  const list = useQuery('agent.list', { limit: 200 })
  const projects = useQuery('project.list', {})
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map())

  useEffect(() => {
    if (list.data) setAgents(new Map(list.data.items.map((a) => [a.id, a])))
  }, [list.data])

  useEvents((e) => {
    if (!e) return list.reload()
    const b = e.body
    if (b.type === 'agent.created' || b.type === 'agent.updated') {
      setAgents((m) => new Map(m).set(b.agent.id, b.agent))
    }
  })

  const names = useMemo(() => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])), [projects.data])
  const sorted = [...agents.values()].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
  const active = sorted.filter((a) => !TERMINAL_AGENT_STATES.includes(a.state))
  const ended = sorted.filter((a) => TERMINAL_AGENT_STATES.includes(a.state))

  const row = (a: Agent) => (
    <li key={a.id}>
      <a className="row" href={`#/agents/${a.id}`}>
        <div className="row-main">
          <strong>{a.name}</strong>
          <span className="muted">
            {names.get(a.projectId) ?? 'project'} · {a.cli}
            {a.parentId ? ' · worker' : ''}
            {a.sandboxed ? ' · sandboxed' : ''}
          </span>
          {a.stateDetail ? <span className="muted clip">{a.stateDetail}</span> : null}
        </div>
        <div className="row-side">
          <StatePill state={a.state} />
          <span className="muted">{ago(a.lastEventAt ?? a.updatedAt)}</span>
        </div>
      </a>
    </li>
  )

  return (
    <div>
      <ErrorBar error={list.error} />
      <Section title="Running">
        {active.length === 0 && !list.loading ? <Empty>No agents running. Launch one from Projects.</Empty> : null}
        <ul className="list">{active.map(row)}</ul>
      </Section>
      {ended.length ? (
        <Section title="Ended">
          <ul className="list">{ended.map(row)}</ul>
        </Section>
      ) : null}
    </div>
  )
}
