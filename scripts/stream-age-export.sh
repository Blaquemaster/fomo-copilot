#!/usr/bin/env bash
# Stream a pg_dump or filtered copy straight into age. No plaintext file is written.
# The private key is not read here. FOMO_EXPORT_RECIPIENT is the public recipient.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
export EXPORT_TOOLING_REVISION=2026-11-29.1
dest=""
url=""
mode=full

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest) dest=$2; shift 2 ;;
    --url) url=$2; shift 2 ;;
    --mode) mode=$2; shift 2 ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${FOMO_EXPORT_RECIPIENT:-}" || -z "$dest" || -z "$url" ]]; then
  echo "sequence stopped: recipient, destination, and url are required" >&2
  exit 1
fi
if [[ "$dest" != /* || "$dest" == "$root"* || "$dest" == /opt/fomo-copilot/* || "$dest" != *.age ]]; then
  echo "sequence stopped: destination must be an age archive outside the repository" >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1; then
  echo "sequence stopped: age is not installed" >&2
  exit 1
fi

kept=0
cleanup() {
  status=$?
  if [[ "$kept" -ne 1 ]]; then
    rm -f "$dest"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 141' PIPE

set -o pipefail
if [[ -n "${FOMO_EXPORT_SSH:-}" ]]; then
  ssh_port=${FOMO_EXPORT_SSH_PORT:-22}
  case "$mode" in
    full)
      ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=yes \
        -p "$ssh_port" "$FOMO_EXPORT_SSH" \
        pg_dump --format=custom --no-owner --no-privileges --dbname="$url" \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    schema)
      ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=yes \
        -p "$ssh_port" "$FOMO_EXPORT_SSH" \
        pg_dump --format=custom --no-owner --no-privileges --exclude-table=raw_events --dbname="$url" \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    raw)
      ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=yes \
        -p "$ssh_port" "$FOMO_EXPORT_SSH" \
        psql "$url" -v ON_ERROR_STOP=1 -v clock="$(date -u +'%Y-%m-%d %H:%M:%S+00')" -f /usr/local/lib/fomo/export/export-raw-events.sql \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    *)
      echo "sequence stopped: unknown export mode" >&2
      exit 1
      ;;
  esac
else
  case "$mode" in
    full)
      pg_dump --format=custom --no-owner --no-privileges --dbname="$url" \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    schema)
      pg_dump --format=custom --no-owner --no-privileges --exclude-table=raw_events --dbname="$url" \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    raw)
      psql "$url" -v ON_ERROR_STOP=1 -v clock="$(date -u +'%Y-%m-%d %H:%M:%S+00')" \
        -f "$root/scripts/export-raw-events.sql" \
        | age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
      ;;
    *)
      echo "sequence stopped: unknown export mode" >&2
      exit 1
      ;;
  esac
fi
kept=1
checksum=$(sha256sum "$dest" | awk '{print $1}')
run_id=${FOMO_EXPORT_RUN_ID:-local}
printf 'ciphertext_sha256=%s\nrun_id=%s\ntooling_revision=%s\n' \
  "$checksum" "$run_id" "$EXPORT_TOOLING_REVISION"
