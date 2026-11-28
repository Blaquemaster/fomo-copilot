#!/usr/bin/env bash
# Remove only the temporary fomo_export role. Does not drop a database or change application rows.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
confirm=""
database=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --confirm) confirm=$2; shift 2 ;;
    --database) database=$2; shift 2 ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  echo "sequence stopped: role removal is not a CI step" >&2
  exit 1
fi
if [[ "$confirm" != "remove-fomo-export" || -z "$database" || -z "${FOMO_ADMIN_URL:-}" ]]; then
  echo "sequence stopped: role removal requires --confirm remove-fomo-export, --database, and FOMO_ADMIN_URL" >&2
  exit 1
fi
who=$(psql "$FOMO_ADMIN_URL" -At -c "select current_user")
if [[ "$who" == "fomo_export" ]]; then
  echo "sequence stopped: the export role cannot remove itself" >&2
  exit 1
fi
psql "$FOMO_ADMIN_URL" -v ON_ERROR_STOP=1 -v dbname="$database" -f infra/sql/fomo-export-role-remove.sql
echo "temporary export role removed"
