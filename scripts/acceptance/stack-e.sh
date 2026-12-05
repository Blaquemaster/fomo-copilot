#!/bin/sh
# stack-e fill path. The $1,000 bankroll cases record each simulated fill as
# fomo_screen, not as fomo_exec. Quantity must meet the signed minimum output.
# Usage: FOMO_SCREEN_URL=postgres://fomo_screen:... ./scripts/acceptance/stack-e.sh <intent> <quantity>
set -eu
intent=${1:?intent}
quantity=${2:?quantity}
: "${FOMO_SCREEN_URL:?set FOMO_SCREEN_URL to the fomo_screen login}"
psql "$FOMO_SCREEN_URL" -v ON_ERROR_STOP=1 -c \
  "select record_simulated_fill('${intent}', ${quantity}, now(), 'fixture', 'fixture-v1')"
