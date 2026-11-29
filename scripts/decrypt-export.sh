#!/usr/bin/env bash
# Decrypt an age archive to one restricted staging file. Restore is a later step.
# The identity file must stay off the droplet and out of this repository.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
archive=""
identity=""
staging=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive) archive=$2; shift 2 ;;
    --identity) identity=$2; shift 2 ;;
    --staging) staging=$2; shift 2 ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$archive" || -z "$identity" || -z "$staging" ]]; then
  echo "sequence stopped: archive, identity, and staging file are required" >&2
  exit 1
fi
if [[ "$identity" == "$root"* || "$identity" == /opt/fomo-copilot/* ]]; then
  echo "sequence stopped: private key must stay outside the repository and off the droplet" >&2
  exit 1
fi
if [[ "$staging" != /* || "$staging" == "$root"* ]]; then
  echo "sequence stopped: staging file must stay outside the repository" >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1; then
  echo "sequence stopped: age is not installed" >&2
  exit 1
fi

umask 077
kept=0
cleanup() {
  status=$?
  if [[ "$kept" -ne 1 ]]; then
    rm -f "$staging"
  fi
  exit "$status"
}
trap cleanup EXIT
age --decrypt --identity "$identity" --output "$staging" "$archive"
chmod 600 "$staging"
kept=1
echo "decrypted to restricted staging file"
