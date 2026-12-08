# REL-019 completion changes: receipt fees

Working branch: `codex/rel019-completion`, based on handoff commit
`77c55e37d4ec1c084346eab8981818ad307fcb0b`. These changes have no release artifact
yet. They do not change any production, publishing, deployment, trading, or key hold.
The unverified cloud-agent diff in the handoff was not applied.

## Receipt collection

`apps/ingestor/src/receiptLoop.ts` is a separate process using the shared application
image. The `receipt` Compose service is disabled by default. It has no shared `.env`
file, signer credentials, authorizer credentials, or executor database login.

Configuration (only for a separately approved activation):

| Variable               | Meaning                                                   |
| ---------------------- | --------------------------------------------------------- |
| `RECEIPTS_ENABLED`     | Exactly `true` enables the process; default is false.     |
| `RECEIPT_DATABASE_URL` | Dedicated non-superuser `fomo_receipt` login.             |
| `RECEIPT_RPC_URL`      | Read-only Solana RPC; TLS required outside loopback.      |
| `RECEIPT_PROVIDER_ID`  | Nonsecret provider label, never a credential-bearing URL. |

The process claims at most ten durable submitted/ambiguous signatures per pass.
The role installer now requires seven distinct credentials (ingest, screen, authorizer,
report, executor worker 1, executor worker 2, receipt), each at least 12 characters.
The old single `role_password` interface is removed: distinct login names do not isolate
processes if they can authenticate with each other's password. Supply credentials
through a protected psql variables file, not command arguments. The CI harness uses
separate disposable credentials and checks that a worker cannot authenticate as a
sibling or trusted service. No production credential has been installed or changed.
Executor, authorizer and signer also omit the shared environment file. Compose
passes only each service's required credentials, and startup refuses inherited
database passwords or key material. Executor startup requires its distinct worker
login; authorizer startup requires `fomo_auth`. These checks are exercised against
PostgreSQL and through the actual compiled service processes with submission disabled.
Unsubmitted test signatures and simulated fills are excluded. Claims expire after
120 seconds, and a late collector cannot finalize them. Missing or invalid receipts
are retried after 30 seconds; finalized evidence is rechecked at most daily.
The RPC request is `getTransaction`, finalized commitment, base64 wire encoding,
and maximum supported transaction version 0. No broadcast method exists here.

The collector verifies the stored base64url signature, fee payer, authorized message
hash, Ed25519 signature, slot, and integer lamport fee. Provider failures, absent
metadata, missing transactions, and missing fees remain unknown. Observed zero is
accepted only as an explicit fee in a verified finalized receipt. A failed transaction
can have a real fee. Token balances and UI quantities are never interpreted as fills.

Only `fomo_receipt` can call the receipt writer. Executors cannot supply receipt fees,
change receipts, or invoke the internal cash reconciliation function. `fomo_screen`
can record an explicitly modeled network-fee estimate with its own stored simulated
quote. Modeled fees and confirmed receipt fees remain distinct.

## Accounting

Migration `037_receipt_fee_evidence` adds receipt polls, append-only receipt revisions,
modeled-entry fee facts, and entry cash settlements. Existing migration IDs retain
their meaning; the generated release registry must end at 037. The migration and
product-role SQL have not been applied outside disposable test databases.

Native fee records retain integer lamports. Dollar ledger entries are separately
valued in **USDC-equivalent at the authorization's bound sizing reference**, with the
reference ID attached. This is not a newly observed SOL/USD execution rate.
Legacy receipt rows that put lamports in the dollar fee category are preserved as
`native_fee` with `valuation_asset=SOL-lamports`; they are not reinterpreted as USD.

For the frozen $20 allocation, a $0.02 external-cost cap and a $200 reference produce
99,900,000 signed input lamports. A 5,000-lamport fee gives:

| Component                               | USDC-equivalent |
| --------------------------------------- | --------------: |
| Signed ExactIn principal                |          19.980 |
| Known or explicitly modeled network fee |           0.001 |
| Committed cash after reconciliation     |          19.981 |
| Unused cap released                     |           0.019 |
| Spendable from an initial 1,000         |         980.019 |

Token inventory is separate from cash. Unknown fees keep the entire allocation
reserved. The authorizer rejects an executor request to reserve less or more than
the frozen $20 allocation for this quote-sized entry; the executor cannot change
that budget independently of the signed amount. A real receipt releases unused
allocation only when the payer's native
balance change agrees with the signed principal plus fee. Missing balance evidence
retains the allocation. Other debits or credits (including rent, tips, refunds, or
pre-funded wrapped SOL) require classification, halt signing, and cannot silently
release cash; a larger observed debit increases the reservation. FOMO fee schedules
are counterfactual rows and never debit the direct
Jupiter cash ledger. A fee over the cash allocation is recorded and halts signing;
it is not clipped to the cap. Finalized receipt fees stop counting as outstanding
native fee commitments.

Receipt corrections append evidence and update the fee valuation without replaying
fills. Re-delivery of evidence superseded by a correction cannot restore the old fee.
Corrections after a closed holding are carried as cash adjustments in the reservation
audit. Duplicate processing and restart leave one cost and one valued fee entry.

The receipt process does **not** manufacture confirmed token inventory, declare an
uncertain position liquidated, or release mint exposure. A failed transaction records
its fee and zero swap principal while retaining the exposure record for reconciliation.
No live execution capability is enabled by this work.

## Acceptance scope

`receiptFees.integration.test.ts` uses PostgreSQL 16 and the grants from the shipped
role file, including real executor, authorizer, screen, and receipt logins. It checks:

- The collector against a loopback RPC and through its actual compiled process.
- Missing receipt, verified fee, duplicate, correction, superseded evidence, expired
  claim, denied executor forgery, and a failed transaction with a paid fee.
- The quote-to-fill path, separate inventory, the exact $19.981/$0.019 result,
  duplicate/restart/migration behavior, and an unknown or malformed modeled fee.
- Legacy native-fee quarantine on upgrade.
- Two concurrent runs whose authorizers have already bound **different valid order
  quotes**. Exactly one reservation and authorization is admitted; the other fails
  on exposure, not quote reuse.

Unit tests exercise missing, malformed and mismatched RPC evidence and cryptographic
signature verification. All fixtures use ephemeral unfunded keys and loopback mocks.
Local test results do not substitute for a new CI-built OCI artifact and acceptance
on that exact artifact. Historical REL-007 through REL-018 evidence is unchanged.

`scripts/accept-receipt-fees.mjs` is additionally run by `compose-gates` inside the
candidate image. It uses the shipped compiled modules and starts the actual receipt
process with its isolated login against a loopback RPC. It asserts missing metadata,
paid failure, confirmed fees, duplicate delivery across a process restart, correction,
modeled fee-cap release, and competing runs with distinct valid quotes. It creates
no funded wallet and sends no transaction. `stack-c` also attempts direct password
impersonation; an executor credential must fail for every sibling or trusted login.
