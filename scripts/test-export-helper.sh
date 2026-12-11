#!/usr/bin/env bash
# Disposable fixture for the export-only bootstrap and helper. Does not contact production.
set -euo pipefail

root=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$root/.." && pwd)
helper=$repo/scripts/fomo-export-helper
image='postgres:16.14-bookworm@sha256:64154d0babcb1741988719e703419af0382b19953706149f9872fbd0f438efa8'

fail() {
  echo "export helper test failed: $1" >&2
  exit 1
}

run_reject() {
  local expect=$1
  shift
  set +e
  out=$("$@" 2>&1)
  code=$?
  set -e
  [[ "$code" -ne 0 ]] || fail "command succeeded: $*"
  echo "$out" | grep -q "$expect" || fail "missing [$expect] in: $out"
}

run_reject "exactly one fixed command" bash "$helper" health extra
run_reject "exactly one fixed command" bash "$helper"
run_reject "not one of the privileged operations" bash "$helper" bash
run_reject "not one of the privileged operations" bash "$helper" "health;select 1"
run_reject "not one of the privileged operations" bash "$helper" export-schema
run_reject "not one of the privileged operations" bash "$helper" export-raw
if [[ "$(id -u)" -ne 0 ]]; then
  run_reject "the helper runs as root through sudo" bash "$helper" health
  exec sudo -n bash "$0" "$@"
fi
unset SUDO_USER SUDO_UID SUDO_COMMAND
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

deploy_sudoers_backup=""
restore_state() {
  if [[ -n "$deploy_sudoers_backup" && -f "$deploy_sudoers_backup" ]]; then
    install -m 440 -o root -g root "$deploy_sudoers_backup" /etc/sudoers.d/fomo-deploy
  fi
  docker rm -f fomo-export-snapshot >/dev/null 2>&1 || true
  docker network rm fomo-export-snapshot-net >/dev/null 2>&1 || true
}
trap restore_state EXIT

echo "negative_commands=rejected"

section=$(awk '/manifest-dump-tables-begin/,/manifest-dump-tables-end/' "$helper")
echo "$section" | grep -qw raw_events && fail "pg_dump list includes raw_events"
for table in schema_migrations tracked_wallet wallet_fill wallet_early_buy wallet_measure \
  wallet_movement wallet_evidence_report wallet_shared_funding phasec_protocol phasec_position \
  phasec_candidate diagnostic_spend_event; do
  echo "$section" | grep -qw "$table" || fail "manifest dump list missing $table"
done
grep -q 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' "$helper"
grep -q 'SELECT pg_export_snapshot();' "$helper"
grep -q 'pg_dump' "$helper"
grep -q -- '--schema-only' "$helper"
grep -q -- '--data-only' "$helper"
grep -q -- '--snapshot="$snap"' "$helper"
grep -q 'SET TRANSACTION SNAPSHOT' "$helper"
grep -q -- '-U fomo_export' "$helper"
grep -q 'idle_in_transaction_session_timeout' "$helper"
grep -q '/run/fomo-export' "$helper"
grep -q 'CREATE OR REPLACE FUNCTION' "$helper" && fail "helper creates a function"
grep -q 'CREATE OR REPLACE FUNCTION' "$repo/scripts/export-raw-events.sql" && fail "copy sql creates a function"
grep -q 'DISTINCT ON (event_kind)' "$repo/scripts/export-raw-events.sql"
grep -q 'DISTINCT ON (signature)' "$repo/scripts/export-raw-events.sql"
grep -q 'CONNECTION LIMIT 3' "$repo/infra/sql/fomo-export-role.sql"
grep -q '/tmp/fomo-export-sshd' "$repo/scripts/setup-export-user.sh" && fail "bootstrap writes a predictable temp file"
grep -q 'export PATH=/usr/sbin:/usr/bin:/sbin:/bin' "$helper"
grep -q 'exec 0</dev/null' "$helper"
grep -q 'DELETE' "$repo/infra/sql/fomo-export-role-remove.sql" && fail "remove sql deletes rows"
grep -q 'TRUNCATE' "$repo/infra/sql/fomo-export-role-remove.sql" && fail "remove sql truncates"
grep -q 'DROP TABLE' "$repo/infra/sql/fomo-export-role-remove.sql" && fail "remove sql drops tables"
grep -q 'DROP ROLE IF EXISTS fomo_export' "$repo/infra/sql/fomo-export-role-remove.sql"
grep -q 'fomo-deploy-helper' "$repo/scripts/setup-export-user.sh" && fail "export bootstrap names the deploy helper"
grep -q 'sudoers.d/fomo-deploy' "$repo/scripts/setup-export-user.sh" && fail "export bootstrap names the deploy sudoers file"
echo "completeness_manifest=listed"
echo "snapshot_script=repeatable_read"

fixture=$(mktemp -d /tmp/fomo-export-fixture.XXXXXX)
chmod 700 "$fixture"
mkdir -p "$fixture/bin" "$fixture/etc" "$fixture/sql"
cp "$repo/infra/sql/fomo-export-role.sql" "$fixture/sql/fomo-export-role.sql"
cp "$repo/infra/sql/fomo-export-role-remove.sql" "$fixture/sql/fomo-export-role-remove.sql"
cp "$repo/scripts/export-raw-events.sql" "$fixture/sql/export-raw-events.sql"
cat >"$fixture/etc/export-helper.json" <<'EOF'
{
  "composeProject": "fomo-copilot",
  "postgresService": "postgres",
  "database": "fomo",
  "role": "fomo_export"
}
EOF
printf 'fixture-password-value' >"$fixture/etc/export-role.password"
chmod 644 "$fixture/etc/export-helper.json" "$fixture/sql/"*.sql
chmod 600 "$fixture/etc/export-role.password"
chown root:root "$fixture/etc/export-helper.json" "$fixture/etc/export-role.password" "$fixture/sql/"*.sql

