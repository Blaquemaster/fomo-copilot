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
grep -q -- '--snapshot="$snap"' "$helper"
grep -q 'SET TRANSACTION SNAPSHOT' "$helper"
grep -q 'export_raw_event_ids' "$helper"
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
  printf 'member raw_events.copy\n'
  printf 'MQlrZXB0\n'
  printf '.\n'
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
if [[ "\$joined" == *"pg_stat_activity"* ]]; then
  printf '1\n'
  exit 0
fi
if [[ "\$joined" == *"max(received_at)"* ]]; then
  printf 'present\n'
  exit 0
fi
if [[ "\$joined" == *"pg_roles"* ]]; then
  if [[ -f "$fixture/role-exists" ]]; then printf '1\n'; else printf '0\n'; fi
  exit 0
fi
if [[ "\$joined" == *"count(*)::text from raw_events"* ]]; then
  printf '4\n'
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
echo "$health" | grep -q 'active_sessions=1'
echo "$health" | grep -q 'raw_events=present'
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
grep -q 'export_raw_event_ids' "$fixture/bundle-script.txt"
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
echo "$removed" | grep -q 'application_rows_unchanged=4'
echo "$removed" | grep -q 'credential_removed=yes'
[[ ! -f "$fixture/role-exists" ]] || fail "remove-role left the role"
[[ ! -e "$fixture/etc/export-role.password" ]] || fail "remove-role left the credential"
removed_again=$(bash "$helper" remove-role)
echo "$removed_again" | grep -q 'fomo_export_roles=0'
echo "$removed_again" | grep -q 'credential_removed=yes'
echo "remove_role=roles_0"
echo "credential_removed=yes"
echo "remove_role_again=ok"
echo "application_rows_unchanged=4"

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

running=$(docker ps -q --filter label=com.docker.compose.project=fomo-copilot --filter label=com.docker.compose.service=postgres | wc -l)
[[ "$running" -eq 0 ]] || fail "a labeled postgres container is already running"
docker network create fomo-export-snapshot-net >/dev/null
docker run -d --name fomo-export-snapshot --network fomo-export-snapshot-net \
  --label com.docker.compose.project=fomo-copilot \
  --label com.docker.compose.service=postgres \
  -e POSTGRES_USER=fomo -e POSTGRES_PASSWORD=fixture-db-password -e POSTGRES_DB=fomo \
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
docker exec -i fomo-export-snapshot psql -v ON_ERROR_STOP=1 -U fomo -d fomo >/dev/null <<'SQL'
CREATE TABLE schema_migrations (id text PRIMARY KEY);
INSERT INTO schema_migrations VALUES ('035_market_evidence');
CREATE TABLE tracked_wallet (address text PRIMARY KEY, cohort text);
INSERT INTO tracked_wallet VALUES ('wallet-keep', 'cohort-a');
CREATE TABLE phasec_protocol (id text PRIMARY KEY, stops boolean NOT NULL, take_profit boolean NOT NULL);
INSERT INTO phasec_protocol VALUES ('primary', false, false);
CREATE TABLE phasec_position (id text PRIMARY KEY, wallet text NOT NULL);
INSERT INTO phasec_position VALUES ('pos-1', 'wallet-keep');
CREATE TABLE decode_failure (signature text PRIMARY KEY);
CREATE TABLE raw_events (
  id bigserial PRIMARY KEY,
  signature text NOT NULL,
  event_index integer NOT NULL,
  slot bigint NOT NULL,
  program_id text NOT NULL,
  event_kind text NOT NULL,
  payload jsonb NOT NULL,
  byte_length integer NOT NULL,
  received_at timestamptz NOT NULL,
  source text NOT NULL DEFAULT 'stream'
);
INSERT INTO raw_events (signature, event_index, slot, program_id, event_kind, payload, byte_length, received_at)
VALUES
  ('sig-recent', 0, 1, 'prog', 'pump_create', '{}', 2, now()),
  ('sig-earliest-old', 0, 1, 'prog', 'pump_create', '{}', 2, now() - interval '30 days'),
  ('sig-duplicate-old', 0, 1, 'prog', 'pump_create', '{}', 2, now() - interval '20 days');
