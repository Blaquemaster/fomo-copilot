#!/bin/sh
# Stack E's queue and reservation checks run through the screener quote service.
# This script does not write a caller-chosen fill. CI reruns the service path
# in rel016 (entry, quote, exit) and rel017 (checkpoint forgeries and the quote fill).
if [ -n "${FOMO_SCREEN_URL:-}" ]; then
  echo "stack-e: fills come from the screener quote service, not from this script" >&2
fi
exit 0
