import type { Routine, Run } from '@principia/protocol'
import { useEffect, useState } from 'react'
import { useAction, useEvents, useQuery } from '../lib/hooks.tsx'
import { Empty, ErrorBar, Section, ago } from '../lib/ui.tsx'

function LastRuns({ routineId, tick }: { routineId: string; tick: number }) {
  const runs = useQuery('run.list', { routineId, limit: 5 }, `${routineId}:${tick}`)
  const items: Run[] = runs.data?.items ?? []
  if (runs.error) return <ErrorBar error={runs.error} />
  if (!runs.loading && items.length === 0) return <Empty>No runs yet.</Empty>
  return (
    <ul className="runs" aria-label="Last runs">
      {items.map((r) => (
        <li key={r.id}>
          <span className={`run run-${r.status}`}>{r.status}</span>
          <span className="muted">{ago(r.startedAt ?? r.queuedAt)}</span>
          {r.reason ? <span className="muted">{r.reason}</span> : null}
          {r.agentId ? <a href={`#/agents/${r.agentId}`}>agent</a> : null}
        </li>
      ))}
    </ul>
  )
}

function RoutineRow({ routine, onChange, runTick }: { routine: Routine; onChange: (r: Routine) => void; runTick: number }) {
  const action = useAction()
  const [open, setOpen] = useState(false)
  const [ranTick, setRanTick] = useState(0)
  const toggle = async () => {
    const name = routine.enabled ? 'routine.disable' : 'routine.enable'
    const r = await action.run(`${name}:${routine.id}`, name, { routineId: routine.id })
    if (r && r.status === 'ok') onChange(r.result)
  }
  const runNow = async () => {
    const r = await action.run(`routine.run:${routine.id}`, 'routine.run', { routineId: routine.id })
    if (r) {
      setOpen(true)
      setRanTick((t) => t + 1)
    }
  }
  const t = routine.trigger
  return (
    <li className="card">
      <div className="row">
        <div className="row-main">
          <strong>{routine.name}</strong>
          <span className="muted mono">
            {t.cron} · {t.tz}
          </span>
          <span className="muted">
            {routine.enabled ? `next ${ago(routine.nextRunAt)}` : 'disabled'} · last {ago(routine.lastRunAt)}
            {routine.importedFrom ? ' · from v1' : ''}
          </span>
        </div>
        <label className="switch">
          <input
            type="checkbox"
            aria-label={`Enabled: ${routine.name}`}
            checked={routine.enabled}
            disabled={action.busy(`routine.enable:${routine.id}`) || action.busy(`routine.disable:${routine.id}`)}
            onChange={() => void toggle()}
          />
          <span />
        </label>
      </div>
      <ErrorBar error={action.error} onClose={action.clearError} />
      <div className="actions">
        <button className="btn small" disabled={action.busy(`routine.run:${routine.id}`)} onClick={() => void runNow()}>
          Run now
        </button>
        <button className="btn small" onClick={() => setOpen((o) => !o)}>
          {open ? 'Hide runs' : 'Last runs'}
        </button>
      </div>
      {open ? <LastRuns routineId={routine.id} tick={ranTick + runTick} /> : null}
    </li>
  )
}

export function Routines() {
  const list = useQuery('routine.list', {})
  const [routines, setRoutines] = useState<Routine[]>([])
  const [runTick, setRunTick] = useState(0)
  useEffect(() => {
    if (list.data) setRoutines(list.data.items)
  }, [list.data])

  useEvents((e) => {
    if (!e) return list.reload()
    const b = e.body
    if (b.type === 'routine.updated') setRoutines((rs) => (rs.some((r) => r.id === b.routine.id) ? rs.map((r) => (r.id === b.routine.id ? b.routine : r)) : [...rs, b.routine]))
    if (b.type === 'routine.deleted') setRoutines((rs) => rs.filter((r) => r.id !== b.routineId))
    if (b.type === 'run.updated' && b.run.routineId) setRunTick((t) => t + 1)
  })

  const replace = (r: Routine) => setRoutines((rs) => rs.map((x) => (x.id === r.id ? r : x)))
  const sorted = [...routines].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
  return (
    <div>
      <ErrorBar error={list.error} />
      <Section title={`Routines${routines.length ? ` (${routines.filter((r) => r.enabled).length} on)` : ''}`}>
        {sorted.length === 0 && !list.loading ? <Empty>No routines.</Empty> : null}
        <ul className="list">
          {sorted.map((r) => (
            <RoutineRow key={r.id} routine={r} onChange={replace} runTick={runTick} />
          ))}
        </ul>
      </Section>
    </div>
  )
}
