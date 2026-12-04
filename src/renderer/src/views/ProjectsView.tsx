/**
 * Projects (`principia project`, CLI-FIRST.md §13.6): the code a business's agents work on. One row per repository
 * with what runs in it now and its open worktrees; New chat / Terminal / ⋯ on each row. It replaces Settings ›
 * Repositories. Data: the store's repositories and sessions, and `worktree list` through the command layer.
 */
import { useEffect, useMemo, useState } from 'react'
import type { RunWorktree } from '@shared/types'
import { Button, EmptyState, IconButton, Toolbar } from '../components/ui'
import { Icon } from '../components/Icon'
import { CompanyChip, useScope } from '../components/CompanyChip'
import { cmd, commandLine, copyCommand, COPY_AS_COMMAND } from '../lib/cmd'
import { nativeMenu, useHiveEvent } from '../lib/hive'
import { projectCommands, projectLine, projectRows, type ProjectRow } from '../lib/projects'
import { tildify } from '../lib/format'
import { relative } from '../lib/time'
import { addRepos, assignRepoToCompany, companyName, focusSession, repoContextMenu, startSession, useStore } from '../state/store'
import '../styles/nouns.css'

export function ProjectsView({ repoId }: { repoId?: string }): React.JSX.Element {
  const { scope, company } = useScope()
  const repos = useStore((s) => s.repos)
  const sessions = useStore((s) => s.sessions)
  const [worktrees, setWorktrees] = useState<RunWorktree[]>([])
  const load = (): void => void cmd<RunWorktree[]>('worktree list', { status: ['creating', 'active', 'kept'] }).then(setWorktrees, () => setWorktrees([]))
  useEffect(load, [])
  // a run finishing creates or removes its worktree
  useHiveEvent('run:updated', () => load())
  useHiveEvent('data:changed', ({ domain }) => domain === 'repos' && load())
  const rows = useMemo(() => projectRows(repos, sessions, worktrees, scope ?? null), [repos, sessions, worktrees, scope])
  const listArgs = scope ? { companyId: scope } : {}

  // Add Project…: a folder, or (inside a business) a project another business has (it moves here; was Settings › Repositories)
  const add = async (): Promise<void> => {
    const others = scope ? repos.filter((r) => (r.companyId ?? null) !== scope) : []
    if (!others.length) return addRepos(scope ?? undefined)
    const id = await nativeMenu([
      { id: 'pick', label: 'Add Folder…' },
      { type: 'separator' },
      { id: '__from', label: 'Move here from another company', enabled: false },
      ...others.map((r) => ({ id: `repo:${r.id}`, label: `${r.name} — ${companyName(r.companyId)}` }))
    ])
    if (id === 'pick') return addRepos(scope ?? undefined)
    const repo = id?.startsWith('repo:') ? others.find((r) => r.id === id.slice(5)) : undefined
    if (repo && scope) await assignRepoToCompany(repo, scope)
  }

  const more = async (r: ProjectRow): Promise<void> => {
    const cmds = projectCommands(r)
    const id = await nativeMenu([
      { id: 'menu', label: 'More…' },
      { type: 'separator' },
      { label: COPY_AS_COMMAND.label, submenu: cmds.map((c) => ({ id: `copy:${c.id}`, label: c.label })) }
    ])
    if (id === 'menu') return void repoContextMenu(r.repo)
    const c = id?.startsWith('copy:') ? cmds.find((x) => `copy:${x.id}` === id) : undefined
    if (c) void copyCommand(c.path, c.args)
  }

  return (
    <div className="view">
      <Toolbar title="Projects" sub={<span className="company-toolbar-meta">{company ? company.name : 'All companies'} · {rows.length} project{rows.length === 1 ? '' : 's'}</span>}>
        <IconButton icon="copy" label={`Copy as command: ${commandLine('project list', listArgs)}`} onClick={() => void copyCommand('project list', listArgs)} />
        <Button variant="primary" icon="plus" kbd="⌘O" onClick={() => void add()}>
          Add Project…
        </Button>
      </Toolbar>
      <div className="noun-page scroll">
        {rows.length === 0 ? (
          <EmptyState icon="folder" text={`${company ? `${company.name} has` : 'You have'} no projects yet. Add a folder with code, or drop one on the sidebar.`}>
            <Button variant="primary" icon="plus" onClick={() => void add()}>
              Add Project…
            </Button>
          </EmptyState>
        ) : (
          <ul className="noun-list" aria-label="Projects">
            {rows.map((r) => (
              <li key={r.repo.id} className={`noun-row ${r.repo.exists ? '' : 'is-missing'} ${repoId === r.repo.id ? 'is-selected' : ''}`} data-project={r.repo.id} onContextMenu={(e) => (e.preventDefault(), void more(r))}>
                <Icon name={r.repo.exists ? 'folder' : 'folderMissing'} size={16} />
                <div className="noun-row__text">
                  <div className="noun-row__title">
                    {r.repo.name}
                    <CompanyChip companyId={r.companyId} />
                  </div>
                  <div className="noun-row__sub" title={r.repo.path}>
                    {projectLine(r)} · <span className="mono">{tildify(r.repo.path)}</span>
                    {r.lastUsed && <> · used {relative(r.lastUsed)}</>}
                  </div>
                  {r.worktrees.length > 0 && (
                    <div className="noun-row__chips">
                      {r.worktrees.slice(0, 4).map((w) => (
                        <span key={w.id} className="noun-chip" title={`${w.path}\n${w.base}`}>
                          <Icon name="branch" size={12} /> {w.branch}
                          {w.status === 'kept' && <em> kept</em>}
                        </span>
                      ))}
                      {r.worktrees.length > 4 && <span className="noun-chip">+{r.worktrees.length - 4}</span>}
                    </div>
                  )}
                </div>
                <div className="noun-row__actions">
                  {r.running > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => {
                      const s = sessions.filter((x) => x.repoId === r.repo.id && x.status === 'running').sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0]
                      if (s) focusSession(s.id)
                    }}>
                      Open
                    </Button>
                  )}
                  <Button size="sm" icon="chat" disabled={!r.repo.exists} onClick={() => void startSession({ repoId: r.repo.id, forceNew: true })}>
                    New Chat
                  </Button>
                  <Button size="sm" icon="terminal" disabled={!r.repo.exists} onClick={() => void startSession({ repoId: r.repo.id, adapter: 'shell', forceNew: true })}>
                    Terminal
                  </Button>
                  <IconButton icon="more" label={`${r.repo.name}: more`} onClick={() => void more(r)} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
