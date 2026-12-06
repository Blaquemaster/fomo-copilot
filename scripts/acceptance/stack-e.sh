#!/bin/sh
# Reserved cash, trusted sizing, uncertain exposure, and restart persistence.
# A missing database, or STACK_INJECT=duplicate-signature, exits non-zero.
set -eu
if [ -z "${DATABASE_URL:-}" ]; then
  echo "stack-e: no database evidence" >&2
  exit 1
fi
export STACK_CASE=stack-e
node packages/core/dist/execution/stackRun.js
