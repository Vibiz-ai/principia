# Principia v2: status (2026-12-18)

This page covers what runs today, what is not done, and what the owner does next. Everything listed under "works" was
re-run by an independent check on branch `v2` at `4f621e6`, on the Mac and on the GCP VM `principia` (Ubuntu 24.04,
Node 22, project `vibiz-468100`, zone `europe-west8-b`, no public IP, reached over IAP). Nothing is pushed. `main`
is unchanged.

All agent tests used **stand-in agents** (`packages/e2e/vm/standin-claude.mjs`). The VM has no claude, codex, gh or
Tailscale login yet, so no real model has run on it.

## What works today (with evidence)

### Test suite

| Where | Typecheck | Tests |
|---|---|---|
| Mac (`4f621e6`) | exit 0 | exit 0: protocol 40, importer 22, app 37, web 29, daemon 19, relay 50 (+4 live tests skipped), cli 46, server 143 (+1 skipped, the bwrap sandbox test is Linux only), e2e 6 |
| VM, user `lautaro` (`4f621e6`) | exit 0 | exit 0: protocol 40, app 37, importer 22, daemon 19, cli 46, web 29, relay 50 (+4 skipped), server 144, e2e 6 |

### M1 on the VM, against the installed services

The services were set up with `principia service install --start` and run as systemd user units of `lautaro`, with
linger on: `principia-daemon@main` and `principiad`. Both are enabled and active. principiad listens on
`127.0.0.1:7433` only, plus its unix socket. `GET /` serves the web client.

`packages/e2e/m1-vm.sh config setup a b d e f f-restore restore` was re-run and exited 0 (`M1_EXIT=0`):

- **a. 3 workers run at once.** There were 3 live PTY processes on 3 worktrees, with ports 41025, 41026 and 41027.
  Each ran in its own `principia-agt_….scope` with `MemoryMax=1073741824`. Each reported `idle -> busy -> idle` on
  `/v1/stream`.
- **b. Killing principiad mid-task loses nothing.**
  - All 3 PTYs stayed alive in the daemon while principiad was dead.
  - systemd restarted principiad (pid 17083 -> 17678, `NRestarts=1`). All 3 agents kept their process and stayed
    `busy`.
  - The replay from offset 0 was consecutive (ticks 0..63, 0..62 and 0..61), and the start line appeared once.
  - principiad's own terminal logs had no gap and no double.
  - Input typed after the restart reached the agent.
- **d. Memory cap.** A stand-in with `memoryMaxMb 256` tried to allocate 1 GB. It was killed at 192 MB as
  `failed/memory_cap`, and the daemon logged `{"signal":9,"oom":true}`. The other two agents kept ticking (85 -> 92
  and 83 -> 91).
- **e. Peer sandbox (bwrap).** A coworker's request ran in real bubblewrap (pid 1 in its namespace is
  `/usr/bin/bwrap`).
  - It got `ENOENT` for `~/Projects`, a decoy `.env`, `~/.ssh`, `~/.claude`, the project checkout and its `.env`,
    and principiad's database.
  - Writing to `/usr` failed with `EROFS`.
  - It could see `/work/docs/shared.md` and write to `/work`.
  - Its env held only `COLORTERM HOME LANG PATH PRINCIPIA_AGENT_ID PRINCIPIA_TOKEN PRINCIPIA_URL PWD TERM`.
  - A write to `$HOME/peer-wrote.txt` succeeded only inside the sandbox's own tmpfs. No such file exists on the host
    (checked with `find / -xdev`).
  - The sandbox needs the AppArmor profile `/etc/apparmor.d/principia-bwrap`
    (`packages/server/systemd/apparmor/principia-bwrap`). The system-wide user-namespace restriction stays on.
- **f. Daemon upgrade handover.**
  - The old daemon (pid 12444) retired to `daemon-v2-retired-12444.sock`, and the new build (pid 18136) took the main
    socket.
  - An agent on the old daemon still answered through principiad.
  - A launch during the handover spawned exactly once, on the new daemon.
  - The old daemon exited after its last process.
  - `f-restore` handed the daemon role back to `principia-daemon@main`.
  - The "second build" is a copy of the same commit, so this shows the handover works, not that two versions work
    together.
- **restore.** `principiad.env` was put back (there is none, so principiad uses `claude` on PATH). principiad and
  the daemon are active.

**c. Reboot resume** was not re-run by the independent check: a reboot also restarts Orca on the same VM. The
earlier run's results are still on the VM, and they match the claim:

