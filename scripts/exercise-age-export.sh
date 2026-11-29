#!/usr/bin/env bash
# Three throwaway age cases on local PostgreSQL 16. No root, no production, no fomo_export role.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export PATH="${HOME}/.local/bin:${PATH}"
export PGPASSWORD=staging-only
export EXPORT_TOOLING_REVISION=2026-11-29.1
run_id="throwaway-$(date -u +%Y%m%dT%H%M%SZ)"
export FOMO_EXPORT_RUN_ID="$run_id"
work=/tmp/fomo-age-rehearsal
rm -rf "$work"
mkdir -m 700 "$work"
ident="$work/identity.txt"
wrong="$work/wrong.txt"
url="postgres://fomo_staging:staging-only@127.0.0.1:5432/fomo_rehearsal_age"
psql_s() { psql -h 127.0.0.1 -U fomo_staging -v ON_ERROR_STOP=1 "$@"; }

echo "COMMAND psql -h 127.0.0.1 -U fomo_staging -d postgres -c \"drop database if exists fomo_rehearsal_age\""
psql_s -d postgres -c "drop database if exists fomo_rehearsal_age"
echo "COMMAND psql -h 127.0.0.1 -U fomo_staging -d postgres -c \"create database fomo_rehearsal_age\""
psql_s -d postgres -c "create database fomo_rehearsal_age"
psql_s -d fomo_rehearsal_age -c "create table marker(id integer primary key); insert into marker values (1);"

umask 077
echo "COMMAND age-keygen -o $ident"
age-keygen -o "$ident" >/tmp/fomo-age-keygen.txt 2>&1
recipient=$(awk '/^Public key:/ { print $3 }' /tmp/fomo-age-keygen.txt)
echo "COMMAND age-keygen -o $wrong"
age-keygen -o "$wrong" >/tmp/fomo-age-wrong.txt 2>&1
test -n "$recipient"
export FOMO_EXPORT_RECIPIENT="$recipient"
echo "recipient_prefix=${recipient:0:5} private_key_in_repo=no"

valid="$work/valid.age"
echo "COMMAND bash scripts/stream-age-export.sh --mode full --url <local-staging> --dest $valid"
bash scripts/stream-age-export.sh --mode full --url "$url" --dest "$valid" | tee "$work/valid.manifest"
checksum=$(awk -F= '/^ciphertext_sha256=/ { print $2 }' "$work/valid.manifest")
test -n "$checksum"
test -s "$valid"

stage="$work/staging.dump"
marker="$work/restore-started"
rm -f "$marker"
echo "COMMAND bash scripts/decrypt-export.sh --archive $valid --identity <private-key> --staging $stage"
bash scripts/decrypt-export.sh --archive "$valid" --identity "$ident" --staging "$stage"
mode=$(stat -c '%a' "$stage")
test "$mode" = "600"
echo "COMMAND psql -h 127.0.0.1 -U fomo_staging -d postgres -c \"create database fomo_rehearsal_age_restore\""
psql_s -d postgres -c "drop database if exists fomo_rehearsal_age_restore"
psql_s -d postgres -c "create database fomo_rehearsal_age_restore"
echo "COMMAND pg_restore --exit-on-error --no-owner --dbname <restore-url> $stage"
touch "$marker"
pg_restore --exit-on-error --no-owner \
  --dbname="postgres://fomo_staging:staging-only@127.0.0.1:5432/fomo_rehearsal_age_restore" \
  "$stage"
rows=$(psql_s -d fomo_rehearsal_age_restore -At -c "select count(*) from marker")
test "$rows" = "1"
echo "case_a=restored rows=$rows mode=$mode"
rm -f "$stage" "$marker"

reject() {
  local name=$1
  shift
  rm -f "$marker" "$stage"
  echo "COMMAND $*"
  set +e
  "$@" >"$work/${name}.out" 2>"$work/${name}.err"
  local code=$?
  set -e
  echo "exit=$code"
  cat "$work/${name}.err"
  test "$code" -ne 0
  test ! -f "$marker"
  test ! -f "$stage"
  echo "case_${name}=rejected_before_restore"
}

