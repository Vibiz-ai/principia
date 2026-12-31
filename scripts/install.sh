#!/usr/bin/env bash
# Principia server: one-command install on a Linux box (Debian or Ubuntu, systemd).
#
#   curl -fsSL https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/install.sh | bash -s -- --relay https://<your relay>
#
# Run it as the user the agents should run as (not root). It is safe to run again: it updates and restarts.
# What it does, in order:
#   1. checks Linux + systemd, installs Node 22, git, build tools if missing (asks sudo for apt only)
#   2. clones (or updates) the repo into ~/principia and builds it
#   3. puts principia, principiad and principia-daemon in ~/.local/bin
#   4. writes ~/.config/principia/principiad.env (relay URL) once, mode 600; never overwrites it
#   5. installs and starts the two systemd user services, and keeps them running after logout (linger)
#   6. installs the Claude Code CLI if it is missing
#   7. prints a pairing QR and link for your phone (5 minutes, one use)
set -euo pipefail

REPO_URL="${PRINCIPIA_REPO:-https://github.com/Vibiz-ai/principia.git}"
BRANCH="${PRINCIPIA_BRANCH:-main}"
DIR="${PRINCIPIA_DIR:-$HOME/principia}"
BIN="$HOME/.local/bin"
RELAY=""
PAIR=1
PREPARE=0
CLAUDE=1

usage() {
  cat <<'EOF'
install.sh [--relay <url>] [--dir <path>] [--branch <name>] [--no-pair] [--no-claude] [--prepare]

  --relay <url>   the relay your phone and Mac reach this server through (see docs/SETUP.md, step 1)
  --dir <path>    where the code lives (default ~/principia)
  --branch <name> git branch (default main)
  --no-pair       do not print a pairing code at the end
  --no-claude     do not install the Claude Code CLI
  --prepare       only install and build, with no settings, keys or services: for a VM image. Run it again without this
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --relay) RELAY="${2:?--relay needs a url}"; shift 2 ;;
    --dir) DIR="${2:?}"; shift 2 ;;
    --branch) BRANCH="${2:?}"; shift 2 ;;
    --no-pair) PAIR=0; shift ;;
    --no-claude) CLAUDE=0; shift ;;
    --prepare) PREPARE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\nerror: %s\n' "$*" >&2; exit 1; }

install_claude() {
  [ "$CLAUDE" = 1 ] && ! command -v claude >/dev/null || return 0
  say "Installing the Claude Code CLI"
  curl -fsSL https://claude.ai/install.sh | bash >/dev/null || echo "note: Claude Code did not install; see https://docs.claude.com/claude-code"
}

# ---- 1. the machine ---------------------------------------------------------------------------------------------
[ "$(uname -s)" = Linux ] || die "the Principia server runs on Linux (on a Mac, use the Mac app instead)"
[ "$(id -u)" != 0 ] || die "run this as the user the agents should run as, not root"
command -v systemctl >/dev/null || die "systemd is required"
case "$RELAY" in ""|https://*) ;; *) die "--relay must be an https:// URL" ;; esac

SUDO=""
[ "$(id -u)" = 0 ] || SUDO="sudo"

node_ok() {
  command -v node >/dev/null || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'
}

