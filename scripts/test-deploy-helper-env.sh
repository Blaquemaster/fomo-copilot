#!/usr/bin/env bash
# Disposable root harness for the real deploy helper. Docker and age are stubs.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

if [[ "${FOMO_DEPLOY_HARNESS:-}" != "inner" ]]; then
  exec docker run --rm --privileged \
    -e FOMO_DEPLOY_HARNESS=inner \
    -v "$root:/src:ro" \
    -w /src \
    "$image" \
    bash /src/scripts/test-deploy-helper-env.sh
fi

fail() {
  echo "deploy helper harness: $1" >&2
  exit 1
}

mkdir -p /usr/local/bin /usr/local/lib/fomo /etc/fomo /var/lib/fomo /run /tmp/fomo-helper-capture
install -m 755 /src/scripts/fomo-deploy-helper /usr/local/lib/fomo/fomo-deploy-helper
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
HELIUS_API_KEY=ci-fake-helius
NODE_ENV=test
UNRELATED_SECRET=SIGNER_SECRET_MARKER
EOF
rm -f /tmp/fomo-helper-capture/all.env /tmp/fomo-helper-capture/last.env /tmp/fomo-helper-capture/docker-args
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
echo "deploy_helper_env=allowlist"
echo "backup_ciphertext=root_0700"
