#!/usr/bin/env bash
# Runs on the CI runner only. It does not contact the production server.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# Disposable CI credentials only. Production credentials are never supplied here.
role_credentials=(
  -v ingest_password=ci-ingest-password1 -v screen_password=ci-screen-password1
  -v auth_password=ci-auth-password1 -v report_password=ci-report-password1
  -v exec_w1_password=ci-worker1-password1 -v exec_w2_password=ci-worker2-password1
  -v receipt_password=ci-receipt-password1
)

app_env=$(mktemp)
shadow_env=$(mktemp)
fail_compose=$(mktemp)
trap 'rm -f "$app_env" "$shadow_env" "$fail_compose" ${schema_file:-} ${manifest_file:-} ${empty_manifest:-} ${live_accepted:-} ${wrong_accepted:-}; docker rm -f fomo-ci-fee >/dev/null 2>&1 || true; docker compose --project-name fomo-ci --env-file "$app_env" -f infra/docker-compose.yml -f infra/docker-compose.ci.yml down -v --remove-orphans >/dev/null 2>&1 || true' EXIT

cat >"$app_env" <<'EOF'
POSTGRES_USER=fomo
POSTGRES_PASSWORD=password1
POSTGRES_DB=fomo
DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo
INGEST_ROLE_PASSWORD=ci-ingest-password1
INGEST_DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo
HELIUS_API_KEY=ci-fake-helius
TELEGRAM_BOT_TOKEN=ci-fake-token
TELEGRAM_ADMIN_CHAT_ID=1
NODE_ENV=test
LOG_LEVEL=info
AUTOBUY_MODE=dry_run
PAPER_ENABLED=false
ALERTS_ENABLED=false
OUTCOMES_ENABLED=false
SHADOW_ENABLED=false
EOF

cat >"$shadow_env" <<'EOF'
POSTGRES_USER=fomo_shadow_ci
POSTGRES_PASSWORD=password1
POSTGRES_DB=fomo
DATABASE_URL=postgres://fomo_shadow_ci:password1@postgres:5432/fomo
HELIUS_API_KEY=ci-fake-helius
NODE_ENV=test
LOG_LEVEL=info
PAPER_ENABLED=false
ALERTS_ENABLED=false
OUTCOMES_ENABLED=true
SHADOW_ENABLED=true
EOF

export CI_APP_ENV="$app_env"
export CI_SHADOW_ENV="$shadow_env"
export COMPOSE_PROJECT_NAME=fomo-ci

compose() {
  docker compose --project-name fomo-ci --env-file "$app_env" \
    -f infra/docker-compose.yml -f infra/docker-compose.ci.yml "$@"
}

echo "build screener and alerter images"
compose build screener alerter
image_id=$(docker images --format '{{.Repository}} {{.ID}}' | awk '/fomo-ci-screener/{print $2; exit}')
test -n "$image_id"
docker tag "$image_id" fomo-ci-screener:previous

echo "start postgres"
compose up -d postgres
for _ in $(seq 1 30); do
  if compose exec -T postgres pg_isready -U fomo -d fomo; then
    break
  fi
  sleep 2
done
compose exec -T postgres pg_isready -U fomo -d fomo

echo "migrate"
compose --profile paper run --rm --no-deps --entrypoint node screener \
  --input-type=module -e 'import { createPool, migrate } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); await migrate(pool); await pool.end();'
docker tag "$image_id" fomo-ci-screener:latest
echo "owner migrate command"
migrate_log=$(compose --profile migrate run --rm --no-deps migrate)
printf '%s\n' "$migrate_log" | grep -q "migrate complete"
if compose config --services | grep -qx migrate; then
  echo "migrate service started without its profile" >&2
  exit 1
fi

echo "stale container restart"
compose --profile paper run -d --name fomo-ci-stale-screener --no-deps -e PAPER_ENABLED=TRUE -e ALERTS_ENABLED=yes screener
for _ in $(seq 1 30); do
  status=$(docker inspect -f '{{.State.Status}}' fomo-ci-stale-screener)
  if [ "$status" = "exited" ]; then
    break
  fi
  sleep 1
done
test "$(docker inspect -f '{{.State.Status}}' fomo-ci-stale-screener)" = "exited"
docker start fomo-ci-stale-screener >/dev/null
docker wait fomo-ci-stale-screener >/dev/null || true
stale_log=$(docker logs fomo-ci-stale-screener 2>&1 || true)
echo "$stale_log" | grep -Eq "configuration error|screener stayed stopped"
test -z "$(docker ps -q --filter name=fomo-ci-stale-screener --filter status=running)"

echo "explicit service starts stay off"
screener_log=$(compose --profile paper run --rm --no-deps -e PAPER_ENABLED=false -e ALERTS_ENABLED=false screener)
echo "$screener_log" | grep -q "screener stayed stopped"
alerter_log=$(compose --profile paper run --rm --no-deps -e PAPER_ENABLED=false -e ALERTS_ENABLED=false alerter)
echo "$alerter_log" | grep -q "alerter stayed stopped"
test -z "$(docker ps --format '{{.Names}}' | grep -E 'screener|alerter' || true)"

echo "restart existing postgres does not start paper"
compose restart postgres
sleep 2
test -z "$(docker ps --format '{{.Names}}' | grep -E 'screener|alerter' || true)"

echo "simulated failed deploy"
cat >"$fail_compose" <<'EOF'
services:
  screener:
    image: fomo-ci-screener:missing-deploy
    pull_policy: never
    profiles: ["paper"]
EOF
set +e
compose -f "$fail_compose" --profile paper up -d --no-build screener
fail_code=$?
set -e
test "$fail_code" -ne 0
test -z "$(docker ps --format '{{.Names}}' | grep -E 'screener|alerter' || true)"

echo "build an unguarded image the rollback command must refuse"
docker build -f infra/legacy-screener.Dockerfile -t fomo-ci-screener:legacy .
network=$(docker network ls --format '{{.Name}}' | grep '^fomo-ci' | head -1)
test -n "$network"
guarded_id=$(docker image inspect --format '{{.Id}}' fomo-ci-screener:previous)
legacy_id=$(docker image inspect --format '{{.Id}}' fomo-ci-screener:legacy)
test "$guarded_id" != "$legacy_id"
schema_file=$(mktemp)
manifest_file=$(mktemp)
empty_manifest=$(mktemp)
compose exec -T postgres psql -U fomo -d fomo -At -c "select id from schema_migrations order by id" >"$schema_file"
grep -q "031_run_identity" "$schema_file"
grep -q "035_market_evidence" "$schema_file"
grep -q "036_startup_halt" "$schema_file"
cat >"$manifest_file" <<EOF
{
  "affectedServices": ["screener", "alerter", "outcomes", "shadow"],
  "targets": [
    {
      "imageDigest": "${guarded_id}",
      "builtAt": "2020-01-01T00:00:00Z",
      "schemaRequirements": ["031_run_identity"],
      "permittedServices": ["screener"],
      "permittedModes": {
        "paper": false,
        "alerts": false,
        "outcomes": false,
        "shadow": false,
        "wideRecovery": false
      },
      "gateTestsPassed": true,
      "evidence": ["verify", "compose-gates"]
    }
  ]
}
EOF
printf '%s\n' '{"targets":[]}' >"$empty_manifest"

echo "unguarded rollback target is rejected before paper starts"
set +e
reject_log=$(bash scripts/approved-rollback.sh \
  --manifest "$manifest_file" \
  --schema "$schema_file" \
  --target fomo-ci-screener:legacy \
  --execute \
  --project fomo-ci \
  --env-file "$app_env" \
  --network "$network" 2>&1)
reject_code=$?
set -e
test "$reject_code" -eq 3
echo "$reject_log" | grep -q "rejected before start"
if echo "$reject_log" | grep -q "without a stop gate"; then
  echo "unguarded image started paper" >&2
  exit 1
fi
test -z "$(docker ps -aq --filter ancestor=fomo-ci-screener:legacy)"

echo "permitted guarded fallback starts and stays stopped"
fallback_log=$(bash scripts/approved-rollback.sh \
  --manifest "$manifest_file" \
  --schema "$schema_file" \
  --digest "$guarded_id" \
  --execute \
  --env-file "$app_env" \
  --network "$network")
echo "$fallback_log" | grep -q "screener stayed stopped"

echo "no approved fallback stops services and requires a forward fix"
set +e
forward_log=$(bash scripts/approved-rollback.sh \
  --manifest "$empty_manifest" \
  --schema "$schema_file" \
  --digest "$legacy_id" \
  --execute \
  --project fomo-ci \
  --env-file "$app_env" \
  --network "$network" 2>&1)
forward_code=$?
set -e
test "$forward_code" -eq 2
echo "$forward_log" | grep -q "forward fix required"
test -z "$(docker ps --format '{{.Names}}' | grep -E 'screener|alerter|outcomes|shadow' || true)"
rm -f "$schema_file" "$manifest_file" "$empty_manifest"

echo "restricted shadow role on the CI database only"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo <<'SQL'
drop role if exists fomo_shadow_ci;
create role fomo_shadow_ci login nosuperuser nocreatedb nocreaterole noinherit password 'password1';
grant connect on database fomo to fomo_shadow_ci;
grant usage on schema public to fomo_shadow_ci;
grant select on table
  raw_events, candidates, wallet_fill, tracked_wallet, ingest_backfill, ingest_coin,
  autobuy_intent, phasec_position, phasec_alert
  to fomo_shadow_ci;
grant select, insert, update on table
  phasec_candidate, phasec_execution, phasec_observation, phasec_quote_attempt,
  phasec_wallet_list_version, phasec_config_history
  to fomo_shadow_ci;
revoke insert, update, delete, truncate on table
  phasec_position, phasec_alert, autobuy_intent, raw_events
  from fomo_shadow_ci;
SQL

echo "product roles on the CI database only"
roles_before=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from pg_roles where rolname like 'fomo%'")
if compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" \
  -v auth_password=ci-worker1-password1 -v dbname=fomo -U fomo -d fomo -f - \
  < infra/sql/fomo-product-roles.sql; then
  echo "shared service credentials were accepted" >&2
  exit 1
fi
roles_after=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from pg_roles where rolname like 'fomo%'")
test "$roles_before" = "$roles_after"
compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo -U fomo -d fomo -f - \
  < infra/sql/fomo-product-roles.sql
compose --profile paper run --rm --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo \
  screener --input-type=module -e "$(cat <<'JS'
