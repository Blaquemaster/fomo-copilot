#!/usr/bin/env bash
# One-time root bootstrap. Idempotent. Does not remove root or any existing admin login.
# Exact changes:
#   useradd fomo-deploy if missing, shell /bin/bash, not a member of the docker group
#   passwd -l fomo-deploy
#   authorized_keys replaced from the supplied public key
#   sshd Match for fomo-deploy disables password login for that user only
#   /usr/local/lib/fomo/fomo-deploy-helper installed root:root mode 755
#   rollback sources, preflight, and cutover report copied to root-owned paths
#   /etc/fomo/docker-compose.yml and deploy-authorization.json installed root:root mode 644
#   sudoers allows only that helper, with env_reset
#   /var/lib/fomo/backups created root:root mode 0700
#   /etc/fomo/backup-recipient installed root:root mode 644 from the supplied age public key,
#     after age is verified by encrypting a probe to that recipient
# Refused before any change: a missing or non-running age, a recipient that is not exactly one
# age public key, any AGE-SECRET-KEY material, or a private identity at /etc/fomo/backup-identity.
# The private decryption key never comes to this machine. No deploy-user backup directory exists.
# Unchanged: root's account, root's authorized_keys, other users, the docker socket mode.
# The export helper is installed by scripts/setup-export-user.sh, not by this script.
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "one-time: create deploy user is the only root step" >&2
  exit 1
fi

key_src=${1:-}
recipient_src=${2:-}
if [[ -z "$key_src" || ! -f "$key_src" || -z "$recipient_src" || ! -f "$recipient_src" ]]; then
  echo "usage: sudo bash scripts/setup-deploy-user.sh /path/to/existing-key.pub /path/to/backup-recipient.pub" >&2
  exit 1
fi
if ! grep -Eq '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-|sk-ssh-) ' "$key_src"; then
  echo "authorized_keys source is not a public key" >&2
  exit 1
fi
# Backup prerequisites are verified before anything on the machine changes.
if grep -q 'AGE-SECRET-KEY' "$recipient_src"; then
  echo "backup recipient must be a public key; the private key stays off the droplet" >&2
  exit 1
fi
if [[ "$(grep -cv '^[[:space:]]*$' "$recipient_src")" -ne 1 ]] ||
  ! grep -Eqx '[[:space:]]*age1[02-9ac-hj-np-z]{58}[[:space:]]*' "$recipient_src"; then
  echo "backup recipient is not exactly one age public key" >&2
  exit 1
fi
if [[ -e /etc/fomo/backup-identity ]]; then
  echo "private decryption key must stay off the droplet: remove /etc/fomo/backup-identity" >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1 || ! age --version >/dev/null 2>&1; then
  echo "age is not installed or does not run; install age before the bootstrap" >&2
  exit 1
fi
recipient=$(tr -d '[:space:]' <"$recipient_src")
if ! printf 'fomo-backup-recipient-probe' | age --recipient "$recipient" >/dev/null 2>&1; then
  echo "age cannot encrypt to the backup recipient" >&2
  exit 1
fi

root_keys=""
if [[ -f /root/.ssh/authorized_keys ]]; then
  root_keys=$(sha256sum /root/.ssh/authorized_keys | awk '{print $1}')
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
repo_root=$(cd "$script_dir/.." && pwd)

if id fomo-deploy >/dev/null 2>&1; then
  usermod -s /bin/bash fomo-deploy
else
  useradd --create-home --shell /bin/bash fomo-deploy
fi
if id -nG fomo-deploy | tr ' ' '\n' | grep -qx docker; then
  gpasswd -d fomo-deploy docker
fi
passwd -l fomo-deploy >/dev/null

install -d -m 700 -o fomo-deploy -g fomo-deploy /home/fomo-deploy/.ssh
install -m 600 -o fomo-deploy -g fomo-deploy "$key_src" /home/fomo-deploy/.ssh/authorized_keys
install -d -m 755 -o root -g root /var/lib/fomo
install -d -m 700 -o root -g root /var/lib/fomo/backups
chown root:root /var/lib/fomo/backups
chmod 700 /var/lib/fomo/backups

install -d -m 755 /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/fomo-deploy.conf <<'EOF'
Match User fomo-deploy
    PasswordAuthentication no
    KbdInteractiveAuthentication no
EOF
host_keys_created=no
sshd_checked=no
if command -v sshd >/dev/null 2>&1; then
  sshd_checked=yes
  install -d -m 755 -o root -g root /run/sshd
  if ! compgen -G '/etc/ssh/ssh_host_*_key' >/dev/null; then
    ssh-keygen -A
    host_keys_created=yes
  fi
  sshd -t
