# @principia/relay

The relay from `packages/protocol/src/relay.ts`: tunnel splicing (phone <-> principiad, end-to-end encrypted, the relay
sees serverId / deviceId / conn ids only), content-free pushes straight to Apple (APNs), and peer mailboxes (signed + encrypted envelopes,
7-day retention, 120/h per sender->recipient pair, 256 KB cap, bad signatures refused).

## Run

- `node src/main.ts` — everything on one port (HTTP + WebSocket tunnel + hourly purge). Env: `PORT` (8080), `HOST`
  (0.0.0.0), `DATABASE_URL` (Postgres) or `RELAY_SQLITE_PATH` (SQLite; in-memory when neither is set),
  `APNS_KEY_P8` + `APNS_KEY_ID` (the APNs .p8 key; without them pushes fail softly with a log line), `APNS_TEAM_ID`
  (49N6AJM729), `APNS_TOPIC` (ai.vibiz.principia.v2dev), `APNS_ENV` (sandbox | production, default sandbox), `CRON_SECRET` (optional, enables `GET /v1/cron/purge`), `RELAY_TRUST_PROXY=1`
  (per-address caps use the last `X-Forwarded-For` entry; set in the image for Cloud Run).
- `RELAY_VMS` (optional): `{"<serverId>": {"project", "zone", "name"}}`, the Google Cloud VMs whose size the app may change
  (Connections → Your VM → Change size). The relay turns the VM off, changes it and turns it on again; if the new size is
  not available it goes back to the old one. A server can only change the VM listed under its own id. The relay's service
  account needs a role with `compute.instances.{get,start,stop,setMachineType}`, bound **on that VM only**.
- `RELAY_WEB_DIR` (optional): the built web client (`packages/web/dist`) served at `/` (static files, SPA fallback,
  `no-cache` index.html, immutable `/assets/*`, a strict CSP whose `connect-src` is this origin and its `wss://`).
  A browser with no Tailscale opens the relay URL, sees `/v1/health` answer like a relay, and talks to principiad
  through the same E2E tunnel as the phone (pairing too). Every `/v1/*` route and the tunnel WebSocket are untouched.
  The image sets `RELAY_WEB_DIR=/app/web`.
- `pnpm build` — the web client, then the container bundle (`.container/relay.mjs` + `.container/web/`).
- `pnpm test` — SQLite and a real in-process Postgres (PGlite) for the store; a real relay on a random port for the
  tunnel.

## Deploy (Google Cloud Run) — live

thelastapi hosting runs request functions and cannot hold WebSockets, so the whole relay (`src/main.ts`) runs as a
container on Cloud Run:

