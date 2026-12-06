# ChatGPT review of Packet 38 (Dec 5, 2026 ~1:57 PM ET)
Decisions: a later run gets its own immutable T0 from a fresh, trusted qualifying decision. Paper proceeds come from executable quotes processed by a fixed simulation model; arbitrary simulator amounts are test fixtures only.

## G-1: per-run qualification, original coin history preserved
- Qualification record keyed by (run_id, chain, mint), linked to the frozen policy and admission facts.
- Trusted admission service records the first qualifying decision in that run; the executor cannot create or alter its timestamp.
- A later run must genuinely re-evaluate current eligibility; a new run ID alone doesn't refresh a stale opportunity.
- Launch time, graduation time and stage eligibility stay tied to original on-chain events.
- Within a run, retries/restarts/repeated screens can't refresh T0.
- One enrollment per mint per run via DB constraints; enrollment created through the trusted admission path.
- Authorizations must match the qualification's run, mint and policy (not just pull a timestamp from an arbitrary qualification ID).
- Unresolved exposure from an earlier run still blocks a competing entry into the same account+mint.
- Frozen experiment: T0_B = run B's own qualifying decision; entry_due_B = T0_B+180s; entry_deadline_B = T0_B+240s. A run-B qualification made 20s ago is scheduled, not signed. Test before due, inside window, after expiry.
- Executor consumes actual run-scoped opportunities; remove the assumption opportunity ID == exec:candidate:<candidate_id>. Keep the original candidate record; don't delete it to make tests pass.

## Simulated proceeds
- For paper evaluation, get a fresh sell quote for the exact quantity at the permitted observation time. Store input/output amounts, observation time, route, fee components, expiry, model version. Apply frozen execution assumptions; deduct only costs not already included.
- A quote or signature is not evidence of a completed fill. Label outcomes simulated, never chain-confirmed.
- Partial sale needs its own size-correct quote; no prorating a full-position quote.
- Missing/stale/unusable quotes leave the exit unresolved; no invented proceeds, no exposure release.
- Frozen 60-minute primary policy unchanged; partial-exit testing doesn't enable partials in that comparison.

## S-1 final protection
A signed exit authorizes a transaction; it doesn't authenticate executor-supplied proceeds. A trusted quote/simulation component creates an immutable outcome bound to position, exit leg, quantity, domain and quote. The executor requests settlement by outcome ID; it can't supply arbitrary proceeds or edit evidence. Test: valid signed exit with forged proceeds must fail.
- REL-015 offline acceptance: deterministic quote-provider fixtures through the same service path. Keep the $980/$992/$1,008/$986 accounting tests. Real quote collection later under an authorized paper run; no production access or spending now.

## Other fixes
- Partial exits: each logical exit leg has a durable identity tied to its position; retries keep it; next legitimate leg gets a new one. Reserve quantities atomically so concurrent workers can't oversell. exit:<mint> is insufficient.
- Domain mismatch: detect before authorization or reservation creation; compare configured domain, cluster and account.
- U-1 reporting: keep migration atomic. Durable report outside the rolled-back transaction with affected identifiers, reasons and a reviewed remediation step. A failure report never auto-assigns ownership or discards exposure.

## Final acceptance on retained REL-015, real services and shipped roles
Run A ends -> run B freshly qualifies -> entry within B's window -> quote-backed partial exit -> remaining exit -> correct authorizer cash, with duplicates and restarts changing nothing. REL-014 unaccepted; holds unchanged; viral separate.
