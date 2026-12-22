# Principia v2: status (2026-12-19)

What runs today, what is left, and what only the owner can do. Branch `v2` on Vibiz-ai/principia; `main` is still v1
and is not touched until cutover.

## Running now

| Piece | Where | State |
|---|---|---|
| principiad + session daemon | GCP VM `principia` (vibiz-468100, europe-west8-b), systemd user units of `lautaro`, no public IP | live, real Claude agents |
| Relay | Cloud Run `principia-relay` (europe-west8), image `relay:v4` | live; also serves the browser client at `/` |
| Phone app | iPhone, bundle `ai.vibiz.principia.v2dev`, paired through the relay | installed (Release build) |
| Mac app | `/Applications/Principia 2.app` (packages/desktop, Developer ID signed, not notarized) | installed; VM through the relay, or agents on this Mac |
| Browser | the relay URL, paired once per browser | works; risky approvals still need the phone |

Logins on the VM (checked with `principia account list`): Claude Code (until 2027-01-16), GitHub (`lausuarez02`,
git over HTTPS), vibiz. Codex is not logged in, by choice. Any of them can be (re)done from the phone or the Mac app:
Connections → Logins.

## What the owner can do from the phone or the Mac

- **Chats**: "Needs you" first (approvals with a note → "Deny and send", questions, coworker requests), then working
  and earlier agents. Messages show at once (Sending / Queued / Not sent → retry).
- **Chat menu** (long-press, or the header): rename, picture (a routine's picture carries to its next runs),
  stop / resume.
- **Pin** a chat (own section under "Needs you"); **Later**: send a message at a time (clock by Send);
  **Repeat…**: turn a chat into a routine (every day / weekdays / weekly / every N hours).
- **Library**: what finished agents produced, by day: their reports, branches and links (PRs, issues).
- **Schedule**: 7-day strip, enable / pause, run now, last run.
- **Connections**: logins on the server, devices (pair by QR or link, revoke), coworkers (invite link or code, join,
  remove), this server.
- **Guest links** (share a chat): Watch (read-only) or Work here (may message that one agent), with an expiry, revocable.
  On a server reachable only through the relay the link is `https://<relay>/guest#t=…&s=…&g=…&k=…`: the relay serves
  the page, the guest reaches the server inside the same E2E tunnel as devices, and every secret stays in the
  fragment, so the relay sees routing ids and ciphertext only. `PRINCIPIA_SHARE_BASE` (a public principiad address)
  still gives direct `/guest/s/<id>#<token>` links.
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

## Not done

- **v1 routines**: trial running since 2026-12-19. On the VM: Weekly company review for Papeleoya, Llclatam and
  Principia (Fridays 16:00 Rome). The owner switches them off in v1's own window (the installed v1 build has no
  `principia` CLI, so `principia-import move` cannot disable them there); check hive.db read-only afterwards. The
  other 19 ready routines, plus the 4 code reviews as one-agent reviews, move after the trial.
- **Push to the phone needs an APNs key (owner only).** At developer.apple.com → Certificates, IDs & Profiles →
  Keys → **+**, name it, tick **Apple Push Notifications service (APNs)**, Continue → Register, then **Download** the
  `AuthKey_<KEYID>.p8` (Apple lets you download it once; keep it safe) and note the 10-character Key ID. Then, from the
  repo root: `packages/relay/deploy/set-apns.sh ~/Downloads/AuthKey_<KEYID>.p8 <KEYID>` (stores it in Secret Manager
  `principia-relay-apns-key`, lets the service account read it, sets `APNS_KEY_P8` + `APNS_KEY_ID` on
  `principia-relay`). The relay also needs the image with the APNs sender (next tag `v5`, see Deploying). Until then
  the relay logs `apns not configured` and sends nothing.
- Codex login on the VM (owner's call).
- Mac app notarization (needed only to give the app to other Macs).
- Cutover (`main` becomes v2, v1 retired): only on the owner's explicit go.

## Deploying

- Server: export branch `v2` to the VM's `~/principia-v2`, `pnpm install && pnpm build`, then
  `systemctl --user restart principiad` as `lautaro`.
- Relay: `packages/relay/README.md` (Cloud Build + `gcloud run deploy`, next tag `v5`).
- Mac app: `pnpm --filter @principia/desktop dist && node packages/desktop/scripts/install.mjs`.
- Phone: `expo prebuild --clean`, `pod install`, `xcodebuild` Release, `devicectl device install app`.