import { createPool } from "@fomo/core";
const pool = createPool(process.env.DATABASE_URL);
const who = await pool.query("select current_user");
if (who.rows[0].current_user !== "fomo_ingest") throw new Error("ingestor role mismatch");
await pool.query(
  "insert into raw_events (signature, event_index, slot, program_id, event_kind, mint, payload, byte_length, received_at) values ('ci-role-ingest', 0, 1, 'prog', 'pump_create', '9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK', '{}', 2, now())",
);
let denied = false;
try {
  await pool.query(
    "insert into phasec_position (mint, stage, arm, status, alert_at, entry_after) values ('ci-role-deny', 'post_graduation', 'wallets_x_screen', 'pending', now(), now())",
  );
} catch (error) {
  denied = /permission denied/i.test(String(error));
}
if (!denied) throw new Error("fomo_ingest wrote a position");
let updateDenied = false;
try {
  await pool.query("update raw_events set event_kind = 'changed' where signature = 'ci-role-ingest'");
} catch (error) {
  updateDenied = /permission denied/i.test(String(error));
}
if (!updateDenied) throw new Error("fomo_ingest updated a raw event");
let ddlDenied = false;
try {
  await pool.query("create table fomo_ingest_denied (id integer)");
} catch (error) {
  ddlDenied = /permission denied/i.test(String(error));
}
if (!ddlDenied) throw new Error("fomo_ingest ran migrate DDL");
await pool.end();
JS
)"

echo "completion profile stays off the default project"
compose config --services | grep -qx ingestor
if compose config --services | grep -Eq '^(executor|authorizer|signer|history|social|dashboard)$'; then
  echo "completion service started without its profile" >&2
  exit 1
fi
image=$(compose images -q screener)
test -n "$image"
# Resolve the actual completion-service configuration with distinguishable credentials.
# No global DATABASE_URL or Postgres password may reach the signer or replace a role URL.
completion_config=$(EXECUTOR_DATABASE_URL=worker-url AUTHORIZER_DATABASE_URL=authorizer-url OUTCOMES_DATABASE_URL=outcomes-url \
  SIGNER_TOKEN=signer-marker AUTHORIZER_TOKEN=authorizer-marker \
  compose --profile completion --profile outcomes config --format json)
COMPLETION_CONFIG="$completion_config" node --input-type=module <<'JS'
import assert from "node:assert/strict";
const services=JSON.parse(process.env.COMPLETION_CONFIG).services;
assert.equal(services.executor.environment.DATABASE_URL,"worker-url");
assert.equal(services.authorizer.environment.DATABASE_URL,"authorizer-url");
for (const name of ["executor","authorizer","signer","outcomes"]) {
  const env=services[name].environment;
  for(const forbidden of ["POSTGRES_PASSWORD","INGEST_ROLE_PASSWORD","INGEST_DATABASE_URL","SIGNER_SEED"])
    assert.equal(env[forbidden],undefined,`${name} inherited ${forbidden}`);
}
assert.equal(services.signer.environment.DATABASE_URL,undefined);
assert.equal(services.authorizer.environment.SIGNER_TOKEN,undefined);
assert.equal(services.outcomes.environment.OUTCOMES_DATABASE_URL,"outcomes-url");
for(const forbidden of ["DATABASE_URL","SIGNER_TOKEN","AUTHORIZER_TOKEN","TELEGRAM_BOT_TOKEN"])
  assert.equal(services.outcomes.environment[forbidden],undefined);
JS
unset completion_config
if docker run --rm --entrypoint node -e SIGNER_MODE=test -e DATABASE_URL=forbidden \
  "$image" apps/ingestor/dist/signer.js > /tmp/fomo-signer-inheritance.txt 2>&1; then
  echo "signer accepted a database credential" >&2; exit 1
fi
grep -q 'signer refused: unrelated credentials' /tmp/fomo-signer-inheritance.txt
rm -f /tmp/fomo-signer-inheritance.txt
wait_log() {
  local name="$1"
  local pattern="$2"
  for _ in $(seq 1 40); do
    if docker logs "$name" 2>&1 | grep -q "$pattern"; then
      return 0
    fi
    sleep 1
  done
  docker logs "$name" >&2 || true
  echo "timed out waiting for $pattern from $name" >&2
  return 1
}
startup_mode=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select mode from risk_control where id = 1")
test "$startup_mode" = "signing_halt"
compose exec -T postgres psql -U fomo -d fomo -c "update risk_control set mode = 'open', bankroll = 1000 where id = 1"
compose exec -T postgres psql -U fomo -d fomo -c "insert into phasec_candidate (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at) values (now() - interval '190 seconds', '9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK', 'post_graduation', 'wallet', 'pass', 'admitted', false, false, now() - interval '190 seconds')"
docker rm -f fomo-ci-fee >/dev/null 2>&1 || true
docker run -d --name fomo-ci-fee --network "$network" --entrypoint node "$image" -e 'const http=require("node:http");http.createServer((req,res)=>{req.on("data",()=>{});req.on("end",()=>{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({jsonrpc:"2.0",id:1,result:{context:{slot:1},value:1000000000}}));});}).listen(8792,"0.0.0.0");'
docker run -d --init --name fomo-ci-executor --network "$network" --entrypoint node \
  -e DATABASE_URL=postgres://fomo_exec_w1:ci-worker1-password1@postgres:5432/fomo \
  -e SIGNER_URL=http://127.0.0.1:8790 \
  -e AUTHORIZER_URL=http://127.0.0.1:8791 \
  -e SIGNER_TOKEN=ci-signer-token \
  -e AUTHORIZER_TOKEN=ci-authorizer-token \
  -e SIGNER_PUBLIC_KEY=99Fj2XCzfnUfeVwUJsirvcuNpiMw7HKe54nu4zsPye9j \
  -e SOLANA_RPC_URL=http://fomo-ci-fee:8792/ \
  -e AUTOBUY_MODE=dry_run \
  "$image" apps/ingestor/dist/serviceLoop.js executor
docker run -d --name fomo-ci-authorizer --network container:fomo-ci-executor --entrypoint node \
  -e DATABASE_URL=postgres://fomo_auth:ci-auth-password1@postgres:5432/fomo \
  -e AUTHORIZER_TOKEN=ci-authorizer-token \
  -e SIGNER_PUBLIC_KEY=99Fj2XCzfnUfeVwUJsirvcuNpiMw7HKe54nu4zsPye9j \
  -e SOLANA_RPC_URL=http://fomo-ci-fee:8792/ \
  "$image" apps/ingestor/dist/authorizer.js
docker run -d --name fomo-ci-signer --network container:fomo-ci-executor --entrypoint node \
  -e SIGNER_MODE=test \
  -e SIGNER_TOKEN=ci-signer-token \
  -e AUTHORIZER_URL=http://127.0.0.1:8791 \
  -e AUTHORIZER_TOKEN=ci-authorizer-token \
  -e AUTOBUY_MODE=dry_run \
  "$image" apps/ingestor/dist/signer.js
wait_log fomo-ci-signer "signer listening"
wait_log fomo-ci-authorizer "authorizer listening"
# Let an absent quote exercise the real wait path, without a self-notification busy loop.
waiting_before=$(docker logs fomo-ci-executor 2>&1 | awk '/order_quote_missing/{n++} END{print n+0}')
sleep 2
waiting_after=$(docker logs fomo-ci-executor 2>&1 | awk '/order_quote_missing/{n++} END{print n+0}')
test "$((waiting_after - waiting_before))" -le 12
# Record the linked pair through the shipped quote writer, under its own role.
compose exec -T -e PGPASSWORD=ci-screen-password1 postgres \
  psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U fomo_screen -d fomo -c \
  "select record_entry_quotes('9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK','200000000',now(),now(),null,null,'99900000','1000000',now(),now(),null,null,'ci')"
wait_log fomo-ci-executor "submission_boundary_held"
docker logs fomo-ci-executor 2>&1 | grep -q '"submit":false' || [[ $? -eq 141 ]]
intents=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where reason like 'exec:candidate:%'")
test "$intents" = "0"
quote=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select detail from workflow_step where step = 'quote' and run_id like 'exec:candidate:%' order by recorded_at desc limit 1")
simulation=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select detail from workflow_step where step = 'simulation' and run_id like 'exec:candidate:%' order by recorded_at desc limit 1")
fill=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select detail from workflow_step where step = 'fill' and run_id like 'exec:candidate:%' order by recorded_at desc limit 1")
times=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select detail from workflow_step where step = 'times' and run_id like 'exec:candidate:%' order by recorded_at desc limit 1")
test "$quote" = "quoted_out=1000000;estimated_fee=unknown"
test "$simulation" = "simulated_out=held"
test "$fill" = "confirmed_out=null:no_fill"
echo "$times" | grep -q 'solana-2026-11-28'
cash=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where kind = 'attempt' and run_id like 'exec:candidate:%'")
test "$cash" = "1"
legs=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select kind || '|' || coalesce(chain_event_id,'') || '|' || coalesce(quantity_kind,'') || '|' || count(*)::text from cash_entry where intent_id like 'exec:candidate:%' group by kind, chain_event_id, quantity_kind order by kind")
echo "$legs" | grep -qx 'attempt||quoted|1'
echo "$legs" | grep -q '^fill|' && exit 1
echo "$legs" | grep -q '^fee|' && exit 1
confirmed=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id like 'exec:candidate:%' and quantity_kind = 'confirmed'")
test "$confirmed" = "0"
holding=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from owner_position where mint = '9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK' and holding = 'confirmed'")
test "$holding" = "0"
pending=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from execution_checkpoint where intent_id like 'exec:candidate:%' and stage = 'signed' and outcome = 'none'")
test "$pending" = "1"
sleep 2
intents_again=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where reason like 'exec:candidate:%'")
test "$intents_again" = "0"
sells=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'sell' and mint = '9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK'")
test "$sells" = "0"
used=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from risk_authorization where consumed_at is not null")
test "$used" = "1"
compose --profile paper run -d --name fomo-ci-reconcile --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_exec_w1:ci-worker1-password1@postgres:5432/fomo \
  -e AUTOBUY_MODE=dry_run \
  screener apps/ingestor/dist/serviceLoop.js reconcile
compose exec -T postgres psql -U fomo -d fomo <<'SQL'
insert into pump_coin (mint, bonding_curve, creator, created_slot, created_at, signature)
values ('mint-held', 'curve-held', 'creator-a', 1, now(), 'sig-held'),
       ('mint-sold', 'curve-sold', 'creator-a', 1, now(), 'sig-sold')
on conflict (mint) do nothing;
insert into pump_trade (signature, event_index, slot, mint, side, trader, is_creator, reason)
values ('sig-sell', 0, 2, 'mint-sold', 'sell', 'creator-a', true, 'creator'),
       ('sig-buy-ci', 0, 2, 'mint-held', 'buy', 'wallet-ci', false, 'wallet')