- The journal shows boots `2e8e78de` (ended 06:36:08) and `a0789531` (started 06:36:20).
- At 06:36:44 the daemon started `…-g2-….scope` (generation 2, `--resume`) for the two agents that were mid-task. Their
  `term-g2.log` holds "The server restarted while you were working".
- The idle agent is `interrupted` ("the server restarted").

### Relay (Cloud Run)

The relay runs at `https://principia-relay-549042264640.europe-west8.run.app`, service `principia-relay` in
`europe-west8`.

- **Health:** `GET /v1/health` returned `{"ok":true,"v":1,"rev":"principia-relay-00006-4nn"}` with HTTP 200.
- **Auth:** an unsigned mailbox call gets 401.
- **Live tests:** `RELAY_LIVE_URL=… vitest run test/live.test.ts` passed 4/4 in 20.8 s. They cover the tunnel with
  ticket gating and a revoked device, push register and unregister, and mailbox signatures with the 120/h limit.
- **Service config:** min 1 / max 2 instances, CPU always on, session affinity, a 3600 s timeout, concurrency 1000,
  1 vCPU and 512Mi. It runs as its own service account, `principia-relay@…`. The image is
  `europe-west8-docker.pkg.dev/vibiz-468100/principia/relay:v3`.

The redeploy redial (principiad moving to a new revision) and the Linux phone ⇄ relay ⇄ principiad tunnel were
reported by the relay work, but the independent check did not re-run them by hand. They are covered by the e2e tests
(`packages/e2e`), which pass.

### Fixes from this check

- `4f621e6`: principiad no longer fails to start when `PRINCIPIA_TAILNET_HOST` is set but that address does not
  exist yet (boot before tailscaled, or Tailscale logged out).
  - Before, `listen()` threw `EADDRNOTAVAIL`, so principiad crash-looped under `Restart=always` and could hit the
    systemd start limit.
  - Now it serves loopback and the socket, logs a warning and binds the tailnet address every 5 s until it appears.
  - The regression test (`http.test.ts`) fails on the old code.

## Update 2026-12-18 evening: real agents on the VM

- **Logins done:** Tailscale (`principia.tailfb4938.ts.net`, `100.101.251.1`), Claude, gh (HTTPS, gh is git's
  credential helper) and vibiz. Codex is not logged in, on purpose.
- **principiad.env is set:** tailnet host and URL, relay URL and `PRINCIPIA_PERMISSION_MODE=auto`. The journal shows
  `relay tunnel up`, and `/v1/health` answers on the tailnet address.
- **Real agents (Claude Code 2.1.352):**
  - `packages/server/scripts/smoke-real-claude.ts` passed (busy, idle, done; transcript `OK`).
  - 3 interactive agents in 3 new worktrees each wrote and ran a file. The files ran correctly afterwards.
  - principiad got SIGKILL 30 s into a real agent's turn. The agent finished all its steps, and its transcript and
    log were complete.
- **Bug found by real agents, fixed (`e7c9104`):** a new worktree stopped at Claude Code's folder-trust prompt.
  principiad now marks each project's repo trusted in `~/.claude.json`, which covers all of its worktrees.
  `agent.launch` takes `permissionMode` (server default `PRINCIPIA_PERMISSION_MODE`). A worker always runs with its
  parent's mode.
- **`$ARTIFACTS_DIR` (`1590750`):** most v1 prompts save their output there. Each agent now gets its own folder,
  `~/.principia/artifacts/<agent id>`.
- **First v1 routine in v2:** "Weekly company review" for Papeleoya (`rtn_01MA542HQ00VHH665V7V8DQVXR`, Fridays 16:00
  Europe/Rome). It was created from the importer plan, with `importedFrom` and v1's last fire time. A manual run
  finished in about a minute for $0.81 and wrote `weekly-evidence.md` and `company-review.md`. v1 0.4.12 has no
  CLI launcher (`run/bin/principia` does not exist), so `import routine` cannot turn v1 off. The owner turns the v1
  schedule off in the v1 app.
- **A failed launch no longer leaks:** its new worktree and branch are thrown away, so a retry leaves one agent and
  one worktree. The failed attempt stays in history as `failed`.
- **Relay:** runs at `--max-instances=1`.
- **Cleanup done:** the test projects are archived, and `~/m1`, `~/principia-v2-gaps` and `~/real-m1` are removed.

## What is not done

- **Phone app:** an iOS Release build is in progress (`packages/app/ios`, team 49N6AJM729, bundle
  `ai.vibiz.principia.v2dev`). It needs a pnpm patch to `expo-modules-jsi` because Xcode 26.2's Swift 6 checker is
  stricter (see `patches/`). Pairing needs the iPhone on the tailnet once.
