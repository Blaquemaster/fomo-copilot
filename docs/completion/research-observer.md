# Run-specific shadow quote observations

This change is collection-only and remains held. It does not enable paper trading, live
execution, alerts, a scored window or a claim of edge. Migration 041 adds dedicated observation,
attempt and response tables; it does not rewrite the legacy paper or execution ledgers.

## Process and permissions

`apps/screener/dist/researchObserver.js` runs only when `RESEARCH_OUTCOMES_ENABLED` is exactly
`true`. Compose places it in the optional `research` profile with `restart: no`, no shared env
file and no published port. It requires `RESEARCH_DATABASE_URL` as the separately granted
`fomo_research_observer` role. Owner credentials, signer/authorizer/Telegram credentials and
live/paper flags are refused. The process never migrates, signs, executes or writes holdings.
The role SQL is a held owner operation, not an automatic startup action.

One database session owns an advisory lock. A second worker exits; a stopped worker releases
the lock. All evidence and budget writes use the owning connection, with no reconnection
fallback. Idle runs make no provider requests. Only owner-registered `shadow` runs are collected;
`scored` runs are excluded.

## Provider and observations

The adapter uses [Jupiter Swap V2 order](https://developers.jup.ag/docs/api-reference/swap/order)
without a taker or payer. The [quote-only API](https://developers.jup.ag/docs/swap) returns no
transaction in this mode. Each response must echo the requested mints, exact integer input and
slippage, have `transaction: null`, and provide the expected fee and amount fields. The API
contract is exercised against a loopback mock; live route availability has not been validated.
The legacy product quote adapter is still a separate V1 path and must be reconciled before a
paper window. This adapter is not evidence of wallet-specific transaction executability.

Every arm receives the same observation sequence:

1. At decision + 180 seconds, request a one-SOL USDC reference, a mint buy, and a reverse quote
   for the actual `outAmount`. Entry collection ends at decision + 240 seconds. Sizing uses the
   existing $20 allocation and a $0.02 external-fee reserve, integer lamports and the recorded
   reference. The reserve is an assumption, not a measured fee. Reference slippage is 50 bps;
   buy/sell slippage is 100 bps. The path must finish within 15 seconds and the buy must start
   within 5 seconds of the reference response.
2. Persist the completed entry-path observation at the database clock. Schedule diagnostics at
   15, 30 and 45 minutes and a 60-minute observation from that timestamp. This timestamp denotes
   a quote-path observation, not an on-chain fill.
3. At each horizon, quote a sale of the stored quantity and value the SOL proceeds with a
   SOL-to-USDC quote. Preserve raw native amounts separately from the USDC-equivalent value.
   Each horizon has a 3-minute collection grace period. A later observation is labeled `late`
   and never substituted for the scheduled one.

The shared durable allowance is at most 24 requests per rolling minute and 2,000 per UTC day.
This process also spaces reservations at least 2.5 seconds apart. Every transmission, including
retries, consumes an allowance and has a durable attempt record before sending. An allowance
or database failure sends nothing. Provider requests have a 10-second timeout, reject redirects
and read at most 512 KB. Raw HTTP status/body and parsed quotes are retained separately; echoed
API credentials are redacted. Failed requests are not refunded.

Attempt and response rows are immutable. The database supplies their timestamps. Observation
clocks are tied to the frozen enrollment or prior entry observation; final rows cannot be
rewritten, and a quoted row outside its deadline is rejected. Incomplete entry paths become
`unfilled`; incomplete exit paths become `unresolved`. Individual HTTP/routing failures never
create a dead-coin close. Zero quoted recovery remains distinct from missing data.

## Costs and limits

Jupiter-embedded costs remain inside returned amounts and are not subtracted a second time.
Network fees, priority fees, rent and any other unobserved external costs stay `unknown`.
`allInCapPass` is unknown: this quote-only path cannot certify the 10% all-in cap. The database
requires `primary_eligible = false` and `primary_net_return IS NULL` for every row. Neither
gross USDC output nor the assumed fee reserve is a net-return estimate. FOMO fees do not apply
to this direct-Jupiter research path.

Actual collector-to-enrollment wiring, wallet coverage evidence, executable all-in costs and
caps, matched outcome evaluation and calibrated inference remain completion work. No source
coverage, fee availability, live capacity or profitable edge is claimed by fixture tests.

## Acceptance

`scripts/accept-research-observer.mjs` starts the real retained-image entrypoint on an internal
Docker network with a counting loopback provider and the shipped restricted role. It checks
all three arms, charged retries, request spacing, restart, concurrent-worker refusal, immutable
evidence, unknown fees, database-clock deadline enforcement, budget exhaustion and zero sends
on budget database failure. It also proves zero writes to trading and alert tables. Historical
horizon inputs are explicitly synthetic; the test does not compress the runtime clock or
claim a 60-minute wall-clock trial. Unit tests additionally reject malformed/provider-error
responses, transaction-bearing responses, amount mismatches and unapproved endpoints.