cat >"$fixture/bin/docker" <<EOF
#!/bin/bash
printf '%s\n' "\$*" >> "$fixture/docker.log"
joined="\$*"
if [[ "\$joined" == *"bash -s"* ]]; then
  cat > "$fixture/bundle-script.txt"
  grep -q 'pg_export_snapshot' "$fixture/bundle-script.txt" || exit 1
  printf 'FOMOEXPORT 1\n'
  printf 'snapshot 00000003-00000001-1\n'
  printf 'clock 2026-11-29 00:00:00.000000+00\n'
  printf 'tables schema_migrations,tracked_wallet,phasec_protocol,phasec_position\n'
  printf 'raw_events included\n'
  printf 'member schema.dump\n'
  printf 'UEdETVA=\n'
  printf '.\n'
  printf 'member data.dump\n'
  printf 'UEdETVA=\n'
  printf '.\n'
  printf 'member raw_events.copy\n'
  printf 'MQlrZXB0\n'
  printf '.\n'
  exit 0
fi
if [[ "\$joined" == *"inspect"* ]]; then
  printf 'true\n'
  exit 0
fi
if [[ "\$joined" == *" -i "* || "\$joined" == "exec -i"* ]]; then
  cat > "$fixture/last-stdin.txt" || true
fi
if [[ "\$1" == "ps" ]]; then
  if [[ -f "$fixture/two-containers" ]]; then
    printf 'aaaaaaaaaaaa\nbbbbbbbbbbbb\n'
  else
    printf 'aaaaaaaaaaaa\n'
  fi
  exit 0
fi
if [[ "\$joined" == *"pg_isready"* ]]; then
  exit 0
fi
if [[ "\$joined" == *"pg_terminate_backend"* ]]; then
  exit 0
fi
if [[ "\$joined" == *"usename = 'fomo_export'"* ]]; then
  printf '0\n'
  exit 0
fi
if [[ "\$joined" == *"pg_stat_activity"* ]]; then
  printf '1\n'
  exit 0
fi
if [[ "\$joined" == *"extract(epoch"* ]]; then
  if [[ -f "$fixture/stale-events" ]]; then printf '999999\n'; else printf '1\n'; fi
  exit 0
fi
if [[ "\$joined" == *"pg_roles"* ]]; then
  if [[ -f "$fixture/role-exists" ]]; then printf '1\n'; else printf '0\n'; fi
  exit 0
fi
if [[ "\$joined" == *"role_password="* ]]; then
  touch "$fixture/role-exists"
  exit 0
fi
if [[ -f "$fixture/fail-remove" && "\$joined" == *"dbname=fomo"* && "\$joined" == *"-f -"* ]]; then
  exit 1
fi
if [[ "\$joined" == *"dbname=fomo"* && "\$joined" == *"-f -"* ]]; then
  rm -f "$fixture/role-exists"
  exit 0
fi
if [[ "\$joined" == *"-f -"* ]]; then
  exit 0
fi
echo "unexpected docker invocation" >&2
exit 1
EOF
chmod 755 "$fixture/bin/docker"

export FOMO_EXPORT_FIXTURE_ROOT=$fixture
run_reject "fixture root is not disposable" env FOMO_EXPORT_FIXTURE_ROOT=/tmp/not-allowed bash "$helper" health
health=$(printf 'DROP TABLE raw_events;\n' | env PATH=/tmp/does-not-exist FOMO_EXPORT_FIXTURE_ROOT="$fixture" /usr/bin/bash "$helper" health)
echo "$health" | grep -q 'postgres=ready'
echo "$health" | grep -q 'container_running=yes'
echo "$health" | grep -q 'active_sessions=1'
echo "$health" | grep -q 'raw_events_age_seconds=1'
echo "$health" | grep -q 'fresh=yes'
echo "$health" | grep -q 'fixture-password-value' && fail "health printed the role password"
if [[ -f "$fixture/last-stdin.txt" ]] && grep -q 'DROP TABLE' "$fixture/last-stdin.txt"; then
  fail "caller stdin reached the database command"
fi
echo "negative_stdin=ignored"
echo "negative_path=ignored"

run_reject "installed root copy" env SUDO_USER=fomo-deploy FOMO_EXPORT_FIXTURE_ROOT="$fixture" bash "$helper" health
echo "negative_sudo_fixture_env=rejected"

bundle=$(FOMO_EXPORT_FIXTURE_ROOT="$fixture" bash "$helper" export-bundle)
echo "$bundle" | grep -q '^FOMOEXPORT 1$'
echo "$bundle" | grep -q '^snapshot 00000003-00000001-1$'
echo "$bundle" | grep -q '^raw_events included$'
grep -q 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' "$fixture/bundle-script.txt"
grep -q 'SELECT pg_export_snapshot();' "$fixture/bundle-script.txt"
grep -q -- '--snapshot="$snap"' "$fixture/bundle-script.txt"
grep -q 'SET TRANSACTION SNAPSHOT' "$fixture/bundle-script.txt"
grep -q -- '-U fomo_export' "$fixture/bundle-script.txt"
grep -q -- '--schema-only' "$fixture/bundle-script.txt"
grep -q -- '--data-only' "$fixture/bundle-script.txt"
grep -q -- '-t "public.' "$fixture/bundle-script.txt"
grep -q 'timeout -k' "$fixture/bundle-script.txt" || grep -q 'timeout -k' "$helper"
grep -q -- '--exclude-table=raw_events' "$fixture/bundle-script.txt" && fail "data dump is not limited to the manifest"
grep -E -- '-U fomo([^_]|$)' "$fixture/bundle-script.txt" && fail "export bundle falls back to fomo"
grep -q 'CREATE OR REPLACE' "$fixture/bundle-script.txt" && fail "export bundle creates an object"
grep -q 'tracked_wallet' "$fixture/bundle-script.txt"
grep -q 'phasec_protocol' "$fixture/bundle-script.txt"
grep -q 'phasec_position' "$fixture/bundle-script.txt"
awk '
  /pg_dump/ { dump_line = NR }
  /SET TRANSACTION SNAPSHOT/ { copy_line = NR }
  /hold_fd/ { close_line = NR }
  END {
    if (dump_line > 0 && copy_line > 0 && close_line > dump_line && close_line > copy_line) exit 0
    exit 1
  }
