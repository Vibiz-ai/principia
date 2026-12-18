# Principia v2

A lean, server-first agent workspace. One Linux server runs real `claude` and `codex` CLIs in PTYs that survive
crashes and reboots. You drive it from your phone, a web client or the `principia` CLI. You can work with
coworkers' servers through signed, end-to-end encrypted messages. Routines run on cron in their own time zone.

This branch (`v2`) is a rewrite. Principia v1 (the Electron app) lives on `main` and in this branch's history.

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
| `packages/importer` | Reads v1's `hive.db` read-only and plans the migration |

Each package appears here once it exists. Section 8 of [docs/V2.md](docs/V2.md) says which package owns which module.

## Develop

Requirements: Node 22.18 or later (TypeScript runs through Node's type stripping, so there is no build step) and
pnpm 10.

```sh
pnpm install
pnpm typecheck   # tsc --noEmit in every package
pnpm test        # vitest run in every package
```

To check one package, run `pnpm --filter @principia/protocol test`.
