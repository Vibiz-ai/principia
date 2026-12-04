/**
 * Activity (`principia activity`, CLI-FIRST.md §7 and §13.6): every command run in this Principia, who ran it (you on
 * the Mac, in a terminal or on the phone, General, an agent, a task, a Slack run), how it ended, and Undo where the
 * command layer recorded an inverse. The Runs tab is the live map of runs (the old Canvas).
 * Data: `activity list` and `activity undo` through the command layer (cmd()).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, EmptyState, IconButton, Loading, Pill, Segmented, Toolbar } from '../components/ui'
import { CompanyChip, useScope } from '../components/CompanyChip'
import { cmdPage, cmd, copyCommand, commandLine, COPY_AS_COMMAND } from '../lib/cmd'
import { errorMessage, nativeMenu, useHiveEvent } from '../lib/hive'
import { argsOf, canUndo, filterActivity, outcomeLabel, whoLabel, type ActivityEntry, type ActivityFilter } from '../lib/activity'
import { relative } from '../lib/time'
import { byPath } from '@shared/commands/registry'
import { navigate, toast, useStore } from '../state/store'
import '../styles/nouns.css'

/** Commands | Runs: the two halves of Activity (the Runs half is CanvasView, which shows these tabs too). */
export function ActivityTabs({ value }: { value: 'commands' | 'runs' }): React.JSX.Element {
  return (
    <Segmented
      size="sm"
      className="activity-tabs"
      value={value}
      onChange={(v) => void navigate({ name: 'activity', tab: v })}
      items={[
        { value: 'commands', label: 'Commands', title: 'Every command run, by whom (principia activity list)' },
        { value: 'runs', label: 'Runs', title: 'The live map of runs and agents' }
      ]}
    />
  )
}

const PAGE = 100

export function ActivityView(): React.JSX.Element {
  const { scope, company } = useScope()
  const [rows, setRows] = useState<ActivityEntry[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<ActivityFilter>('all')
  const [text, setText] = useState('')
  const view = useStore((s) => s.view)
  const args = useMemo(() => (scope ? { companyId: scope } : {}), [scope])
  const load = useCallback(() => {
    cmdPage<ActivityEntry>('activity list', args, { limit: PAGE }).then(
      (p) => (setRows(p.rows), setNext(p.next), setError(null)),
      (e: unknown) => setError(errorMessage(e))
    )
  }, [args])
  useEffect(load, [load, view])
  // a write anywhere (the window, a terminal, an agent) changes data: refetch
  useHiveEvent('data:changed', () => load())
  useHiveEvent('session:updated', () => load())
  const more = (): void => {
    if (!next) return
    void cmdPage<ActivityEntry>('activity list', args, { limit: PAGE, cursor: next }).then((p) => (setRows((r) => [...(r ?? []), ...p.rows]), setNext(p.next)), (e: unknown) => toast(errorMessage(e), 'error'))
  }
  const undo = async (e: ActivityEntry): Promise<void> => {
    try {
      await cmd('activity undo', { id: e.id })
      toast(`Undone: ${e.command}`)
      load()
    } catch (err) {
      toast(errorMessage(err), 'error')
    }
  }
  const menu = async (e: ActivityEntry): Promise<void> => {
    const runnable = !!byPath(e.command)
    const id = await nativeMenu([
      { id: COPY_AS_COMMAND.id, label: COPY_AS_COMMAND.label, enabled: runnable },
      { id: 'copy-show', label: 'Copy “activity show” Command' },
      ...(canUndo(e) ? [{ type: 'separator' as const }, { id: 'undo', label: `Undo ${e.command}` }] : [])
    ])
    if (id === COPY_AS_COMMAND.id) void copyCommand(e.command, argsOf(e))
    if (id === 'copy-show') void copyCommand('activity show', { id: e.id })
    if (id === 'undo') void undo(e)
  }
  const shown = rows ? filterActivity(rows, filter, text) : null

  return (
    <div className="view">
      <Toolbar title="Activity" sub={<ActivityTabs value="commands" />}>
        <IconButton icon="copy" label={`Copy as command: ${commandLine('activity list', args)}`} onClick={() => void copyCommand('activity list', args)} />
        <IconButton icon="refresh" label="Refresh" onClick={load} />
      </Toolbar>
      <div className="noun-page scroll">
        <div className="noun-filters">
          <Segmented
            size="sm"
            value={filter}
            onChange={setFilter}
            items={[
              { value: 'all', label: 'Everything' },
              { value: 'you', label: 'You' },
              { value: 'agents', label: 'Agents' },
              { value: 'failed', label: 'Failed' }
            ]}
          />
          <input className="input input--sm" placeholder="Filter commands" value={text} onChange={(e) => setText(e.target.value)} />
          <span className="text-tertiary">{company ? company.name : 'All companies'} · what you change here is recorded as “You (Mac)”</span>
        </div>
        {error ? (
          <EmptyState icon="warning" text={`Couldn’t load activity: ${error}`}>
            <Button onClick={load}>Try Again</Button>
          </EmptyState>
        ) : !shown ? (
          <Loading />
        ) : shown.length === 0 ? (
          <EmptyState icon="activity" text={rows!.length ? 'Nothing matches.' : 'Nothing yet. Every change made here, in a terminal or by an agent shows up here, with Undo when it can be undone.'} />
        ) : (
          <ul className="noun-list" aria-label="Commands run">
            {shown.map((e) => {
              const o = outcomeLabel(e)
              return (
                <li key={e.id} className="noun-row" data-audit={e.id} onContextMenu={(ev) => (ev.preventDefault(), void menu(e))}>
                  <span className="noun-when" title={e.at}>{relative(e.at)}</span>
                  <div className="noun-row__text">
                    <div className="noun-row__title">
                      <span className="noun-cmd">{e.command}</span>
                      <CompanyChip companyId={e.companyId} />
                    </div>
                    <div className="noun-row__sub" title={e.args ?? ''}>
                      {whoLabel(e)}
                      {e.args && e.args !== '{}' ? ` · ${e.args.length > 140 ? `${e.args.slice(0, 139)}…` : e.args}` : ''}
                    </div>
                  </div>
                  <Pill tone={o.tone}>{o.text}</Pill>
                  <div className="noun-row__actions">
                    {canUndo(e) && (
                      <Button size="sm" variant="ghost" onClick={() => void undo(e)}>
                        Undo
                      </Button>
                    )}
                    <IconButton icon="more" label={`${e.command}: more`} onClick={() => void menu(e)} />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
        {next && shown && (
          <div className="noun-more">
            <Button size="sm" onClick={more}>
              Show Older
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
