#!/usr/bin/env bash
# Exercise the scoped export, restore, sanitizer, role, and cleanup on local PostgreSQL 16.
# Refuses a remote host. Does not connect to production.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

if [[ -n "${PGHOST:-}" && "$PGHOST" != "localhost" && "$PGHOST" != "127.0.0.1" && "$PGHOST" != "/var/run/postgresql" ]]; then
  echo "sequence stopped: exercise refuses a remote database" >&2
  exit 1
fi
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  echo "sequence stopped: production dump is not a CI artifact" >&2
  exit 1
fi

psql_admin() {
  sudo -u postgres psql -v ON_ERROR_STOP=1 "$@"
}

dump=/tmp/fomo-export-exercise.dump
rm -f "$dump"
psql_admin -d postgres -c "drop database if exists fomo_export_src"
psql_admin -d postgres -c "drop database if exists fomo_export_restore"
psql_admin -d postgres -c "drop role if exists fomo_export"
psql_admin -d postgres -c "create database fomo_export_src"
psql_admin -d fomo_export_src <<'SQL'
create table schema_migrations (id text primary key);
insert into schema_migrations values ('001_ingest'), ('022_sniper_created_slot');
create table raw_events (
  id bigserial primary key,
  signature text not null,
  event_index integer not null,
  slot bigint not null,
  program_id text not null,
  event_kind text not null,
  mint text,
  pool text,
  payload jsonb not null,
  byte_length integer not null,
  received_at timestamptz not null,
  source text not null default 'stream',
  unique (signature, event_index)
);
create table decode_failure (
  id bigserial primary key,
  signature text not null,
  slot bigint not null,
  program_id text not null,
  instruction_name text not null default '',
  error text not null,
  observed_at timestamptz not null
);
create table tracked_wallet (
  address text primary key,
  hit_rate double precision not null,
  early_entries integer not null,
  early_wins integer not null,
  derivation text not null,
  active boolean not null,
  selected_at timestamptz not null,
  scoring_version integer not null
);
create table risk_control (
  id integer primary key,
  mode text not null,
  bankroll double precision not null,
  exit_reserve double precision not null,
  max_fee double precision not null,
  note text
);
insert into risk_control values (
  1, 'open', 20, 5, 1,
  'postgres://fomo:secret-pass@postgres:5432/fomo session=abcdefghijklmnopqrstuvwxyz "chat_id": -100123'
);
insert into tracked_wallet values (
  'WalletOwner111', 0.5, 2, 1, 'score', true, '2026-10-01', 1
);
create table wallet_fill (
  signature text not null,
  event_index integer not null,
  wallet text not null,
  primary key (signature, event_index, wallet)
);
insert into wallet_fill values ('sig-fill', 0, 'WalletOwner111');
insert into decode_failure values (
  1, 'sig-broken', 9, 'pump-program', 'buy', 'decode', '2026-10-01'
);
insert into raw_events
  (signature, event_index, slot, program_id, event_kind, payload, byte_length, received_at, source)
values
  ('sig-recent', 0, 1, 'pump-program', 'pump_create', '{"ok":true,"token":"123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ"}', 10, '2026-11-27', 'stream'),
  ('sig-old-trade', 0, 2, 'pump-program', 'pump_trade', '{"parserVersion":"solana-2026-10-01"}', 10, '2026-10-01', 'stream'),
  ('sig-older-trade', 0, 3, 'pump-program', 'pump_trade', '{}', 2, '2026-09-01', 'backfill'),
  ('sig-migrate', 0, 4, 'pump-program', 'pump_migrate', '{}', 2, '2026-10-15', 'stream'),
  ('sig-broken', 0, 5, 'launchlab-program', 'launchlab_initialize', '{}', 2, '2026-08-01', 'replay'),
  ('sig-ordinary-old', 0, 6, 'pump-program', 'pump_create', '{}', 2, '2026-07-01', 'stream'),
  ('sig-duplicate-old', 0, 7, 'pump-program', 'pump_create', '{}', 2, '2026-07-15', 'stream');
SQL
psql_admin -d fomo_export_src -f scripts/export-raw-events.sql
psql_admin -v role_password=rehearsal-only -v dbname=fomo_export_src -d fomo_export_src \
  -f infra/sql/fomo-export-role.sql
if psql_admin -d fomo_export_src -c "set role fomo_export; insert into raw_events (signature, event_index, slot, program_id, event_kind, payload, byte_length, received_at) values ('nope', 0, 1, 'p', 'k', '{}', 2, now())" >/tmp/fomo-export-write.txt 2>&1; then
  echo "sequence stopped: export role wrote a row" >&2
  exit 1
fi
grep -q 'permission denied' /tmp/fomo-export-write.txt
kept=$(psql_admin -d fomo_export_src -At -c "select count(*) from raw_events where id in (select export_raw_event_ids('2026-11-28 00:00:00+00'))")
ordinary=$(psql_admin -d fomo_export_src -At -c "select count(*) from raw_events where signature = 'sig-duplicate-old' and id in (select export_raw_event_ids('2026-11-28 00:00:00+00'))")
test "$ordinary" = "0"
test "$kept" -ge 4
psql_admin -d fomo_export_src -c "create table raw_events_export as select * from raw_events where id in (select export_raw_event_ids('2026-11-28 00:00:00+00'))"

