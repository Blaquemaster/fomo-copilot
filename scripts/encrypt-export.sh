#!/usr/bin/env bash
# Encrypt an export archive and remove the plaintext. The passphrase stays in the environment.
set -euo pipefail

plain=${1:-}
dest=${2:-}
if [[ -z "${FOMO_EXPORT_PASSPHRASE:-}" ]]; then
  echo "sequence stopped: export passphrase was not provided" >&2
  exit 1
fi
if [[ -z "$plain" || -z "$dest" || "$dest" != *.enc || "$dest" != /* ]]; then
  echo "sequence stopped: encrypted archive path is invalid" >&2
  exit 1
fi
openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:FOMO_EXPORT_PASSPHRASE -in "$plain" -out "$dest"
rm -f "$plain"
echo "encrypted export archive written"
