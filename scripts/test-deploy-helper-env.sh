#!/usr/bin/env bash
# Disposable root harness for the real deploy helper. Docker and age are stubs inside the
# container. Every env file the helper hands to docker compose is saved and, on the host,
# interpolated against the real infra/docker-compose.yml with docker compose config, so an
# allowlist that misses a variable the compose file requires fails here instead of on the host.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

if [[ "${FOMO_DEPLOY_HARNESS:-}" != "inner" ]]; then
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  docker run --rm --privileged \
    -e FOMO_DEPLOY_HARNESS=inner \
    -v "$root:/src:ro" \
    -v "$out:/out" \
    -w /src \
    "$image" \
    bash /src/scripts/test-deploy-helper-env.sh
  shopt -s nullglob
  compose_envs=("$out"/compose-*.env)
  [[ ${#compose_envs[@]} -ge 4 ]] || {
    echo "deploy helper harness: expected compose env files, found ${#compose_envs[@]}" >&2
    exit 1
  }
  for env_file in "${compose_envs[@]}"; do
    if ! docker compose --project-name fomo-copilot --env-file "$env_file" \
      -f "$root/infra/docker-compose.yml" config -q; then
      echo "deploy helper harness: $(basename "$env_file") does not interpolate the compose file" >&2
      exit 1
    fi
  done
  echo "deploy_helper_compose_interpolation=${#compose_envs[@]}_ok"
  exit 0
fi

fail() {
  echo "deploy helper harness: $1" >&2
  exit 1
}

mkdir -p /usr/local/bin /usr/local/lib/fomo /etc/fomo /var/lib/fomo /run /tmp/fomo-helper-capture
install -m 755 /src/scripts/fomo-deploy-helper /usr/local/lib/fomo/fomo-deploy-helper
# preflight.sh and cutover-report.sh refuse to run inside a container. Both hand the helper's
# --env-file to docker compose (preflight-live.mjs composeArgs, cutover-report.sh), so these
# stand-ins do exactly that part and nothing else.
mkdir -p /usr/local/lib/fomo/host/scripts
for host_script in preflight.sh cutover-report.sh; do
  cat >"/usr/local/lib/fomo/host/scripts/$host_script" <<'EOF'
#!/bin/bash
env_file=""
project=""
file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) env_file=$2; shift 2 ;;
    --project) project=$2; shift 2 ;;
    --file) file=$2; shift 2 ;;
    *) shift ;;
  esac
done
exec docker compose --project-name "$project" --env-file "$env_file" -f "$file" ps
EOF
done
cat >/usr/local/bin/docker <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >>/tmp/fomo-helper-capture/docker-args
if [[ "$1" == "context" ]]; then
  echo default
  exit 0
fi
if [[ "$1" == "volume" || "$1" == "pull" || "$1" == "rm" ]]; then
  exit 0
fi
if [[ "$1" == "ps" ]]; then
  echo cid
  exit 0
