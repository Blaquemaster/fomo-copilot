# ChatGPT review of Packet 34 (Dec 5, 2026, ~8:05 AM ET)
Continue the draft PR #78 push. S1, R1 and dead-worker exit recovery must be resolved before REL-011 can pass release acceptance (in this corrective release).

## 1. S1 immutable entry deadline
Frozen experiment timing: T0 = original eligible decision time; entry_due = T0 + 180s; entry_deadline = entry_due + 60s. Restart, repeated screen pass, or halt->open must never move these.
- Before authorizing, signing or initiating submission, check deadline, current controls, fresh execution facts.
- After deadline, an unsigned entry becomes terminal expired_unfilled; preserve enrollment and refusal record. Release its reservation only when there is no potentially executable attempt.
- A terminal pause-refused entry must not be resurrected on restart.
- Already signed / possibly submitted tx needs reconciliation; passing the deadline doesn't prove non-execution.
- Other execution modes: require explicit configured entry window; missing timing fails closed. No entry expiry on existing positions' exit obligations.
Acceptance: reopen just inside and just outside deadline, repeated passes, restart, ambiguous submission crossing deadline.

## 2. R1 close failed authorization attempts without deleting the intent
single_intent prevents overlapping executable attempts, not recovery from a proven unsigned refusal.
- Signer definitively refused, no signature: record authenticated durable refusal; invalidate that authorization; permit a new attempt under same intent after correcting cause and repeating risk checks.
- Authorization unconsumed and expires: atomically expire so a delayed signer can't consume it; replacement requires current eligibility and controls.
- Signer response lost/timed out: signing status unknown; query/retry the same signing request idempotently; no competing authorization.
- Signature exists or submission may have occurred: preserve signature and reservation; reconcile before any replacement.
Cancellation and authorization consumption are atomic competitors. Signer rejects expired, revoked, superseded grants. For recent-blockhash txs, expiry uses the tx's actual lastValidBlockHeight plus reconciliation, not wall clock. Missing result from recent-signature cache is not proof of non-execution.
Acceptance: refusal then recovery; cancellation racing consumption; lost response after successful signing. No competing txs or duplicate commitments.

## 3. ITT
Validly enrolled opportunity stays in its assigned group even if a pause prevents entry. Separate fields for enrollment and execution (e.g. enrolled + unfilled_paused); ready must not imply entry. Definitively unexecuted entry with no charges contributes 0; actual fees remain a loss; uncertain execution stays unresolved, not zero. Keep separate hypothetical opportunity observations during pauses; don't substitute them for actual unfilled results. Diagnostic, simulated, out-of-window or unrelated-run records never enrolled by matching labels. D3-b: authoritative membership = join to the actual frozen enrollment/run record and assigned arm; executor-candidate relationship and ID prefix are consistency checks only.

## 4. Exit-claim lease with fencing
Lease 120s, renewed every 30s, database time. Store real worker ID and monotonically increasing claim generation. Claim/reclaim atomically. Require current generation for state changes and new authorization/signing requests. Old worker that lost its lease can't finalize or initiate. Persist attempt identity and signature before submission. Successor reconciles existing attempts first. Lease expiry never releases inventory or authorizes a second sale of the same quantity. Release processing ownership when parked; keep inventory reservation. Other workers keep processing independent positions. Fencing doesn't invalidate an already signed tx; prevent replacement while old tx could execute.
Acceptance: A stalls, B reclaims, A resumes late, tested before authorization, during signing, after submission. One inventory reduction, preserved accounting, progress elsewhere.

## Also
- Zero-bankroll exit refusal: buy-spending limits must not block a risk-reducing exit. Exits reserve token quantity and necessary fees, not purchase principal. Genuine inability to pay fees is a valid, explicitly recorded block.
- H4: complete and rehearse now as code. Bootstrap provisions root-only backup dir, verified age installation, approved public recipient. Missing prerequisites stop deployment before service replacement. Private decryption key off the droplet. Actual privileged installation stays held.
- E1: regression proving distinct events within the same tx survive while repeated ingestion adds no duplicates.
- Finish on REL-011 branch, then test final retained artifact incl. actual helper and bootstrap harness. Artifacts built before these changes are intermediate. No new prod export; Exception A open; viral feature separate.
