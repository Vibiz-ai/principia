# Principia v2

A lean, server-first agent workspace. One Linux server runs real `claude` and `codex` CLIs in PTYs that survive
crashes and reboots. You drive it from your phone, a web client or the `principia` CLI. You can work with
coworkers' servers through signed, end-to-end encrypted messages. Routines run on cron in their own time zone.

**Get started: [docs/SETUP.md](docs/SETUP.md)** (a relay, a server with one install command, then pair an app).

v2 is a rewrite; Principia v1 (the Electron app) lives in this repo's history (last release 0.4.13).

- Spec and design: [docs/V2.md](docs/V2.md)
- The contract every part codes against: [packages/protocol](packages/protocol)

## Packages

| Package | What it is |
|---|---|
| `packages/protocol` | zod schemas and types: entities, the command registry, HTTP/WS API, events, hooks, relay and session-daemon protocols |
| `packages/daemon` | Session daemon: owns the PTYs, ring buffers, memory caps, handover |
| `packages/server` | `principiad`: commands, SQLite, agents, routines, inbox, approvals, devices, people, backups |
| `packages/cli` | `principia`: the CLI, plus the hook and notify shims |
| `packages/web` | Web client served by principiad |
| `packages/app` | Expo phone app (iOS and Android) |
| `packages/relay` | Relay: tunnel, push, peer mailboxes |
| `packages/importer` | Reads v1's `hive.db` read-only and plans the migration; `principia-import move` moves one routine |
| `packages/e2e` | Tests that span packages (phone tunnel through the relay, the Mac-side import move) |

Section 8 of [docs/V2.md](docs/V2.md) says which package owns which module.

## Develop

Requirements: Node 22.18 or later (TypeScript runs through Node's type stripping, so there is no build step) and
pnpm 10.

```sh
pnpm install
pnpm build       # the web client (packages/web/dist), which principiad serves
pnpm typecheck   # tsc --noEmit in every package
pnpm test        # vitest run in every package, including the end-to-end tests
```

`node packages/server/scripts/smoke-real-claude.ts` runs the real `claude -p "reply with OK"` through the daemon and
principiad (it spends a little Claude usage, so it is not part of `pnpm test`).

## Run on a server

`principia service install` writes two systemd user units (`principia-daemon.service`, `principiad.service`) that
share `%t/principia`; run `loginctl enable-linger <user>` so they start at boot. Settings go in
`~/.config/principia/principiad.env`: `PRINCIPIA_RELAY_URL`, `PRINCIPIA_TAILNET_HOST`/`PRINCIPIA_TAILNET_URL`,
`PRINCIPIA_PRICES`, and for peer requests `bubblewrap` plus `PRINCIPIA_SANDBOX_MODEL_KEYS` (a dedicated, spend-capped
key).

To check one package, run `pnpm --filter @principia/protocol test`.