fi
env_file=""
args=("$@")
i=0
while [[ $i -lt ${#args[@]} ]]; do
  if [[ "${args[$i]}" == "--env-file" ]]; then
    env_file=${args[$((i + 1))]}
  fi
  i=$((i + 1))
done
if [[ -n "$env_file" ]]; then
  cp "$env_file" /tmp/fomo-helper-capture/last.env
  cat "$env_file" >>/tmp/fomo-helper-capture/all.env
  if [[ "$1" == "compose" && -d /out && -f /tmp/fomo-helper-capture/save-compose ]]; then
    n=$(find /out -name 'compose-*.env' | wc -l)
    dest="/out/compose-$(cat /tmp/fomo-helper-capture/save-compose)-$n.env"
    cp "$env_file" "$dest"
    chmod 644 "$dest"
  fi
fi
if [[ "$*" == *pg_dump* && -f /tmp/fomo-helper-capture/fail-dump ]]; then
  printf 'partial'
  exit 4
fi
if [[ "$*" == *pg_dumpall* ]]; then
  [[ "$*" != *--no-role-passwords* ]] || exit 3
  printf 'roles\n'
  exit 0
fi
if [[ "$*" == *pg_dump* ]]; then
  printf 'dump\n'
  exit 0
fi
exit 0
EOF
cat >/usr/local/bin/age <<'EOF'
#!/bin/bash
if [[ "${1:-}" == "--version" ]]; then
  echo "age (rehearsal)"
  exit 0
fi
out=""
args=("$@")
i=0
while [[ $i -lt ${#args[@]} ]]; do
  if [[ "${args[$i]}" == "--output" ]]; then
    out=${args[$((i + 1))]}
  fi
  i=$((i + 1))
done
[[ -n "$out" ]] || exit 2
cat >"$out"
printf '%s\n' "$*" >>/tmp/fomo-helper-capture/age-args
EOF
chmod 755 /usr/local/bin/docker /usr/local/bin/age
export PATH=/usr/local/bin:$PATH

cat >/etc/fomo/docker-compose.yml <<'EOF'
name: fomo-copilot
volumes:
  pgdata:/var/lib/postgresql/data
EOF
cat >/etc/fomo/deploy-authorization.json <<'EOF'
{"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","composeProject":"fomo-copilot"}
EOF
printf '%s\n' age1testrecipient >/etc/fomo/backup-recipient
chmod 644 /etc/fomo/docker-compose.yml /etc/fomo/deploy-authorization.json /etc/fomo/backup-recipient
chown root:root /etc/fomo/docker-compose.yml /etc/fomo/deploy-authorization.json /etc/fomo/backup-recipient /usr/local/lib/fomo/fomo-deploy-helper

write_env() {
  cat >/etc/fomo/production.env
  chmod 644 /etc/fomo/production.env
  chown root:root /etc/fomo/production.env
}

write_env <<'EOF'
POSTGRES_USER=fomo
POSTGRES_PASSWORD=password1
POSTGRES_DB=fomo
SIGNER_TOKEN=SIGNER_SECRET_MARKER
EOF
set +e
/usr/local/lib/fomo/fomo-deploy-helper migrate >/tmp/fomo-helper-capture/forbidden.txt 2>&1
forbidden=$?
set -e
[[ "$forbidden" -ne 0 ]] || fail "signer assignment was accepted"
grep -q 'SIGNER_TOKEN' /tmp/fomo-helper-capture/forbidden.txt
if [[ -f /tmp/fomo-helper-capture/all.env ]] && grep -q SIGNER_SECRET_MARKER /tmp/fomo-helper-capture/all.env; then
  fail "marker reached a container env"
fi
rm -f /tmp/fomo-helper-capture/all.env /tmp/fomo-helper-capture/last.env

write_env <<'EOF'
POSTGRES_USER=fomo
POSTGRES_USER=other
POSTGRES_DB=fomo
EOF
set +e
/usr/local/lib/fomo/fomo-deploy-helper backup >/tmp/fomo-helper-capture/dup.txt 2>&1
dup=$?
set -e
[[ "$dup" -ne 0 ]] || fail "duplicate key was accepted"
grep -q 'duplicate key' /tmp/fomo-helper-capture/dup.txt

export SIGNER_TOKEN=SIGNER_SECRET_MARKER
write_env <<'EOF'
POSTGRES_USER=fomo
POSTGRES_DB=fomo
SIGNER_TOKEN
EOF
set +e
/usr/local/lib/fomo/fomo-deploy-helper diagnostic-start >/tmp/fomo-helper-capture/bare.txt 2>&1
bare=$?
set -e
[[ "$bare" -ne 0 ]] || fail "bare signer name was accepted"
grep -q 'bare SIGNER_TOKEN' /tmp/fomo-helper-capture/bare.txt
if [[ -f /tmp/fomo-helper-capture/all.env ]] && grep -q SIGNER_SECRET_MARKER /tmp/fomo-helper-capture/all.env; then
  fail "bare name inherited the marker"
fi

write_env <<'EOF'
POSTGRES_USER=fomo
POSTGRES_PASSWORD=password1
POSTGRES_DB=fomo
DATABASE_URL=postgres://fomo:password1@postgres:5432/fomo
INGEST_ROLE_PASSWORD=ingest1
INGEST_DATABASE_URL=postgres://fomo_ingest:ingest1@postgres:5432/fomo
HELIUS_API_KEY=ci-fake-helius
NODE_ENV=test
UNRELATED_SECRET=SIGNER_SECRET_MARKER
EOF
rm -f /tmp/fomo-helper-capture/all.env /tmp/fomo-helper-capture/last.env /tmp/fomo-helper-capture/docker-args
set +e
/usr/local/lib/fomo/fomo-deploy-helper promote >/tmp/fomo-helper-capture/promote-missing.txt 2>&1
promote_missing=$?
set -e
[[ "$promote_missing" -ne 0 ]] || fail "promote ran without a backup directory"
grep -q 'backup directory is missing' /tmp/fomo-helper-capture/promote-missing.txt
if [[ -f /tmp/fomo-helper-capture/docker-args ]] && grep -q '^pull ' /tmp/fomo-helper-capture/docker-args; then
  fail "promote pulled an image before backup prerequisites"
fi
install -d -m 700 -o root -g root /var/lib/fomo/backups
rm -f /tmp/fomo-helper-capture/docker-args
/usr/local/lib/fomo/fomo-deploy-helper migrate
grep -q SIGNER_SECRET_MARKER /tmp/fomo-helper-capture/last.env && fail "unlisted marker was copied"
grep -q '^POSTGRES_USER=fomo$' /tmp/fomo-helper-capture/last.env
grep -q '^DATABASE_URL=' /tmp/fomo-helper-capture/last.env
grep -q 'SIGNER_' /tmp/fomo-helper-capture/last.env && fail "signer key was copied"

rm -rf /home/fomo-deploy /var/lib/fomo/backups
/usr/local/lib/fomo/fomo-deploy-helper backup
[[ ! -e /home/fomo-deploy ]] || fail "backup wrote the deploy home"
[[ "$(stat -c '%a %U' /var/lib/fomo/backups)" == "700 root" ]] || fail "backup dir is not root 0700"
mode=$(stat -c '%a %U' /var/lib/fomo/backups/fomo-*.dump.age)
[[ "$mode" == "600 root" ]] || fail "backup file is not root 0600"
role_mode=$(stat -c '%a %U' /var/lib/fomo/backups/fomo-roles-*.sql.age)
[[ "$role_mode" == "600 root" ]] || fail "role backup is not root 0600"
grep -q 'pg_dumpall' /tmp/fomo-helper-capture/docker-args
grep -q -- '--no-role-passwords' /tmp/fomo-helper-capture/docker-args && fail "role backup dropped passwords"
grep -q -- '--recipient age1testrecipient' /tmp/fomo-helper-capture/age-args
grep -q '^INGEST_DATABASE_URL=' /tmp/fomo-helper-capture/last.env || fail "backup env cannot interpolate the compose file"
grep -q '^DATABASE_URL=' /tmp/fomo-helper-capture/last.env && fail "backup env carries the app database url"
grep -q '^HELIUS_API_KEY=' /tmp/fomo-helper-capture/last.env && fail "backup env carries the api key"

# A failed dump leaves no backup-looking file and no partial.
rm -rf /var/lib/fomo/backups
touch /tmp/fomo-helper-capture/fail-dump
set +e
/usr/local/lib/fomo/fomo-deploy-helper backup >/tmp/fomo-helper-capture/failed-backup.txt 2>&1
failed_backup=$?
set -e
rm -f /tmp/fomo-helper-capture/fail-dump
[[ "$failed_backup" -ne 0 ]] || fail "failed dump reported success"
leftover=$(find /var/lib/fomo/backups -type f | wc -l)
[[ "$leftover" -eq 0 ]] || fail "failed backup left $leftover file(s)"

# Every compose command's env is kept for the host-side compose interpolation check.
if [[ -d /out ]]; then
  for cmd in backup preflight report promote; do
    printf '%s' "$cmd" >/tmp/fomo-helper-capture/save-compose
    /usr/local/lib/fomo/fomo-deploy-helper "$cmd" >/tmp/fomo-helper-capture/"$cmd".txt 2>&1 || true
  done
  rm -f /tmp/fomo-helper-capture/save-compose
  for cmd in backup preflight report promote; do
    compgen -G "/out/compose-$cmd-*.env" >/dev/null || {
      cat /tmp/fomo-helper-capture/"$cmd".txt >&2
      fail "$cmd did not reach docker compose"
    }
  done
fi

# The filtered env files hold passwords; none outlive the helper.
compgen -G "/run/fomo-allow-*" >/dev/null && fail "filtered env file left in /run"
echo "deploy_helper_env=allowlist"
echo "backup_ciphertext=root_0700"