SQL
rows_before=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT (SELECT count(*) FROM raw_events)::text || ',' || (SELECT count(*) FROM tracked_wallet)::text")
[[ "$rows_before" == "3,1" ]] || fail "fixture rows were not loaded ($rows_before)"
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
raw_file=$(mktemp)
awk '$0=="member schema.dump"{grab=1; next} grab && $0=="."{exit} grab{print}' "$bundle_file" | base64 -d >"$schema_file"
awk '$0=="member raw_events.copy"{grab=1; next} grab && $0=="."{exit} grab{print}' "$bundle_file" | base64 -d >"$raw_file"
[[ -s "$schema_file" && -s "$raw_file" ]] || fail "live bundle members were empty"
docker cp "$schema_file" fomo-export-snapshot:/tmp/schema.dump
docker exec fomo-export-snapshot pg_restore -l /tmp/schema.dump >/tmp/fomo-export-restore-list.txt
docker exec fomo-export-snapshot rm -f /tmp/schema.dump
grep -q 'schema_migrations' /tmp/fomo-export-restore-list.txt
grep -q 'tracked_wallet' /tmp/fomo-export-restore-list.txt
grep -q 'phasec_protocol' /tmp/fomo-export-restore-list.txt
grep -q 'phasec_position' /tmp/fomo-export-restore-list.txt
grep -q 'TABLE DATA public raw_events' /tmp/fomo-export-restore-list.txt && fail "schema dump included raw_events rows"
grep -q 'sig-recent' "$raw_file"
grep -q 'sig-earliest-old' "$raw_file"
grep -q 'sig-duplicate-old' "$raw_file" && fail "filtered copy included the excluded raw event"
dumps=$(docker exec fomo-export-snapshot bash -lc 'find /tmp /var/tmp -type f -name "*.dump" -o -name "*.copy" -o -name "*.sql"')
[[ -z "$dumps" ]] || fail "helper left a dump file in the container: $dumps"
echo "snapshot_consistent=yes snapshot=${snap}"
echo "snapshot_pg_dump=accepted"
echo "snapshot_copy=accepted"
echo "completeness_live=schema_wallet_protocol_position_and_filtered_raw_events"
rm -f "$bundle_file" "$schema_file" "$raw_file"

created=$(/usr/local/sbin/fomo-export-helper create-role)
echo "$created" | grep -q 'fomo_export_role=created'
secret=$(tr -d '\n' </etc/fomo/export-role.password)
echo "$created" | grep -q "$secret" && fail "create-role printed the role password"
unset secret
role_count=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT count(*) FROM pg_roles WHERE rolname = 'fomo_export'")
[[ "$role_count" == "1" ]] || fail "create-role did not create fomo_export ($role_count)"
write_log=$(mktemp)
set +e
docker exec fomo-export-snapshot psql -U fomo -d fomo -c "SET ROLE fomo_export; INSERT INTO tracked_wallet VALUES ('nope', 'x');" >"$write_log" 2>&1
write_code=$?
set -e
[[ "$write_code" -ne 0 ]] || fail "fomo_export inserted a row"
grep -q 'permission denied' "$write_log" || fail "insert was not rejected: $(cat "$write_log")"
rm -f "$write_log"
live_removed=$(/usr/local/sbin/fomo-export-helper remove-role)
echo "$live_removed" | grep -q 'fomo_export_roles=0'
echo "$live_removed" | grep -q 'application_rows_unchanged=3'
echo "$live_removed" | grep -q 'credential_removed=yes'
[[ ! -e /etc/fomo/export-role.password ]] || fail "live remove-role left the credential"
rows_after=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT count(*) FROM raw_events")
[[ "$rows_after" == "3" ]] || fail "remove-role changed raw_events ($rows_after)"
docker exec fomo-export-snapshot psql -U fomo -d fomo -c "CREATE ROLE fomo_export LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 1;" >/dev/null
partial=$(/usr/local/sbin/fomo-export-helper remove-role)
echo "$partial" | grep -q 'fomo_export_roles=0'
echo "$partial" | grep -q 'application_rows_unchanged=3'
again=$(/usr/local/sbin/fomo-export-helper remove-role)
echo "$again" | grep -q 'fomo_export_roles=0'
rows_final=$(docker exec fomo-export-snapshot psql -At -U fomo -d fomo -c "SELECT (SELECT count(*) FROM raw_events)::text || ',' || (SELECT count(*) FROM tracked_wallet)::text")
[[ "$rows_final" == "3,1" ]] || fail "application rows changed ($rows_final)"
echo "live_remove_role=roles_0"
echo "live_partial_remove=ok"
echo "live_remove_again=ok"
echo "live_application_rows_unchanged=3,1"
docker rm -f fomo-export-snapshot >/dev/null
docker network rm fomo-export-snapshot-net >/dev/null
bash "$repo/scripts/setup-export-user.sh" "$key_dir/id_ed25519.pub" >/dev/null
rm -rf "$key_dir"
echo "export helper fixture passed"
