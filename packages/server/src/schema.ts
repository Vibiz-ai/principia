/** Schema migrations, applied in order. Never edit a shipped migration: add a new one. */
export const MIGRATIONS: readonly string[] = [
  /* 1 */ `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, repo_path TEXT NOT NULL, repo_url TEXT,
  default_branch TEXT NOT NULL, notes_path TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT
);
-- env values: injected only at spawn, never returned, logged or audited
CREATE TABLE project_env (
  project_id TEXT NOT NULL REFERENCES projects(id), key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (project_id, key)
);

CREATE TABLE worktrees (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), path TEXT NOT NULL, branch TEXT NOT NULL,
  base_ref TEXT NOT NULL, port INTEGER NOT NULL, created_at TEXT NOT NULL, removed_at TEXT
);
CREATE UNIQUE INDEX worktrees_port_active ON worktrees(port) WHERE removed_at IS NULL;

CREATE TABLE agents (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), worktree_id TEXT, parent_id TEXT,
  name TEXT NOT NULL, cli TEXT NOT NULL, model TEXT, state TEXT NOT NULL, state_reason TEXT, state_detail TEXT,
  session_id TEXT, proc_id TEXT, generation INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL, origin TEXT NOT NULL,
  sandboxed INTEGER NOT NULL DEFAULT 0, limits TEXT NOT NULL, report TEXT, pending_report TEXT,
  cost_usd_today REAL NOT NULL DEFAULT 0, cost_day TEXT, token_hash TEXT NOT NULL UNIQUE, transcript_path TEXT,
  transcript_offset INTEGER NOT NULL DEFAULT 0, run_id TEXT, stuck_notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT NOT NULL, last_event_at TEXT, ended_at TEXT
);
CREATE INDEX agents_project ON agents(project_id);
CREATE INDEX agents_state ON agents(state);

-- messages waiting for an agent to be idle (agent.send to a busy agent)
CREATE TABLE agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE TABLE transcript (
  agent_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
  tool_name TEXT, PRIMARY KEY (agent_id, seq)
);

CREATE TABLE routines (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, prompt TEXT NOT NULL,
  cli TEXT NOT NULL, model TEXT, trigger TEXT NOT NULL, missed_policy TEXT NOT NULL, overlap_policy TEXT NOT NULL,
  worktree INTEGER NOT NULL, limits TEXT NOT NULL, enabled INTEGER NOT NULL, imported_from TEXT, next_run_at TEXT,
  last_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY, agent_id TEXT, routine_id TEXT, trigger TEXT NOT NULL, status TEXT NOT NULL, slot TEXT,
  queued_at TEXT NOT NULL, not_before TEXT, started_at TEXT, ended_at TEXT, reason TEXT,
  cost_usd REAL NOT NULL DEFAULT 0
);
-- exactly once: one run per routine per cron slot
CREATE UNIQUE INDEX runs_routine_slot ON runs(routine_id, slot) WHERE routine_id IS NOT NULL AND slot IS NOT NULL;
CREATE INDEX runs_status ON runs(status);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, risky INTEGER NOT NULL, status TEXT NOT NULL, agent_id TEXT,
  contact_id TEXT, cmd TEXT, args TEXT, title TEXT NOT NULL, detail TEXT NOT NULL, idempotency_key TEXT,
  requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, note TEXT,
  -- the held call (caller + full args), run when approved; internal, never returned
  call TEXT
);
CREATE INDEX approvals_status ON approvals(status);

CREATE TABLE inbox (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, agent_id TEXT, approval_id TEXT,
  contact_id TEXT, routine_id TEXT, created_at TEXT NOT NULL, read_at TEXT, resolved_at TEXT
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, sign_public_key TEXT NOT NULL,
  box_public_key TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, push_registered INTEGER NOT NULL DEFAULT 0,
  paired_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT
);
CREATE TABLE pairings (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, name TEXT, expires_at TEXT NOT NULL, used_at TEXT);

CREATE TABLE idempotency (
  caller TEXT NOT NULL, key TEXT NOT NULL, cmd TEXT NOT NULL, args_hash TEXT NOT NULL, status TEXT NOT NULL,
  approval_id TEXT, response TEXT, created_at TEXT NOT NULL, PRIMARY KEY (caller, key)
);

CREATE TABLE audit (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, actor_kind TEXT NOT NULL, cmd TEXT NOT NULL,
  args TEXT, outcome TEXT NOT NULL, error_code TEXT, idempotency_key TEXT, approval_id TEXT
);

CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, body TEXT NOT NULL);

CREATE TABLE backups (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, location TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
  kind TEXT NOT NULL, verified_at TEXT
);

CREATE TABLE runtimes (cli TEXT PRIMARY KEY, pinned TEXT, previous TEXT);
`,
  /* 2 */ `
-- parked by a usage limit, a logout or a reboot mid-task: it resumes when the queue does (and still holds its routine slot)
ALTER TABLE agents ADD COLUMN resume_pending INTEGER NOT NULL DEFAULT 0;
-- wall time counts working time only (busy / compacting), not time spent idle at the prompt
ALTER TABLE agents ADD COLUMN work_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN active_since TEXT;
`,
  /* 3 */ `
-- Claude Code --permission-mode the agent runs with (NULL: Claude Code's default)
ALTER TABLE agents ADD COLUMN permission_mode TEXT;
`,
  /* 4 */ `
-- the device id a pairing will create, reserved at start (pairing through the relay)
ALTER TABLE pairings ADD COLUMN device_id TEXT;
ALTER TABLE pairings ADD COLUMN ticket_hash TEXT;
`,
  /* 5 */ `
-- a chat's picture (data URI); a routine's runs inherit the routine's
ALTER TABLE agents ADD COLUMN avatar TEXT;
ALTER TABLE routines ADD COLUMN avatar TEXT;
`,
  /* 6 */ `
-- pinned chats (agent.pin) sit on top of the chat list
ALTER TABLE agents ADD COLUMN pinned_at TEXT;
-- the Library lists finished agents newest first
CREATE INDEX agents_ended ON agents(ended_at, id) WHERE ended_at IS NOT NULL;
-- Claude Code --permission-mode a routine's runs use (NULL: the server default)
ALTER TABLE routines ADD COLUMN permission_mode TEXT;
-- messages for later (agent.later): delivered like agent.send at their time
CREATE TABLE laters (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL,
  delivery TEXT, error TEXT, created_at TEXT NOT NULL, done_at TEXT
);
CREATE INDEX laters_pending ON laters(at) WHERE status = 'pending';
CREATE INDEX laters_agent ON laters(agent_id);
`,
  /* 7 */ `
-- Sessions (session.search): Claude Code / Codex sessions on this server's disk (machine 'server') and the ones other
-- machines send (session.import). key = "<machine>:<cli>:<sessionId>". body: user and assistant text, newest kept.
-- (an explicit integer id: the FTS index points at it, and VACUUM may renumber an implicit rowid)
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, machine TEXT NOT NULL, cli TEXT NOT NULL, session_id TEXT NOT NULL,
  path TEXT, mtime_ms REAL, size INTEGER, title TEXT NOT NULL, cwd TEXT, repo TEXT, started_at TEXT, updated_at TEXT NOT NULL,
  turns INTEGER NOT NULL, last_user TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX sessions_updated ON sessions(updated_at);
CREATE INDEX sessions_machine ON sessions(machine, updated_at);
CREATE INDEX sessions_session ON sessions(session_id);
CREATE VIRTUAL TABLE sessions_fts USING fts5(title, body, content='sessions', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
CREATE TRIGGER sessions_ai AFTER INSERT ON sessions BEGIN
  INSERT INTO sessions_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER sessions_ad AFTER DELETE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER sessions_au AFTER UPDATE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
  INSERT INTO sessions_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
-- every session file the indexer read, with what it was then: an unchanged file is not read again, and a file with no
-- conversation (key NULL) or whose session another file holds is not read every pass
CREATE TABLE session_files (path TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, key TEXT);
-- an imported session's messages (a server session's are read from its file), replaced on each import
CREATE TABLE session_messages (key TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT, PRIMARY KEY (key, seq));
-- when each machine last sent sessions
CREATE TABLE session_machines (machine TEXT PRIMARY KEY, last_sync_at TEXT NOT NULL);
-- a session's agent (agentId): the agent whose CLI session it is
CREATE INDEX agents_session ON agents(session_id) WHERE session_id IS NOT NULL;
`,
  // 8: the old 4 GB default memory cap killed agents building real repos: agents and routines on it get 12 GB
  `
UPDATE agents SET limits = json_set(limits, '$.memoryMaxMb', 12288) WHERE json_extract(limits, '$.memoryMaxMb') = 4096;
UPDATE routines SET limits = json_set(limits, '$.memoryMaxMb', 12288) WHERE json_extract(limits, '$.memoryMaxMb') = 4096;
`,
  // 9: chats the owner marked done (agent.clear) stay off the chat lists until something new happens in them
  `
ALTER TABLE agents ADD COLUMN cleared_at TEXT;
`,
  // 10: a chat nobody named takes the title Claude Code gives its session (1); a name somebody chose stays (0).
  // NULL: made before this, not looked at yet (Agents.nameOldChats)
  `
ALTER TABLE agents ADD COLUMN auto_name INTEGER;
`,
  // 11: apps agents can use (connectors.ts). secret: the login (JSON), never returned or logged
  `
CREATE TABLE connectors (
  slug TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, auth TEXT NOT NULL, state TEXT NOT NULL, error TEXT,
  tools INTEGER, secret TEXT NOT NULL, connected_at TEXT NOT NULL
);
`,
]