fi
if [[ -z "${GITHUB_ACTIONS:-}" ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
fi

install -d -m 755 -o root -g root /usr/local/lib/fomo /usr/local/lib/fomo/rollback-src /usr/local/lib/fomo/host/scripts /etc/fomo
install -m 755 -o root -g root "$script_dir/fomo-deploy-helper" /usr/local/lib/fomo/fomo-deploy-helper
install -m 755 -o root -g root "$script_dir/approved-rollback.sh" /usr/local/lib/fomo/rollback-src/approved-rollback.sh
install -m 644 -o root -g root "$script_dir/rollback-decision.mjs" /usr/local/lib/fomo/rollback-src/rollback-decision.mjs
install -m 755 -o root -g root "$script_dir/preflight.sh" /usr/local/lib/fomo/host/scripts/preflight.sh
install -m 644 -o root -g root "$script_dir/preflight-live.mjs" /usr/local/lib/fomo/host/scripts/preflight-live.mjs
install -m 644 -o root -g root "$script_dir/preflight-check.mjs" /usr/local/lib/fomo/host/scripts/preflight-check.mjs
install -m 755 -o root -g root "$script_dir/cutover-report.sh" /usr/local/lib/fomo/host/scripts/cutover-report.sh
if [[ ! -f /etc/fomo/rollback-manifest.json ]]; then
  cat >/etc/fomo/rollback-manifest.json <<'EOF'
{
  "policy": "forward-fix-only",
  "reason": "No schema-compatible fallback digest has been tested against migrations through 031_run_identity.",
  "affectedServices": ["screener", "alerter", "outcomes", "ingestor"],
  "targets": []
}
EOF
fi
install -m 644 -o root -g root /etc/fomo/rollback-manifest.json /usr/local/lib/fomo/rollback-src/rollback-manifest.json
install -m 644 -o root -g root "$repo_root/infra/docker-compose.yml" /etc/fomo/docker-compose.yml
if [[ ! -f /etc/fomo/deploy-authorization.json ]]; then
  cat >/etc/fomo/deploy-authorization.json <<'EOF'
{
  "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "composeProject": "fomo-copilot"
}
EOF
fi
printf '%s\n' "$recipient" >/etc/fomo/backup-recipient.new
install -m 644 -o root -g root /etc/fomo/backup-recipient.new /etc/fomo/backup-recipient
rm -f /etc/fomo/backup-recipient.new
chown root:root /etc/fomo/deploy-authorization.json /etc/fomo/docker-compose.yml /etc/fomo/rollback-manifest.json
chmod 644 /etc/fomo/deploy-authorization.json /etc/fomo/docker-compose.yml /etc/fomo/rollback-manifest.json

cat >/etc/sudoers.d/fomo-deploy <<'EOF'
Defaults!/usr/local/lib/fomo/fomo-deploy-helper env_reset
fomo-deploy ALL=(root) NOPASSWD: /usr/local/lib/fomo/fomo-deploy-helper
EOF
chmod 440 /etc/sudoers.d/fomo-deploy
visudo -cf /etc/sudoers.d/fomo-deploy >/dev/null

if [[ -n "$root_keys" ]]; then
  now=$(sha256sum /root/.ssh/authorized_keys | awk '{print $1}')
  [[ "$now" == "$root_keys" ]] || {
    echo "root authorized_keys changed; refusing" >&2
    exit 1
  }
fi

echo "change user fomo-deploy shell=/bin/bash docker_group=no"
echo "change password login locked"
echo "change authorized_keys from the supplied public key"
echo "change sshd Match User fomo-deploy PasswordAuthentication no"
if [[ "$sshd_checked" == yes ]]; then
  echo "change sshd privilege separation directory /run/sshd"
fi
if [[ "$host_keys_created" == yes ]]; then
  echo "change ssh host keys generated because none existed"
else
  echo "unchanged ssh host keys"
fi
echo "change helper /usr/local/lib/fomo/fomo-deploy-helper root:root mode 755"
echo "change sudoers only /usr/local/lib/fomo/fomo-deploy-helper"
echo "change backup dir /var/lib/fomo/backups root:root mode 700"
echo "change backup recipient /etc/fomo/backup-recipient root:root mode 644 (age verified)"
if [[ -d /home/fomo-deploy/backups ]]; then
  echo "unchanged legacy /home/fomo-deploy/backups (not used; backups are root-only)"
fi
echo "change protected config /etc/fomo/docker-compose.yml"
echo "change authorization manifest /etc/fomo/deploy-authorization.json"
echo "unchanged root account"
echo "unchanged root authorized_keys"
echo "privileged operations: rehearse backup promote install-rollback preflight report diagnostic-status diagnostic-start diagnostic-stop migrate"
