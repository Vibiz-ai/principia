# Sessions: search past Claude Code and Codex sessions, and continue one

The owner searches every Claude Code and Codex session they had, by keyword, from the browser, the Mac app or the
phone. A result opens the conversation. **Continue** turns it into a Principia agent.

## Where sessions come from

- **The server's own disk.** principiad indexes `~/.claude/projects/*/*.jsonl` and `~/.codex/sessions/**/rollout-*.jsonl`
  (plus `~/.codex/archived_sessions`) of the user it runs as. These are `machine: 'server'`. They include Principia's own
  agents' sessions, which carry an `agentId`.
- **Other machines.** The Mac app sends the Mac's sessions to the VM with `session.import`. It sends text only: user
  and assistant messages, never tool output. A session costs at most `SESSION_DIGEST_MAX_CHARS` (200k chars, newest
  messages kept). The sessions appear under the machine's name, for example `Mac`. The Mac app syncs on start and then
  every 10 minutes. It sends only sessions whose `updatedAt` changed since `session.import.state`, in batches under
  600 KB of JSON (the relay tunnel caps a frame at 1 MB).

The shared reader is `packages/server/src/sessions/parse.ts`: `listSessionFiles`, `parseSessionFile`, `repoOf`,
`normalizeRepo`, `toDigest` and `isInjected`. It has no other server dependency, so the Mac app imports it too.

## The index (principiad)

The index is SQLite in principiad's own database (a new migration):

- `sessions(key PK, machine, cli, session_id, path NULL, mtime_ms, size, title, cwd, repo, started_at, updated_at, turns,
  last_user, body)` plus `sessions_fts` (FTS5 over `title, body`, `tokenize="unicode61 remove_diacritics 2"`, external
  content).
- `key = "<machine>:<cli>:<sessionId>"`. `body` is the user and assistant text joined, capped at 500k chars, with the
  newest text kept.
- Messages for `session.get` are re-read from the file for server sessions. Imported ones are kept in
  `session_messages(key, seq, role, text, at)`, replaced on each import.
- **Incremental indexing.** On startup, and at most once a minute when `session.search` runs, list the files and re-parse
  only those whose `(mtime, size)` changed. Delete rows whose file is gone. Run it in the background, yielding between
  files, so the server stays responsive. `indexing: true` is reported until the first full pass is done.
- **Search.** Every word of the query must match, as an FTS5 prefix query on each word. Quote each token to escape it.
  Results are ranked by bm25, with recent sessions first among equals. With no query, the newest sessions come first.
  The snippet comes from FTS5 `snippet()` with `[[`/`]]` around hits, about 24 tokens. With no query, it is the last
  user message, clipped to 300 chars.
- **projectId.** A server session belongs to the project whose `repoPath` or any worktree path is a prefix of its
  `cwd`. Otherwise, and for imported sessions, it belongs to the project whose normalized `repoUrl` equals `repo`.
- **agentId.** The agent whose `session_id` equals the session's id.
- **Skipped sessions:** files under `~/.claude/projects/*/subagents`, and sessions with no user message.

## Continue (`session.continue`)

- If the session has an agentId and that agent is not ended, refuse with `conflict`. The hint says "it is running as
  agent X", and clients open that agent.
- **A server session** resumes exactly: a new agent in the matched project (or `projectId`), in the project's main
  checkout when cwd is the main checkout, or in a new worktree otherwise. Its `session_id` is the session's id.
  - Claude: the transcript must be found under the new cwd's slug. When the cwd differs, copy
    `<old slug>/<id>.jsonl` into `~/.claude/projects/<slug(new cwd)>/`, where the slug is the cwd with every
    non-alphanumeric character replaced by `-`.
  - The agent starts with `claude --resume <id> -- <prompt>`, or `codex resume <id> -- <prompt>` for Codex.
- **An imported session** cannot be resumed exactly, because its file is on the other machine. A new agent starts in
  the matched project (or `projectId`, which is required when nothing matches; `invalid_args` otherwise), with this
  prompt:
  `<prompt>\n\n---\nContext: this continues a <cli> session from <machine> ("<title>", <cwd>). The conversation so far
  (user and assistant messages, oldest first, tools left out):\n\n<messages>`.
  The messages are clipped from the oldest end to 150k chars.

## Clients

All three clients show the same screen, called **Sessions**:

- A search box with as-you-type search (300 ms debounce), and filter chips: All / Claude / Codex, and one per machine
  from `session.machines`.
- Each row shows the title, the snippet with `[[hits]]` shown bold, the repo or cwd tail, the machine, the CLI, the
  time ago and the number of turns. While the first index runs, a line says "Still reading sessions…".
- Opening a row shows the conversation from `session.get` as bubbles (user on the right, assistant on the left,
  markdown as plain text is fine) and a composer at the bottom ("What should it do next?") with a **Continue** button.
  - If the session has a live `agentId`, the screen shows "Open chat" instead.
  - When no project matches, it shows a project picker.
  - Continue → `session.continue` → navigate to the new agent.
- **Web** (`packages/web`, also the Mac app): a "Sessions" item in the navigation, next to Library.
- **Phone** (`packages/app`): a `sessions.tsx` route reachable from the home screen's menu or header, next to Library,
  with the same look as the Library screen.