need_apt=()
command -v git >/dev/null || need_apt+=(git)
command -v make >/dev/null || need_apt+=(build-essential)
command -v python3 >/dev/null || need_apt+=(python3)
command -v curl >/dev/null || need_apt+=(curl)
if [ ${#need_apt[@]} -gt 0 ] || ! node_ok; then
  command -v apt-get >/dev/null || die "install Node 22.18+, git, make, g++ and python3, then run this again"
  say "Installing system packages (sudo)"
  $SUDO apt-get update -qq
  [ ${#need_apt[@]} -eq 0 ] || $SUDO apt-get install -y -qq "${need_apt[@]}"
  if ! node_ok; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash - >/dev/null
    $SUDO apt-get install -y -qq nodejs
  fi
fi
node_ok || die "Node 22.18 or later is needed (found $(node -v 2>/dev/null || echo none))"

mkdir -p "$BIN"
case ":$PATH:" in *":$BIN:"*) ;; *) export PATH="$BIN:$PATH" ;; esac
if ! grep -qs 'HOME/.local/bin' "$HOME/.profile"; then
  # shellcheck disable=SC2016
  echo 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac' >>"$HOME/.profile"
fi
if ! command -v pnpm >/dev/null; then
  say "Installing pnpm"
  corepack enable --install-directory "$BIN" pnpm 2>/dev/null || npm install -g --prefix "$HOME/.local" pnpm@10
fi

# ---- 2. the code ------------------------------------------------------------------------------------------------
if [ -d "$DIR/.git" ]; then
  say "Updating $DIR"
  git -C "$DIR" fetch -q origin "$BRANCH"
  git -C "$DIR" checkout -q "$BRANCH"
  git -C "$DIR" merge -q --ff-only "origin/$BRANCH"
else
  say "Cloning into $DIR"
  git clone -q --branch "$BRANCH" "$REPO_URL" "$DIR"
fi
say "Building (a few minutes the first time)"
(cd "$DIR" && CI=1 pnpm install --frozen-lockfile --reporter=silent && pnpm build >/dev/null)

# ---- 3. the commands --------------------------------------------------------------------------------------------
ln -sf "$DIR/packages/cli/src/main.ts" "$BIN/principia"
ln -sf "$DIR/packages/server/src/main.ts" "$BIN/principiad"
ln -sf "$DIR/packages/daemon/src/main.ts" "$BIN/principia-daemon"

if [ "$PREPARE" = 1 ]; then
  install_claude
  say "Ready for an image"
  exit 0
fi

# ---- 4. settings ------------------------------------------------------------------------------------------------
CONF="$HOME/.config/principia"
ENVF="$CONF/principiad.env"
mkdir -p "$CONF"
if [ ! -f "$ENVF" ]; then
  umask 077
  {
    echo "# principiad settings (docs/SETUP.md). Restart after a change: systemctl --user restart principiad"
    [ -z "$RELAY" ] || echo "PRINCIPIA_RELAY_URL=$RELAY"
  } >"$ENVF"
  chmod 600 "$ENVF"
elif [ -n "$RELAY" ] && ! grep -q '^PRINCIPIA_RELAY_URL=' "$ENVF"; then
  echo "PRINCIPIA_RELAY_URL=$RELAY" >>"$ENVF"
fi
grep -q '^PRINCIPIA_RELAY_URL=' "$ENVF" || echo "note: no relay set. Your phone can only reach this server once PRINCIPIA_RELAY_URL is in $ENVF"

# ---- 5. services ------------------------------------------------------------------------------------------------
say "Starting the services"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q yes || $SUDO loginctl enable-linger "$USER"
principia service install --start >/dev/null
# principiad only: restarting the session daemon would end running agents (it picks up new code at the next reboot)
systemctl --user restart principiad
ok=0
for _ in $(seq 1 30); do
  if principia status >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
[ "$ok" = 1 ] || die "principiad did not come up: journalctl --user -u principiad -n 50"

# ---- 6. Claude Code ---------------------------------------------------------------------------------------------
install_claude

# ---- 7. pair --------------------------------------------------------------------------------------------------
say "Principia is running"
if [ "$PAIR" = 1 ]; then
  uri="$(principia device pair start --name "Phone" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).uri))')"
  node --input-type=module -e '
    import { createRequire } from "node:module"
    const qr = createRequire(process.argv[1] + "/packages/web/package.json")("qrcode-generator")(0, "L")
    qr.addData(process.argv[2]); qr.make()
    const n = qr.getModuleCount(), on = (r, c) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c)
    let out = ""
    for (let r = -2; r < n + 2; r += 2) {
      for (let c = -2; c < n + 2; c++) { const t = on(r, c), b = on(r + 1, c); out += t && b ? " " : t ? "▄" : b ? "▀" : "█" }
      out += "\n"
    }
    process.stdout.write(out)
  ' "$DIR" "$uri" || true
  cat <<EOF

Pair your phone or computer: open Principia there, then scan the code above or paste this link (5 minutes, one use):
  $uri

A new code any time: principia device pair start --name "My Mac"
EOF
fi
cat <<'EOF'

Next: sign in to Claude (and GitHub) on this VM from the app: Connections → Logins. Or here: claude, gh auth login.
Update later by running this script again.
EOF
