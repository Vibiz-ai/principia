#!/usr/bin/env bash
# Give the relay its APNs key, so it can send pushes straight to Apple. The OWNER runs this once (and again when the
# key is replaced):
#   packages/relay/deploy/set-apns.sh ~/Downloads/AuthKey_ABC123DEFG.p8 ABC123DEFG
# It stores the .p8 in Secret Manager (principia-relay-apns-key, project vibiz-468100), lets the Cloud Run service
# account read it, and points the principia-relay service at it (APNS_KEY_P8 from the secret, APNS_KEY_ID as an env
# var). That rolls out a new revision. The key itself is never printed: gcloud reads it from the file.
set -euo pipefail

PROJECT=vibiz-468100
REGION=europe-west8
SERVICE=principia-relay
SECRET=principia-relay-apns-key
FALLBACK_SA=549042264640-compute@developer.gserviceaccount.com

if [ $# -ne 2 ]; then
  echo "usage: $0 <path-to-AuthKey_XXXX.p8> <KEY_ID>" >&2
  exit 2
fi
KEY_FILE=$1
KEY_ID=$2

[ -f "$KEY_FILE" ] || { echo "no such file: $KEY_FILE" >&2; exit 1; }
grep -q -- '-----BEGIN PRIVATE KEY-----' "$KEY_FILE" || { echo "$KEY_FILE does not look like an APNs .p8 key" >&2; exit 1; }
[[ "$KEY_ID" =~ ^[A-Z0-9]{10}$ ]] || { echo "KEY_ID should be the 10-character key id from developer.apple.com (got '$KEY_ID')" >&2; exit 1; }

if gcloud secrets describe "$SECRET" --project "$PROJECT" >/dev/null 2>&1; then
  echo "adding a new version of secret $SECRET"
  gcloud secrets versions add "$SECRET" --project "$PROJECT" --data-file "$KEY_FILE" >/dev/null
else
  echo "creating secret $SECRET"
  gcloud secrets create "$SECRET" --project "$PROJECT" --replication-policy automatic --data-file "$KEY_FILE" >/dev/null
fi

# the account the service runs as (README: principia-relay@…); the default compute account when none is set
SA=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format 'value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)
SA=${SA:-$FALLBACK_SA}
echo "granting $SA read access to $SECRET"
gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
  --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor >/dev/null
if [ "$SA" != "$FALLBACK_SA" ]; then
  gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
    --member "serviceAccount:$FALLBACK_SA" --role roles/secretmanager.secretAccessor >/dev/null
fi

echo "updating Cloud Run service $SERVICE ($REGION)"
gcloud run services update "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --update-secrets "APNS_KEY_P8=$SECRET:latest" \
  --update-env-vars "APNS_KEY_ID=$KEY_ID"

echo "done. The relay logs 'apns ready (...)' on start; send yourself a push by creating an inbox item."