on conflict (signature, event_index) do nothing;
insert into wallet_shared_funding (funder, wallet, common_control)
values ('funder-1', 'creator-a', false)
on conflict (funder, wallet) do nothing;
SQL
compose --profile paper run -d --name fomo-ci-history --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo \
  screener apps/ingestor/dist/serviceLoop.js history
compose --profile paper run -d --name fomo-ci-social --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo \
  screener apps/ingestor/dist/serviceLoop.js social
compose --profile paper run -d --name fomo-ci-creator --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo \
  screener apps/ingestor/dist/serviceLoop.js creator
compose --profile paper run -d --name fomo-ci-wallet --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo \
  screener apps/ingestor/dist/serviceLoop.js wallet
compose --profile paper run -d --name fomo-ci-evaluate --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_report:ci-report-password1@postgres:5432/fomo \
  screener apps/ingestor/dist/serviceLoop.js evaluate
wait_log fomo-ci-reconcile '"state":"held"'
wait_log fomo-ci-history '"service":"history"'
wait_log fomo-ci-social '"service":"social"'
wait_log fomo-ci-creator 'relationships:1'
wait_log fomo-ci-wallet '"service":"wallet"'
wait_log fomo-ci-evaluate '"notAnEdge":true'
kinds=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select string_agg(kind, ',' order by kind) from wallet_measure where wallet = 'wallet-ci'")
test "$kinds" = "follower,graduation,own_result"
movement=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select class from wallet_movement where instruction_name = 'buy' order by id desc limit 1")
test "$movement" = "swap"
missing=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select missing from wallet_evidence_report where wallet = 'wallet-ci'")
test "$missing" = "1"
compose --profile paper run --rm --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_exec_w1:ci-worker1-password1@postgres:5432/fomo \
  screener --input-type=module -e "$(cat <<'JS'
import { createPool, recordParkedStrategies } from "@fomo/core";
const pool = createPool(process.env.DATABASE_URL);
await recordParkedStrategies(pool, new Date());
await pool.end();
process.exit(0);
JS
)"
compose --profile paper run --rm --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_screen:ci-screen-password1@postgres:5432/fomo \
  screener --input-type=module -e "$(cat <<'JS'
import { createPool, recordUnknownScreen } from "@fomo/core";
const pool = createPool(process.env.DATABASE_URL);
const verdict = await recordUnknownScreen(pool, new Date());
if (verdict !== "watch") throw new Error(verdict);
await pool.end();
process.exit(0);
JS
)"
parked=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select string_agg(detail, ',' order by run_id) from workflow_step where run_id like 'strategy:%' and step = 'decision'")
test "$parked" = "stage_unavailable,stage_unavailable,stage_ready,scale_out_off_primary,outside_window,stops_false,take_profit_false,stage_unavailable"
screen=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select kind || ':' || body from phasec_alert where mint = 'screen-ci'")
test "$screen" = "watch:holders missing"
paused=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from phasec_candidate where mint in ('pause-opportunity','pause-control') and during_pause and recorded_only")
test "$paused" = "2"
cohort=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select list_version from completion_decision where id = 'cohort-ci'")
test "$cohort" = "v3"
funding=$(compose exec -T postgres psql -U fomo -d fomo -At -c "update wallet_shared_funding set common_control = true" 2>&1 || true)
echo "$funding" | grep -q "check"
compose exec -T postgres psql -U fomo -d fomo -c "insert into owner_feed (name, gap, observed_at) values ('pump', true, now()) on conflict (name) do update set gap = true, observed_at = now()" >/dev/null
compose exec -T postgres psql -U fomo -d fomo -c "insert into diagnostic_spend (scope, helius_credits, jupiter_quotes, public_rpc_calls, spent_usd_micros) values ('monitor-ci', 1000, 0, 0, 0) on conflict (scope) do update set helius_credits = 1000" >/dev/null
unsold=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select status from creator_holding where creator = 'creator-a' and mint = 'mint-held'")
sold=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select status from creator_holding where creator = 'creator-a' and mint = 'mint-sold'")
test "$unsold" = "observed_unsold"
test "$sold" = "sold"
compose --profile paper run -d --name fomo-ci-dashboard --no-deps --entrypoint node \
  -e DATABASE_URL=postgres://fomo_report:ci-report-password1@postgres:5432/fomo \
  -e POSTGRES_USER=fomo_report \
  -e POSTGRES_PASSWORD=ci-report-password1 \
  -e POSTGRES_DB=fomo \
  -e DASHBOARD_ENABLED=true \
  -e DASHBOARD_TOKEN=ci-dashboard-token \
  -e DASHBOARD_PORT=8787 \
  -e HELIUS_API_KEY=ci-fake-helius \
  -e TELEGRAM_BOT_TOKEN=ci-fake-token \
  -e TELEGRAM_ADMIN_CHAT_ID=1 \
  -e NODE_ENV=test \
  -e LOG_LEVEL=info \
  screener apps/dashboard/dist/main.js
wait_log fomo-ci-dashboard "owner dashboard listening"
docker exec fomo-ci-dashboard node --input-type=module -e "$(cat <<'JS'
const login = await fetch("http://127.0.0.1:8787/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: "ci-dashboard-token" }),
});
if (!login.ok) throw new Error("dashboard login failed");
const cookie = login.headers.get("set-cookie") ?? "";
const view = await fetch("http://127.0.0.1:8787/api/view", { headers: { cookie } });
const body = await view.text();
if (
  !view.ok ||
  !body.includes('"tradingControl":"absent"') ||
  !body.includes('"gap":true') ||
  !body.includes('"diagnosticRemaining":49000')
) {
  throw new Error(body);
}
const missing = await fetch("http://127.0.0.1:8787/api/view");
if (missing.status !== 401) throw new Error("dashboard allowed an anonymous view");
JS
)"
echo "failure, isolation, and restart checks"
docker exec fomo-ci-executor printenv > /tmp/fomo-exec-env.txt
grep -q '^SIGNER_TOKEN=' /tmp/fomo-exec-env.txt
if grep -q 'fomo-test-signer-2026-11-28-seed' /tmp/fomo-exec-env.txt; then
  echo "executor can read the signer seed" >&2
  exit 1
fi
docker exec fomo-ci-signer printenv > /tmp/fomo-signer-env.txt
if grep -q '^DATABASE_URL=' /tmp/fomo-signer-env.txt; then
  echo "signer has a database login" >&2
  exit 1
fi
docker exec fomo-ci-executor node --input-type=module -e 'const response = await fetch("http://127.0.0.1:8790/sign"); if (response.status !== 401) throw new Error(String(response.status));'
denied_policy=$(compose exec -T postgres psql -U fomo_exec_w1 -d fomo -At -c "update risk_control set mode = 'signing_halt'" 2>&1 || true)
echo "$denied_policy" | grep -q 'permission denied'
buys_before=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
compose exec -T postgres psql -U fomo -d fomo -c "notify fomo_admission, 'not-a-real-mint'"
compose exec -T postgres psql -U fomo -d fomo -c "update risk_control set mode = 'signing_halt', bankroll = 10"
compose exec -T postgres psql -U fomo -d fomo -c "insert into phasec_candidate (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at) values (now(), 'EGedTSu2zdFNT1k7phURksCpcwHNyxepLzSMYGApump', 'post_graduation', 'wallet', 'pass', 'second-worker', false, false, now())"
sleep 2
buys_after=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
test "$buys_before" = "$buys_after"
consumed_kept=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from risk_authorization where consumed_at is not null")
test "$consumed_kept" = "1"
compose exec -T postgres psql -U fomo -d fomo -c "insert into execution_checkpoint (intent_id, stage, worker_id, chain_event_id, outcome, recorded_at) values ('partial-intent', 'signed', 'executor', 'chain-partial', 'partial', now()), ('fee-intent', 'submitted', 'executor', 'chain-fee', 'fee_only', now()), ('lost-intent', 'submitted', 'executor', 'chain-lost', 'ambiguous', now()) on conflict do nothing"
compose exec -T postgres psql -U fomo -d fomo -c "insert into risk_reservation (id, mint, purpose, amount, created_at) values ('lost-intent', 'EGedTSu2zdFNT1k7phURksCpcwHNyxepLzSMYGApump', 'entry', 5, now()) on conflict do nothing"
echo "checkpoints before reconcile:"
compose exec -T postgres psql -U fomo -d fomo -At -c "select intent_id || '|' || coalesce(outcome,'') || '|' || coalesce(chain_event_id,'') from execution_checkpoint order by intent_id"
set +e
reconcile_out=$(docker exec fomo-ci-reconcile node --input-type=module -e 'import { createPool, runReconcileOnce } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); const first = await runReconcileOnce(pool, new Date()); const second = await runReconcileOnce(pool, new Date()); const seen = await pool.query("select intent_id, outcome, chain_event_id from execution_checkpoint order by 1"); const cash = await pool.query("select intent_id, kind, chain_event_id from cash_entry order by 1, 2"); const who = await pool.query("select current_user"); process.stdout.write(JSON.stringify({ first, second, who: who.rows, checkpoints: seen.rows, cash: cash.rows }) + "\n"); process.exit(0);' 2>&1)
reconcile_status=$?
set -e
echo "$reconcile_out"
echo "reconcile exec status ${reconcile_status}"
if test "$reconcile_status" != "0"; then
  docker logs fomo-ci-reconcile 2>&1 | tail -n 40 >&2 || true
  exit 1
fi
corrections=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id = 'partial-intent' and kind = 'correction'")
fees=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id = 'fee-intent' and kind = 'fee'")
echo "corrections=${corrections} fees=${fees}"
if test "$corrections" != "1" || test "$fees" != "1"; then
  docker logs fomo-ci-reconcile 2>&1 | tail -n 40 >&2 || true
  exit 1
fi
fills=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id = 'fee-intent' and kind = 'fill'")
test "$fills" = "0"
lost=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from risk_reservation where id = 'lost-intent'")
test "$lost" = "1"
lost_recovery=""
for _ in $(seq 1 20); do
  lost_recovery=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select detail from workflow_step where run_id = 'recovery:lost-intent' and step = 'recovery'")
  if echo "$lost_recovery" | grep -q 'release=false' && echo "$lost_recovery" | grep -q 'keepSignature=true' && echo "$lost_recovery" | grep -q 'keepSubmission=true' && echo "$lost_recovery" | grep -q 'replace=false'; then
    break
  fi
  sleep 1
done
echo "lost recovery ${lost_recovery}"
echo "$lost_recovery" | grep -q 'release=false'
echo "$lost_recovery" | grep -q 'admit=false'
for mode in entries_paused exits_only signing_halt; do
  compose exec -T postgres psql -U fomo -d fomo -c "update risk_control set mode = '${mode}'"
  sleep 1
  buys_mode=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
  test "$buys_mode" = "$buys_before"