- **Real Claude hooks inside the peer sandbox:** these are untested. They need `PRINCIPIA_SANDBOX_RO_BINDS` and
  `PRINCIPIA_SANDBOX_MODEL_KEYS`.
- **Artifacts are only on disk:** the web client and the phone app do not list `$ARTIFACTS_DIR` files yet.
- **Codex:** it is not logged in, and Codex token usage is not counted against budgets.
- **Guest links** work on the tailnet only.
- **Real push** has not been tested (`EXPO_ACCESS_TOKEN` is not set).
- **Relay database:** it is Neon in us-east-1, which adds about 100 ms.
- **Socket owner token:** it stops accidental escalation, not a hostile agent running as the same user.
- **Install path:** the unit comments say `/opt/principia`, but the services run from `~/principia-v2`. Run
  `pnpm build` after each update.
- **v1 routines:** 22 clean ones are still on v1, and 4 need a human.

## Next steps for the owner

### 1. Logins on the VM

Get a shell on the VM:

```sh
gcloud compute ssh principia --zone europe-west8-b --project vibiz-468100 --tunnel-through-iap
```

Then run these logins (`~/LOGINS.md` on the VM has the same list):

```sh
sudo tailscale up --ssh                      # as lautaro_vibiz_ai (needs sudo)
sudo -iu lautaro
claude            # then /login
codex login --device-auth
gh auth login && gh auth setup-git
```

### 2. Point principiad at the tailnet and the relay

Do this as `lautaro`:

```sh
TS=$(tailscale ip -4)
cat > ~/.config/principia/principiad.env <<EOF
PRINCIPIA_TAILNET_HOST=$TS
PRINCIPIA_TAILNET_URL=http://$TS:7433
PRINCIPIA_RELAY_URL=https://principia-relay-549042264640.europe-west8.run.app
EOF
chmod 600 ~/.config/principia/principiad.env
cd ~/principia-v2 && pnpm build              # fresh web client
systemctl --user restart principiad
journalctl --user -u principiad -n 20        # expect "principiad listening" and "relay tunnel up"
curl -s http://$TS:7433/v1/health
```

The ufw firewall already allows `tailscale0`. Do not open GCP firewall ports.

### 3. Real-agent smoke test

```sh
cd ~/principia-v2 && node packages/server/scripts/smoke-real-claude.ts   # spends a little Claude usage
```

### 4. Pair the phone and the Mac browser

1. Build the phone app (`packages/app`) as a development build on the iPhone. Expo Go is not enough, because the app
   uses the secure store, Face ID and native push. Put the iPhone on the same tailnet.
2. On the VM, run `principia device pair start --name iphone`. It prints a `principia://pair?d=…` link, valid for
   5 minutes and one use. Open it on the phone, or make a QR from it. The phone completes pairing over
   `PRINCIPIA_TAILNET_URL`, and then uses the relay tunnel first.
3. For the Mac browser, open `http://<tailnet IP>:7433/`, run `principia device pair start --name mac` on the VM and
   paste the link. To use the CLI on the Mac, run `principia login --url http://<tailnet IP>:7433 --auth-token
   <device token>`.

### 5. Move the first routine

Moves run on the Mac, where v1 runs. Each move enables the routine in v2 and disables it in v1 in the same
operation.

1. Look at the read-only plan:

   ```sh
   node packages/importer/src/cli.ts "$HOME/Library/Application Support/Hive/hive.db"
   ```

   Add `--json` to see the schedule ids.

2. On the VM, add the routine's repo as a project. principiad can clone it (this needs gh), or you can point it at
   a checkout that is already there:

   ```sh
   principia project add --name <name> --repo-url <git URL>
   # or
   principia project add --name <name> --path <repo on the VM>
   ```

   Note the project id, and set its env keys with `principia project env set`.

3. Pick one simple, low-risk schedule that is not one of the four "needs a human" ones. Move it:

   ```sh
   node packages/importer/src/cli.ts move "$HOME/Library/Application Support/Hive/hive.db" \
     --schedule <sch_…> --project <prj_…> --url http://<tailnet IP>:7433 --token <device token> \
     --path-map <Mac repo path>=<VM repo path>
   ```

4. Check it with `principia routine list`, then `principia routine run <id>`. Watch it on the phone for a day before
   you move the next one.

### 6. Cleanup when M1 is no longer needed

Delete these on the VM:

- `~/m1`
- `~/principia-v2-gaps`
- the `m1-*` worktrees under `~/.principia/worktrees` (with `principia worktree remove`, which needs Face ID approval)
