#!/usr/bin/env bash
# Disposable bootstrap harness: runs the real scripts/setup-deploy-user.sh and then the real
# installed helper through sudo as fomo-deploy, inside a throwaway container. Docker is a stub
# that records calls; age and sudo are the real Debian packages. The age identity is generated in
# a separate throwaway container and only its public recipient enters the bootstrap container.
# Asserts that every missing or unsafe backup prerequisite stops the bootstrap before it changes
# anything, and stops promote, diagnostic-start, and migrate before any image pull or service
# replacement.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

if [[ "${FOMO_BOOTSTRAP_HARNESS:-}" != "inner" ]]; then
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  chmod 777 "$out"
  # Operator side: the private identity is created and discarded here; only the recipient leaves.
  docker run --rm -v "$out:/out" "$image" bash -c '
    set -euo pipefail
    apt-get update -qq >/dev/null && apt-get install -y -qq age >/dev/null
    age-keygen 2>/dev/null | age-keygen -y >/out/backup-recipient.pub
    chmod 644 /out/backup-recipient.pub'
  grep -q 'AGE-SECRET-KEY' "$out/backup-recipient.pub" && {
    echo "bootstrap harness: operator recipient carries a secret" >&2
    exit 1
  }
  docker run --rm \
    -e FOMO_BOOTSTRAP_HARNESS=inner \
    -v "$root:/src:ro" \
    -v "$out/backup-recipient.pub:/operator/backup-recipient.pub:ro" \
    "$image" \
    bash /src/scripts/test-deploy-bootstrap.sh
  exit 0
fi

fail() {
  echo "bootstrap harness: $1" >&2
  exit 1
}
apt-get update -qq >/dev/null
apt-get install -y -qq sudo age passwd >/dev/null
work=$(mktemp -d)
cp -r /src/scripts /src/infra "$work/"
mkdir -p "$work/keys"
printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHarnessOnlyNotARealKeyxxxxxxxxxxxxxxxxxxxx harness\n' >"$work/keys/deploy.pub"
recipient=/operator/backup-recipient.pub
grep -Eqx 'age1[02-9ac-hj-np-z]{58}' "$recipient" || fail "operator recipient is not an age public key"
bootstrap() { bash "$work/scripts/setup-deploy-user.sh" "$@"; }
untouched() {
  ! id fomo-deploy >/dev/null 2>&1 && [[ ! -e /etc/sudoers.d/fomo-deploy && ! -e /etc/fomo/backup-recipient ]]
}

# Bootstrap refusals: each stops before any change.
printf 'AGE-SECRET-KEY-1HARNESSONLY\n' >"$work/keys/secret.txt"
printf 'age1testrecipient\n' >"$work/keys/malformed.pub"
cat "$recipient" "$recipient" >"$work/keys/two.pub"
for bad in secret.txt malformed.pub two.pub; do
  if bootstrap "$work/keys/deploy.pub" "$work/keys/$bad" >"$work/b-$bad.txt" 2>&1; then
    fail "bootstrap accepted $bad"
  fi
  untouched || fail "bootstrap changed the machine before refusing $bad"
  echo "bootstrap_refused=$bad"
done
if bootstrap "$work/keys/deploy.pub" >"$work/b-noarg.txt" 2>&1; then fail "bootstrap ran without a recipient"; fi
untouched || fail "bootstrap changed the machine without a recipient"
echo "bootstrap_refused=no_recipient"
mv /usr/bin/age /usr/bin/age.hidden
if bootstrap "$work/keys/deploy.pub" "$recipient" >"$work/b-noage.txt" 2>&1; then fail "bootstrap ran without age"; fi
mv /usr/bin/age.hidden /usr/bin/age
untouched || fail "bootstrap changed the machine without age"
grep -q 'age is not installed' "$work/b-noage.txt" || fail "missing age was not named"
echo "bootstrap_refused=age_missing"
printf '#!/bin/sh\nexit 1\n' >/usr/local/bin/age && chmod 755 /usr/local/bin/age
if bootstrap "$work/keys/deploy.pub" "$recipient" >"$work/b-brokenage.txt" 2>&1; then fail "bootstrap ran with a broken age"; fi
rm -f /usr/local/bin/age
untouched || fail "bootstrap changed the machine with a broken age"
echo "bootstrap_refused=age_broken"
mkdir -p /etc/fomo && printf 'AGE-SECRET-KEY-1HARNESSONLY\n' >/etc/fomo/backup-identity
if bootstrap "$work/keys/deploy.pub" "$recipient" >"$work/b-identity.txt" 2>&1; then fail "bootstrap ran with a private identity present"; fi
rm -f /etc/fomo/backup-identity
untouched || fail "bootstrap changed the machine with a private identity present"
echo "bootstrap_refused=private_identity_present"

