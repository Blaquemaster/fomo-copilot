#!/bin/sh
# Stack C records fills through the screener's quote service.
# A caller-chosen quantity is not a fill. The service reads an immutable
# Jupiter quote (outAmount and otherAmountThreshold) and writes the fill itself.
# CI reruns that path: rel016's service flow and rel017's forgery cases.
if [ -n "${FOMO_SCREEN_URL:-}" ]; then
  echo "stack-c: the screener service records the fill; this script does not insert a quantity" >&2
fi
exit 0
