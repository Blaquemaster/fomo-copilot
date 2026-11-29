#!/usr/bin/env bash
# Encrypt stdin with age. Prefer scripts/stream-age-export.sh so pg_dump never touches a file.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dest=${1:-}
if [[ -z "${FOMO_EXPORT_RECIPIENT:-}" || -z "$dest" ]]; then
  echo "sequence stopped: recipient and destination are required" >&2
  exit 1
fi
if [[ "$dest" != /* || "$dest" == "$root"* || "$dest" != *.age ]]; then
  echo "sequence stopped: destination must be an age archive outside the repository" >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1; then
  echo "sequence stopped: age is not installed" >&2
  exit 1
fi
umask 077
age --recipient "$FOMO_EXPORT_RECIPIENT" --output "$dest"
echo "age archive written"
