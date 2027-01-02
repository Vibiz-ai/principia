# Principia v2: status (2026-12-28)

What runs today, what is left, and what only the owner can do. v2 was merged into `main` on 2026-12-22 (PR #206);
`main` is v2 now. Setting up a new server: [SETUP.md](SETUP.md).

## Running now

| Piece | Where | State |
|---|---|---|
| principiad + session daemon | GCP VM `principia` (vibiz-468100, europe-west8-b), systemd user units of `lautaro`, no public IP | live, real Claude agents |
| Relay | Cloud Run `principia-relay` (europe-west8), image `relay:v11` | live; also serves the browser client at `/` |
| Phone app | iPhone, bundle `ai.vibiz.principia.v2dev`, paired through the relay | installed (Release build) |
| Mac app | `/Applications/Principia 2.app` (packages/desktop, Developer ID signed, not notarized) | installed; VM through the relay, or agents on this Mac |
| Browser | the relay URL, paired once per browser | works; risky approvals still need the phone |

Logins on the VM (checked with `principia account list`): Claude Code (until 2027-01-16), GitHub (`lausuarez02`,
git over HTTPS), vibiz. Codex is not logged in, by choice. Any of them can be (re)done from the phone or the Mac app:
Connections → Logins.

## What the owner can do from the phone or the Mac

- **Chats**: "Needs you" first (approvals with a note → "Deny and send", questions, coworker requests), then working
  and earlier agents. Messages show at once (Sending / Queued / Not sent → retry).
- **Live replies**: Claude's text shows line by line as it writes it (its `MessageDisplay` hook), as formatted text
  (headings, lists, tables, code). Agents started before this was deployed show text per message until relaunched.
- **Voice**: the microphone in the message box records, the server writes it down in the language spoken (Spanish and
  English mixed is fine), and the text lands in the box to read before sending. Needs `PRINCIPIA_GOOGLE_API_KEY`
  (a key limited to the Gemini API) in `principiad.env`, else the server's vibiz login is used; `PRINCIPIA_VOICE_WORDS` adds names
  to spell right (project names are always given).
- **Pictures**: attach, paste or drop them in the message box; on the phone from the library, the camera or the
  clipboard. They are kept on the VM for 90 days (`~/.principia/images`) and the agent opens the file.
- **Terminal or chat**: a running chat opens in its terminal; Connections (Settings on the phone) can make it open as
  chat, per device. The device in front sets the terminal's size.
- **Chat names**: a chat nobody named takes the title Claude Code gives its session (Codex has none: the first words stay).
  A name you choose stays. Rename: click the name on top, or right-click a chat in the sidebar (Rename, Pin, Done).
- **Chat menu** (long-press, or the header): rename, picture (a routine's picture carries to its next runs),
  stop / resume.
- **Pin** a chat (own section under "Needs you"); **Later**: send a message at a time (clock by Send);
  **Repeat…**: turn a chat into a routine (every day / weekdays / weekly / every N hours).
- **Library**: what finished agents produced, by day: their reports, branches and links (PRs, issues).
- **Schedule**: 7-day strip, enable / pause, run now, last run.
- **Apps** (Connections, on the Mac and in the browser): connect Linear, Notion, thelastapi… once for every agent, Claude and Codex, or
  any MCP server by its address. principiad signs in and keeps the login (`server/src/connectors.ts`); agents reach the app at
  `/v1/mcp/<slug>` with their own token. The sign-in comes back through the relay (`/oauth/callback`), which cannot use it: the PKCE
  verifier stays on the server. Slack takes only a workspace's own app: the owner makes it from a filled-in page and pastes its
  client id and secret. New chats get it; an open one after Stop and Resume. Not for sandboxed agents. Only finish a sign-in
  you started yourself: like any device login, a link somebody else sends you would connect your account to their server.
- **Connections**: how big the VM is and how full (CPU, RAM, disk, machine type), logins on the server, devices (pair by QR or link, revoke), coworkers (invite link or code, join,
  remove), this server.
- **Guest links** (share a chat): Watch (read-only) or Work here (may message that one agent), with an expiry, revocable.
  On a server reachable only through the relay the link is `https://<relay>/guest#t=…&s=…&g=…&k=…`: the relay serves
  the page, the guest reaches the server inside the same E2E tunnel as devices, and every secret stays in the
  fragment, so the relay sees routing ids and ciphertext only. `PRINCIPIA_SHARE_BASE` (a public principiad address)
  still gives direct `/guest/s/<id>#<token>` links.
- **Wide windows** (Mac app, desktop browser): the chats are the sidebar (what needs you first; finished ones folded; ⌘K
  searches), and the middle is the message box for a new chat (project, model, worktree, permissions) or the open chat.
  Narrow windows keep the chat list and the drawer.
- **A VM from us**: "Principia Cloud" on the first run opens our separate, private service in the browser (invite only); it hands
  back a `principia://pair` link, which the Mac app now opens. The home screen asks for the Claude login and a project until
  both are there.
- **First run**: the Mac app asks where agents run, in the cloud (a VM; recommended, so first) or on this Mac (no VM). Only
  the cloud goes on to getting a VM or pairing with one; a browser starts there.
- **Mac app only**: VM / This Mac switcher; "Run agents on this Mac" (off by default) starts a server inside the app
  that uses the Mac's own CLI logins. Dock badge and notifications cover both servers.

**Push notifications**: every new inbox item nudges each paired phone with a fixed "Principia: Something needs you"
and the unresolved count as the badge; a tap opens the inbox. The phone registers its native APNs token on launch and
after pairing (and again on reconnect if that failed); principiad stores it at the relay, and the relay sends straight
to Apple (HTTP/2, token auth with the owner's .p8 key). No names, ids or text go to Apple. The development-signed app
has sandbox tokens; the relay tries its default environment (`APNS_ENV`, sandbox) and falls back to the other on
`BadDeviceToken`. A token Apple drops is removed at the relay and the device stops being pushed until it registers
again.

Security notes: presence proofs (Face ID) are accepted only from phones, never from a browser or the Mac app. The
relay only carries ciphertext. The Mac app keeps its keys in the macOS Keychain; a browser keeps them in
localStorage.

## Seeing what people see

- The apps report what was on screen to their own server (`packages/link/src/reporter.ts` -> `client.report`): failed and
  slow calls, crashes, lost connections, and how long a message took to show and to be answered. Never what was written.
  Read it with `principia client log --problems` (without the flag: every measured time too). It is
  `~/.principia/client-log.jsonl` on the server and goes nowhere else.
- `packages/server/test/e2e/screen.test.ts` opens the real web app in Chrome against an agent as slow as the real one and
  looks at every frame: a message must be there at once and stay. Run it after `pnpm build`.

## Not done

- **v1 routines stay in v1** (the owner's call, 2026-12-22). The three trial copies on the VM are paused.
- **Push to the phone needs an APNs key (owner only).** At developer.apple.com → Certificates, IDs & Profiles →
  Keys → **+**, name it, tick **Apple Push Notifications service (APNs)**, Continue → Register, then **Download** the
  `AuthKey_<KEYID>.p8` (Apple lets you download it once; keep it safe) and note the 10-character Key ID. Then, from the
  repo root: `packages/relay/deploy/set-apns.sh ~/Downloads/AuthKey_<KEYID>.p8 <KEYID>` (stores it in Secret Manager
  `principia-relay-apns-key`, lets the service account read it, sets `APNS_KEY_P8` + `APNS_KEY_ID` on
  `principia-relay`). The relay image (since v7) already has the APNs sender; until the key is set it logs
  `apns not configured` and sends nothing.
- Codex login on the VM (owner's call).
- Mac app notarization (needed only to give the app to other Macs).
- Phone app on TestFlight, so others install it from a link (needs an App Store Connect app record).

## Deploying

- Server: export `main` to the VM's `~/principia-v2`, `pnpm install && pnpm build`, then
  `systemctl --user restart principiad` as `lautaro`.
- Relay: `packages/relay/README.md` (Cloud Build + `gcloud run deploy`, next tag `v12`).
- Mac app: `pnpm --filter @principia/desktop dist && node packages/desktop/scripts/install.mjs`.
- Phone: `expo prebuild --clean`, `pod install`, `xcodebuild` Release, `devicectl device install app`.
