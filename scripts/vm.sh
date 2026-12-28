#!/usr/bin/env bash
# A Principia VM on your own Google Cloud, in one command. Made for Cloud Shell (https://shell.cloud.google.com), where
# you are already signed in; any machine with a signed-in gcloud works too.
#
#   bash <(curl -fsSL https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/vm.sh) --relay https://<relay>
#
# It makes one VM, runs scripts/install.sh on it and prints the pairing link. Run it again to update that VM and get a
# new link. Google bills the VM to your project until you delete it (the command is printed at the end).
set -euo pipefail

NAME=principia
ZONE=us-central1-a
SIZE=small
RELAY=""
PROJECT="${GOOGLE_CLOUD_PROJECT:-${DEVSHELL_PROJECT_ID:-}}"
INSTALL_URL="${PRINCIPIA_INSTALL_URL:-https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/install.sh}"

usage() {
  cat <<'EOF'
vm.sh --relay <url> [--size small|medium|large] [--zone <zone>] [--name <name>] [--project <id>]

  --size   small: 2 CPUs, 8 GB (default) · medium: 4 CPUs, 16 GB · large: 8 CPUs, 32 GB
  --zone   where it runs (default us-central1-a)
EOF
}
die() { printf '\nerror: %s\n' "$*" >&2; exit 1; }
say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --relay) RELAY="${2:?}"; shift 2 ;;
    --size) SIZE="${2:?}"; shift 2 ;;
    --zone) ZONE="${2:?}"; shift 2 ;;
    --name) NAME="${2:?}"; shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done
# these end up in a command on the VM
[[ "$RELAY" =~ ^https://[A-Za-z0-9.:/_-]+$ ]] || die "--relay must be an https:// URL"
[[ "$INSTALL_URL" =~ ^https://[A-Za-z0-9.:/_-]+$ ]] || die "PRINCIPIA_INSTALL_URL must be an https:// URL"
case "$SIZE" in
  small) TYPE=e2-standard-2 DISK=50GB ;;
  medium) TYPE=e2-standard-4 DISK=100GB ;;
  large) TYPE=e2-standard-8 DISK=200GB ;;
  *) die "--size is small, medium or large" ;;
esac

command -v gcloud >/dev/null || die "gcloud is missing. Open https://shell.cloud.google.com and run this there."
[ -n "$PROJECT" ] || PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
[ "$PROJECT" != "(unset)" ] || PROJECT=""
if [ -z "$PROJECT" ]; then
  echo "Your Google Cloud projects:"
  gcloud projects list --format='value(projectId)' 2>/dev/null | sed 's/^/  /' || true
  die "pick one and run this again with --project <id> (none listed? make one at https://console.cloud.google.com/projectcreate)"
fi
G=(--project "$PROJECT" --zone "$ZONE" --quiet)

say "Google Cloud project: $PROJECT"
gcloud services enable compute.googleapis.com --project "$PROJECT" --quiet ||
  die "could not turn on Compute Engine. The project needs billing: https://console.cloud.google.com/billing/linkedaccount?project=$PROJECT"

LABEL="$(gcloud compute instances describe "$NAME" "${G[@]}" --format='value(labels.made-by)' 2>/dev/null || echo none)"
if [ "$LABEL" = principia ]; then
  say "Using the VM \"$NAME\" you already have"
  gcloud compute instances start "$NAME" "${G[@]}" >/dev/null 2>&1 || true
elif [ "$LABEL" != none ]; then
  die "a VM called \"$NAME\" is already there and this script did not make it. Choose another with --name"
else
  say "Making the VM \"$NAME\" ($TYPE, $DISK disk, $ZONE)"
  # no service account: agents on the VM get no access to the Google Cloud project
  gcloud compute instances create "$NAME" "${G[@]}" --machine-type "$TYPE" --image-family debian-12 --image-project debian-cloud \
    --boot-disk-size "$DISK" --boot-disk-type pd-balanced --labels made-by=principia --no-service-account --no-scopes >/dev/null
fi

say "Waiting for it to start"
up=0
for _ in $(seq 1 30); do
  if gcloud compute ssh "$NAME" "${G[@]}" --command true >/dev/null 2>&1; then up=1; break; fi
  sleep 5
done
[ "$up" = 1 ] || die "the VM does not answer over SSH. See why: gcloud compute ssh $NAME --project $PROJECT --zone $ZONE"

say "Installing Principia on it (about 5 minutes)"
gcloud compute ssh "$NAME" "${G[@]}" --command "curl -fsSL '$INSTALL_URL' -o /tmp/principia-install.sh && bash /tmp/principia-install.sh --relay '$RELAY'"

cat <<EOF

Your VM: $NAME ($TYPE, $ZONE, project $PROJECT). Google bills it until you delete it:
  gcloud compute instances delete $NAME --project $PROJECT --zone $ZONE
New pairing link: run this command again.
EOF
