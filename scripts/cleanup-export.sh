#!/usr/bin/env bash
# Delete one explicitly identified disposable staging database and its encrypted archive.
# Uses the staging credential. Does not remove the production export role.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
dump=""
instance=""
verified=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dump) dump=$2; shift 2 ;;
    --instance) instance=$2; shift 2 ;;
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
if [[ -z "${FOMO_STAGING_URL:-}" || -z "$instance" ]]; then
  echo "sequence stopped: staging url and instance are required" >&2
  exit 1
fi
if [[ "$instance" == "fomo" || "$instance" == "postgres" || ! "$instance" =~ ^fomo_(export|rehearsal)_[a-z0-9_]+$ ]]; then
  echo "sequence stopped: cleanup refuses database ${instance}" >&2
  exit 1
fi

node --input-type=module - "$FOMO_STAGING_URL" "$instance" <<'JS'
const url = new URL(process.argv[2]);
const instance = process.argv[3];
const host = url.hostname;
const database = url.pathname.replace(/^\//, "");
if (host !== "127.0.0.1" && host !== "localhost") {
  process.stderr.write("sequence stopped: staging credential host is not the local rehearsal\n");
  process.exit(1);
}
if (url.username !== "fomo_staging") {
  process.stderr.write("sequence stopped: cleanup requires the fomo_staging credential\n");
  process.exit(1);
}
if (database !== instance) {
  process.stderr.write("sequence stopped: staging url does not name the instance\n");
  process.exit(1);
}
JS

marker=$(psql "$FOMO_STAGING_URL" -At -c "select disposable from rehearsal_instance where name = '${instance}'")
if [[ "$marker" != "t" ]]; then
  echo "sequence stopped: instance is not marked disposable" >&2
  exit 1
fi
if [[ -n "$dump" ]]; then
  if [[ "$dump" != /* || "$dump" == "$root"* || "$dump" != *.enc ]]; then
    echo "sequence stopped: encrypted archive must stay outside the repository" >&2
    exit 1
  fi
  rm -f "$dump"
fi
admin_url=$(node --input-type=module -e 'const url = new URL(process.argv[1]); url.pathname = "/postgres"; process.stdout.write(url.toString())' "$FOMO_STAGING_URL")
psql "$admin_url" -v ON_ERROR_STOP=1 -c "drop database ${instance}"
echo "staging instance ${instance} removed"
