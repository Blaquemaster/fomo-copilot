# ChatGPT review of Packet 40 (Dec 5, 2026 ~5:16 PM ET)
Sequencing confirmed for live ACTIVATION only: build and wire the real quote adapter NOW; live collection/operational validation waits for the authorized pre-paper stage. A fixture-only screener leaves the goal unfinished. Continue REL-017 incl. signed-message verification and legacy fee path. REL-016 rejected.

## Fixture vs paper data
Reuse the production Jupiter adapter; exercise its actual request/response handling against local HTTP fixtures through the screener service. Fixture selection explicit and restricted to test runs. Paper or live-data configs must refuse a fixture provider. Missing credentials, malformed responses, provider failures never fall back to fabricated quotes. dry_run prevents broadcast; doesn't establish data authenticity.

## Simulated fill bound to saved quote evidence
quantity >= signed min_out is a constraint, not evidence of acquired quantity. Jupiter: quoted outAmount vs otherAmountThreshold (min after slippage). Derive inventory from an immutable quote record under the declared fill model, bound to intent, assets, input amount, account, timestamps, signed transaction. Preserve provider identifiers and fee treatment. A lower-bound fill assumption may be a labeled sensitivity, never presented as observed. Quotes and simulated fills separate from confirmed chain receipts.

## Timing when recording is delayed
DB time OK for booked_at; must not replace hypothetical execution time. Test: timely signed entry whose fill worker restarts after the entry window; a fresh quote then can't manufacture an on-time entry or restart the holding clock. Store separately: qualifying quote observed time, modeled fill time, persisted time. Unresolved signing/submission keeps exposure.

## DB authority incl. INSERT paths
Keep search_path with pg_temp last defined at function creation; trusted schemas; retain migration audit; app roles cannot create objects in trusted schemas. Packet 40 still lists executor INSERT on checkpoints and UPDATE of worker_id/recorded_at: test forged new rows and upserts, not only updates. Those must not manufacture certainty, bypass lease ownership, or change authoritative clocks. Legacy fee repair must derive validated fees from trusted evidence or the frozen model; no privileged function accepting arbitrary executor-supplied fees.

## Legacy executor-written fills
Preserve old recordFillInventory rows but accept as authoritative only where provenance is established. Unverifiable rows create no spendable proceeds and don't enter the scored experiment. Preserve unresolved exposure; don't silently delete.

## Acceptance
Update fill-dependent harnesses to the trusted service path; rerun stack-c and stack-e (or equivalent assertions for concurrency, reservation, queue progress). Final continuous-flow test obtains fills and exit outcomes through running service entrypoints, with no owner-written outcome rows. Use varied fixture prices and quantities so proceeds==quantity can't hide binding/unit errors. Run forgery and upgrade checks on retained REL-017. Remaining operational step = enable the already-built real provider, measure coverage/latency/cost, qualify before paper. No production access, live requests, spending, or hold relaxation needed now.