wrong_stage="$work/wrong-staging.dump"
echo "COMMAND bash scripts/decrypt-export.sh --archive $valid --identity <wrong-key> --staging $wrong_stage"
set +e
bash scripts/decrypt-export.sh --archive "$valid" --identity "$wrong" --staging "$wrong_stage" >"$work/wrong.out" 2>"$work/wrong.err"
wrong_code=$?
set -e
echo "exit=$wrong_code"
cat "$work/wrong.err"
test "$wrong_code" -ne 0
test ! -f "$wrong_stage"
test ! -f "$marker"
echo "case_b_wrong_key=rejected_before_restore"

altered="$work/altered.age"
cp "$valid" "$altered"
python3 - "$altered" <<'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
data = bytearray(path.read_bytes())
data[-1] ^= 0xFF
path.write_bytes(data)
PY
echo "COMMAND bash scripts/decrypt-export.sh --archive $altered --identity <private-key> --staging $stage"
set +e
bash scripts/decrypt-export.sh --archive "$altered" --identity "$ident" --staging "$stage" >"$work/altered.out" 2>"$work/altered.err"
altered_code=$?
set -e
echo "exit=$altered_code"
cat "$work/altered.err"
test "$altered_code" -ne 0
test ! -f "$stage"
echo "case_b_altered=rejected_before_restore"

truncated="$work/truncated.age"
head -c 24 "$valid" >"$truncated"
echo "COMMAND bash scripts/decrypt-export.sh --archive $truncated --identity <private-key> --staging $stage"
set +e
bash scripts/decrypt-export.sh --archive "$truncated" --identity "$ident" --staging "$stage" >"$work/truncated.out" 2>"$work/truncated.err"
truncated_code=$?
set -e
echo "exit=$truncated_code"
cat "$work/truncated.err"
test "$truncated_code" -ne 0
test ! -f "$stage"
echo "case_b_truncated=rejected_before_restore"

fail_export() {
  local name=$1
  shift
  local dest="$work/${name}.age"
  rm -f "$dest" "$work/${name}.dump" "$work/${name}.sql" "$work/${name}.copy"
  echo "COMMAND $*"
  set +e
  "$@" >"$work/${name}.out" 2>"$work/${name}.err"
  local code=$?
  set -e
  echo "exit=$code"
  cat "$work/${name}.err"
  test "$code" -ne 0
  test ! -e "$dest"
  test ! -e "$work/${name}.dump"
  echo "case_c_${name}=nonzero_no_plaintext"
}

bad_url="postgres://fomo_staging:staging-only@127.0.0.1:5432/fomo_rehearsal_missing"
fail_export dump env FOMO_EXPORT_RECIPIENT="$recipient" FOMO_EXPORT_RUN_ID="$run_id" \
  bash scripts/stream-age-export.sh --mode full --url "$bad_url" --dest "$work/dump.age"

fail_export ssh env FOMO_EXPORT_RECIPIENT="$recipient" FOMO_EXPORT_RUN_ID="$run_id" \
  FOMO_EXPORT_SSH=age-rehearsal@127.0.0.1 FOMO_EXPORT_SSH_PORT=1 \
  bash scripts/stream-age-export.sh --mode full --url "$url" --dest "$work/ssh.age"

fail_export encryption env FOMO_EXPORT_RECIPIENT=not-a-recipient FOMO_EXPORT_RUN_ID="$run_id" \
  bash scripts/stream-age-export.sh --mode full --url "$url" --dest "$work/encryption.age"

rm -f "$stage" "$ident" "$wrong" "$valid" "$altered" "$truncated"
psql_s_drop() { psql -h 127.0.0.1 -U fomo_staging -d postgres -c "$1"; }
psql_s_drop "drop database if exists fomo_rehearsal_age_restore"
psql_s_drop "drop database if exists fomo_rehearsal_age"
printf 'run_id=%s\ntooling_revision=%s\nciphertext_sha256=%s\nage_version=%s\n' \
  "$run_id" "$EXPORT_TOOLING_REVISION" "$checksum" "$(age --version)"
echo "age throwaway rehearsal passed"
