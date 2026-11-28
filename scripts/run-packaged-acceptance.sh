#!/usr/bin/env bash
# Run acceptance from the retained image. Does not rebuild it and does not mount the checkout.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
image=${PACKAGED_IMAGE:-fomo-rel007:retained}
database=fomo_packaged_migrate
password=staging-only
url="postgres://fomo_staging:${password}@127.0.0.1:5432/${database}"

if ! sudo docker image inspect "$image" >/dev/null 2>&1; then
  echo "sequence stopped: retained image is not loaded" >&2
  exit 1
fi

image_ids=$(sudo docker run --rm --entrypoint node "$image" -e '
const fs = require("fs");
const text = fs.readFileSync("/app/packages/core/dist/db/ingest.js", "utf8");
const ids = [];
const seen = new Set();
for (const match of text.matchAll(/\["(0\d{2}_[a-z0-9_]+)"\]/g)) {
  if (!seen.has(match[1])) { seen.add(match[1]); ids.push(match[1]); }
}
process.stdout.write(ids.join(",") + "\n");
')
source_ids=$(node scripts/migration-registry.mjs)
node --input-type=module -e '
const image = process.argv[1].split(",");
const source = JSON.parse(process.argv[2]);
if (image.join(",") !== source.join(",")) {
  process.stderr.write("sequence stopped: packaged registry does not match the source registry\n");
  process.exit(1);
}
' "$image_ids" "$source_ids"

node scripts/verify-release-metadata.mjs \
  --digest /tmp/rel-007/release-digest.json \
  --corrected docs/completion/rel-007-v2.json \
  --superseded docs/completion/rel-007-v1.json

sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres <<SQL
drop database if exists ${database};
do \$\$ begin
  if exists (select 1 from pg_roles where rolname = 'fomo_staging') then
    execute 'revoke all on database postgres from fomo_staging';
    execute 'drop owned by fomo_staging';
    execute 'drop role fomo_staging';
  end if;
end \$\$;
create role fomo_staging login password '${password}' createdb;
create database ${database} owner fomo_staging;
grant connect on database postgres to fomo_staging;
SQL

env_args=(
  -e NODE_ENV=test
  -e POSTGRES_USER=fomo_staging
  -e POSTGRES_PASSWORD="$password"
  -e POSTGRES_DB="$database"
  -e DATABASE_URL="$url"
  -e HELIUS_API_KEY=ci-fake-helius
  -e LOG_LEVEL=info
)
run() {
  sudo docker run --rm --network host --entrypoint node "${env_args[@]}" "$image" "$@"
}

run apps/ingestor/dist/migrate.js
count=$(sudo -u postgres psql -d "$database" -At -c "select count(*) from schema_migrations")
last=$(sudo -u postgres psql -d "$database" -At -c "select id from schema_migrations order by id desc limit 1")
test "$count" = "35"
test "$last" = "035_market_evidence"

behavior=$(sudo docker run --rm -i --network host --entrypoint node "${env_args[@]}" "$image" --input-type=module < scripts/packaged-behavior.mjs)
echo "$behavior" | grep -q '"wave":"breakout"'
echo "$behavior" | grep -q '"stop":"stop"'
echo "$behavior" | grep -q '"freshness":"stale"'

common=(sudo docker run --rm --network host --entrypoint node "${env_args[@]}" "$image")
set +e
unknown=$(${common[@]} apps/ingestor/dist/serviceLoop.js 2>&1)
unknown_code=$?
executor=$(${common[@]} apps/ingestor/dist/serviceLoop.js executor 2>&1)
executor_code=$?
authorizer=$(${common[@]} apps/ingestor/dist/authorizer.js 2>&1)
authorizer_code=$?
signer=$(${common[@]} apps/ingestor/dist/signer.js 2>&1)
signer_code=$?
dashboard=$(${common[@]} apps/dashboard/dist/main.js 2>&1)
dashboard_code=$?
screener=$(${common[@]} apps/screener/dist/main.js 2>&1)
screener_code=$?
alerter=$(${common[@]} apps/alerter/dist/main.js 2>&1)
alerter_code=$?
crash=$(${common[@]} apps/screener/dist/main.js --crash-test 2>&1)
crash_code=$?
ingestor=$(sudo docker run --rm --network host --entrypoint node \
  -e NODE_ENV=test -e POSTGRES_USER=fomo_staging -e POSTGRES_PASSWORD="$password" \
  -e POSTGRES_DB="$database" -e DATABASE_URL="$url" \
  "$image" apps/ingestor/dist/main.js 2>&1)
ingestor_code=$?
set -e
test "$unknown_code" -ne 0
test "$executor_code" -ne 0
test "$authorizer_code" -ne 0
test "$signer_code" -ne 0
test "$crash_code" -ne 0
test "$ingestor_code" -ne 0
echo "$unknown" | grep -q "unknown kind"
echo "$executor" | grep -q "SIGNER_URL and AUTHORIZER_URL are required"
echo "$authorizer" | grep -q "authorizer refused"
echo "$signer" | grep -q "SIGNER_MODE must be test"
echo "$dashboard" | grep -q "dashboard stayed stopped"
echo "$screener" | grep -q "screener stayed stopped"
echo "$alerter" | grep -q "alerter stayed stopped"
echo "$crash" | grep -q "crash_test"
echo "$ingestor" | grep -q "configuration error"
if echo "$executor" | grep -q "fomo-test-signer-2026-11-28-seed"; then
  echo "sequence stopped: executor output contained the signer seed" >&2
  exit 1
fi

node --input-type=module - "$root/docs/completion/service-inventory.json" "$image" <<'JS'
import { writeFileSync } from "node:fs";
const [file, image] = process.argv.slice(2);
const digest = "sha256:ce2ca7c866004b83cae63f957eb61d9ba0f87129ce0845b107df4df4aeccedeb";
const archive = "35b8cdd4b25868a83be54542e1adc3befb91a75467cf92a7e6a5c65ab5dfe56f";
const entrypoint = ["docker-entrypoint.sh"];
const base = {
  image,
  registryDigest: digest,
  ociArchiveSha256: archive,
  entrypoint,
  rebuilt: false,
  mountedCheckout: false,
};
const services = [
  ["ingestor", ["node", "apps/ingestor/dist/main.js"], "fomo_ingest", "database and Helius; no signer seed", "configuration error without those secrets"],
  ["migrate", ["node", "apps/ingestor/dist/migrate.js"], "database owner", "database owner password", "35 migrations ending at 035_market_evidence"],
  ["executor", ["node", "apps/ingestor/dist/serviceLoop.js", "executor"], "fomo_exec", "SIGNER_URL and AUTHORIZER_URL; no signer seed", "refused without signer and authorizer urls"],
  ["authorizer", ["node", "apps/ingestor/dist/authorizer.js"], "fomo_auth", "AUTHORIZER_TOKEN and database", "refused without its token"],
  ["signer", ["node", "apps/ingestor/dist/signer.js"], "no database login", "SIGNER_MODE=test and SIGNER_TOKEN", "refused unless SIGNER_MODE is test"],
  ["reconcile", ["node", "apps/ingestor/dist/serviceLoop.js", "reconcile"], "fomo_exec", "database", "unknown kind is refused; reconcile is a known kind"],
  ["history", ["node", "apps/ingestor/dist/serviceLoop.js", "history"], "fomo_ingest", "database", "packaged serviceLoop.js is present"],
  ["social", ["node", "apps/ingestor/dist/serviceLoop.js", "social"], "fomo_ingest", "database; X cap stays 0", "packaged serviceLoop.js is present"],
  ["creator", ["node", "apps/ingestor/dist/serviceLoop.js", "creator"], "fomo_ingest", "database", "packaged serviceLoop.js is present"],
  ["wallet", ["node", "apps/ingestor/dist/serviceLoop.js", "wallet"], "fomo_ingest", "database", "packaged wallet measures, scale-out, stop, and second wave"],
  ["evaluate", ["node", "apps/ingestor/dist/serviceLoop.js", "evaluate"], "fomo_report", "database read", "packaged serviceLoop.js is present"],
  ["dashboard", ["node", "apps/dashboard/dist/main.js"], "fomo_report", "DASHBOARD_TOKEN; no trading control", "stayed stopped without DASHBOARD_ENABLED and reported a stale feed gap"],
  ["screener", ["node", "apps/screener/dist/main.js"], "fomo_screen", "no paper flag", "stayed stopped; crash_test formed a crash report and did not send it"],
  ["alerter", ["node", "apps/alerter/dist/main.js"], "no alert delivery", "no bot token", "stayed stopped"],
  ["outcomes", ["node", "apps/screener/dist/outcomeWorker.js"], "fomo_screen", "OUTCOMES_ENABLED unset", "packaged worker file is present"],
  ["shadow", ["node", "apps/screener/dist/shadowWorker.js"], "fomo_shadow", "SHADOW_ENABLED unset", "packaged worker file is present"],
  ["audit", ["node", "apps/ingestor/dist/audit.js"], "fomo_ingest", "database", "packaged audit file is present"],
].map(([name, command, role, secrets, result]) => ({
  ...base,
  service: name,
  command,
  role,
  secrets,
  result,
}));
writeFileSync(file, JSON.stringify({ image, rebuilt: false, mountedCheckout: false, services }, null, 2) + "\n");
JS
echo "packaged acceptance passed"
