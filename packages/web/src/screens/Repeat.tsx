/**
 * Repeat a chat (the phone's repeat/[id].tsx): the chat's first message as the prompt (editable), the agent's project,
 * CLI and permission mode, and a schedule in words that becomes a cron in this browser's time zone. Creating it calls
 * routine.create and opens Schedule.
 */
import type { Agent, PermissionMode, TranscriptItem } from '@principia/protocol'
import { useEffect, useRef, useState } from 'react'
import { useAction, useQuery } from '../lib/hooks.tsx'
import { Button, ErrorLine, clock } from './kit.tsx'
import { cronOf, describeSchedule, firstPrompt, HOUR_STEPS, ownerTimeZone, parseTime, WEEKDAYS, type RepeatSchedule } from './repeat.ts'

const MODE_LABEL: Record<PermissionMode, string> = { auto: 'Auto', default: 'Ask me', plan: 'Plan first', acceptEdits: 'Accept edits', bypassPermissions: 'Bypass permissions' }
const KINDS: Array<{ value: RepeatSchedule['kind']; label: string }> = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'hours', label: 'Every N hours' },
]

export function RepeatDialog({ agent, items, projectName, onClose, onCreated }: { agent: Agent; items: TranscriptItem[]; projectName: string | null; onClose: () => void; onCreated: () => void }) {
  const action = useAction()
  const tz = ownerTimeZone()
  const [prompt, setPrompt] = useState(() => firstPrompt(items))
  const [name, setName] = useState(agent.name)
  const [kind, setKind] = useState<RepeatSchedule['kind']>('daily')
  const [time, setTime] = useState('09:00')
  const [day, setDay] = useState(1)
  const [every, setEvery] = useState(4)
  const box = useRef<HTMLDivElement>(null)

  // the transcript may still be loading when the dialog opens
  useEffect(() => {
    if (!prompt) setPrompt(firstPrompt(items))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items])
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', key)
    box.current?.querySelector('textarea')?.focus()
    return () => document.removeEventListener('keydown', key)
  }, [onClose])

  const t = parseTime(time) ?? { hour: 9, minute: 0 }
  const schedule: RepeatSchedule = kind === 'hours' ? { kind, every } : kind === 'weekly' ? { kind, day, ...t } : { kind, ...t }
  const cron = cronOf(schedule)
  const preview = useQuery('routine.preview', { cron, tz, count: 3 })

  const create = async () => {
    const r = await action.run(`repeat:${agent.id}`, 'routine.create', {
      projectId: agent.projectId,
      name: (name.trim() || agent.name).slice(0, 120),
      prompt: prompt.trim(),
      trigger: { kind: 'cron', cron, tz },
      cli: agent.cli,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
      worktree: agent.worktreeId !== null,
    })
    if (r && r.status === 'ok') onCreated()
  }

  return (
    <div className="dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className="dialog" role="dialog" aria-modal="true" aria-labelledby="repeat-title">
        <h2 id="repeat-title" className="dialog-title">
          Repeat this chat
        </h2>
        <label className="field">
          <span className="kicker-text">Prompt</span>
          <textarea className="input" aria-label="Prompt" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        <label className="field">
          <span className="kicker-text">Name</span>
          <input className="input" aria-label="Routine name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="muted small">
          {projectName ?? ''} · {agent.cli}
          {agent.model ? ` · ${agent.model}` : ''}
          {agent.cli === 'claude' ? ` · ${agent.permissionMode ? MODE_LABEL[agent.permissionMode] : 'server default'} permissions` : ''}
          {agent.worktreeId ? ' · new worktree each run' : ' · main checkout'}
        </p>
        <div className="chips" role="radiogroup" aria-label="When">
          {KINDS.map((k) => (
            <button key={k.value} type="button" role="radio" aria-checked={kind === k.value} className={`chip${kind === k.value ? ' chip-strong' : ''}`} onClick={() => setKind(k.value)}>
              {k.label}
            </button>
          ))}
        </div>
        <div className="form-row">
          {kind === 'weekly' ? (
            <select className="input input-small" aria-label="Day" value={day} onChange={(e) => setDay(Number(e.target.value))}>
              {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                <option key={d} value={d}>
                  {WEEKDAYS[d]}
                </option>
              ))}
            </select>
          ) : null}
          {kind === 'hours' ? (
            <select className="input input-small" aria-label="Every" value={every} onChange={(e) => setEvery(Number(e.target.value))}>
              {HOUR_STEPS.map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? 'Every hour' : `Every ${n} hours`}
                </option>
              ))}
            </select>
          ) : (
            <input className="input input-small" type="time" aria-label="Time" value={time} onChange={(e) => setTime(e.target.value)} />
          )}
        </div>
        <p className="soft">{describeSchedule(schedule)}</p>
        <p className="muted small">
          {preview.data?.times.length ? `Next: ${preview.data.times.map((x) => `${new Date(x).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${clock(x)}`).join(' · ')} · ` : ''}
          {tz}
        </p>
        <ErrorLine text={action.error} onClose={action.clearError} />
        <div className="actions">
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!prompt.trim() || action.busy(`repeat:${agent.id}`)} onClick={() => void create()}>
            Create routine
          </Button>
        </div>
      </div>
    </div>
  )
}
