# @principia/relay

The relay from `packages/protocol/src/relay.ts`: tunnel splicing (phone <-> principiad, end-to-end encrypted, the relay
sees serverId / deviceId / conn ids only), content-free Expo pushes, and peer mailboxes (signed + encrypted envelopes,
7-day retention, 120/h per sender->recipient pair, 256 KB cap, bad signatures refused).

## Run

- `node src/main.ts` — everything on one port (HTTP + WebSocket tunnel + hourly purge). Env: `PORT` (8080), `HOST`
  (0.0.0.0), `DATABASE_URL` (Postgres) or `RELAY_SQLITE_PATH` (SQLite; in-memory when neither is set),
  `EXPO_ACCESS_TOKEN` (optional), `CRON_SECRET` (optional, enables `GET /v1/cron/purge`).
- `pnpm test` — SQLite and a real in-process Postgres (PGlite) for the store; a real relay on a random port for the
  tunnel.

## Deploy (thelastapi) — not done yet

thelastapi hosting runs server code as request functions: **WebSocket servers do not run there**. So:

- **Push + mailbox + purge cron** deploy to thelastapi as a Hono function: `pnpm --filter @principia/relay
  bundle:function` writes `.deploy/` (bundled `src/index.js`, `package.json`, `vibiz.json` with
  `"framework": "hono"` and the hourly purge cron). Then, with a project created for it (`vibiz init principia-relay
  --resources hosting,database`, which adds `project_id` to the vibiz.json) run `vibiz deploy` in `.deploy/`. Postgres
  comes from the project's `DATABASE_URL`; tables are created on first request.
- **The tunnel** needs the long-running `src/main.ts` on a host that runs servers, pointed at the same `DATABASE_URL`
  (so serverId key bindings are shared). Until then phones use the Tailscale fallback.

## Auth

Every HTTP request carries `X-Principia-Key/At/Sig`: Ed25519 over
`relayAuthString(method, relayAuthTarget(url), at, sha256hex(raw body))` — the target is the pathname **plus** its
`?query` (a paged mailbox GET signs its `?cursor=`) — with `at` within 60 s. A serverId must be
`base64url(sha256(key))[0..22]` of the key that presents it (push register/send, tunnel hello), so nobody can claim
another server's id; it is also bound to that key in the store. The tunnel `hello` signs `helloSigningString(at,
sha256hex(serverId))` (protocol relay.ts). Phones are not authenticated by the relay: the hs1/hs2 handshake proves the
device to principiad, which closes any conn that fails it or sends no frame that decrypts within 30 s. The relay
closes a phone conn the server has not answered within 15 s and allows at most 8 phone conns per client address per
server (64 in all).
