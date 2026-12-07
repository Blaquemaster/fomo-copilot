#!/usr/bin/env bash
# Isolated production-backup rehearsal.
# The dump is an owner-approved input. This script does not contact production,
# does not run in CI, and does not remove historical rows.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

approval=""
dump=""
mode=run
project=fomo-backup
env_file=""
services=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --approval)
      approval=$2
      shift 2
      ;;
    --dump)
      dump=$2
      shift 2
      ;;
    --check)
      mode=check
      shift
      ;;
    --export)
      mode=export
      shift
      ;;
    --project)
      project=$2
      shift 2
      ;;
    --env-file)
      env_file=$2
      shift 2
      ;;
    --services)
      services=1
      shift
      ;;
    *)
      echo "sequence stopped: unknown argument" >&2
      exit 1
      ;;
  esac
done

if [[ "${GITHUB_ACTIONS:-}" == "true" || -n "${GITHUB_WORKSPACE:-}" ]]; then
  echo "sequence stopped: production dump is not a CI artifact" >&2
  exit 1
fi
if [[ "$approval" != "owner-approved" ]]; then
  echo "sequence stopped: dump waits on owner approval" >&2
  exit 1
fi
if grep -Eiq '\b(delete|truncate)\b' scripts/sanitize-rehearsal.sql; then
  echo "sequence stopped: sanitizer would remove rows" >&2
  exit 1
fi
if [[ "$mode" == "check" ]]; then
  echo "production backup rehearsal prepared and not run"
  exit 0
fi

outside_repo() {
  [[ "$1" == /* && "$1" != "$root"* && "$1" != /opt/fomo-copilot/* ]]
}

if [[ "$mode" == "export" ]]; then
  if [[ -z "${FOMO_PGDUMP_CONN:-}" ]]; then
    echo "sequence stopped: export connection was not provided" >&2
    exit 1
  fi
  if ! outside_repo "$dump"; then
    echo "sequence stopped: dump must stay outside the repository" >&2
    exit 1
  fi
  pg_dump -Fc --dbname="$FOMO_PGDUMP_CONN" --file="$dump"
  echo "export written outside the repository"
  exit 0
fi

if [[ -z "$dump" || ! -f "$dump" ]] || ! outside_repo "$dump"; then
  echo "sequence stopped: dump must be an existing file outside the repository" >&2
  exit 1
fi
if [[ -z "$env_file" || ! -f "$env_file" || "$env_file" == "/opt/fomo-copilot/.env" ]]; then
  echo "sequence stopped: rehearsal env file must not be the production env" >&2
  exit 1
fi

compose() {
  docker compose --project-name "$project" --env-file "$env_file" -f infra/docker-compose.yml "$@"
}

config=$(compose config)
echo "$config" | grep -q 'postgres:16'
if echo "$config" | grep -Eq '^[[:space:]]*ports:'; then
  echo "sequence stopped: isolated postgres must not publish a port" >&2
  exit 1
fi

compose up -d --no-deps postgres
running=$(compose ps --status running --format '{{.Service}}')
if [[ "$running" != "postgres" ]]; then
  echo "sequence stopped: application services must stay stopped" >&2
  exit 1
fi
for _ in $(seq 1 30); do
  if compose exec -T postgres pg_isready -U fomo -d fomo; then
    break
  fi
  sleep 1
done

db_user=$(grep '^POSTGRES_USER=' "$env_file" | cut -d= -f2-)
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U "$db_user" -d postgres \
  -c "create database fomo_rehearsal"
if ! compose exec -T postgres pg_restore -U "$db_user" -d fomo_rehearsal --exit-on-error --no-owner <"$dump"; then
  echo "sequence stopped: restore failure" >&2
  exit 1
fi

count_rows() {
  compose exec -T postgres psql -U "$db_user" -d fomo_rehearsal -At -c \
    "select string_agg(relname || '=' || n, ',' order by relname) from (
       select c.relname,
         (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I', c.relname), false, true, '')))[1]::text as n
       from pg_class c
       join pg_namespace ns on ns.oid = c.relnamespace
       where ns.nspname = 'public' and c.relkind = 'r' and c.relname <> 'rehearsal_sanitization'
     ) counts"
}
before=$(count_rows)
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U "$db_user" -d fomo_rehearsal -f - \
  < scripts/sanitize-rehearsal.sql
after=$(count_rows)
if [[ "$before" != "$after" ]]; then
  echo "sequence stopped: sanitizer changed a row count" >&2
  exit 1
fi

password=$(grep '^POSTGRES_PASSWORD=' "$env_file" | cut -d= -f2-)
started=$(date +%s)
if ! compose --profile paper run --rm --no-deps \
  -e "DATABASE_URL=postgres://${db_user}:${password}@postgres:5432/fomo_rehearsal" \
  --entrypoint node screener \
  --input-type=module -e 'import { createPool, migrate } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); await migrate(pool); await pool.end();'; then
  echo "sequence stopped: upgrade failure" >&2
  exit 1
fi
duration=$(( $(date +%s) - started ))
compose exec -T postgres psql -v ON_ERROR_STOP=1 -v ingest_password=rehearsal-ingest-only -v screen_password=rehearsal-screen-only \
  -v auth_password=rehearsal-auth-only -v report_password=rehearsal-report-only \
  -v exec_w1_password=rehearsal-worker1-only -v exec_w2_password=rehearsal-worker2-only \
  -v receipt_password=rehearsal-receipt-only -v dbname=fomo_rehearsal \
  -U "$db_user" -d fomo_rehearsal -f - < infra/sql/fomo-product-roles.sql

applied=$(mktemp)
compose exec -T postgres psql -U "$db_user" -d fomo_rehearsal -At \
  -c "select id from schema_migrations order by id" >"$applied"
report=$(node scripts/migration-inventory.mjs --release-source packages/core/src/db/ingest.ts --applied "$applied")
rm -f "$applied"
echo "$report" | grep -q '"pending":\[\]'

if [[ "$services" == "1" ]]; then
  compose --profile paper run --rm --no-deps \
    -e "DATABASE_URL=postgres://fomo_report:rehearsal-report-only@postgres:5432/fomo_rehearsal" \
    -e AUTOBUY_MODE=dry_run \
    --entrypoint node screener \
    --input-type=module -e 'import { createPool, runEvaluationOnce } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); const report = await runEvaluationOnce(pool); if (report.notAnEdge !== true) throw new Error("edge"); await pool.end(); process.exit(0);'
fi

{
  echo "restore=ok"
  echo "migration_seconds=${duration}"
  echo "row_counts_unchanged=true"
  echo "schema=${report}"
  compose exec -T postgres psql -U "$db_user" -d fomo_rehearsal -At \
    -c "select relation || '.' || column_name || ' ' || rows_changed || ' ' || note from rehearsal_sanitization order by id"
} >"${dump}.rehearsal.txt"
echo "isolated rehearsal report written beside the dump"
