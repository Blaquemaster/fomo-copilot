#!/usr/bin/env bash
# Delete a raw export archive and its unsanitized throwaway database.
# Refuses the production database name. Does not open a remote host.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dump=""
database=""
verified=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dump) dump=$2; shift 2 ;;
    --database) database=$2; shift 2 ;;
    --verified) verified=1; shift ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ "$verified" != "1" ]]; then
  echo "sequence stopped: cleanup waits until sanitization is verified" >&2
  exit 1
fi
if [[ -n "${PGHOST:-}" && "$PGHOST" != "localhost" && "$PGHOST" != "127.0.0.1" && "$PGHOST" != "/var/run/postgresql" ]]; then
  echo "sequence stopped: cleanup refuses a remote database" >&2
  exit 1
fi
if [[ "$database" == "fomo" || "$database" == "postgres" || "$database" == "template0" || "$database" == "template1" ]]; then
  echo "sequence stopped: cleanup refuses database ${database}" >&2
  exit 1
fi
if [[ -n "$database" && "$database" != fomo_export_* && "$database" != fomo_rehearsal ]]; then
  echo "sequence stopped: cleanup refuses database ${database}" >&2
  exit 1
fi
if [[ -n "$dump" ]]; then
  if [[ "$dump" != /* || "$dump" == "$root"* ]]; then
    echo "sequence stopped: dump must stay outside the repository" >&2
    exit 1
  fi
  rm -f "$dump"
fi
if [[ -n "$database" ]]; then
  sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists ${database}"
fi
echo "export cleanup complete"
