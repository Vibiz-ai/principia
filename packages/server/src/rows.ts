/** SQLite rows -> wire entities (protocol shapes). */
import type { Agent, AgentLimits, Approval, Backup, Device, InboxItem, Later, Origin, Project, Routine, Run, Worktree } from '@principia/protocol'
import type { Db, Row } from './db.ts'
import { parseJson } from './util.ts'

const s = (v: unknown): string => String(v)
const ns = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
const b = (v: unknown): boolean => Number(v) === 1

export function toProject(r: Row, envKeys: string[]): Project {
  return {
    id: s(r.id),
    name: s(r.name),
    slug: s(r.slug),
    repoPath: s(r.repo_path),
    repoUrl: ns(r.repo_url),
    defaultBranch: s(r.default_branch),
    envKeys,
    notesPath: s(r.notes_path),
    createdAt: s(r.created_at),
    archivedAt: ns(r.archived_at),
  }
}

export function envKeysOf(db: Db, projectId: string): string[] {
  return db.all<{ key: string }>('SELECT key FROM project_env WHERE project_id = :projectId ORDER BY key', { projectId }).map((r) => r.key)
}

export function toWorktree(r: Row): Worktree {
  return {
    id: s(r.id),
    projectId: s(r.project_id),
    path: s(r.path),
    branch: s(r.branch),
    baseRef: s(r.base_ref),
    port: Number(r.port),
    createdAt: s(r.created_at),
    removedAt: ns(r.removed_at),
  }
}

export function toAgent(r: Row): Agent {
  return {
    id: s(r.id),
    projectId: s(r.project_id),
    worktreeId: ns(r.worktree_id),
    parentId: ns(r.parent_id),
    name: s(r.name),
    cli: s(r.cli) as Agent['cli'],
    model: ns(r.model),
    permissionMode: ns(r.permission_mode) as Agent['permissionMode'],
    state: s(r.state) as Agent['state'],
    stateReason: ns(r.state_reason) as Agent['stateReason'],
    stateDetail: ns(r.state_detail),
    sessionId: ns(r.session_id),
    procId: ns(r.proc_id),
    origin: parseJson<Origin>(ns(r.origin), { kind: 'owner', deviceId: null }),
    sandboxed: b(r.sandboxed),
    limits: parseJson<AgentLimits>(ns(r.limits), { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 12288 }),
    report: ns(r.report),
    costUsdToday: Number(r.cost_usd_today ?? 0),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
    lastEventAt: ns(r.last_event_at),
    endedAt: ns(r.ended_at),
    avatar: ns(r.avatar),
    pinnedAt: ns(r.pinned_at),
    clearedAt: ns(r.cleared_at),
    // not in the database: Agents fills it in
    subagentsRunning: 0,
  }
}

export function toLater(r: Row): Later {
  return {
    id: s(r.id),
    agentId: s(r.agent_id),
    text: s(r.text),
    at: s(r.at),
    status: s(r.status) as Later['status'],
    delivery: ns(r.delivery) as Later['delivery'],
    error: ns(r.error),
    createdAt: s(r.created_at),
    doneAt: ns(r.done_at),
  }
}

export function toRun(r: Row): Run {
  return {
    id: s(r.id),
    agentId: ns(r.agent_id),
    routineId: ns(r.routine_id),
    trigger: s(r.trigger) as Run['trigger'],
    status: s(r.status) as Run['status'],
    slot: ns(r.slot),
    queuedAt: s(r.queued_at),
    startedAt: ns(r.started_at),
    endedAt: ns(r.ended_at),
    reason: ns(r.reason),
    costUsd: Number(r.cost_usd ?? 0),
  }
}

export function toRoutine(r: Row): Routine {
  return {
    id: s(r.id),
    projectId: s(r.project_id),
    name: s(r.name),
    prompt: s(r.prompt),
    cli: s(r.cli) as Routine['cli'],
    model: ns(r.model),
    trigger: parseJson<Routine['trigger']>(s(r.trigger), { kind: 'cron', cron: '0 0 1 1 *', tz: 'UTC' }),
    missedPolicy: s(r.missed_policy) as Routine['missedPolicy'],
    overlapPolicy: s(r.overlap_policy) as Routine['overlapPolicy'],
    worktree: b(r.worktree),
    limits: parseJson<AgentLimits>(s(r.limits), { wallTimeMin: 240, stuckAfterMin: 20, dailyBudgetUsd: null, memoryMaxMb: 12288 }),
    enabled: b(r.enabled),
    importedFrom: parseJson<Routine['importedFrom']>(ns(r.imported_from), null),
    nextRunAt: ns(r.next_run_at),
    lastRunAt: ns(r.last_run_at),
    avatar: ns(r.avatar),
    permissionMode: ns(r.permission_mode) as Routine['permissionMode'],
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  }
}

export function toApproval(r: Row): Approval {
  return {
    id: s(r.id),
    kind: s(r.kind) as Approval['kind'],
    risky: b(r.risky),
    status: s(r.status) as Approval['status'],
    agentId: ns(r.agent_id),
    contactId: ns(r.contact_id),
    cmd: ns(r.cmd),
    args: parseJson<unknown>(ns(r.args), null),
    title: s(r.title),
    detail: s(r.detail),
    idempotencyKey: ns(r.idempotency_key),
    requestedAt: s(r.requested_at),
    expiresAt: s(r.expires_at),
    decidedAt: ns(r.decided_at),
    decidedBy: ns(r.decided_by),
    note: ns(r.note),
  }
}

export function toInbox(r: Row): InboxItem {
  return {
    id: s(r.id),
    kind: s(r.kind) as InboxItem['kind'],
    title: s(r.title),
    body: s(r.body),
    agentId: ns(r.agent_id),
    approvalId: ns(r.approval_id),
    contactId: ns(r.contact_id),
    routineId: ns(r.routine_id),
    createdAt: s(r.created_at),
    readAt: ns(r.read_at),
    resolvedAt: ns(r.resolved_at),
  }
}

export function toDevice(r: Row): Device {
  return {
    id: s(r.id),
    name: s(r.name),
    platform: s(r.platform) as Device['platform'],
    signPublicKey: s(r.sign_public_key),
    boxPublicKey: s(r.box_public_key),
    pushRegistered: b(r.push_registered),
    pairedAt: s(r.paired_at),
    lastSeenAt: ns(r.last_seen_at),
    revokedAt: ns(r.revoked_at),
  }
}

export function toBackup(r: Row): Backup {
  return {
    id: s(r.id),
    at: s(r.at),
    location: s(r.location),
    sizeBytes: Number(r.size_bytes),
    sha256: s(r.sha256),
    kind: s(r.kind) as Backup['kind'],
    verifiedAt: ns(r.verified_at),
  }
}
