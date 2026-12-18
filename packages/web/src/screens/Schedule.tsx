/**
 * Routines as a schedule (the phone's schedule.tsx): a strip of seven days, what fires on the chosen day with its last
 * result, a switch each, Run now, and the paused ones below.
 */
import type { Routine, Run } from '@principia/protocol'
import { useEffect, useMemo, useState } from 'react'
import { useAction, useClient, useEvents, useQuery } from '../lib/hooks.tsx'
import { Button, Empty, ErrorLine, Kicker, Switch, Tile, Title, ago, clock, colors } from './kit.tsx'
import { addDays, dayEntries, lastRuns, startOfDay } from './schedule.ts'

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function runTile(r: Run | null): { color: string; running: boolean; text: string } {
  if (!r) return { color: colors.faint, running: false, text: 'not run yet' }
  if (r.status === 'running' || r.status === 'queued') return { color: colors.run, running: true, text: r.status === 'running' ? 'running now' : 'queued' }
  const when = r.endedAt ?? r.startedAt ?? r.queuedAt
  const cost = r.costUsd > 0 ? ` · $${r.costUsd.toFixed(2)}` : ''
  if (r.status === 'succeeded') return { color: colors.ok, running: false, text: `last ok ${ago(when)} ago${cost}` }
  if (r.status === 'skipped') return { color: colors.faint, running: false, text: `last skipped${r.reason ? `: ${r.reason}` : ''}` }
  return { color: colors.fail, running: false, text: `last ${r.status}${r.reason ? `: ${r.reason}` : ''}` }
}