# Approved bootstrap, twice (idempotent).
bootstrap "$work/keys/deploy.pub" "$recipient" >"$work/b-ok1.txt" 2>&1 || { cat "$work/b-ok1.txt" >&2; fail "approved bootstrap failed"; }
bootstrap "$work/keys/deploy.pub" "$recipient" >"$work/b-ok2.txt" 2>&1 || { cat "$work/b-ok2.txt" >&2; fail "repeated bootstrap failed"; }
[[ "$(stat -c '%U:%G %a' /etc/fomo/backup-recipient)" == "root:root 644" ]] || fail "recipient is not root:root 644"
cmp -s <(tr -d '[:space:]' <"$recipient") <(tr -d '[:space:]' </etc/fomo/backup-recipient) || fail "installed recipient differs"
[[ "$(stat -c '%U:%G %a' /var/lib/fomo/backups)" == "root:root 700" ]] || fail "backup dir is not root:root 700"
[[ ! -e /home/fomo-deploy/backups ]] || fail "a deploy-user backup directory was created"
grep -qx 'Defaults!/usr/local/lib/fomo/fomo-deploy-helper env_reset' /etc/sudoers.d/fomo-deploy || fail "sudoers lacks env_reset"
if grep -rqsE 'AGE-SECRET-KEY-1[0-9A-Z]{58}' /etc /var/lib/fomo /usr/local/lib/fomo /home/fomo-deploy; then fail "a private key is on the machine"; fi
echo "bootstrap_installed=recipient_root_644,backups_root_700,no_deploy_backups,env_reset,no_private_key"

# Stub docker records every call; a pull or compose up is a service replacement step.
cat >/usr/local/bin/docker <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >>/var/log/fomo-docker-stub.log
case "$1" in
  context) echo default ;;
  ps) echo cid ;;
esac
exit 0
EOF
chmod 755 /usr/local/bin/docker
cat >/etc/fomo/production.env <<'EOF'
POSTGRES_USER=fomo
POSTGRES_PASSWORD=harness-only
POSTGRES_DB=fomo
INGEST_ROLE_PASSWORD=harness-only
INGEST_DATABASE_URL=postgres://fomo_ingest:harness-only@postgres:5432/fomo
DATABASE_URL=postgres://fomo:harness-only@postgres:5432/fomo
NODE_ENV=production
EOF
chmod 600 /etc/fomo/production.env
cat >/etc/fomo/deploy-authorization.json <<'EOF'
{"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","composeProject":"fomo-copilot"}
EOF
chmod 644 /etc/fomo/deploy-authorization.json
as_deploy() { su -s /bin/bash fomo-deploy -c "$1"; }
helper=/usr/local/lib/fomo/fomo-deploy-helper
replaced() { grep -Eq '^(pull|compose .* up|compose .* run|run )' /var/log/fomo-docker-stub.log 2>/dev/null; }

: >/var/log/fomo-docker-stub.log
as_deploy "sudo -n $helper promote" >"$work/p-ok.txt" 2>&1 || { cat "$work/p-ok.txt" >&2; fail "approved promote failed"; }
grep -q '^pull ghcr.io/blaquemaster/fomo-copilot/ingestor@sha256:a' /var/log/fomo-docker-stub.log || fail "approved promote did not pull"
echo "promote_with_prerequisites=pulled"

