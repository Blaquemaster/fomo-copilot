#!/usr/bin/env bash
# Export-only bootstrap. Idempotent. Does not install a deploy helper or a deploy sudoers file.
# Installs only:
#   fomo-deploy (locked password, no docker group, supplied SSH public key)
#   /usr/local/sbin/fomo-export-helper
#   pinned SQL under /usr/local/lib/fomo/export/
#   /etc/fomo/export-helper.json
#   /etc/sudoers.d/fomo-export mode 440
#   /etc/fomo/export-role.password when that credential file is absent
# Preserves the root account and root authorized_keys.
set -euo pipefail

export PATH=/usr/sbin:/usr/bin:/sbin:/bin

if [[ "$(id -u)" -ne 0 ]]; then
  echo "one-time: create export user is the only root step" >&2
  exit 1
fi

key_src=${1:-}
if [[ -z "$key_src" || ! -f "$key_src" ]]; then
  echo "usage: sudo bash scripts/setup-export-user.sh /path/to/existing-key.pub" >&2
  exit 1
fi
if ! grep -Eq '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-|sk-ssh-) ' "$key_src"; then
  echo "authorized_keys source is not a public key" >&2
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

install -d -m 755 /etc/ssh/sshd_config.d
if ! command -v sshd >/dev/null 2>&1; then
  echo "sshd is required to verify the export user" >&2
  exit 1
fi
install -d -m 755 -o root -g root /run/sshd
if ! compgen -G '/etc/ssh/ssh_host_*_key' >/dev/null; then
  ssh-keygen -A
fi
sshd_match=/etc/ssh/sshd_config.d/fomo-deploy.conf
if [[ -L "$sshd_match" ]]; then
  echo "sshd match file is a symlink; refusing" >&2
  exit 1
fi
previous_match=""
if [[ -f "$sshd_match" ]]; then
  previous_match=$(cat "$sshd_match")
fi
restore_sshd_match() {
  if [[ -n "$previous_match" ]]; then
    printf '%s\n' "$previous_match" >"$sshd_match"
  else
    rm -f "$sshd_match"
  fi
}
sshd -t
root_before=$(sshd -T -C user=root)
root_password_before=$(printf '%s\n' "$root_before" | awk 'tolower($1)=="passwordauthentication" { print $2; exit }')
root_permit_before=$(printf '%s\n' "$root_before" | awk 'tolower($1)=="permitrootlogin" { print $2; exit }')
printf '%s\n' "Match User fomo-deploy" "    PasswordAuthentication no" "    KbdInteractiveAuthentication no" >"$sshd_match"
if ! sshd -t; then
  restore_sshd_match
  echo "sshd config rejected; previous config restored" >&2
  exit 1
fi
deploy_dump=$(sshd -T -C user=fomo-deploy)
root_after=$(sshd -T -C user=root)
deploy_password=$(printf '%s\n' "$deploy_dump" | awk 'tolower($1)=="passwordauthentication" { print $2; exit }')
root_password_after=$(printf '%s\n' "$root_after" | awk 'tolower($1)=="passwordauthentication" { print $2; exit }')
root_permit_after=$(printf '%s\n' "$root_after" | awk 'tolower($1)=="permitrootlogin" { print $2; exit }')
[[ "$deploy_password" == "no" ]] || {
  restore_sshd_match
  echo "sshd password authentication for fomo-deploy is not disabled" >&2
  exit 1
}
[[ "$root_password_before" == "$root_password_after" && "$root_permit_before" == "$root_permit_after" ]] || {
  restore_sshd_match
  echo "sshd settings for root changed; refusing" >&2
  exit 1
}
if [[ "${FOMO_EXPORT_RELOAD_MODE:-}" == "fail" ]]; then
  restore_sshd_match
  echo "sshd reload failed; previous config restored" >&2
  exit 1
fi
sshd_reload=not_running
if systemctl is-active --quiet ssh 2>/dev/null; then
  if ! systemctl reload ssh; then
    restore_sshd_match
    echo "sshd reload failed; previous config restored" >&2
    exit 1
  fi
  sshd_reload=ok
elif systemctl is-active --quiet sshd 2>/dev/null; then
  if ! systemctl reload sshd; then
    restore_sshd_match
    echo "sshd reload failed; previous config restored" >&2
    exit 1
  fi
  sshd_reload=ok
fi

install -d -m 755 -o root -g root /usr/local/sbin /usr/local/lib/fomo /usr/local/lib/fomo/export /etc/fomo
install -m 750 -o root -g root "$script_dir/fomo-export-helper" /usr/local/sbin/fomo-export-helper
install -m 644 -o root -g root "$repo_root/infra/sql/fomo-export-role.sql" /usr/local/lib/fomo/export/fomo-export-role.sql
install -m 644 -o root -g root "$repo_root/infra/sql/fomo-export-role-remove.sql" /usr/local/lib/fomo/export/fomo-export-role-remove.sql
install -m 644 -o root -g root "$repo_root/scripts/export-raw-events.sql" /usr/local/lib/fomo/export/export-raw-events.sql
cat >/etc/fomo/export-helper.json <<'EOF'
{
  "composeProject": "fomo-copilot",
  "postgresService": "postgres",
  "database": "fomo",
  "role": "fomo_export"
}
EOF
chown root:root /etc/fomo/export-helper.json
chmod 644 /etc/fomo/export-helper.json
if [[ ! -f /etc/fomo/export-role.password ]]; then
  umask 077
  openssl rand -base64 24 | tr -d '\n' >/etc/fomo/export-role.password
  umask 022
fi
chown root:root /etc/fomo/export-role.password
chmod 600 /etc/fomo/export-role.password
cat >/etc/sudoers.d/fomo-export <<'EOF'
Defaults:fomo-deploy env_reset
Defaults:fomo-deploy secure_path="/usr/sbin:/usr/bin:/sbin:/bin"
fomo-deploy ALL=(root) NOPASSWD: /usr/local/sbin/fomo-export-helper health, /usr/local/sbin/fomo-export-helper create-role, /usr/local/sbin/fomo-export-helper export-bundle, /usr/local/sbin/fomo-export-helper remove-role
EOF
chmod 440 /etc/sudoers.d/fomo-export
visudo -cf /etc/sudoers.d/fomo-export >/dev/null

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
echo "sshd_config_ok=yes"
echo "sshd_reload=${sshd_reload}"
echo "sshd_fomo_deploy_passwordauthentication=${deploy_password}"
echo "sshd_root_passwordauthentication=${root_password_after}"
echo "sshd_root_permitrootlogin=${root_permit_after}"
echo "change export helper /usr/local/sbin/fomo-export-helper root:root mode 750"
echo "change pinned sql /usr/local/lib/fomo/export"
echo "change config /etc/fomo/export-helper.json"
echo "change sudoers /etc/sudoers.d/fomo-export env_reset export-bundle"
echo "unchanged root account"
echo "unchanged root authorized_keys"
echo "unchanged deploy sudoers"