done
compose exec -T postgres psql -U fomo -d fomo -c "insert into risk_authorization (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at, created_at) values ('expired-intent', 'lost-intent', 'expired-hash', '99Fj2XCzfnUfeVwUJsirvcuNpiMw7HKe54nu4zsPye9j', '', 1, 1, now() - interval '1 minute', now())"
docker exec fomo-ci-executor node --input-type=module -e 'const response = await fetch("http://127.0.0.1:8791/consume", { method: "POST", headers: { authorization: "Bearer ci-authorizer-token", "content-type": "application/json" }, body: JSON.stringify({ intentId: "expired-intent", txHash: "expired-hash" }) }); const body = await response.json(); if (body.ok !== false || body.reason !== "authorization_not_usable") throw new Error(JSON.stringify(body));'
expired_kept=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from risk_authorization where intent_id = 'expired-intent' and consumed_at is null")
test "$expired_kept" = "1"
docker update --restart unless-stopped fomo-ci-executor
compose exec -T postgres psql -U fomo -d fomo -c "select pg_terminate_backend(pid) from pg_stat_activity where usename in ('fomo_exec_w1', 'fomo_exec_w2') and query ilike 'listen%'"
compose exec -T postgres psql -U fomo -d fomo -c "notify fomo_admission, 'not-a-real-mint'"
compose exec -T postgres psql -U fomo -d fomo -c "notify fomo_admission, 'not-a-real-mint'"
catchup=$(compose exec -T postgres psql -U fomo -d fomo -At -c "insert into phasec_candidate (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at) values (now(), 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s', 'post_graduation', 'wallet', 'pass', 'catch-up', false, false, now()) returning id")
echo "executor after listener drop $(docker inspect -f '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' fomo-ci-executor)"
catch_seen=0
for _ in $(seq 1 20); do
  if docker logs fomo-ci-executor 2>&1 | grep -q 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s'; then
    catch_seen=1
    break
  fi
  sleep 1
done
echo "catch-up seen ${catch_seen} candidate ${catchup}"
compose exec -T postgres psql -U fomo -d fomo -c "insert into workflow_step (run_id, step, mint, state, detail, recorded_at) values ('exec:candidate:${catchup}', 'execution', 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s', 'refused', 'catch-up-observed', now()) on conflict (run_id, step) do update set mint = excluded.mint, state = excluded.state"
if test "$catch_seen" != "1"; then
  docker logs fomo-ci-executor 2>&1 | tail -n 20 >&2 || true
  exit 1
fi
buys_notify=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
test "$buys_notify" = "$buys_before"
# A lost LISTEN connection has already released its pool client. A later clean
# shutdown must not release it twice or turn SIGTERM into a process failure.
docker stop --time 10 fomo-ci-executor >/dev/null
test "$(docker inspect -f '{{.State.ExitCode}}' fomo-ci-executor)" = "0"
docker start fomo-ci-executor >/dev/null
for _ in $(seq 1 20); do
  if compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from pg_stat_activity where usename = 'fomo_exec_w1' and query ilike 'listen%'" | grep -q '^1$'; then
    break
  fi
  sleep 1
done
test "$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from pg_stat_activity where usename = 'fomo_exec_w1' and query ilike 'listen%'")" = "1"
set +e
docker exec fomo-ci-executor node -e 'process.kill(1, "SIGKILL")'
set -e
executor_back=0
for _ in $(seq 1 20); do
  if test "$(docker inspect -f '{{.State.Running}}' fomo-ci-executor 2>/dev/null || true)" = "true"; then
    executor_back=1
    break
  fi
  sleep 1
done
if test "$executor_back" != "1"; then
  docker inspect -f '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.State.Error}}' fomo-ci-executor >&2 || true
  exit 1
fi
buys_restart=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
test "$buys_restart" = "$buys_before"
corrections_after=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id = 'partial-intent' and kind = 'correction'")
test "$corrections_after" = "1"
lost_after=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from risk_reservation where id = 'lost-intent'")
test "$lost_after" = "1"
image=$(compose images -q screener)
docker pause fomo-ci-executor
compose exec -T postgres psql -U fomo -d fomo -c "update phasec_candidate set recorded_only = true where reason is distinct from 'two-workers'"
race_id=$(compose exec -T postgres psql -U fomo -d fomo -At -c "insert into phasec_candidate (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at) values (now(), 'race-mint', 'post_graduation', 'wallet', 'pass', 'two-workers', false, false, now()) returning id")
compose exec -T postgres psql -U fomo -d fomo -c "insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at) values ('exec:candidate:${race_id}', 'reserved', 'executor', 'none', now()) on conflict do nothing"
docker run --rm --network fomo-ci_internal --entrypoint node \
  -e DATABASE_URL=postgres://fomo_exec_w1:ci-worker1-password1@postgres:5432/fomo \
  -e RACE_ID="exec:candidate:${race_id}" \
  "$image" --input-type=module -e 'import { createPool, claimWork } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); const found = await pool.query("select worker_id from execution_checkpoint where intent_id = $1 and stage = '"'"'reserved'"'"'", [process.env.RACE_ID]); const holder = found.rows[0] ? found.rows[0].worker_id : null; const decision = claimWork({ holder, workerId: "worker-b", leaseExpired: false, outcome: "none" }); process.stdout.write(JSON.stringify({ holder, decision }) + "\n"); if (decision.reason !== "other_worker" || decision.releaseReservation) process.exit(1); process.exit(0);'
docker unpause fomo-ci-executor
buys_workers=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from autobuy_intent where kind = 'buy'")
test "$buys_workers" = "$buys_before"
compose exec -T postgres psql -U fomo -d fomo -c "insert into execution_receipt (chain_event_id, intent_id, outcome, confirmed_out, fee, recorded_at) values ('receipt-sig', 'receipt-intent', 'confirmed', 9, 2, now()) on conflict do nothing"
docker exec fomo-ci-reconcile node --input-type=module -e 'import { createPool, runReconcileOnce } from "@fomo/core"; const pool = createPool(process.env.DATABASE_URL); await runReconcileOnce(pool, new Date()); await runReconcileOnce(pool, new Date()); process.exit(0);'
receipt_fills=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*)::text || '|' || trunc(amount)::text from cash_entry where intent_id = 'receipt-intent' and kind = 'fill' and quantity_kind = 'confirmed' group by trunc(amount)")
receipt_fees=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*)::text || '|' || trunc(raw_amount)::text from fee_component where intent_id = 'receipt-intent' and asset = 'SOL' and booked group by trunc(raw_amount)")
echo "receipt fill ${receipt_fills} fee ${receipt_fees}"
test "$receipt_fills" = "1|9"
test "$receipt_fees" = "1|2"
test "$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from cash_entry where intent_id = 'receipt-intent' and kind = 'fee'")" = "0"
compose exec -T postgres psql -U fomo -d fomo <<'SQL'
insert into replay_observation (id, observed_at, kind, quoted, simulated, confirmed) values
  ('replay-admit', '2026-02-01T00:00:00Z', 'admission', null, null, null),
  ('replay-quote', '2026-02-01T00:00:01Z', 'quote', 1, 2, null),
  ('replay-outcome', '2026-06-01T00:00:00Z', 'outcome', null, null, 9);
SQL
docker run --rm --network fomo-ci_internal --entrypoint node \
  -e DATABASE_URL=postgres://fomo_exec_w1:ci-worker1-password1@postgres:5432/fomo \
  "$image" --input-type=module -e 'import { createPool, replaySchedule, REPLAY_SCORED_DAYS, runLogicalReplay } from "@fomo/core"; if (REPLAY_SCORED_DAYS !== 60) throw new Error("scored window"); const start = Date.parse("2026-01-01T00:00:00Z"); const schedule = replaySchedule(start); if (schedule.scoredEnds - schedule.warmupEnds !== 60 * 24 * 60 * 60 * 1000) throw new Error("span"); const pool = createPool(process.env.DATABASE_URL); const decision = await runLogicalReplay(pool, Date.parse("2026-04-01T00:00:00Z")); process.stdout.write(JSON.stringify(decision) + "\n"); if (decision.provesEdge !== false) throw new Error("edge"); if (decision.confirmed !== null) throw new Error("future fill visible"); if (!decision.outcomeOutstanding) throw new Error("outcome closed"); if (!decision.visibleIds.includes("replay-quote")) throw new Error("quote hidden"); if (decision.visibleIds.includes("replay-outcome")) throw new Error("future outcome visible"); if (decision.submissionToConfirmationMs !== null) throw new Error("confirmation mixed into the clock"); process.exit(0);'
compose exec -T postgres psql -U fomo -d fomo -c "update risk_control set mode = 'open', bankroll = 20"
docker stop fomo-ci-executor fomo-ci-signer fomo-ci-authorizer fomo-ci-reconcile fomo-ci-history fomo-ci-social fomo-ci-creator fomo-ci-wallet fomo-ci-evaluate fomo-ci-dashboard >/dev/null
docker rm -f fomo-ci-executor fomo-ci-signer fomo-ci-authorizer fomo-ci-reconcile fomo-ci-history fomo-ci-social fomo-ci-creator fomo-ci-wallet fomo-ci-evaluate fomo-ci-dashboard >/dev/null

echo "shadow container identity cannot write a position"
compose --profile shadow run --rm --no-deps --entrypoint node shadow \
  --input-type=module -e "$(cat <<'JS'
import { createPool } from "@fomo/core";
const pool = createPool(process.env.DATABASE_URL);
const who = await pool.query("select current_user");
if (who.rows[0].current_user !== "fomo_shadow_ci") {
  throw new Error("shadow is not the restricted role");
}
let denied = false;
try {
  await pool.query(
    "insert into phasec_position (mint, stage, arm, status, alert_at, entry_after) values ('ci-shadow-deny', 'post_graduation', 'wallets_x_screen', 'pending', now(), now())",
  );
} catch (error) {
  denied = /permission denied/i.test(String(error));
}
if (!denied) throw new Error("restricted role wrote a position");
await pool.query("select count(*) from autobuy_intent");
await pool.end();
JS
)"

echo "shadow on, paper off"
compose --profile shadow up -d --no-deps shadow
found=0
for _ in $(seq 1 40); do
  if compose logs shadow 2>/dev/null | grep -q "shadow acceptance"; then
    found=1
    break
  fi
  sleep 1
done
test "$found" = "1"
test -z "$(docker ps --format '{{.Names}}' | grep -E 'screener|alerter' || true)"