psql_admin -d postgres -c "create database fomo_export_restore"
sudo -u postgres pg_dump -Fc --no-owner --no-privileges -d fomo_export_src \
  -t schema_migrations -t tracked_wallet -t wallet_fill -t risk_control \
  -t decode_failure -t raw_events_export \
  >"$dump"
sudo -u postgres pg_restore -d fomo_export_restore --exit-on-error --no-owner <"$dump"
set +e
second=$(sudo -u postgres pg_restore -d fomo_export_restore --exit-on-error --no-owner <"$dump" 2>&1)
second_code=$?
set -e
test "$second_code" -ne 0
echo "$second" | grep -q 'ERROR'
psql_admin -d fomo_export_restore -f scripts/sanitize-rehearsal.sql

recent=$(psql_admin -d fomo_export_restore -At -c "select count(*) from raw_events_export where signature = 'sig-recent'")
ordinary_kept=$(psql_admin -d fomo_export_restore -At -c "select count(*) from raw_events_export where signature = 'sig-duplicate-old'")
example=$(psql_admin -d fomo_export_restore -At -c "select count(*) from raw_events_export where signature in ('sig-old-trade','sig-migrate','sig-broken')")
token=$(psql_admin -d fomo_export_restore -At -c "select payload::text from raw_events_export where signature = 'sig-recent'")
cohort=$(psql_admin -d fomo_export_restore -At -c "select address from tracked_wallet")
fill=$(psql_admin -d fomo_export_restore -At -c "select wallet from wallet_fill")
mode=$(psql_admin -d fomo_export_restore -At -c "select mode from risk_control")
note=$(psql_admin -d fomo_export_restore -At -c "select note from risk_control")
test "$recent" = "1"
test "$ordinary_kept" = "0"
test "$example" = "3"
echo "$token" | grep -q 'redacted-token'
echo "$cohort" | grep -q '^cohort-'
test "$fill" = "$cohort"
test "$mode" = "signing_halt"
echo "$note" | grep -q 'postgres://redacted@'
echo "$note" | grep -q 'session=redacted'
echo "$note" | grep -q '"chat_id":0'
psql_admin -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'fomo_staging') then create role fomo_staging login password 'staging-only' createdb; end if; end \$\$;"
psql_admin -d postgres -c "grant connect on database postgres to fomo_staging"
psql_admin -d fomo_export_restore -c "alter database fomo_export_restore owner to fomo_staging"
psql_admin -d fomo_export_src -c "alter database fomo_export_src owner to fomo_staging"
psql_admin -d fomo_export_restore -c "create table rehearsal_instance (name text primary key, disposable boolean not null); insert into rehearsal_instance values ('fomo_export_restore', true); grant select on rehearsal_instance to fomo_staging"
psql_admin -d fomo_export_src -c "create table rehearsal_instance (name text primary key, disposable boolean not null); insert into rehearsal_instance values ('fomo_export_src', true); grant select on rehearsal_instance to fomo_staging"
export FOMO_STAGING_URL="postgres://fomo_staging:staging-only@127.0.0.1:5432/fomo_export_restore"
export FOMO_EXPORT_PASSPHRASE="rehearsal-passphrase"
enc=/tmp/fomo-export-exercise.dump.enc
rm -f "$enc"
bash scripts/encrypt-export.sh "$dump" "$enc"
openssl enc -d -aes-256-cbc -pbkdf2 -salt -pass env:FOMO_EXPORT_PASSPHRASE -in "$enc" -out /tmp/fomo-export-exercise.roundtrip >/dev/null
test -s /tmp/fomo-export-exercise.roundtrip
rm -f /tmp/fomo-export-exercise.roundtrip
bash scripts/cleanup-export.sh --verified --instance fomo_export_restore
psql_admin -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'fomo_rehearsal_admin') then create role fomo_rehearsal_admin login password 'staging-only' superuser; end if; end \$\$;"
export FOMO_ADMIN_URL="postgres://fomo_rehearsal_admin:staging-only@127.0.0.1:5432/fomo_export_src"
bash scripts/remove-export-role.sh --confirm remove-fomo-export --database fomo_export_src
export FOMO_STAGING_URL="postgres://fomo_staging:staging-only@127.0.0.1:5432/fomo_export_src"
bash scripts/cleanup-export.sh --verified --dump "$enc" --instance fomo_export_src
test ! -f "$dump"
test ! -f "$enc"
if psql_admin -d postgres -At -c "select 1 from pg_database where datname = 'fomo_export_src'" | grep -q 1; then
  echo "sequence stopped: unsanitized database remained" >&2
  exit 1
fi
echo "throwaway export rehearsal passed"