restore() {
  [[ -f /usr/bin/age.hidden ]] && mv /usr/bin/age.hidden /usr/bin/age
  tr -d '[:space:]' <"$recipient" >/etc/fomo/backup-recipient
  echo >>/etc/fomo/backup-recipient
  chown root:root /etc/fomo/backup-recipient && chmod 644 /etc/fomo/backup-recipient
  rm -f /etc/fomo/backup-identity
  rm -rf /var/lib/fomo/backups /var/lib/fomo/real-backups
  install -d -m 700 -o root -g root /var/lib/fomo/backups
  : >/var/log/fomo-docker-stub.log
}
case_stops() {
  local name=$1 command=$2 invocation=${3:-}
  [[ -n "$invocation" ]] || invocation="sudo -n $helper $command"
  if as_deploy "$invocation" >"$work/n-$name-$command.txt" 2>&1; then
    fail "$command ran with $name"
  fi
  if replaced; then fail "$command replaced a service with $name"; fi
  echo "stopped_before_replacement=$command:$name"
}
for command in promote diagnostic-start migrate; do
  restore; mv /usr/bin/age /usr/bin/age.hidden; case_stops age_missing "$command"
  restore; rm -f /etc/fomo/backup-recipient; case_stops recipient_missing "$command"
  restore; printf 'AGE-SECRET-KEY-1HARNESSONLY\n' >/etc/fomo/backup-recipient; case_stops recipient_secret "$command"
  restore; printf 'AGE-SECRET-KEY-1HARNESSONLY\n' >/etc/fomo/backup-identity; case_stops private_identity_present "$command"
  restore; rm -rf /var/lib/fomo/backups; case_stops backup_dir_missing "$command"
done
restore; chmod 666 /etc/fomo/backup-recipient; case_stops recipient_world_writable promote
restore; chown fomo-deploy /etc/fomo/backup-recipient; case_stops recipient_deploy_owned promote
restore; chmod 755 /var/lib/fomo/backups; case_stops backup_dir_mode_755 promote
restore; chown fomo-deploy /var/lib/fomo/backups; case_stops backup_dir_deploy_owned promote
restore; rm -rf /var/lib/fomo/backups; install -d -m 700 -o root -g root /var/lib/fomo/real-backups
ln -s /var/lib/fomo/real-backups /var/lib/fomo/backups; case_stops backup_dir_symlink promote
restore; chown fomo-deploy /var/lib/fomo/backups
case_stops env_override_by_sudo promote "sudo -n FOMO_BACKUP_OWNER=fomo-deploy $helper promote"
restore; chown fomo-deploy /var/lib/fomo/backups
case_stops source_only_by_sudo promote "FOMO_DEPLOY_HELPER_SOURCE_ONLY=1 FOMO_BACKUP_OWNER=fomo-deploy sudo -n -E $helper promote"
# Defence in depth: even if the environment reached the executed helper (a sudo misconfiguration),
# the overrides are ignored and the helper is not a silent no-op.
restore; chown fomo-deploy /var/lib/fomo/backups
if FOMO_DEPLOY_HELPER_SOURCE_ONLY=1 FOMO_BACKUP_OWNER=fomo-deploy FOMO_BACKUP_DIR=/var/lib/fomo/backups \
  "$helper" promote >"$work/n-env-root.txt" 2>&1; then
  fail "executed helper honored rehearsal overrides"
fi
replaced && fail "executed helper replaced a service with overrides set"
grep -q 'backup prerequisites failed' "$work/n-env-root.txt" || fail "executed helper did not check prerequisites with overrides set"
echo "stopped_before_replacement=promote:overrides_ignored_when_executed"
restore
as_deploy "sudo -n $helper promote" >"$work/p-ok2.txt" 2>&1 || fail "approved promote failed after restore"
echo "deploy_bootstrap=rehearsed"
