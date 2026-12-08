# Independent execution observations

The completion path previously requested entry sizing, simulated fills and exits at
the end of a three-minute screener pass. A signature produced after that pass could
wait three minutes for its fill quote, missing the frozen 60-second entry grace.

The outcome process now owns those observations. Its execution pass runs immediately
and waits five seconds between completed passes. Horizon observations run in an
independent loop with a 20-second interval, so a slow horizon batch cannot block an
execution pass. Each request has a ten-second timeout, aborts on shutdown and refuses
redirects. A failed pass remains retryable. This is a scheduling interval, not a
guarantee of provider latency or throughput; late responses remain late.

Signed entries are considered before exits and new sizing quotes. Expired entries
are not repeatedly quoted; the database still checks the signed fill's deadline.
An unavailable quote does not create a fill or a zero-return observation. Entry and
exit horizon prices use response-arrival time, with a second deadline check after
the response. A late response cannot inherit its earlier request timestamp.

## Process and permissions

The process requires `OUTCOMES_ENABLED=true` and its own `OUTCOMES_DATABASE_URL`.
The login must be the restricted `fomo_screen` role. It does not migrate the schema
and refuses the shared `DATABASE_URL`, privileged database identities, unrelated
service credentials, Telegram credentials and live execution configuration.
Compose passes only the dedicated connection, quote configuration and dry-run mode.
The service remains in its disabled-by-default `outcomes` profile.

A dedicated PostgreSQL session holds an advisory lock for this database. A second
worker refuses to run. A lost connection stops the worker and aborts requests;
destroying the session on shutdown releases the lock. Pending horizon observations
retain their existing claim tokens and expiry rules.

The product-role file adds named reads and observation-write columns needed by the
worker. It adds no signing or direct authoritative cash/holdings permissions and
does not change the migration registry. Applying these grants to production remains
held. The production role file is exercised against disposable databases in CI.

## Evidence and limits

`scripts/accept-outcome-worker.mjs` launches the real authorizer, test signer,
executor and outcome process with the shipped roles and a loopback quote/RPC
provider. The screener is absent. It checks a timely quote-backed simulated fill,
rejection of a competing worker, restart, exactly one fill, and zero submissions or
confirmations. The local PostgreSQL 16 run passed. CI runs the same harness against
the retained candidate image; that new image still needs its own completed CI run.

Unit tests cover independent scheduling while a horizon batch is blocked, recovery
from a failed pass, abort propagation, response-time deadline enforcement, and a
database write failure that must not become a second observation attempt.

This does not establish live provider capacity, market coverage, a profitable edge,
or production readiness. Provider budgets and observed lateness must be checked
before any approved collection window. No external quote requests, paid services,
production access, keys, trading, deployment or publishing are authorized here.

## Preserved prior artifact

The receipt/accounting work in draft PR #85 passed both CI jobs on commit
`56423bd380058c1dcd8cf9967a20b22958155615`, push run `47964052422`.
Its retained artifact `16125211641` has archive SHA-256
`92d7f0b7044894bee70c913b15fb01122c4a322e96bd9e198f64f1ae023fff39` and
OCI index digest
`sha256:4eacbf6e147bfa090b8603dbd4ca2c2a70f4a2d318e717f8fc523515ba4c3d66`.
The archive and all OCI blobs were checked locally, and its 1,032 packaged dist
files matched the source build byte-for-byte. That artifact contains the receipt
work, not this subsequent scheduling fix. It remains unpublished and unmodified.
