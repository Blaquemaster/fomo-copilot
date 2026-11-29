#!/usr/bin/env bash
# Disposable fixture for the export helper. Does not contact production.
set -euo pipefail

root=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$root/.." && pwd)
helper=$repo/scripts/fomo-export-helper

if [[ "$(id -u)" -ne 0 ]]; then
  exec sudo -n bash "$0" "$@"
fi
unset SUDO_USER SUDO_UID SUDO_COMMAND

fail() {
  echo "export helper test failed: $1" >&2
  exit 1
}

run_reject() {
  local expect=$1
  shift
  set +e
  if [[ "$(id -u)" -eq 0 ]]; then
    out=$(sudo -u nobody "$@" 2>&1)
  else
    out=$("$@" 2>&1)
  fi
  code=$?
  set -e
  [[ "$code" -ne 0 ]] || fail "command succeeded: $*"
  echo "$out" | grep -q "$expect" || fail "missing [$expect] in: $out"
}

run_reject "exactly one fixed command" bash "$helper" health extra
run_reject "exactly one fixed command" bash "$helper"
run_reject "not one of the privileged operations" bash "$helper" bash
run_reject "not one of the privileged operations" bash "$helper" "health;select 1"
run_reject "the helper runs as root through sudo" bash "$helper" health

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
if [[ "\$joined" == *"pg_dump"* ]]; then
  printf 'PGDMP'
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
if [[ "\$joined" == *"dbname=fomo"* && "\$joined" == *"-f -"* ]]; then
  rm -f "$fixture/role-exists"
  exit 0
fi
if [[ "\$joined" == *"-f -"* ]]; then
  exit 0
fi
if [[ "\$joined" == *"copy (select * from raw_events"* ]]; then
  printf '1\tkept\n'
  exit 0
fi
echo "unexpected docker invocation" >&2
exit 1
EOF
chmod 755 "$fixture/bin/docker"

export FOMO_EXPORT_FIXTURE_ROOT=$fixture
health=$(bash "$helper" health)
echo "$health" | grep -q 'postgres=ready'
echo "$health" | grep -q 'active_sessions=1'
echo "$health" | grep -q 'raw_events=present'
echo "$health" | grep -q 'fixture-password-value' && fail "health printed the role password"

schema=$(bash "$helper" export-schema)
[[ "$schema" == "PGDMP" ]] || fail "export-schema did not stream the dump"
find "$fixture" -type f \( -name '*.dump' -o -name '*.sql.copy' -o -name '*.age' \) | grep -q . && fail "plaintext dump was written"

bash "$helper" create-role >/tmp/fomo-export-create.txt
grep -q 'fomo_export_role=created' /tmp/fomo-export-create.txt
grep -q 'fixture-password-value' /tmp/fomo-export-create.txt && fail "create-role printed the role password"
[[ -f "$fixture/role-exists" ]] || fail "create-role did not reach the pinned sql"

raw=$(bash "$helper" export-raw)
[[ "$raw" == $'1\tkept' ]] || fail "export-raw did not stream the filtered copy"

removed=$(bash "$helper" remove-role)
echo "$removed" | grep -q 'fomo_export_roles=0'
echo "$removed" | grep -q 'application_rows_unchanged=4'
[[ ! -f "$fixture/role-exists" ]] || fail "remove-role left the role"

touch "$fixture/two-containers"
set +e
two=$(bash "$helper" health 2>&1)
two_code=$?
set -e
[[ "$two_code" -ne 0 ]] || fail "two postgres containers were accepted"
echo "$two" | grep -q "not found" || fail "missing [not found] in: $two"
rm -f "$fixture/two-containers"

if [[ -f /etc/sudoers.d/fomo-export ]] && id fomo-deploy >/dev/null 2>&1; then
  grep -Fq 'NOPASSWD: /usr/local/sbin/fomo-export-helper health, /usr/local/sbin/fomo-export-helper create-role, /usr/local/sbin/fomo-export-helper export-schema, /usr/local/sbin/fomo-export-helper export-raw, /usr/local/sbin/fomo-export-helper remove-role' /etc/sudoers.d/fomo-export
  grep -q 'NOPASSWD: ALL' /etc/sudoers.d/fomo-export && fail "export sudoers grants general sudo"
  set +e
  sudo -u fomo-deploy sudo -n /usr/local/sbin/fomo-export-helper health extra >/tmp/fomo-export-extra.txt 2>&1
  extra=$?
  sudo -u fomo-deploy sudo -n /usr/local/sbin/fomo-export-helper bash >/tmp/fomo-export-bash.txt 2>&1
  bad=$?
  sudo -u fomo-deploy test -r /etc/fomo/export-role.password
  readable=$?
  set -e
  [[ "$extra" -ne 0 ]] || fail "sudo allowed an extra argument"
  [[ "$bad" -ne 0 ]] || fail "sudo allowed an unknown command"
  [[ "$readable" -ne 0 ]] || fail "deploy user can read the export password"
fi

rm -rf "$fixture"
echo "export helper fixture passed"