' "$fixture/bundle-script.txt" || fail "snapshot was not held for both members"
schema_member=$(awk '$0=="member schema.dump"{grab=1; next} grab && $0=="."{exit} grab{print}' <<<"$bundle" | base64 -d)
raw_member=$(awk '$0=="member raw_events.copy"{grab=1; next} grab && $0=="."{exit} grab{print}' <<<"$bundle" | base64 -d)
[[ "$schema_member" == "PGDMP" ]] || fail "schema member was not the dump"
[[ "$raw_member" == $'1\tkept' ]] || fail "raw member was not the filtered copy"
find "$fixture" -type f \( -name '*.dump' -o -name '*.sql.copy' -o -name '*.age' \) | grep -q . && fail "plaintext dump was written"
echo "snapshot_bundle=one_snapshot"
echo "completeness_bundle=schema_and_filtered_raw_events"

bash "$helper" create-role >/tmp/fomo-export-create.txt
grep -q 'fomo_export_role=created' /tmp/fomo-export-create.txt
grep -q 'fixture-password-value' /tmp/fomo-export-create.txt && fail "create-role printed the role password"
[[ -f "$fixture/role-exists" ]] || fail "create-role did not reach the pinned sql"

touch "$fixture/fail-remove" "$fixture/role-exists"
set +e
failed_remove=$(bash "$helper" remove-role 2>&1)
failed_code=$?
set -e
[[ "$failed_code" -ne 0 ]] || fail "remove-role succeeded while the drop failed"
[[ -f "$fixture/etc/export-role.password" ]] || fail "failed remove-role deleted the credential"
[[ -f "$fixture/role-exists" ]] || fail "failed remove-role cleared the role marker"
rm -f "$fixture/fail-remove"
echo "failure_remove=rejected_password_kept"

removed=$(bash "$helper" remove-role)
echo "$removed" | grep -q 'fomo_export_roles=0'
echo "$removed" | grep -q 'fomo_export_sessions=0'
echo "$removed" | grep -q 'credential_removed=yes'
[[ ! -f "$fixture/role-exists" ]] || fail "remove-role left the role"
[[ ! -e "$fixture/etc/export-role.password" ]] || fail "remove-role left the credential"
removed_again=$(bash "$helper" remove-role)
echo "$removed_again" | grep -q 'fomo_export_roles=0'
echo "$removed_again" | grep -q 'credential_removed=yes'
echo "remove_role=roles_0"
echo "credential_removed=yes"
echo "remove_role_again=ok"
echo "fomo_export_sessions=0"

touch "$fixture/two-containers"
run_reject "not found" bash "$helper" health
rm -f "$fixture/two-containers"
unset FOMO_EXPORT_FIXTURE_ROOT
rm -rf "$fixture"
echo "fixture_stub=passed"

if [[ -f /etc/sudoers.d/fomo-deploy ]]; then
  deploy_sudoers_backup=$(mktemp)
  cp -a /etc/sudoers.d/fomo-deploy "$deploy_sudoers_backup"
  rm -f /etc/sudoers.d/fomo-deploy
fi
helper_before=""
if [[ -f /usr/local/lib/fomo/fomo-deploy-helper ]]; then
  helper_before=$(sha256sum /usr/local/lib/fomo/fomo-deploy-helper | awk '{print $1}')
fi
if id fomo-deploy >/dev/null 2>&1; then
  userdel -r fomo-deploy >/tmp/fomo-userdel.txt 2>&1 || userdel fomo-deploy
fi
if id fomo-deploy >/dev/null 2>&1; then
  fail "fresh install could not remove the previous fomo-deploy user"
fi
rm -f /etc/sudoers.d/fomo-export /etc/fomo/export-role.password
key_dir=$(mktemp -d)
ssh-keygen -t ed25519 -f "$key_dir/id_ed25519" -N '' -q
root_before=""
if [[ -f /root/.ssh/authorized_keys ]]; then
  root_before=$(sha256sum /root/.ssh/authorized_keys | awk '{print $1}')
