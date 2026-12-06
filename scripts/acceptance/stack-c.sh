#!/bin/sh
# Two-worker ownership, halt, fee funding, and one signature.
# A missing database, or STACK_INJECT=wrong-balance, exits non-zero.
set -eu
if [ -z "${DATABASE_URL:-}" ]; then
  echo "stack-c: no database evidence" >&2
  exit 1
fi
export STACK_CASE=stack-c
node packages/core/dist/execution/stackRun.js
