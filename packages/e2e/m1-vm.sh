#!/usr/bin/env bash
# M1 milestone run on the real Linux server (the GCP VM "principia", Ubuntu 24.04), against the INSTALLED services:
# `principia service install --start` (principia-daemon@main + principiad as systemd user units, linger on).
# Run it as the service owner (the user whose units they are). Agents are stand-ins (vm/standin-claude.mjs) that
# report state only through `principia hook`, so no model login or usage is needed.
#
#   packages/e2e/m1-vm.sh all          setup, a, b, c-pre, then stops: reboot the machine (sudo reboot), then
#   packages/e2e/m1-vm.sh after-reboot c-post, d, e, f, f-restore, restore
#   packages/e2e/m1-vm.sh <step>       one step: config | setup | a | b | c-pre | c-post | d | e | f | f-restore | restore
#
#   config     points principiad at the stand-in agent (PRINCIPIA_CLAUDE_BIN in ~/.config/principia/principiad.env,
#              the previous file kept as principiad.env.m1-backup) and restarts principiad (agents are untouched)
#   a          3 workers on 3 new worktrees of a test project run at once and report states over /v1/stream
#   b          SIGKILL principiad mid-task: the PTYs live on in the daemon; after systemd restarts it all 3 reattach
#              with full replay (consecutive ticks from 0, nothing lost or doubled) and stay drivable
#   c-pre      w1, w2 mid-task, w3 idle; then reboot the machine
#   c-post     services came back by themselves; w1, w2 resumed (--resume + the restart note); w3 interrupted/reboot
#   d          memoryMaxMb 256 + a 1 GB allocation: the hog dies alone (memory_cap), the other two keep running
#   e          a coworker's request runs sandboxed through bwrap (packages/server/test/e2e/peer-sandbox.test.ts):
#              it cannot read ~/Projects, the project checkout or any .env, and writes only its shared worktree
#   f          daemon upgrade handover: a second daemon build starts with --retire-current; new spawns go to it, old
#              agents stay reachable, the old daemon exits after its last process
#   f-restore  hands the daemon role back to principia-daemon@main (build b exits after its agent)
#   restore    puts principiad.env back and restarts principiad
#
# Needs: node >= 22.18, the repo installed (pnpm install), bubblewrap with user namespaces allowed for it (on Ubuntu
# 24.04: packages/server/systemd/apparmor/principia-bwrap, see its header), systemd user units + linger.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
export PATH="$HOME/.local/bin:$PATH"
export M1_DIR="${M1_DIR:-$HOME/m1}"
export M1_BUILD_B="${M1_BUILD_B:-$M1_DIR/build-b}"
ENV_FILE="$HOME/.config/principia/principiad.env"
STANDIN="$HERE/vm/standin-claude.mjs"
mkdir -p "$M1_DIR"

say() { printf '\n== %s ==\n' "$*"; }
drive() { node --no-warnings "$HERE/vm/m1.ts" "$@"; }

config() {
  say "config: principiad runs stand-in agents"
  mkdir -p "$(dirname "$ENV_FILE")"
  # keep the owner's file once (a second `config` must not save the stand-in version as "the original")
  if [ ! -f "$ENV_FILE.m1-backup" ] && [ ! -f "$ENV_FILE.m1-backup.none" ]; then
    if [ -f "$ENV_FILE" ]; then cp -p "$ENV_FILE" "$ENV_FILE.m1-backup"; else : > "$ENV_FILE.m1-backup.none"; fi
  fi
  { [ -f "$ENV_FILE.m1-backup" ] && grep -v '^PRINCIPIA_CLAUDE_BIN=' "$ENV_FILE.m1-backup" || true; echo "PRINCIPIA_CLAUDE_BIN=$STANDIN"; } > "$ENV_FILE.tmp"
  install -m 0600 "$ENV_FILE.tmp" "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
  systemctl --user restart principiad
  for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:${PRINCIPIA_PORT:-7433}/v1/health" >/dev/null 2>&1 && break; sleep 0.5; done
  echo "PASS config: PRINCIPIA_CLAUDE_BIN=$STANDIN; principiad $(systemctl --user is-active principiad)"
}

