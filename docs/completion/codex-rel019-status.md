# Codex REL-019 completion checkpoint

Based on Grok's held handoff `77c55e37d4ec1c084346eab8981818ad307fcb0b`.
The original handoff, historical release evidence, and unverified cloud-agent diff
remain unchanged. No production system was contacted.

## Changes completed in this branch

- A separate receipt process verifies finalized transaction identity and stores native
  network-fee evidence under its own database role. Missing data stays unknown.
- Receipt corrections do not replay fills. Native lamports and USDC-equivalent cash
  valuations are stored separately. Unexplained payer movements cannot release cash.
- The $20 allocation test reaches a $19.981 debit and $0.019 released reserve through
  the quote/fill/reconciliation path, with modeled fees distinct from actual receipts.
- Two concurrent runs bind different valid quotes before competing for the same
  account/domain/mint exposure. Only one authorization and reservation survives.
- The authorizer rejects a reservation different from the frozen $20 quote allocation.
- The product-role installer requires independent service and worker credentials.
  A worker cannot authenticate as a sibling or trusted service using its own password.
- Migration 037 and the candidate-image acceptance harness cover these changes.
- Executor, authorizer and signer no longer inherit the shared environment file.
  Startup verifies database identity and refuses unrelated credentials. Missing
  quotes are retried at a bounded rate without accumulating abort listeners.
- A dropped notification connection is released only once. A subsequent SIGTERM
  exits cleanly; the prior implementation failed this actual-process check.

See [receipt accounting](rel019-receipt-fees.md) for the states, units, permissions,
configuration and remaining activation restrictions.

## Local evidence

Node 22.23.4, npm 10.9.9, PostgreSQL 16.14, disposable local databases:

| Check                                              | Result                                           |
| -------------------------------------------------- | ------------------------------------------------ |
| Full unit and PostgreSQL integration suite         | 113 files, 483 tests passed                      |
| Typecheck and build                                | Passed                                           |
| ESLint and Prettier                                | Passed                                           |
| Deploy-trigger check                               | No direct or indirect deployment trigger         |
| Migration registry                                 | Ends at `037_receipt_fee_evidence`               |
| Receipt acceptance runner against compiled modules | Passed, including actual receipt process restart |
| Stack-c with distinct login credentials            | Passed, including denied password impersonation  |
| Stack-c/e positive, negative and repeated runs     | Eight cases passed with expected exit statuses   |
| Actual executor, authorizer and signer processes   | Passed with linked quotes; submission disabled   |

The first candidate push run `47752503673` passed `verify` but failed
`compose-gates`: its old fixture inserted an order quote without linking the sizing
reference. The executor correctly refused it. The harness now uses the shipped
`record_entry_quotes` function as `fomo_screen`, and the native process rehearsal
passes that path. CI also checks resolved Compose credential boundaries and bounded
missing-quote retries. Push run `47899158259` again passed `verify` and reached the
export rehearsal. Its export role lacked schema-dump lock permissions on the four
new receipt tables. Those named SELECT grants are now added, while the data export
allowlist remains unchanged. PostgreSQL lock/denied-write checks pass locally; the
container rehearsal checks schema presence, zero exported receipt data and strict
restore failures. The legacy stack-e receipt has no bound sizing reference: its
5,000 lamports must appear in native fee evidence, with no invented dollar cash
row. That assertion and both injected failure cases pass locally. The separate
receipt runner covers the fully valued $19.981 debit and $0.019 release. The
container run `47962679309` passed that receipt acceptance and the export rehearsal,
then failed the stale stack-e cash assertion. The corrected candidate still requires
completed CI and retained-artifact acceptance.

The local receipt runner used the SQL statements from the shipped role file; its
psql command handling is exercised by the actual psql client in `compose-gates`.
No local Docker runtime was used. These results are **not** acceptance of a retained
OCI artifact. CI must build and test the exact final head, retain its archive, and
the resulting artifact must be bound to its run, checksum, image and migration list.

## Holds and next step

This branch is for a held draft PR against the handoff branch. No merge, registry
publish, deployment, production access or changes, service restart, live key,
funding, trading, or paid-service authorization is included. The deploy job remains
disabled. The next step is CI and acceptance of the resulting artifact, followed by
an honest completion inventory; a green local test run is not a profitability result.
