#!/usr/bin/env bash
# One scoped read-only export. Arvin runs this from his computer after the
# throwaway rehearsal. This script does not open a new database port.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
approval=""
dest=""
mode=run

while [[ $# -gt 0 ]]; do
  case "$1" in
    --approval) approval=$2; shift 2 ;;
    --dest) dest=$2; shift 2 ;;
    --check) mode=check; shift ;;
    --health-ok) health=1; shift ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

health=${health:-0}
if [[ "${GITHUB_ACTIONS:-}" == "true" || -n "${GITHUB_WORKSPACE:-}" ]]; then
  echo "sequence stopped: production dump is not a CI artifact" >&2
  exit 1
fi
if [[ "$approval" != "owner-approved" ]]; then
  echo "sequence stopped: dump waits on owner approval" >&2
  exit 1
fi
if [[ "$mode" == "check" ]]; then
  echo "scoped export prepared and not run"
  exit 0
fi
if [[ "$health" != "1" ]]; then
  echo "sequence stopped: confirm ingestion health with --health-ok before the export" >&2
  exit 1
fi
if [[ -z "${FOMO_EXPORT_URL:-}" ]]; then
  echo "sequence stopped: export connection was not provided" >&2
  exit 1
fi
if [[ "$dest" != /* || "$dest" == "$root"* || "$dest" == /opt/fomo-copilot/* || "$dest" != *.age ]]; then
  echo "sequence stopped: destination must be an age archive outside the repository" >&2
  exit 1
fi
if [[ -z "${FOMO_EXPORT_RECIPIENT:-}" ]]; then
  echo "sequence stopped: age recipient was not provided" >&2
  exit 1
fi

export PGOPTIONS="-c lock_timeout=2s -c statement_timeout=15min"
who=$(psql "$FOMO_EXPORT_URL" -At -c "select current_user")
if [[ "$who" != "fomo_export" ]]; then
  echo "sequence stopped: export must use the fomo_export role" >&2
  exit 1
fi
psql "$FOMO_EXPORT_URL" -v ON_ERROR_STOP=1 -f "$root/scripts/export-raw-events.sql"
schema_dest="${dest%.age}.schema.age"
raw_dest="${dest%.age}.raw-events.age"
bash "$root/scripts/stream-age-export.sh" --mode schema --url "$FOMO_EXPORT_URL" --dest "$schema_dest"
bash "$root/scripts/stream-age-export.sh" --mode raw --url "$FOMO_EXPORT_URL" --dest "$raw_dest"
echo "age export archives written"
