#!/bin/sh
# stack-c fill path. Simulated fills are recorded by fomo_screen through
# record_simulated_fill. The executor role cannot insert the fill or the inventory.
# Usage: FOMO_SCREEN_URL=postgres://fomo_screen:... ./scripts/acceptance/stack-c.sh <intent> <quantity>
set -eu
intent=${1:?intent}
quantity=${2:?quantity}
: "${FOMO_SCREEN_URL:?set FOMO_SCREEN_URL to the fomo_screen login}"
psql "$FOMO_SCREEN_URL" -v ON_ERROR_STOP=1 -c \
  "select record_simulated_fill('${intent}', ${quantity}, now(), 'fixture', 'fixture-v1')"