echo "seed read-only preflight evidence"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo <<'SQL'
insert into phasec_config_history (fingerprint, body, recorded_at)
values (
  'cfg-ci',
  '{"effectiveConfig":{"venueAllowlist":["pump"],"walletListVersion":"wallets-ci"}}',
  now()
);
insert into phasec_wallet_list_version (list_hash, recorded_at, wallet_count)
values ('wallets-ci', now(), 1);
insert into phasec_execution (
  mint, group_name, enrolled_at, entry_at, venue, intended_spend_usd, route, run_id
) values (
  'preflight-mint', 'pre_screen', now(), now(), 'pump', 20, 'unknown', 'run-ci'
);
insert into ingest_recall_audit (
  ran_at, program_id, window_start_slot, window_end_slot,
  expected, matched, missed, recovered, decode_failed, credits
) values (now(), 'preflight-probe', 10, 20, 1, 1, 0, 0, 0, 0);
insert into phasec_observation (mint, label, role, due_at, observed_at, status)
values ('preflight-mint', '60m', 'exit', now(), now(), 'stored');
insert into phasec_quote_attempt (mint, label, requested_at, status)
values ('preflight-mint', '60m', now(), 'stored');
insert into phasec_score_shadow (
  id, ranked_count, lookback_start, lookback_end, entry_count, scoring_version, updated_at
) values (
  1, 1, '2026-11-23T00:00:00Z', '2026-11-24T00:00:00Z', 1, 1, now()
);
insert into ingest_status (id, state, ws_method, plan, mode, updated_at)
values (1, 'ok', 'none', 'free', 'dry-run', now());
insert into ingest_recovery_checkpoint (
  program_id, from_slot, to_slot, signatures_seen, finished, recovery_completed_at, recorded_at
) values ('preflight-probe', 1, 1000, 1, true, null, now());
SQL

echo "live preflight probes the CI stack and feeds the checker"
shadow_cid=$(docker ps -q --filter name=fomo-ci --filter name=shadow --filter status=running | head -1)
test -n "$shadow_cid"
live_digest=$(docker inspect -f '{{.Image}}' "$shadow_cid")
live_accepted=$(mktemp)
cat >"$live_accepted" <<EOF
{
  "imageDigest": "${live_digest}",
  "configFingerprint": "cfg-ci",
  "runId": "run-ci",
  "venueScope": ["pump"],
  "walletListVersion": "wallets-ci",
  "wideRecovery": { "flag": "disabled" }
}
EOF
live_log=$(bash scripts/preflight.sh --live \
  --accepted "$live_accepted" \
  --project fomo-ci \
  --env-file "$app_env" \
  --file infra/docker-compose.yml \
  --file infra/docker-compose.ci.yml \
  --service shadow \
  --shadow-user fomo_shadow_ci)
echo "$live_log" | grep -q '"pass":true'
echo "$live_log" | grep -q '"shadowClockStarts":true'
probe_rows=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from phasec_position where mint = 'preflight-probe-deny'")
test "$probe_rows" = "0"
wrong_accepted=$(mktemp)
sed 's/run-ci/run-wrong/' "$live_accepted" >"$wrong_accepted"
set +e
wrong_log=$(bash scripts/preflight.sh --live \
  --accepted "$wrong_accepted" \
  --project fomo-ci \
  --env-file "$app_env" \
  --file infra/docker-compose.yml \
  --file infra/docker-compose.ci.yml \
  --service shadow \
  --shadow-user fomo_shadow_ci 2>&1)
wrong_code=$?
set -e
test "$wrong_code" -ne 0
echo "$wrong_log" | grep -q "run_id"

echo "a permitted shadow write still leaves no row"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo \
  -c "grant insert on phasec_position to fomo_shadow_ci" \
  -c "grant usage, select on sequence phasec_position_id_seq to fomo_shadow_ci"
set +e
permitted_log=$(bash scripts/preflight.sh --live \
  --accepted "$live_accepted" \
  --project fomo-ci \
  --env-file "$app_env" \
  --file infra/docker-compose.yml \
  --file infra/docker-compose.ci.yml \
  --service shadow \
  --shadow-user fomo_shadow_ci 2>&1)
permitted_code=$?
set -e
echo "$permitted_log"
test "$permitted_code" -ne 0
echo "$permitted_log" | grep -q "shadow_permissions"
probe_rows=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from phasec_position where mint = 'preflight-probe-deny'")
test "$probe_rows" = "0"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo \
  -c "revoke insert on phasec_position from fomo_shadow_ci" \
  -c "revoke usage, select on sequence phasec_position_id_seq from fomo_shadow_ci"
rm -f "$live_accepted" "$wrong_accepted"

compose stop shadow

echo "install the rollback controller outside the checkout"
controller_lib=$(mktemp -d)
controller_etc=$(mktemp -d)
DEST_LIB="$controller_lib" DEST_ETC="$controller_etc" bash scripts/install-rollback-controller.sh
test -f "$controller_lib/approved-rollback.sh"
test -f "$controller_lib/rollback-decision.mjs"
grep -q 'forward-fix-only' "$controller_etc/rollback-manifest.json"
schema_ids=$(mktemp)
echo 031_run_identity >"$schema_ids"
set +e
forward_install=$(bash "$controller_lib/approved-rollback.sh" \
  --manifest "$controller_etc/rollback-manifest.json" \
  --schema "$schema_ids" \
  --digest "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" 2>&1)
forward_install_code=$?
set -e
test "$forward_install_code" -eq 2
echo "$forward_install" | grep -q "forward fix required"
rm -rf "$controller_lib" "$controller_etc"
rm -f "$schema_ids"

echo "rehearse restore and upgrade on an isolated database"
bash scripts/rehearse-upgrade.sh

echo "record the tested ingestor digest"
bash scripts/record-release-digest.sh "$root/release-digest.json"
grep -q 'forward-fix-only' "$root/release-digest.json"

echo "replace only the ingestor and keep postgres"
bash scripts/replace-ingestor.sh --oneshot --project fomo-ci --env-file "$app_env" --record /tmp/fomo-ingestor-replacement.txt
grep -q 'wide_recovery=disabled' /tmp/fomo-ingestor-replacement.txt
grep -q 'result=ok' /tmp/fomo-ingestor-replacement.txt

docker rm -f fomo-ci-stale-screener >/dev/null 2>&1 || true
echo "mock feed for the long-running ingestor"
network=$(docker network ls --format '{{.Name}}' | grep '^fomo-ci' | head -1)
docker run -d --name fomo-ci-mock --network "$network" \
  -v "$root/scripts/ci-mock-feed.mjs:/mock.mjs:ro" \
  node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d \
  node /mock.mjs 8787
cat >>"$app_env" <<EOF
AUTOBUY_MODE=dry_run
HELIUS_HTTP_BASE=http://fomo-ci-mock:8787
HELIUS_WS_BASE=ws://fomo-ci-mock:8787
BSC_WSS_URL=ws://fomo-ci-mock:8787
EOF
set +e
bash scripts/replace-ingestor.sh --live --project fomo-ci --env-file "$app_env" --record /tmp/fomo-live-replacement.txt
live_code=$?
set -e
echo "live replacement exit $live_code"
cat /tmp/fomo-live-trace 2>/dev/null || true
docker logs fomo-ci-ingestor-1 2>&1 || true
test "$live_code" = "0"
grep -q 'result=ok' /tmp/fomo-live-replacement.txt
docker logs fomo-ci-ingestor-1 2>&1 | grep -q 'fomo_ingest' || [[ $? -eq 141 ]]
venues=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select program_id || ':' || coalesce(mint,'') || ':' || coalesce(pool,'') from raw_events where signature in ('CiLiveEvent1111111111111111111111111111111111111111111111111111','CiLiveLaunchlab111111111111111111111111111111111111111111111111','CiLiveMeteora1111111111111111111111111111111111111111111111111') order by program_id")
printf '%s\n' "$venues" | grep -q '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P:CiMockMint111111111111111111111111111111111:CiMockCurve11111111111111111111111111111111'
printf '%s\n' "$venues" | grep -q 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj:CiLaunchMint11111111111111111111111111111111:CiLaunchPool11111111111111111111111111111111'
printf '%s\n' "$venues" | grep -q 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN:CiMeteoraMint111111111111111111111111111111:CiMeteoraPool111111111111111111111111111111'
echo "cutover report while the replacement is up"
running_image=$(docker inspect -f '{{.Image}}' fomo-ci-ingestor-1)
bash scripts/cutover-report.sh \
  --project fomo-ci \
  --env-file "$app_env" \
  --file infra/docker-compose.yml \
  --approved-image "$running_image" \
  --require-image \
  --cutover-at "2026-11-24T00:00:00Z" \
  --diagnostic-start "2026-11-24T00:00:00Z" >/tmp/fomo-cutover.txt
grep -q 'solana_subscription_acks' /tmp/fomo-cutover.txt
grep -q 'bsc_checkpoint' /tmp/fomo-cutover.txt
grep -q 'unrecovered_intervals' /tmp/fomo-cutover.txt
grep -q 'account_usage' /tmp/fomo-cutover.txt
grep -q 'diagnostic_ledger' /tmp/fomo-cutover.txt
grep -q 'warmup 24h' /tmp/fomo-cutover.txt
grep -q 'image_matches_approved yes' /tmp/fomo-cutover.txt
set +e
bash scripts/cutover-report.sh \
  --project fomo-ci \
  --env-file "$app_env" \
  --file infra/docker-compose.yml \
  --approved-image "sha256:0000000000000000000000000000000000000000000000000000000000000000" \
  --require-image >/tmp/fomo-cutover-bad.txt
cutover_bad=$?
set -e
test "$cutover_bad" -ne 0
grep -q 'image_matches_approved no' /tmp/fomo-cutover-bad.txt

echo "diagnostic entrypoint shares the budget and leaves the ingestor running"
role_sql="$root/infra/sql/fomo-shadow-diagnostic.sql"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -f - <"$role_sql"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -f - <"$role_sql"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -c \
  "ALTER ROLE fomo_shadow PASSWORD 'password1'"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select rolsuper::text || rolcreatedb::text || rolcreaterole::text from pg_roles where rolname = 'fomo_shadow'" \
  | grep -qx 'falsefalsefalse'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select has_table_privilege('fomo_shadow','diagnostic_spend','INSERT')::text" | grep -qx 'true'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select has_table_privilege('fomo_shadow','ingest_month','SELECT')::text" | grep -qx 'true'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select has_table_privilege('fomo_shadow','raw_events','INSERT')::text" | grep -qx 'false'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select has_table_privilege('fomo_shadow','phasec_position','INSERT')::text" | grep -qx 'false'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -c \
  "SET ROLE fomo_shadow; INSERT INTO diagnostic_spend (scope) VALUES ('role-probe') ON CONFLICT DO NOTHING; RESET ROLE;"