restore() {
  say "restore: principiad.env as before the run"
  if [ -f "$ENV_FILE.m1-backup" ]; then mv -f "$ENV_FILE.m1-backup" "$ENV_FILE"
  elif [ -f "$ENV_FILE.m1-backup.none" ]; then rm -f "$ENV_FILE" "$ENV_FILE.m1-backup.none"; fi
  # never leave principiad pointed at the stand-in
  if [ -f "$ENV_FILE" ] && grep -q "^PRINCIPIA_CLAUDE_BIN=$STANDIN\$" "$ENV_FILE"; then
    grep -v "^PRINCIPIA_CLAUDE_BIN=$STANDIN\$" "$ENV_FILE" > "$ENV_FILE.tmp" || true
    install -m 0600 "$ENV_FILE.tmp" "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
  fi
  systemctl --user restart principiad
  for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:${PRINCIPIA_PORT:-7433}/v1/health" >/dev/null 2>&1 && break; sleep 0.5; done
  echo "PASS restore: principiad $(systemctl --user is-active principiad) (agent CLI: $(grep '^PRINCIPIA_CLAUDE_BIN=' "$ENV_FILE" 2>/dev/null || echo 'claude on PATH')), daemon $(systemctl --user is-active principia-daemon@main)"
}

step_e() {
  say "e: peer request sandbox (bwrap)"
  if ! command -v bwrap >/dev/null; then echo "FAIL e: bubblewrap is not installed"; return 1; fi
  # decoys outside the shared worktree: ~/Projects with a .env, plus the test project's own .env (setup made it)
  mkdir -p "$HOME/Projects/m1-decoy"
  printf 'M1_DECOY_SECRET=decoy-in-home-projects\n' > "$HOME/Projects/m1-decoy/.env"
  chmod 600 "$HOME/Projects/m1-decoy/.env"
  local out rc=0
  out="$(cd "$REPO/packages/server" && M1_SANDBOX_PROBE_HOME="$HOME" npx vitest run test/e2e/peer-sandbox.test.ts 2>&1 | sed 's/\x1b\[[0-9;]*m//g')" || rc=$?
  printf '%s\n' "$out" | grep -E 'PROBE|✓|×|Tests|skipped|Error|expected' | head -40
  rm -rf "$HOME/Projects/m1-decoy"; rmdir "$HOME/Projects" 2>/dev/null || true
  if [ $rc -eq 0 ] && printf '%s' "$out" | grep -q 'Tests  *1 passed'; then echo "PASS e: sandboxed peer request (see PROBE lines)"; else echo "FAIL e: peer-sandbox test (exit $rc)"; return 1; fi
}

step_f() {
  say "f: daemon handover to a second build"
  rm -rf "$M1_BUILD_B"
  # a second build: its own copy of the checkout (node_modules included, so it runs on its own)
  cp -a "$REPO" "$M1_BUILD_B"
  drive f
}

run() {
  case "$1" in
    config) config ;;
    restore) restore ;;
    e) step_e ;;
    f) step_f ;;
    setup|a|b|c-pre|c-post|d|f-restore) say "$1"; drive "$1" ;;
    *) echo "unknown step $1" >&2; exit 2 ;;
  esac
}

case "${1:-}" in
  all)
    for s in config setup a b c-pre; do run "$s"; done
    echo; echo "now reboot the machine (sudo reboot), then run: $0 after-reboot"
    ;;
  after-reboot)
    rc=0
    for s in c-post d e f f-restore restore; do run "$s" || rc=1; done
    exit $rc
    ;;
  "") sed -n '2,30p' "$0"; exit 2 ;;
  *) for s in "$@"; do run "$s"; done ;;
esac
