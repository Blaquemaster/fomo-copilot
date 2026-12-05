#!/usr/bin/env bash
# Rehearses backup prerequisites without a privileged install. The helper is sourced, not run as root.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
helper="$root/scripts/fomo-deploy-helper"
fail() {
  echo "backup prerequisite rehearsal: $1" >&2
  exit 1
}

order_ok() {
  local command=$1
  awk -v command="$command" '
    $0 ~ "^  " command ")$" { armed = 1 }
    armed && /^  [a-z]/ && $0 !~ "^  " command ")$" { exit }
    armed && /require_replacement_prerequisites/ { pre = NR }
    armed && /docker pull/ { pull = NR }
    END { exit !(pre > 0 && pull > pre) }
  ' "$helper"
}

order_ok promote || fail "promote can replace a service before backup prerequisites"
order_ok migrate || fail "migrate can replace a service before backup prerequisites"
order_ok diagnostic-start || fail "diagnostic-start can replace a service before backup prerequisites"
grep -q 'FOMO_BACKUP_OWNER:-root' "$helper" || fail "the backup directory owner default is not root"
grep -q 'private decryption key must stay off the droplet' "$helper" || fail "a private key is not rejected"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/etc" "$work/backups"
chmod 700 "$work/backups"
cat >"$work/bin/age" <<'EOF'
#!/bin/bash
if [[ "${1:-}" == "--version" ]]; then
  echo "age (rehearsal)"
  exit 0
fi
exit 0
EOF
chmod 755 "$work/bin/age"

run_check() {
  PATH="$work/bin:$PATH" FOMO_ETC="$work/etc" FOMO_BACKUP_DIR="$work/backups" FOMO_BACKUP_OWNER="$(id -un)" \
    FOMO_DEPLOY_HELPER_SOURCE_ONLY=1 \
    bash -c 'source "$0"; backup_identity_ok && backup_dir_ok' "$helper"
}

printf '%s\n' 'AGE-SECRET-KEY-1test' >"$work/etc/backup-recipient"
chmod 644 "$work/etc/backup-recipient"
if run_check >/tmp/fomo-prereq-secret.txt 2>&1; then
  fail "a secret key was accepted as the recipient"
fi
grep -q 'public key' /tmp/fomo-prereq-secret.txt

printf '%s\n' 'age1testrecipient' >"$work/etc/backup-recipient"
chmod 644 "$work/etc/backup-recipient"
touch "$work/etc/backup-identity"
if run_check >/tmp/fomo-prereq-identity.txt 2>&1; then
  fail "a private decryption key was accepted on the machine"
fi
grep -q 'off the droplet' /tmp/fomo-prereq-identity.txt
rm -f "$work/etc/backup-identity"
chmod 666 "$work/etc/backup-recipient"
if run_check >/tmp/fomo-prereq-writable.txt 2>&1; then
  fail "a recipient writable by others was accepted"
fi
grep -q 'root-owned and protected' /tmp/fomo-prereq-writable.txt
chmod 644 "$work/etc/backup-recipient"
run_check >/tmp/fomo-prereq-ok.txt 2>&1 || {
  cat /tmp/fomo-prereq-ok.txt >&2
  fail "an approved public recipient was rejected"
}

rmdir "$work/backups"
if PATH="$work/bin:$PATH" FOMO_ETC="$work/etc" FOMO_BACKUP_DIR="$work/backups" FOMO_BACKUP_OWNER="$(id -un)" \
  FOMO_DEPLOY_HELPER_SOURCE_ONLY=1 \
  bash -c 'source "$0"; backup_identity_ok && echo reached && backup_dir_ok' "$helper" \
  >/tmp/fomo-prereq-missing.txt 2>&1; then
  fail "a missing backup directory was accepted"
fi
grep -q 'backup directory is missing' /tmp/fomo-prereq-missing.txt
grep -q 'reached' /tmp/fomo-prereq-missing.txt || fail "identity was not checked before the directory"
# The stand-in for service replacement is the line after the checks. It must not run.
grep -q 'replaced' /tmp/fomo-prereq-missing.txt && fail "replacement ran after a missing directory"

mkdir -p "$work/user-owned"
chmod 700 "$work/user-owned"
if FOMO_ETC="$work/etc" FOMO_BACKUP_DIR="$work/user-owned" PATH="$work/bin:$PATH" \
  FOMO_DEPLOY_HELPER_SOURCE_ONLY=1 \
  bash -c 'source "$0"; backup_dir_ok' "$helper" >/tmp/fomo-prereq-owner.txt 2>&1; then
  fail "a non-root backup directory passed the production owner check"
fi
grep -q 'not root-owned' /tmp/fomo-prereq-owner.txt

echo "backup_prerequisites=rehearsed"