export function Schedule({ go }: { go: (path: string) => void }) {
  const client = useClient()
  const action = useAction()
  const list = useQuery('routine.list', {})
  const runs = useQuery('run.list', { limit: 200 })
  const projects = useQuery('project.list', {})
  const [routines, setRoutines] = useState<Routine[]>([])
  const [offset, setOffset] = useState(0)
  const [previews, setPreviews] = useState<Map<string, string[]> | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const today = startOfDay(new Date())
  const day = addDays(today, offset)

  useEffect(() => {
    if (list.data) setRoutines(list.data.items)
  }, [list.data])

  useEvents((e) => {
    if (!e) {
      list.reload()
      runs.reload()
      return
    }
    const b = e.body
    if (b.type === 'routine.updated') setRoutines((rs) => (rs.some((r) => r.id === b.routine.id) ? rs.map((r) => (r.id === b.routine.id ? b.routine : r)) : [...rs, b.routine]))
    if (b.type === 'routine.deleted') setRoutines((rs) => rs.filter((r) => r.id !== b.routineId))
    if (b.type === 'run.updated') runs.reload()
  })

  // the fire times of every enabled routine from the chosen day on
  const enabledKey = routines
    .filter((r) => r.enabled)
    .map((r) => `${r.id}:${r.trigger.cron}:${r.trigger.tz}`)
    .join('|')
  useEffect(() => {
    if (!list.data) return
    let live = true
    const from = startOfDay(addDays(new Date(), offset)).toISOString()
    const on = routines.filter((r) => r.enabled)
    Promise.all(
      on.map(async (r) => {
        const out = await client.cmd('routine.preview', { cron: r.trigger.cron, tz: r.trigger.tz, from, count: 50 })
        return [r.id, out.status === 'ok' ? out.result.times : []] as const
      }),
    ).then(
      (pairs) => {
        if (!live) return
        setPreviews(new Map(pairs))
        setPreviewError(null)
      },
      (e: unknown) => live && setPreviewError(e instanceof Error ? e.message : String(e)),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, enabledKey, offset, !!list.data])

  const entries = useMemo(() => (previews ? dayEntries(routines, previews, runs.data?.items ?? [], day, new Date()) : []), [routines, previews, runs.data, offset]) // eslint-disable-line react-hooks/exhaustive-deps
  const paused = routines.filter((r) => !r.enabled)
  const last = useMemo(() => lastRuns(runs.data?.items ?? []), [runs.data])
  const names = useMemo(() => new Map((projects.data?.items ?? []).map((p) => [p.id, p.name])), [projects.data])

  const toggle = async (r: Routine, on: boolean) => {
    const name = on ? 'routine.enable' : 'routine.disable'
    const out = await action.run(`${name}:${r.id}`, name, { routineId: r.id })
    if (out && out.status === 'ok') setRoutines((rs) => rs.map((x) => (x.id === r.id ? out.result : x)))
  }
  const runNow = async (r: Routine) => {
    const out = await action.run(`routine.run:${r.id}`, 'routine.run', { routineId: r.id })
    if (!out) return
    runs.reload()
    if (out.status === 'ok' && out.result.agentId) go(`agents/${out.result.agentId}`)
  }

  const row = (r: Routine, times: string[], dim = false) => {
    const lr = last.get(r.id) ?? null
    const t = runTile(lr)
    return (
      <li key={r.id} className={`sched-row${dim ? ' dim' : ''}`}>
        <div className="sched-time">
          <span className="mono">{times[0] ? clock(times[0]) : '—'}</span>
          {times.length > 1 ? <span className="muted small">+{times.length - 1}</span> : null}
        </div>
        <div className="row-text">
          <span className="row-title">{r.name}</span>
          <span className="row-sub small clip">
            <Tile color={t.color} running={t.running} size={7} /> {names.get(r.projectId) ?? ''}
            {names.get(r.projectId) ? ' · ' : ''}
            {dim ? 'paused' : t.text}
          </span>
          <span className="row-sub small faint mono clip">
            {r.trigger.cron} · {r.trigger.tz}
          </span>
        </div>
        <div className="sched-actions">
          {lr?.agentId ? (
            <a className="btn btn-secondary btn-small" href={`#/agents/${lr.agentId}`} aria-label={`Open last run of ${r.name}`}>
              Last run
            </a>
          ) : null}
          <Button small disabled={action.busy(`routine.run:${r.id}`)} onClick={() => void runNow(r)} aria-label={`Run ${r.name} now`}>
            Run now
          </Button>
          <Switch label={`${r.name} on`} checked={r.enabled} disabled={action.busy(`routine.enable:${r.id}`) || action.busy(`routine.disable:${r.id}`)} onChange={(v) => void toggle(r, v)} />
        </div>
      </li>
    )
  }

  const left = offset === 0 ? entries.reduce((n, e) => n + e.times.length, 0) : null
  return (
    <div className="page">
      <Title sub={`${offset === 0 ? 'Today' : day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' })}${left !== null && previews ? ` · ${left} run${left === 1 ? '' : 's'} left` : ''}`}>Schedule</Title>
      <div className="days" role="group" aria-label="Day">
        {Array.from({ length: 7 }, (_, i) => {
          const d = addDays(today, i)
          const on = i === offset
          return (
            <button key={i} type="button" className={`day${on ? ' on' : ''}`} aria-pressed={on} aria-label={d.toDateString()} onClick={() => setOffset(i)}>
              <span className="day-name">{DAY[d.getDay()]}</span>
              <span className="day-num">{d.getDate()}</span>
            </button>
          )
        })}
      </div>
      <ErrorLine text={list.error ?? previewError ?? action.error} onClose={action.error ? action.clearError : undefined} />
      <section aria-labelledby="k-day">
        <Kicker id="k-day" text={offset === 0 ? 'Next up' : 'That day'} />
        <ul className="rows">{entries.map((e) => row(e.routine, e.times))}</ul>
        {list.data && previews && entries.length === 0 ? <Empty>{offset === 0 ? 'Nothing else runs today.' : 'Nothing runs that day.'}</Empty> : null}
      </section>
      {paused.length ? (
        <section aria-labelledby="k-paused">
          <Kicker id="k-paused" text="Paused" />
          <ul className="rows">{paused.map((r) => row(r, [], true))}</ul>
        </section>
      ) : null}
    </div>
  )
}