- **Service** `principia-relay`, project `vibiz-468100`, region `europe-west8`:
  https://principia-relay-549042264640.europe-west8.run.app — `--min-instances=1 --max-instances=2 --timeout=3600
  --concurrency=1000 --session-affinity --cpu=1 --memory=512Mi --no-cpu-throttling`, service account
  `principia-relay@vibiz-468100.iam.gserviceaccount.com`, public through `--no-invoker-iam-check` (the org policy
  forbids `allUsers`; the relay authenticates every caller itself).
- **Image** `europe-west8-docker.pkg.dev/vibiz-468100/principia/relay:<tag>`, built by Cloud Build from
  `deploy/Dockerfile` (a one-file esbuild bundle plus the built web client, `pnpm --filter @principia/relay build`):
  `gcloud builds submit --project vibiz-468100 --region europe-west8 --config packages/relay/deploy/cloudbuild.yaml
  --ignore-file packages/relay/deploy/.gcloudignore --substitutions _TAG=<tag> .` (from the repo root), then
  `gcloud run deploy principia-relay --image …:<tag>` (same flags as above).
- **Postgres** is the dedicated thelastapi project `principia-relay` (`prj_01ma3ws3g2j3zap1h1tj11`, its own database,
  nothing else in it). Its `DATABASE_URL` lives only in Secret Manager (`principia-relay-database-url`, readable by the
  relay's service account) and reaches the container as an env var at run time; it is not in the image.
- **APNs key**: Secret Manager `principia-relay-apns-key` (the .p8), reaching the container as `APNS_KEY_P8`, with
  `APNS_KEY_ID` as a plain env var. The owner sets both with `deploy/set-apns.sh <AuthKey_XXXX.p8> <KEY_ID>`.
- **Push** (`src/apns.ts`): only `apns` tokens register (`fcm` / `expo` get 422; a stored token of another provider is
  dropped on its next send). HTTP/2 to `api.push.apple.com` / `api.sandbox.push.apple.com`, an ES256 provider token
  renewed every 45 min, `apns-push-type: alert`, priority 10, payload `{aps:{alert:{title:"Principia",body:"Something
  needs you"},sound:"default",badge}}` and nothing else. Default environment `APNS_ENV`; on `BadDeviceToken` the other
  one is tried and remembered per token; 410 or `BadDeviceToken` in both = unregistered (the token is dropped). Logs
  carry a short token hash at most.
- **WebSockets on Cloud Run** live at most `--timeout` (1 h), and an instance restart drops them: both ends redial on
  their own (principiad's `RelayTunnel` with backoff, re-sending its device tickets; the phone's tunnel transport
  reconnects on the next call and its event stream with backoff). A **redeploy** does not drop an open socket: the old
  revision keeps it while new phones reach the new revision. So the relay says its revision (`K_REVISION`) in
  `welcome` and `/v1/health`, and principiad checks `/v1/health` every minute and redials when its socket sits on an
  older revision. `packages/e2e` tests both.
- **Two instances**: tunnel splicing is in memory, so a phone must land on the instance that holds its server's socket.
  With concurrency 1000 Cloud Run keeps one instance for this load; if it ever runs two, a phone that lands on the
  other one is told `offline` and falls back to Tailscale until it retries. Use `--max-instances=1` to rule that out.
- **Live tests**: `RELAY_LIVE_URL=<url> pnpm --filter @principia/relay exec vitest run test/live.test.ts` (fresh random
  identities, no real push).

The function bundle (`bundle:function`, `.deploy/`, `vibiz.json`) is kept for hosting push + mailbox as thelastapi
request functions, but it is not deployed: the Cloud Run service serves everything.

## Auth

- **Server HTTP requests** (push, mailbox) carry `X-Principia-Key/At/Sig`: Ed25519 over
  `relayAuthString(method, relayAuthTarget(url), at, sha256hex(raw body))` — the target is the pathname **plus** its
  `?query` (a paged mailbox GET signs its `?cursor=`) — with `at` within 60 s of the relay's clock.
- **serverId = its key.** A serverId must equal `base64url(sha256(key))[0..22]` of the key that signs the request or
  the tunnel `hello`. Nothing is bound on first use and there is no server table: the id is derived from the key, so
  nobody can claim another server's id.
- **Tunnel hello** signs `helloSigningString(at, sha256hex(serverId))` (protocol relay.ts).
- **Phones** prove a relay ticket before they get a slot: their first message is `{t:'auth', ticket}`, where the
  ticket is HKDF over X25519(device box key, server box key) (protocol relay.ts). principiad sends the relay the
  SHA-256 of every paired, unrevoked device's ticket (`{t:'devices'}`, on welcome and on every device change); a phone
  with no matching ticket is closed (4003) and the server never hears of it, and a device that leaves the list loses
  its open conns. Until it proves its ticket a phone holds only a socket (at most 16 such per address, 5 s to prove).
  After that: at most 64 phones per server, 8 per address and 4 per device, and a conn the server has not answered
  within 15 s is closed. The hs1/hs2 handshake still proves the device to principiad, which closes any conn that
  fails it or sends no frame that decrypts within 30 s.
- **Mailbox**: the envelope's Ed25519 signature is checked, only `from` may put it, only the recipient may read or ack,
  120 envelopes per hour per sender-recipient pair, 256 KB each, 7-day retention.