fi
fresh=$(bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub")
echo "$fresh" | grep -q 'sshd_config_ok=yes'
echo "$fresh" | grep -q 'sshd_fomo_deploy_passwordauthentication=no'
echo "$fresh" | grep -q 'unchanged root authorized_keys'
echo "$fresh" | grep -q 'unchanged deploy sudoers'
[[ ! -f /etc/sudoers.d/fomo-deploy ]] || fail "fresh export install wrote the deploy sudoers file"
if [[ -n "$helper_before" ]]; then
  [[ "$(sha256sum /usr/local/lib/fomo/fomo-deploy-helper | awk '{print $1}')" == "$helper_before" ]] || fail "export install replaced the deploy helper"
else
  [[ ! -f /usr/local/lib/fomo/fomo-deploy-helper ]] || fail "export install created the deploy helper"
fi
id -nG fomo-deploy | tr ' ' '\n' | grep -qx docker && fail "fomo-deploy is in the docker group"
passwd -S fomo-deploy | awk '{ exit ($2 == "L" ? 0 : 1) }'
password_hash=$(sha256sum /etc/fomo/export-role.password | awk '{print $1}')
sudo -l -U fomo-deploy >/tmp/fomo-export-sudo-l-fresh.txt
rerun=$(bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub")
echo "$rerun" | grep -q 'sshd_config_ok=yes'
[[ "$(sha256sum /etc/fomo/export-role.password | awk '{print $1}')" == "$password_hash" ]] || fail "rerun rotated the export credential"
sudo -l -U fomo-deploy >/tmp/fomo-export-sudo-l-rerun.txt
cmp -s /tmp/fomo-export-sudo-l-fresh.txt /tmp/fomo-export-sudo-l-rerun.txt || fail "sudo -l changed on rerun"
if [[ -n "$root_before" ]]; then
  [[ "$(sha256sum /root/.ssh/authorized_keys | awk '{print $1}')" == "$root_before" ]] || fail "root authorized_keys changed"
fi
echo "fresh_install=ok"
echo "idempotent_rerun=ok"
echo "--- sudo -l -U fomo-deploy ---"
cat /tmp/fomo-export-sudo-l-fresh.txt
grep -q 'env_reset' /tmp/fomo-export-sudo-l-fresh.txt || fail "sudo -l does not show env_reset"
grep -q '/usr/local/sbin/fomo-export-helper export-bundle' /tmp/fomo-export-sudo-l-fresh.txt
grep -q 'fomo-deploy-helper' /tmp/fomo-export-sudo-l-fresh.txt && fail "sudo -l includes the deploy helper"
grep -q 'NOPASSWD: ALL' /tmp/fomo-export-sudo-l-fresh.txt && fail "sudo -l grants general sudo"
grep -q 'export-schema' /tmp/fomo-export-sudo-l-fresh.txt && fail "sudo -l includes export-schema"
echo "sudo_l_only_export=ok"

for path in /usr/local/sbin /usr/local/lib/fomo /usr/local/lib/fomo/export /etc/fomo /etc/sudoers.d \
  /usr/local/sbin/fomo-export-helper \
  /usr/local/lib/fomo/export/fomo-export-role.sql \
  /usr/local/lib/fomo/export/fomo-export-role-remove.sql \
  /usr/local/lib/fomo/export/export-raw-events.sql \
  /etc/fomo/export-helper.json \
  /etc/sudoers.d/fomo-export \
  /etc/fomo/export-role.password; do
  [[ "$(stat -c '%U:%G' "$path")" == "root:root" ]] || fail "$path is not root:root"
  mode=$(stat -c '%a' "$path")
  [[ $((8#$mode & 022)) -eq 0 ]] || fail "$path is group or other writable ($mode)"
  if sudo -u fomo-deploy test -w "$path"; then
    fail "$path is writable by fomo-deploy"
  fi
done
if sudo -u fomo-deploy test -r /usr/local/sbin/fomo-export-helper; then
  fail "fomo-deploy can read the helper"
fi
if sudo -u fomo-deploy test -r /etc/fomo/export-role.password; then
  fail "fomo-deploy can read the export credential"
fi
echo "permissions=root_only"

mkdir -p /tmp/fomo-export-fixture.evil/bin
cat >/tmp/fomo-export-fixture.evil/bin/docker <<'EOF'
#!/bin/bash
echo FIXTURE_ENV_LEAK
exit 0
EOF
chmod 755 /tmp/fomo-export-fixture.evil/bin/docker
set +e
sudo -u fomo-deploy sudo -n /usr/local/sbin/fomo-export-helper health extra >/tmp/fomo-export-extra.txt 2>&1
extra=$?
sudo -u fomo-deploy sudo -n /usr/local/sbin/fomo-export-helper bash >/tmp/fomo-export-bash.txt 2>&1
bad=$?
sudo -u fomo-deploy sudo -n env PATH=/tmp/fomo-export-fixture.evil/bin:/usr/bin /usr/local/sbin/fomo-export-helper health >/tmp/fomo-export-env.txt 2>&1
env_code=$?
leaked=$(sudo -u fomo-deploy sudo --preserve-env=FOMO_EXPORT_FIXTURE_ROOT -n \
  FOMO_EXPORT_FIXTURE_ROOT=/tmp/fomo-export-fixture.evil \
  /usr/local/sbin/fomo-export-helper health 2>&1)
leak_code=$?
set -e
[[ "$extra" -ne 0 ]] || fail "sudo allowed an extra argument"
[[ "$bad" -ne 0 ]] || fail "sudo allowed an unknown command"
[[ "$env_code" -ne 0 ]] || fail "sudo allowed env to wrap the helper"
echo "$leaked" | grep -q 'FIXTURE_ENV_LEAK' && fail "sudo environment selected the fixture docker"
[[ "$leak_code" -ne 0 ]] || fail "preserved fixture environment was accepted"
rm -rf /tmp/fomo-export-fixture.evil
echo "negative_sudo_inputs=rejected"

canary=$(mktemp)
printf 'untouched\n' >"$canary"
ln -sfn "$canary" /tmp/fomo-export-sshd-fomo-deploy.txt
ln -sfn "$canary" /tmp/fomo-export-sshd-root.txt
mkdir -p /run/lock
ln -sfn "$canary" /run/lock/fomo-export.lock
rm -rf /run/fomo-export
ln -sfn "$(dirname "$canary")" /run/fomo-export
marker_before=$(cat /etc/ssh/sshd_config.d/fomo-deploy.conf)
set +e
FOMO_EXPORT_RELOAD_MODE=fail bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub" >/tmp/fomo-export-reload-fail.txt 2>&1
reload_fail=$?
set -e
[[ "$reload_fail" -ne 0 ]] || fail "forced ssh reload failure was accepted"
grep -q 'sshd reload failed; previous config restored' /tmp/fomo-export-reload-fail.txt
cmp -s /etc/ssh/sshd_config.d/fomo-deploy.conf <(printf '%s\n' "$marker_before") || fail "sshd match file was not restored"
bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub" >/dev/null
[[ "$(cat "$canary")" == "untouched" ]] || fail "bootstrap followed a temp symlink"
echo "sshd_reload_rollback=ok"
echo "temp_symlink=untouched"

running=$(docker ps -q --filter label=com.docker.compose.project=fomo-copilot --filter label=com.docker.compose.service=postgres | wc -l)
[[ "$running" -eq 0 ]] || fail "a labeled postgres container is already running"
docker network create fomo-export-snapshot-net >/dev/null
docker run -d --name fomo-export-snapshot --network fomo-export-snapshot-net \
  --label com.docker.compose.project=fomo-copilot \
  --label com.docker.compose.service=postgres \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=fixture-db-password -e POSTGRES_DB=fomo \
  -e POSTGRES_HOST_AUTH_METHOD=scram-sha-256 \
  "$image" >/dev/null
ready=no
for _ in $(seq 1 40); do
  if docker exec fomo-export-snapshot pg_isready -U fomo -d fomo >/dev/null 2>&1; then
    ready=yes
    break
  fi
  sleep 1
done
[[ "$ready" == yes ]] || fail "fixture postgres did not become ready"
docker exec fomo-export-snapshot sed -i -E 's/^(host[[:space:]]+all[[:space:]]+all[[:space:]]+127\.0\.0\.1\/32[[:space:]]+)trust/\1scram-sha-256/' /var/lib/postgresql/data/pg_hba.conf
docker exec fomo-export-snapshot sed -i -E 's/^(host[[:space:]]+all[[:space:]]+all[[:space:]]+::1\/128[[:space:]]+)trust/\1scram-sha-256/' /var/lib/postgresql/data/pg_hba.conf
docker exec fomo-export-snapshot psql -U fomo -d fomo -c "SELECT pg_reload_conf()" >/dev/null
migrate_image=""
for candidate in fomo-ci-ingestor fomo-rel007:retained; do
  if docker image inspect "$candidate" >/dev/null 2>&1; then
    migrate_image=$candidate
    break
  fi
done
[[ -n "$migrate_image" ]] || fail "no image is available to run migrations through 041_research_observations"
docker run --rm --network container:fomo-export-snapshot --entrypoint node \
  -e POSTGRES_USER=fomo \
  -e POSTGRES_PASSWORD=fixture-db-password \
  -e POSTGRES_DB=fomo \
  -e DATABASE_URL=postgres://fomo:fixture-db-password@127.0.0.1:5432/fomo \
  -e HELIUS_API_KEY=ci-fake-helius \
  -e NODE_ENV=test \
  "$migrate_image" apps/ingestor/dist/migrate.js >/tmp/fomo-source-migrate.txt
grep -q 'migrate complete' /tmp/fomo-source-migrate.txt
docker exec -i fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo >/dev/null <<'SQL'
INSERT INTO tracked_wallet (address, hit_rate, early_entries, early_wins, derivation, active, selected_at)
VALUES ('wallet-keep', 0.5, 1, 1, 'test', true, now());
INSERT INTO decode_failure (signature, slot, program_id, error)
VALUES ('sig-decode', 1, 'prog', 'decode');
INSERT INTO receipt_fee_revision
  (intent_id, signature, wallet, tx_hash, outcome, fee_lamports, slot, provider, evidence_hash)
VALUES ('not-exported', 'receipt-not-exported', 'wallet-not-exported', 'hash-not-exported',
        'confirmed', 5000, 1, 'RECEIPT_SENTINEL_DO_NOT_EXPORT', repeat('a', 64));
INSERT INTO raw_events (signature, event_index, slot, program_id, event_kind, payload, byte_length, received_at)
VALUES
  ('sig-recent', 0, 1, 'prog', 'pump_create', '{}', 2, now()),
  ('sig-earliest-old', 0, 1, 'prog', 'pump_create', '{}', 2, now() - interval '30 days'),
  ('sig-duplicate-old', 0, 1, 'prog', 'pump_create', '{}', 2, now() - interval '20 days'),
  ('sig-migrate-early', 0, 1, 'prog', 'pump_migrate', '{}', 2, now() - interval '40 days'),
  ('sig-migrate-late', 0, 1, 'prog', 'pump_migrate', '{}', 2, now() - interval '20 days'),
  ('sig-decode', 0, 1, 'prog', 'pump_create', '{}', 2, now() - interval '50 days'),
  ('sig-decode', 1, 1, 'prog', 'pump_create', '{}', 2, now() - interval '15 days');
SQL
set +e
lock_out=$(/usr/local/sbin/fomo-export-helper export-bundle 2>&1)
lock_code=$?
set -e
[[ "$lock_code" -ne 0 ]] || fail "export followed a lock symlink"
echo "$lock_out" | grep -q 'lock path is a symlink'
[[ "$(cat "$canary")" == "untouched" ]] || fail "helper followed a lock symlink"
rm -f /tmp/fomo-export-sshd-fomo-deploy.txt /tmp/fomo-export-sshd-root.txt /run/lock/fomo-export.lock
rm -f /run/fomo-export
rm -f "$canary"
echo "symlink_inputs=rejected"
rows_before=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT (SELECT count(*) FROM raw_events)::text || ',' || (SELECT count(*) FROM tracked_wallet)::text")
[[ "$rows_before" == "7,1" ]] || fail "fixture rows were not loaded ($rows_before)"
created=$(/usr/local/sbin/fomo-export-helper create-role)
echo "$created" | grep -q 'fomo_export_role=created'
secret=$(tr -d '\n' </etc/fomo/export-role.password)
echo "$created" | grep -q "$secret" && fail "create-role printed the role password"
printf '%s' 'wrong-password-valueXX' >/etc/fomo/export-role.password
chmod 600 /etc/fomo/export-role.password
set +e
wrong_out=$(/usr/local/sbin/fomo-export-helper export-bundle 2>&1)
wrong_code=$?
set -e
[[ "$wrong_code" -ne 0 ]] || fail "export accepted a wrong fomo_export password"
echo "$wrong_out" | grep -q 'PGDMP' && fail "wrong password still produced a dump"
printf '%s' "$secret" >/etc/fomo/export-role.password
chmod 600 /etc/fomo/export-role.password
chown root:root /etc/fomo/export-role.password
echo "wrong_password=rejected"
docker exec -i fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo -v dbname=fomo -f - \
  </usr/local/lib/fomo/export/fomo-export-role-remove.sql >/dev/null
set +e
missing_out=$(/usr/local/sbin/fomo-export-helper export-bundle 2>&1)
missing_code=$?
set -e
[[ "$missing_code" -ne 0 ]] || fail "export ran without fomo_export"
echo "$missing_out" | grep -q 'PGDMP' && fail "missing role still produced a dump"
echo "missing_role=rejected"
/usr/local/sbin/fomo-export-helper create-role >/dev/null
docker exec fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo -c "CREATE TABLE export_unlisted (note text); INSERT INTO export_unlisted VALUES ('UNLISTED_SENTINEL_DO_NOT_EXPORT'); GRANT SELECT ON export_unlisted TO fomo_export;" >/dev/null
bundle_file=$(mktemp)
/usr/local/sbin/fomo-export-helper export-bundle >"$bundle_file"
grep -q '^FOMOEXPORT 1$' "$bundle_file"
snap=$(awk '$1=="snapshot" { print $2; exit }' "$bundle_file")
[[ "$snap" =~ ^[0-9]+-[0-9A-F]+-[0-9]+$ ]] || fail "live snapshot id was rejected ($snap)"
awk '$1=="tables" { print substr($0, 8); exit }' "$bundle_file" | grep -q 'schema_migrations'
awk '$1=="tables" { print substr($0, 8); exit }' "$bundle_file" | grep -q 'tracked_wallet'
awk '$1=="tables" { print substr($0, 8); exit }' "$bundle_file" | grep -q 'phasec_protocol'
awk '$1=="tables" { print substr($0, 8); exit }' "$bundle_file" | grep -q 'phasec_position'
grep -q '^raw_events included$' "$bundle_file"
schema_file=$(mktemp)
data_file=$(mktemp)
raw_file=$(mktemp)
awk '$0=="member schema.dump"{grab=1; next} grab && $0=="."{exit} grab{print}' "$bundle_file" | base64 -d >"$schema_file"
awk '$0=="member data.dump"{grab=1; next} grab && $0=="."{exit} grab{print}' "$bundle_file" | base64 -d >"$data_file"
awk '$0=="member raw_events.copy"{grab=1; next} grab && $0=="."{exit} grab{print}' "$bundle_file" | base64 -d >"$raw_file"
[[ -s "$schema_file" && -s "$data_file" && -s "$raw_file" ]] || fail "live bundle members were empty"
docker cp "$schema_file" fomo-export-snapshot:/tmp/schema.dump
docker exec fomo-export-snapshot pg_restore -l /tmp/schema.dump >/tmp/fomo-export-restore-list.txt
grep -q 'raw_events' /tmp/fomo-export-restore-list.txt || fail "schema list omitted raw_events: $(tr '\n' ' ' </tmp/fomo-export-restore-list.txt)"
grep -q 'TABLE DATA public raw_events' /tmp/fomo-export-restore-list.txt && fail "schema dump included raw_events rows"
docker cp "$data_file" fomo-export-snapshot:/tmp/data.dump
docker exec fomo-export-snapshot pg_restore -l /tmp/data.dump >/tmp/fomo-export-data-list.txt
grep -q 'TABLE DATA public raw_events' /tmp/fomo-export-data-list.txt && fail "data dump included raw_events rows"
grep -q 'tracked_wallet' /tmp/fomo-export-data-list.txt || fail "data dump omitted tracked_wallet"
for table in receipt_fee_poll receipt_fee_revision modeled_entry_fee entry_cash_settlement; do
  grep -q "TABLE public ${table} " /tmp/fomo-export-restore-list.txt || fail "schema omitted ${table}"
  if grep -q "TABLE DATA public ${table} " /tmp/fomo-export-data-list.txt; then
    fail "receipt data entered the scoped export: ${table}"
  fi
done
echo "receipt_schema_only=all_four_tables"
grep -q 'sig-recent' "$raw_file" || fail "filtered copy missed sig-recent"
grep -q 'sig-migrate-early' "$raw_file" || fail "filtered copy missed the earliest migration"
decode_copies=$(grep -c 'sig-decode' "$raw_file" || true)
[[ "$decode_copies" == "1" ]] || fail "decode-failure example was not one row ($decode_copies)"
grep -q 'sig-earliest-old' "$raw_file" && fail "filtered copy included a later example of the same event kind"
grep -q 'sig-duplicate-old' "$raw_file" && fail "filtered copy included the duplicate raw event"
grep -q 'sig-migrate-late' "$raw_file" && fail "filtered copy included the later migration row"
grep -a -q 'UNLISTED_SENTINEL_DO_NOT_EXPORT' "$bundle_file" "$schema_file" "$data_file" "$raw_file" && fail "unlisted sentinel was exported"
docker cp "$data_file" fomo-export-snapshot:/tmp/data-allow.dump
docker exec fomo-export-snapshot pg_restore -l /tmp/data-allow.dump >/tmp/fomo-export-allow-list.txt
docker exec fomo-export-snapshot rm -f /tmp/data-allow.dump
approved_tables=$(awk '$1=="tables" { print substr($0, 8); exit }' "$bundle_file")
mapfile -t dumped_tables < <(awk '/TABLE DATA/ { for (i = 1; i <= NF; i++) if ($i == "public") print $(i + 1) }' /tmp/fomo-export-allow-list.txt)
[[ "${#dumped_tables[@]}" -gt 0 ]] || fail "data dump listed no tables"
for dumped in "${dumped_tables[@]}"; do
  [[ "$dumped" != "raw_events" && "$dumped" != "export_unlisted" ]] || fail "data dump included ${dumped}"
  [[ ",${approved_tables}," == *",${dumped},"* ]] || fail "data dump included unlisted table ${dumped}"
done
echo "allowlist_data=manifest_only"
echo "snapshot_consistent=yes snapshot=${snap}"
echo "snapshot_reader=fomo_export"
echo "filtered_examples=one_per_kind_and_signature"
empty_before=$(docker exec fomo-export-snapshot psql -At -U fomo -d postgres -c "SELECT count(*) FROM pg_database WHERE datname = 'fomo_empty'")
if [[ "$empty_before" != "0" ]]; then
  docker exec fomo-export-snapshot psql -U fomo -d postgres -c "DROP DATABASE fomo_empty" >/dev/null
fi
docker exec fomo-export-snapshot psql -U fomo -d postgres -c "CREATE DATABASE fomo_empty OWNER fomo" >/dev/null
public_before=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','S','i')")
[[ "$public_before" == "0" ]] || fail "empty database was not empty ($public_before)"
docker exec fomo-export-snapshot pg_restore --exit-on-error -U fomo --no-owner --no-privileges -d fomo_empty /tmp/schema.dump >/tmp/fomo-empty-schema.txt 2>&1 || { cat /tmp/fomo-empty-schema.txt >&2; fail "schema restore failed"; }
docker exec fomo-export-snapshot pg_restore --exit-on-error -U fomo --no-owner --no-privileges -d fomo_empty /tmp/data.dump >/tmp/fomo-empty-data.txt 2>&1 || { cat /tmp/fomo-empty-data.txt >&2; fail "data restore failed"; }
receipt_rows=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT count(*) FROM receipt_fee_revision")
[[ "$receipt_rows" == "0" ]] || fail "receipt data was restored outside the manifest"
docker exec -i fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo_empty -c "COPY raw_events FROM STDIN" <"$raw_file" >/dev/null
restored_objects=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT to_regclass('public.raw_events') IS NOT NULL AND to_regclass('public.raw_events_id_seq') IS NOT NULL")
[[ "$restored_objects" == "t" ]] || fail "empty restore missed raw_events or its sequence"
index_count=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid WHERE c.relname = 'raw_events'")
[[ "$index_count" -ge 1 ]] || fail "empty restore missed raw_events indexes"
kept=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT count(*) FROM raw_events WHERE signature = 'sig-recent'")
[[ "$kept" == "1" ]] || fail "empty restore missed the filtered raw row"
migrate_image=""
for candidate in fomo-ci-ingestor fomo-rel007:retained; do
  if docker image inspect "$candidate" >/dev/null 2>&1; then
    migrate_image=$candidate
    break
  fi
done
if [[ -n "$migrate_image" ]]; then
  docker run --rm --network container:fomo-export-snapshot --entrypoint node \
    -e POSTGRES_USER=fomo \
    -e POSTGRES_PASSWORD=fixture-db-password \
    -e POSTGRES_DB=fomo_empty \
    -e DATABASE_URL=postgres://fomo:fixture-db-password@127.0.0.1:5432/fomo_empty \
    -e HELIUS_API_KEY=ci-fake-helius \
    -e NODE_ENV=test \
    "$migrate_image" apps/ingestor/dist/migrate.js >/tmp/fomo-empty-migrate.txt
  grep -q 'migrate complete' /tmp/fomo-empty-migrate.txt
else
  docker exec -i fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo_empty >/dev/null <<'SQL'
INSERT INTO schema_migrations (id) VALUES ('041_research_observations') ON CONFLICT (id) DO NOTHING;
SQL
fi
last_migration=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo_empty -c "SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1")
[[ "$last_migration" == "041_research_observations" ]] || fail "restored migration did not reach 041 ($last_migration)"
echo "empty_restore=ok"
echo "migration=${last_migration}"
docker exec fomo-export-snapshot psql -U fomo -d postgres -c "DROP DATABASE IF EXISTS fomo_empty" >/dev/null
docker exec fomo-export-snapshot rm -f /tmp/schema.dump /tmp/data.dump
fresh=$(/usr/local/sbin/fomo-export-helper health)
echo "$fresh" | grep -q 'fresh=yes'
echo "$fresh" | grep -q 'container_running=yes'
docker exec fomo-export-snapshot psql -U fomo -d fomo -c "UPDATE raw_events SET received_at = now() - interval '2 days'" >/dev/null
set +e
stale_out=$(/usr/local/sbin/fomo-export-helper health 2>&1)
stale_code=$?
set -e
[[ "$stale_code" -ne 0 ]] || fail "stale ingestion was accepted"
echo "$stale_out" | grep -q 'fresh=no'
docker exec fomo-export-snapshot psql -U fomo -d fomo -c "UPDATE raw_events SET received_at = now() WHERE signature = 'sig-recent'" >/dev/null
echo "health_freshness=checked"
stall_start=$(date +%s)
set +e
FOMO_EXPORT_DEADLINE=3 FOMO_EXPORT_KILL_GRACE=2 FOMO_EXPORT_STALL=ignore-term \
  /usr/local/sbin/fomo-export-helper export-bundle >/tmp/fomo-export-stall.bin 2>/tmp/fomo-export-stall.txt
stall_code=$?
set -e
stall_elapsed=$(( $(date +%s) - stall_start ))
[[ "$stall_code" -ne 0 ]] || fail "stalled export succeeded"
[[ "$stall_elapsed" -le 12 ]] || fail "stalled export ignored the kill grace (${stall_elapsed}s)"
echo "stall_killed=yes elapsed=${stall_elapsed}"
for _ in $(seq 1 30); do
  docker exec fomo-export-snapshot pg_isready -U fomo -d fomo >/dev/null 2>&1 && break
  sleep 0.5
done
set +e
FOMO_EXPORT_CLEANUP_FAIL=terminate /usr/local/sbin/fomo-export-helper export-bundle >/tmp/fomo-export-cleanup.bin 2>/tmp/fomo-export-cleanup.txt
cleanup_code=$?
set -e
[[ "$cleanup_code" -ne 0 ]] || fail "failed session cleanup was reported as success"
grep -q 'cleanup is unresolved' /tmp/fomo-export-cleanup.txt || fail "cleanup failure was not reported"
echo "cleanup_unresolved=nonzero"
grep -q "trap finish_export EXIT" "$helper"
grep -q "trap 'exit 130' INT" "$helper"
grep -q "trap 'exit 143' TERM" "$helper"
grep -q "trap 'exit 141' PIPE" "$helper"
secret=$(tr -d '\n' </etc/fomo/export-role.password)
signal_exit() {
  local sig=$1 expect=$2
  docker exec -d fomo-export-snapshot \
    psql -U fomo -d fomo -c "BEGIN; LOCK TABLE public.schema_migrations IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(60);" >/dev/null
  local holding=0
  for _ in $(seq 1 50); do
    holding=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "select count(*) from pg_locks l join pg_stat_activity a on a.pid = l.pid join pg_class c on c.oid = l.relation where a.usename = 'fomo' and c.relname = 'schema_migrations' and l.mode = 'AccessExclusiveLock'")
    [[ "$holding" != "0" ]] && break
    sleep 0.2
  done
  [[ "$holding" != "0" ]] || fail "export lock did not start"
  python3 - "$sig" "$expect" <<'PY'
import os, signal, subprocess, sys, time
sig = int(sys.argv[1])
expect = int(sys.argv[2])
proc = subprocess.Popen(
    ["/usr/local/sbin/fomo-export-helper", "export-bundle"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    start_new_session=True,
)
time.sleep(0.5)
if proc.poll() is not None:
    sys.stderr.write(f"signal {sig} already exited {proc.returncode}\n")
    sys.exit(1)
if sig in (signal.SIGINT, signal.SIGPIPE):
    os.killpg(proc.pid, sig)
else:
    os.kill(proc.pid, sig)
code = proc.wait(timeout=20)
if code != expect:
    sys.stderr.write(f"signal {sig} exit was {code}\n")
    sys.exit(1)
PY
  sessions=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT count(*) FROM pg_stat_activity WHERE usename = 'fomo_export'")
  [[ "$sessions" == "0" ]] || fail "signal ${sig} left fomo_export sessions ($sessions)"
  docker exec fomo-export-snapshot psql -U fomo -d fomo -c "select pg_terminate_backend(pid) from pg_stat_activity where usename = 'fomo' and query like 'SELECT pg_sleep%'" >/dev/null
}
signal_exit 15 143
echo "interrupt_exit=143"
echo "interrupt_cleanup=sessions_0"
signal_exit 2 130
echo "interrupt_exit=130"
signal_exit 13 141
echo "interrupt_exit=141"
[[ "$wrong_code" -ne 0 && "$wrong_code" -ne 143 ]] || fail "ordinary failure looked like a signal"
[[ "$cleanup_code" -ne 0 ]] || fail "cleanup failure looked successful"
age_bin=$(mktemp -d)
cat >"$age_bin/pg_dump" <<'EOF'
#!/bin/bash
printf 'partial-archive-bytes'
sleep 60
EOF
cat >"$age_bin/age" <<'EOF'
#!/bin/bash
out=""
args=("$@")
i=0
while [[ $i -lt ${#args[@]} ]]; do
  if [[ "${args[$i]}" == "--output" ]]; then
    out=${args[$((i + 1))]}
  fi
  i=$((i + 1))
done
[[ -n "$out" ]] || exit 1
cat >"$out"
sleep 60
EOF
chmod 755 "$age_bin/pg_dump" "$age_bin/age"
partial_age=/tmp/fomo-interrupt-partial.age
rm -f "$partial_age"
PATH="$age_bin:$PATH" FOMO_EXPORT_RECIPIENT=age1testrecipient \
  bash "$repo/scripts/stream-age-export.sh" --mode full \
  --url 'postgres://fomo:fixture@127.0.0.1:9/fomo' --dest "$partial_age" &
age_pid=$!
for _ in $(seq 1 30); do
  [[ -s "$partial_age" ]] && break
  sleep 0.1
done
[[ -s "$partial_age" ]] || fail "partial age archive was not created"
kill -TERM "$age_pid"
set +e
wait "$age_pid"
age_code=$?
set -e
[[ "$age_code" -eq 143 ]] || fail "interrupted age export exit was ${age_code}"
[[ ! -e "$partial_age" ]] || fail "partial age archive remained"
rm -rf "$age_bin"
echo "partial_archive_removed=yes"
unset secret
before_concurrent=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT count(*) FROM raw_events")
writer=$(mktemp)
cat >"$writer" <<'EOF'
#!/bin/bash
for i in $(seq 1 30); do
  psql -U fomo -d fomo -c "INSERT INTO raw_events (signature, event_index, slot, program_id, event_kind, payload, byte_length, received_at) VALUES ('sig-live-${i}', 0, 1, 'prog', 'pump_create', '{}'::jsonb, 2, now())" >/dev/null
done
EOF
docker cp "$writer" fomo-export-snapshot:/tmp/fomo-export-writer.sh
docker exec -d fomo-export-snapshot bash /tmp/fomo-export-writer.sh
sleep 0.2
live_removed=$(/usr/local/sbin/fomo-export-helper remove-role)
echo "$live_removed" | grep -q 'fomo_export_roles=0'
echo "$live_removed" | grep -q 'fomo_export_sessions=0'
echo "$live_removed" | grep -q 'credential_removed=yes'
[[ ! -e /etc/fomo/export-role.password ]] || fail "remove-role left the credential during ingestion"
sleep 1
after_concurrent=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT count(*) FROM raw_events")
[[ "$after_concurrent" -gt "$before_concurrent" ]] || fail "concurrent ingestion did not insert rows ($before_concurrent -> $after_concurrent)"
echo "concurrent_remove=ok rows_before=${before_concurrent} rows_after=${after_concurrent}"
partial=$(/usr/local/sbin/fomo-export-helper remove-role)
echo "$partial" | grep -q 'fomo_export_roles=0'
echo "$partial" | grep -q 'credential_removed=yes'
echo "remove_role_again=ok"
rm -f "$bundle_file" "$schema_file" "$data_file" "$raw_file" /tmp/fomo-export-interrupt.bin
docker rm -f fomo-export-snapshot >/dev/null
docker network rm fomo-export-snapshot-net >/dev/null
bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub" >/dev/null
rm -rf "$key_dir"
echo "export helper fixture passed"