mock_counts() {
  docker exec fomo-ci-mock node -e "fetch('http://127.0.0.1:8787/counts').then(async (response) => process.stdout.write(await response.text()))"
}
diagnostic_counts() {
  node --input-type=module -e "const counts = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify({ scan: counts.scan, publicRpc: counts.publicRpc, jupiter: counts.jupiter }))" "$1"
}
run_diag() {
  docker run --rm --network "$network" \
    --env-file "$app_env" \
    -e POSTGRES_USER="$2" \
    -e DATABASE_URL="$1" \
    -e DIAGNOSTIC_SCOPE="$3" \
    -e DIAGNOSTIC_PROCESS_ID="$4" \
    -e DIAGNOSTIC_MAX_HELIUS_CREDITS="$5" \
    -e DIAGNOSTIC_MAX_JUPITER_QUOTES_PER_DAY="$6" \
    -e DIAGNOSTIC_MAX_PUBLIC_RPC_CALLS_PER_DAY="$7" \
    -e HELIUS_HTTP_BASE=http://fomo-ci-mock:8787 \
    -e PUBLIC_RPC_URL=http://fomo-ci-mock:8787 \
    -e JUPITER_QUOTE_BASE=http://fomo-ci-mock:8787/swap/v1/quote \
    --entrypoint node \
    fomo-ci-ingestor apps/ingestor/dist/diagnostic.js
}
shadow_url="postgres://fomo_shadow:password1@postgres:5432/fomo"
set +e
run_diag "postgres://fomo:password1@postgres:5432/fomo" fomo superuser super 20 2 1 >/tmp/fomo-diag-super.txt
super_code=$?
run_diag "postgres://fomo_shadow_ci:password1@postgres:5432/fomo" fomo_shadow_ci wrongrole wrong 20 2 1 >/tmp/fomo-diag-wrong.txt
wrong_code=$?
set -e
cat /tmp/fomo-diag-super.txt
cat /tmp/fomo-diag-wrong.txt
test "$super_code" -ne 0
test "$wrong_code" -ne 0
grep -q '"roleRefused":true' /tmp/fomo-diag-super.txt
grep -q '"roleRefused":true' /tmp/fomo-diag-wrong.txt
grep -q '"sent":{"scan":0,"reconciliation":0,"quote":0}' /tmp/fomo-diag-super.txt
grep -q '"sent":{"scan":0,"reconciliation":0,"quote":0}' /tmp/fomo-diag-wrong.txt
run_diag "$shadow_url" fomo_shadow shared a 20 2 1 >/tmp/fomo-diag-a.txt &
diag_a=$!
run_diag "$shadow_url" fomo_shadow shared b 20 2 1 >/tmp/fomo-diag-b.txt &
diag_b=$!
set +e
wait "$diag_a"
diag_a_code=$?
wait "$diag_b"
diag_b_code=$?
set -e
cat /tmp/fomo-diag-a.txt
cat /tmp/fomo-diag-b.txt
test "$diag_a_code" = "0"
test "$diag_b_code" = "0"
grep -q '"role":"fomo_shadow"' /tmp/fomo-diag-a.txt
grep -q 'apps/ingestor/dist/diagnostic.js' /tmp/fomo-diag-a.txt
grep -q '"ingestor":"keeps_running"' /tmp/fomo-diag-a.txt
grep -q '"countDays":false' /tmp/fomo-diag-a.txt
shared_counts=$(mock_counts)
echo "shared counts $shared_counts"
node --input-type=module -e "
const counts = JSON.parse(process.argv[1]);
if (counts.scan !== 1 || counts.publicRpc !== 1 || counts.jupiter !== 2 || counts.lastScanBudget !== 10000) {
  console.error(counts);
  process.exit(1);
}
" "$shared_counts"
shared_spend=$(compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select helius_credits::text || ',' || jupiter_quotes::text || ',' || public_rpc_calls::text from diagnostic_spend where scope = 'shared'")
echo "shared spend $shared_spend"
test "$shared_spend" = "20,2,1"
shared_methods=$(compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select string_agg(distinct method, ',' order by method) from diagnostic_spend_event where scope = 'shared' and accepted and method <> 'parsedEventsScanReconcile'")
echo "shared methods $shared_methods"
test "$shared_methods" = "getSignaturesForAddress,parsedEventsScan,quote"
reconciled=$(compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -At -c \
  "select count(*) from diagnostic_spend_event where scope = 'shared' and method = 'parsedEventsScanReconcile'")
test "$reconciled" = "1"
run_diag "$shadow_url" fomo_shadow shared c 20 2 1 >/tmp/fomo-diag-c.txt
cat /tmp/fomo-diag-c.txt
grep -q '"denied":3' /tmp/fomo-diag-c.txt
test "$(diagnostic_counts "$(mock_counts)")" = "$(diagnostic_counts "$shared_counts")"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -c \
  "insert into diagnostic_spend (scope, helius_credits, jupiter_quotes, public_rpc_calls, spent_usd_micros) values ('denied', 20, 2, 1, 0)"
run_diag "$shadow_url" fomo_shadow denied d 20 2 1 >/tmp/fomo-diag-d.txt
cat /tmp/fomo-diag-d.txt
grep -q '"sent":{"scan":0,"reconciliation":0,"quote":0}' /tmp/fomo-diag-d.txt
test "$(diagnostic_counts "$(mock_counts)")" = "$(diagnostic_counts "$shared_counts")"
run_diag "postgres://fomo_shadow:password1@127.0.0.1:1/fomo" fomo_shadow missing e 20 2 1 >/tmp/fomo-diag-e.txt
cat /tmp/fomo-diag-e.txt
grep -q '"budgetDbFailed":true' /tmp/fomo-diag-e.txt
test "$(diagnostic_counts "$(mock_counts)")" = "$(diagnostic_counts "$shared_counts")"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo -c \
  "insert into ingest_month (month, credit_micros, paused) values (to_char(now() at time zone 'utc', 'YYYY-MM'), 9000000000000, true) on conflict (month) do update set credit_micros = excluded.credit_micros, paused = true"
run_diag "$shadow_url" fomo_shadow pause f 100 5 5 >/tmp/fomo-diag-f.txt
cat /tmp/fomo-diag-f.txt
grep -q '"failure":"integrity"' /tmp/fomo-diag-f.txt
grep -q '"diagnosticCreditsRemaining":80' /tmp/fomo-diag-f.txt
grep -q '"countDays":false' /tmp/fomo-diag-f.txt
test "$(docker inspect -f '{{.State.Running}}' fomo-ci-ingestor-1)" = "true"
pause_counts=$(mock_counts)
node --input-type=module -e "
const before = JSON.parse(process.argv[1]);
const after = JSON.parse(process.argv[2]);
if (after.baselineWs < 1) process.exit(1);
if (after.scan <= before.scan) process.exit(1);
" "$shared_counts" "$pause_counts"
echo "diagnostic budget held; ingestor still running"

compose stop ingestor
docker rm -f fomo-ci-mock >/dev/null 2>&1 || true

echo "startup failure preserves the database"
rows_before=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from raw_events")
set +e
bash scripts/replace-ingestor.sh --expect-failure --project fomo-ci --env-file "$app_env" --record /tmp/fomo-failed-replacement.txt
fail_code=$?
set -e
test "$fail_code" -ne 0
grep -q 'result=failed' /tmp/fomo-failed-replacement.txt
rows_after=$(compose exec -T postgres psql -U fomo -d fomo -At -c "select count(*) from raw_events")
test "$rows_after" = "$rows_before"

echo "restore a pre-upgrade backup and apply 023-031 before dispatch"
pre_dump=$(mktemp)
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres \
  -c "drop database if exists fomo_pre_upgrade" \
  -c "create database fomo_pre_upgrade"
{
  echo "create table schema_migrations (id text primary key);"
  grep -v '^#' infra/db/production-baseline.txt | grep -v '^$' | while read -r id; do
    echo "insert into schema_migrations (id) values ('$id');"
  done
} | compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo_pre_upgrade
compose exec -T postgres pg_dump -U fomo -d fomo_pre_upgrade -Fc >"$pre_dump"
bash scripts/restore-and-upgrade.sh --dump "$pre_dump" --database fomo_cutover --project fomo-ci --env-file "$app_env"
rm -f "$pre_dump"

echo "schema drift halts before migrations"
bash scripts/halt-on-schema-drift.sh --applied infra/db/production-baseline.txt
drifted=$(mktemp)
grep -v '^022_' infra/db/production-baseline.txt >"$drifted"
set +e
drift_log=$(bash scripts/halt-on-schema-drift.sh --applied "$drifted" 2>&1)
drift_code=$?
set -e
test "$drift_code" -ne 0
echo "$drift_log" | grep -q "schema drift"
rm -f "$drifted"

echo "copy the tested OCI archive without rebuilding"
if ! command -v skopeo >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq skopeo
fi
test -s "$root/release-oci.tar"
recorded_digest=$(node --input-type=module -e "import {readFileSync} from 'node:fs'; process.stdout.write(JSON.parse(readFileSync(process.argv[1],'utf8')).registryDigest)" "$root/release-digest.json")
echo "publish the image to a local registry and verify the pulled id"
docker rm -f fomo-ci-registry >/dev/null 2>&1 || true
docker run -d --name fomo-ci-registry -p 127.0.0.1:5000:5000 registry:2
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:5000/v2/ >/dev/null; then
    break
  fi
  sleep 1
done
curl -fsS http://127.0.0.1:5000/v2/ >/dev/null
docker tag fomo-ci-ingestor 127.0.0.1:5000/fomo-ingestor:tested
docker push 127.0.0.1:5000/fomo-ingestor:tested
published_headers=$(mktemp)
published_code=$(curl -sS -D "$published_headers" -o /dev/null -w '%{http_code}' \
  -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json" \
  http://127.0.0.1:5000/v2/fomo-ingestor/manifests/tested || true)
published=$(awk 'tolower($1)=="docker-content-digest:" { print $2 }' "$published_headers" | tr -d '\r')
rm -f "$published_headers"
if [[ "$published_code" != "200" || -z "$published" ]]; then
  echo "local registry manifest request failed HTTP ${published_code}" >&2
  exit 1
fi
test -n "$published"
expected_id=$(docker image inspect --format '{{.Id}}' fomo-ci-ingestor)
verify_log=$(bash scripts/verify-published-image.sh \
  --reference "127.0.0.1:5000/fomo-ingestor@${published}" \
  --expected-image-id "$expected_id")
echo "$verify_log" | grep -q "platform=linux/amd64"
echo "$verify_log" | grep -q "replacement may start"
copy_log=$(bash scripts/copy-tested-oci.sh \
  --archive "$root/release-oci.tar" \
  --destination "127.0.0.1:5000/fomo-ingestor:copied" \
  --expected "$recorded_digest" \
  --scheme http)
echo "$copy_log"
echo "$copy_log" | grep -q "digest unchanged ${recorded_digest}"
artifact_id=$(node --input-type=module -e "import {readFileSync} from 'node:fs'; const doc = JSON.parse(readFileSync(process.argv[1], 'utf8')); if (doc.artifactId === 'pending-upload') process.exit(1); process.stdout.write(doc.artifactId)" "$root/release-handoff.json")
node scripts/verify-release-metadata.mjs --preserve-rel007 \
  --digest "$root/release-digest.json" \
  --registry "$root/release-migrations.json" \
  --handoff "$root/release-handoff.json"
bash scripts/verify-release-handoff.sh \
  --archive "$root/release-oci.tar" \
  --handoff "$root/release-handoff.json" \
  --run-id "${GITHUB_RUN_ID:-local}" \
  --artifact-id "$artifact_id"
tampered=$(mktemp)
printf 'altered' >"$tampered"
set +e
tamper_log=$(bash scripts/verify-release-handoff.sh \
  --archive "$tampered" \
  --handoff "$root/release-handoff.json" \
  --run-id "${GITHUB_RUN_ID:-local}" \
  --artifact-id "$artifact_id" 2>&1)
tamper_code=$?
set -e
test "$tamper_code" -ne 0
echo "$tamper_log" | grep -q "checksum does not match"
set +e
wrong_log=$(bash scripts/verify-release-handoff.sh \
  --archive "$root/release-oci.tar" \
  --handoff "$root/release-handoff.json" \
  --run-id 1 \
  --artifact-id "$artifact_id" 2>&1)
wrong_code=$?
missing_handoff=$(bash scripts/verify-release-handoff.sh \
  --archive "$root/release-oci.tar" \
  --handoff "$root/release-oci.tar.missing" \
  --run-id "${GITHUB_RUN_ID:-local}" \
  --artifact-id "$artifact_id" 2>&1)
missing_handoff_code=$?
set -e
test "$wrong_code" -ne 0
test "$missing_handoff_code" -ne 0
echo "$wrong_log" | grep -q "different run"
set +e
unbound=$(bash scripts/verify-release-handoff.sh \
  --archive "$root/release-oci.tar" \
  --handoff "$root/release-handoff.json" \
  --run-id "${GITHUB_RUN_ID:-local}" \
  --artifact-id 999 2>&1)
unbound_code=$?
set -e
test "$unbound_code" -ne 0
echo "$unbound" | grep -q "not bound"
echo "deploy helper env harness"
bash scripts/test-deploy-helper-env.sh
bash scripts/test-deploy-prerequisites.sh
bash scripts/test-deploy-bootstrap.sh
rm -f "$tampered"
docker pull "127.0.0.1:5000/fomo-ingestor@${recorded_digest}"
echo "digest-pinned pull matches ${recorded_digest}"
docker tag node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d \
  127.0.0.1:5000/fomo-ingestor:rebuilt
docker push 127.0.0.1:5000/fomo-ingestor:rebuilt
rebuilt_headers=$(mktemp)
rebuilt_code=$(curl -sS -D "$rebuilt_headers" -o /dev/null -w '%{http_code}' \
  -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json" \
  http://127.0.0.1:5000/v2/fomo-ingestor/manifests/rebuilt || true)
rebuilt=$(awk 'tolower($1)=="docker-content-digest:" { print $2 }' "$rebuilt_headers" | tr -d '\r')
rm -f "$rebuilt_headers"
if [[ "$rebuilt_code" != "200" || -z "$rebuilt" ]]; then
  echo "rebuilt manifest request failed HTTP ${rebuilt_code}" >&2
  exit 1
fi
set +e
rebuild_log=$(bash scripts/verify-published-image.sh \
  --reference "127.0.0.1:5000/fomo-ingestor@${rebuilt}" \
  --expected-image-id "$expected_id" 2>&1)
rebuild_code=$?
set -e
test "$rebuild_code" -ne 0
echo "$rebuild_log" | grep -q "must not be substituted"
set +e
missing_log=$(bash scripts/verify-published-image.sh \
  --reference "127.0.0.1:5000/fomo-ingestor@sha256:0000000000000000000000000000000000000000000000000000000000000000" \
  --expected-image-id "$expected_id" 2>&1)
missing_code=$?
set -e
test "$missing_code" -ne 0
echo "$missing_log" | grep -q "pull failed"
docker rm -f fomo-ci-registry >/dev/null 2>&1 || true

echo "one-time deploy user"
deploy_dir=$(mktemp -d)
deploy_key="$deploy_dir/id_ed25519"
ssh-keygen -t ed25519 -f "$deploy_key" -N '' -q
# The backup identity is generated here, off the machine being bootstrapped; only its public
# recipient is handed to the bootstrap.
if ! command -v age >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq age
fi
age-keygen -o "$deploy_dir/backup-identity.txt" 2>/dev/null
age-keygen -y "$deploy_dir/backup-identity.txt" >"$deploy_dir/backup-recipient.pub"
root_before=""
if sudo test -f /root/.ssh/authorized_keys; then
  root_before=$(sudo sha256sum /root/.ssh/authorized_keys | awk '{print $1}')
fi
sudo bash scripts/setup-deploy-user.sh "${deploy_key}.pub" "$deploy_dir/backup-recipient.pub"
sudo bash scripts/setup-deploy-user.sh "${deploy_key}.pub" "$deploy_dir/backup-recipient.pub"
test "$(stat -c '%U:%G %a' /etc/fomo/backup-recipient)" = "root:root 644"
sudo test -e /etc/fomo/backup-identity && exit 1
test "$(sudo stat -c '%U:%G %a' /var/lib/fomo/backups)" = "root:root 700"
id fomo-deploy | grep -q 'fomo-deploy'
if id -nG fomo-deploy | tr ' ' '\n' | grep -qx docker; then
  echo "deploy user must not be in the docker group" >&2
  exit 1
fi
sudo passwd -S fomo-deploy | awk '{ exit ($2 == "L" ? 0 : 1) }'
sudo grep -Fq 'NOPASSWD: /usr/local/lib/fomo/fomo-deploy-helper' /etc/sudoers.d/fomo-deploy
sudo cmp -s "${deploy_key}.pub" /home/fomo-deploy/.ssh/authorized_keys
test "$(stat -c '%U' /usr/local/lib/fomo/fomo-deploy-helper)" = "root"
sudo -u fomo-deploy test -w /usr/local/lib/fomo/fomo-deploy-helper && exit 1
sudo -u fomo-deploy test -w /etc/fomo/deploy-authorization.json && exit 1
set +e
sudo -u fomo-deploy docker ps >/tmp/fomo-deploy-docker.txt 2>&1
docker_code=$?
set -e
test "$docker_code" -ne 0
if [[ -n "$root_before" ]]; then
  test "$(sudo sha256sum /root/.ssh/authorized_keys | awk '{print $1}')" = "$root_before"
fi
sudo -n true
docker volume create fomo-copilot_pgdata >/dev/null
docker rm -f fomo-rehearse-postgres >/dev/null 2>&1 || true
docker create --name fomo-rehearse-postgres \
  --label com.docker.compose.project=fomo-copilot \
  --label com.docker.compose.service=postgres \
  postgres:16.14-bookworm@sha256:64154d0babcb1741988719e703419af0382b19953706149f9872fbd0f438efa8 \
  postgres >/dev/null
sudo tee /etc/fomo/deploy-authorization.json >/dev/null <<'EOF'
{
  "digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "composeProject": "fomo-copilot"
}
EOF
sudo chmod 644 /etc/fomo/deploy-authorization.json
rehearse=$(sudo -u fomo-deploy bash -lc 'cd /tmp && COMPOSE_PROJECT_NAME=evil DOCKER_HOST=tcp://127.0.0.1:9 sudo -n /usr/local/lib/fomo/fomo-deploy-helper rehearse')
echo "$rehearse"
echo "$rehearse" | grep -qx 'docker_context=default' || echo "$rehearse" | grep -q 'docker_context=default'
echo "$rehearse" | grep -q 'compose_project=fomo-copilot'
echo "$rehearse" | grep -q 'postgres_volume=fomo-copilot_pgdata'
echo "$rehearse" | grep -q 'postgres_container=present'
echo "$rehearse" | grep -q 'postgres_volume_present=yes'
echo "$rehearse" | grep -q 'rehearse targets the existing postgres stack'
echo "$rehearse" | grep -q 'diagnostic-start'
status=$(sudo -u fomo-deploy sudo -n /usr/local/lib/fomo/fomo-deploy-helper diagnostic-status)
echo "$status" | grep -q 'diagnostic_container=absent'
set +e
sudo -u fomo-deploy sudo -n /usr/local/lib/fomo/fomo-deploy-helper rehearse extra >/tmp/fomo-helper-extra.txt 2>&1
extra_code=$?
sudo -u fomo-deploy sudo -n /usr/local/lib/fomo/fomo-deploy-helper bash >/tmp/fomo-helper-bash.txt 2>&1
bash_code=$?
set -e
test "$extra_code" -ne 0
test "$bash_code" -ne 0
sudo bash scripts/setup-export-user.sh "${deploy_key}.pub"
sudo bash scripts/setup-export-user.sh "${deploy_key}.pub"
test "$(sudo stat -c '%a' /usr/local/sbin/fomo-export-helper)" = "750"
test "$(sudo stat -c '%U:%G' /usr/local/sbin/fomo-export-helper)" = "root:root"
sudo grep -Fq 'env_reset' /etc/sudoers.d/fomo-export
sudo grep -Fq 'NOPASSWD: /usr/local/sbin/fomo-export-helper health, /usr/local/sbin/fomo-export-helper create-role, /usr/local/sbin/fomo-export-helper export-bundle, /usr/local/sbin/fomo-export-helper remove-role' /etc/sudoers.d/fomo-export
sudo grep -q 'fomo-export-helper' /etc/sudoers.d/fomo-deploy && exit 1
sudo -u fomo-deploy test -r /usr/local/sbin/fomo-export-helper && exit 1
sudo -u fomo-deploy test -r /etc/fomo/export-role.password && exit 1
bash scripts/test-export-helper.sh
set +e
bash scripts/setup-deploy-user.sh "${deploy_key}.pub" "$deploy_dir/backup-recipient.pub" >/tmp/fomo-deploy-unprivileged.txt 2>&1
unprivileged=$?
set -e
test "$unprivileged" -ne 0
grep -q 'only root step' /tmp/fomo-deploy-unprivileged.txt
rm -rf "$deploy_dir"
node scripts/check-deploy-triggers.mjs
bash scripts/hold-deploy-workflow.sh --fixture-disabled >/dev/null
set +e
bash scripts/hold-deploy-workflow.sh --fixture-enabled >/tmp/fomo-hold.txt 2>&1
hold_code=$?
set -e
test "$hold_code" -ne 0
candidate_tree=$(git rev-parse 'HEAD^{tree}')
bash scripts/check-merged-tree.sh --tree "$candidate_tree" --ref HEAD >/dev/null
set +e
bash scripts/check-merged-tree.sh --tree 0000000000000000000000000000000000000000 --ref HEAD >/tmp/fomo-tree.txt 2>&1
tree_code=$?
set -e
test "$tree_code" -ne 0

echo "abort when a deploy is already queued"
bash scripts/pre-merge-deploy-check.sh
bash scripts/verify-release-pins.sh

echo "deploy account cannot rewrite the schema baseline"
set +e
sudo -u fomo-deploy bash -c "echo blocked >> '$root/infra/db/production-baseline.txt'" >/tmp/fomo-deploy-write.txt 2>&1
write_code=$?
set -e
test "$write_code" -ne 0
chmod a+x /home/runner /home/runner/work /home/runner/work/fomo-copilot "$root"
chmod -R a+rX "$root/scripts" "$root/.github" "$root/infra/db"
sudo -u fomo-deploy env PATH="$PATH" node scripts/check-deploy-triggers.mjs
sudo -u fomo-deploy bash scripts/halt-on-schema-drift.sh --applied infra/db/production-baseline.txt

echo "isolated staging rehearsal on a throwaway database"
stage_env=$(mktemp)
cat >"$stage_env" <<'EOF'
POSTGRES_USER=fomo
POSTGRES_PASSWORD=password1
POSTGRES_DB=fomo
DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo
INGEST_ROLE_PASSWORD=ci-ingest-password1
INGEST_DATABASE_URL=postgres://fomo_ingest:ci-ingest-password1@postgres:5432/fomo
HELIUS_API_KEY=ci-fake-helius
EOF
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml up -d postgres
for _ in $(seq 1 30); do
  if docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres pg_isready -U fomo -d fomo; then
    break
  fi
  sleep 1
done
stage_net=$(docker inspect -f '{{range $name, $net := .NetworkSettings.Networks}}{{$name}}{{end}}' fomo-stage-postgres-1)
docker run --rm --network "$stage_net" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo \
  -e POSTGRES_USER=fomo \
  -e POSTGRES_PASSWORD=password1 \
  -e POSTGRES_DB=fomo \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$image" apps/ingestor/dist/migrate.js
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo -U fomo -d fomo -f - \
  < infra/sql/fomo-product-roles.sql
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  psql -U fomo -d fomo -c "insert into raw_events (signature, event_index, slot, program_id, event_kind, mint, payload, byte_length, received_at) values ('stage-marker', 0, 1, 'prog', 'pump_create', 'mint-stage', '{}', 2, now())"
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  pg_dump -U fomo -d fomo --data-only -t raw_events > /tmp/fomo-stage.sql
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  psql -U fomo -d fomo -c "delete from raw_events where signature = 'stage-marker'"
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U fomo -d fomo -f - < /tmp/fomo-stage.sql
stage_rows=$(docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml exec -T postgres \
  psql -U fomo -d fomo -At -c "select count(*) from raw_events where signature = 'stage-marker'")
test "$stage_rows" = "1"
docker compose --project-name fomo-stage --env-file "$stage_env" -f infra/docker-compose.yml down -v
rm -f "$stage_env" /tmp/fomo-stage.sql
echo "production backup rehearsal not run: the dump waits on owner approval"
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  bash scripts/rehearse-production-backup.sh --approval owner-approved --check >/tmp/fomo-backup-ci.txt 2>&1 || true
  grep -q "production dump is not a CI artifact" /tmp/fomo-backup-ci.txt
fi

echo "stack-c and stack-e against the candidate image"
# Use the image loaded from record-release-digest's dual OCI/Docker export, not
# the separately built screener image (its default command gives it another id).
stack_image=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("release-digest.json", "utf8")).localImageId)')
test "$stack_image" = "$(docker image inspect --format '{{.Id}}' "$stack_image")"
test "$stack_image" = "$running_image"
echo "receipt process and accounting acceptance against that same image"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "create database fomo_receipts_ci"
docker run --rm --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_receipts_ci \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=password1 -e POSTGRES_DB=fomo_receipts_ci \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$stack_image" apps/ingestor/dist/migrate.js
sed '/^CREATE ROLE/,/;$/d' infra/sql/fomo-product-roles.sql \
  | compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo_receipts_ci \
      -U fomo -d fomo_receipts_ci -f -
docker run --rm -i --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_receipts_ci \
  -e RUN_RECEIPT_ACCEPTANCE=synthetic-only \
  --entrypoint node "$stack_image" --input-type=module < scripts/accept-receipt-fees.mjs
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "drop database fomo_receipts_ci with (force)"
echo "independent outcome worker against the same retained image"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "create database fomo_outcomes_ci"
docker run --rm --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_outcomes_ci \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=password1 -e POSTGRES_DB=fomo_outcomes_ci \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$stack_image" apps/ingestor/dist/migrate.js
sed '/^CREATE ROLE/,/;$/d' infra/sql/fomo-product-roles.sql \
  | compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo_outcomes_ci \
      -U fomo -d fomo_outcomes_ci -f -
docker run --rm -i --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_outcomes_ci \
  -e RUN_OUTCOME_ACCEPTANCE=synthetic-only \
  --entrypoint node "$stack_image" --input-type=module < scripts/accept-outcome-worker.mjs
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "drop database fomo_outcomes_ci with (force)"
echo "atomic admission records against the same retained image"
echo "mint safety refresh through the packaged screening cycle"
docker run --rm -i --network none --entrypoint node "$stack_image" --input-type=module < scripts/accept-mint-screen.mjs
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "create database fomo_admissions_ci"
docker run --rm --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_admissions_ci \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=password1 -e POSTGRES_DB=fomo_admissions_ci \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$stack_image" apps/ingestor/dist/migrate.js
sed '/^CREATE ROLE/,/;$/d' infra/sql/fomo-product-roles.sql \
  | compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo_admissions_ci \
      -U fomo -d fomo_admissions_ci -f -
docker run --rm -i --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_admissions_ci \
  -e RUN_ADMISSION_ACCEPTANCE=synthetic-only \
  --entrypoint node "$stack_image" --input-type=module < scripts/accept-admission-records.mjs
docker run --rm -i --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_admissions_ci \
  -e RUN_RESEARCH_ACCEPTANCE=synthetic-only \
  --entrypoint node "$stack_image" --input-type=module < scripts/accept-research-enrollment.mjs
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "drop database fomo_admissions_ci with (force)"
echo "run-specific research observer, isolated provider and shipped role"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "create database fomo_research_ci"
docker run --rm --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_research_ci \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=password1 -e POSTGRES_DB=fomo_research_ci \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$stack_image" apps/ingestor/dist/migrate.js
compose exec -T postgres psql -v ON_ERROR_STOP=1 -v dbname=fomo_research_ci \
  -U fomo -d fomo_research_ci -f - < infra/sql/fomo-research-observer.sql
compose exec -T postgres psql -v ON_ERROR_STOP=1 -v dbname=fomo_research_ci \
  -U fomo -d fomo_research_ci -f - < infra/sql/fomo-research-observer.sql
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d fomo_research_ci \
  -c "alter role fomo_research_observer password 'ci-research-password1'"
(
  research_network=fomo-research-observer-ci
  research_postgres=$(compose ps -q postgres)
  docker network create --internal "$research_network"
  trap 'docker network disconnect "$research_network" "$research_postgres"; docker network rm "$research_network"' EXIT
  docker network connect --alias research-db "$research_network" "$research_postgres"
  docker run --rm -i --network "$research_network" \
    -e DATABASE_URL=postgres://fomo:password1@research-db:5432/fomo_research_ci \
    -e RUN_RESEARCH_OBSERVER_ACCEPTANCE=synthetic-only \
    --entrypoint node "$stack_image" --input-type=module < scripts/accept-research-observer.mjs
)
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "drop database fomo_research_ci with (force)"
compose exec -T postgres psql -U fomo -d postgres -c "drop database if exists fomo_stack" || true
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U fomo -d postgres -c "create database fomo_stack"
# The stack runs as the shipped worker logins. Migrate, then apply the same roles file to this
# database (the cluster roles already exist, so only their CREATE statements are skipped).
docker run --rm --network "$network" \
  -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_stack \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=password1 -e POSTGRES_DB=fomo_stack \
  -e HELIUS_API_KEY=ci-fake-helius \
  --entrypoint node "$stack_image" apps/ingestor/dist/migrate.js
sed '/^CREATE ROLE/,/;$/d' infra/sql/fomo-product-roles.sql \
  | compose exec -T postgres psql -v ON_ERROR_STOP=1 "${role_credentials[@]}" -v dbname=fomo_stack \
      -U fomo -d fomo_stack -f -
run_stack() {
  docker run --rm --network "$network" \
    -e DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo_stack \
    -e STACK_WORKER1_PASSWORD=ci-worker1-password1 \
    -e STACK_WORKER2_PASSWORD=ci-worker2-password1 \
    -e STACK_CASE="$1" \
    -e STACK_INJECT="${2:-}" \
    --entrypoint node "$stack_image" packages/core/dist/execution/stackRun.js
}
run_stack stack-c
run_stack stack-e
set +e
negatives=0
for negative in "stack-c wrong-balance" "stack-c duplicate-signature" \
  "stack-e wrong-balance" "stack-e duplicate-signature"; do
  # shellcheck disable=SC2086
  if run_stack $negative; then echo "negative control passed: $negative" >&2; negatives=1; fi
done
set -e
test "$negatives" -eq 0
# The positive runs are repeatable on the same database.
run_stack stack-c
run_stack stack-e

echo "docker daemon restart brings an unless-stopped container back"
marker_image=$(docker images -q fomo-ci-screener:latest | head -n 1)
test -n "$marker_image"
docker run -d --name fomo-ci-restart-marker --restart unless-stopped --entrypoint node \
  "$marker_image" -e 'setInterval(() => {}, 1e9)'
sudo systemctl restart docker
marker_back=0
for _ in $(seq 1 45); do
  if test "$(docker inspect -f '{{.State.Running}}' fomo-ci-restart-marker 2>/dev/null || true)" = "true"; then
    marker_back=1
    break
  fi
  sleep 1
done
if test "$marker_back" != "1"; then
  docker inspect -f '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.State.Error}}' fomo-ci-restart-marker >&2 || true
  exit 1
fi
docker rm -f fomo-ci-restart-marker >/dev/null

echo "compose gates passed"
