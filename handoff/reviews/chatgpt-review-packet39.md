# ChatGPT review of Packet 39 (Dec 5, 2026 ~3:40 PM ET)
Proceed with REL-016 draft build including all four residual fixes. REL-015 rejected. Apply before freezing REL-016:

## Real service paths
Admission must call qualify_run; the trusted quote/outcome service must call create_simulated_outcome. Executor can't manufacture qualifications, quotes or proceeds. Acceptance starts with fixture inputs delivered through those services; direct SQL-function calls are unit tests only. No production activation or paid requests.

## Entry boundaries and exit clock
Trusted authorization AND signing enforce the window T0+180s..T0+240s using immutable enrollment and trusted time. Recovering an already-persisted signature after the window stays possible without a new signature. Primary exit = 60 minutes after the persisted hypothetical fill time (a fill 45s late must not get a 45s-shorter hold). Restart, missing quotes, worker takeover must not reset either clock.

## Settlement unique per exit leg, full identity validated
Two workers submitting different quote/outcome IDs for the same leg: exactly one settlement changes cash, inventory, reservations, atomically. Identical retry returns stored result; conflicting settlement changes nothing. Authorization must bind actual position, leg, sell purpose, account, domain, mint and quantity to the signed message. Entry signature unusable for settlement even with a plausible exit identifier.

## Quantity and signed semantics
reserve_exit_leg returns an existing leg only when request matches its immutable quantity and bindings; different quantity = explicit conflict. Partial and remaining sales are separate legs; aggregate outstanding quantities checked atomically against remaining inventory. exit_leg.state='signed' only when its bound signature is durably recorded or recovered (authorization consumption insufficient). Uncertain signing keeps reservation; signed alone releases nothing, credits no proceeds.

## Scheduled work recovery
Reuse lease + generation fencing. Persist future scheduled work without permanent ownership by the scheduling worker. Test: A dies before entry window, B reclaims, A returns. B uses original T0 and deadline; A can't finalize or park reclaimed work. Signed/uncertain attempts go to reconciliation, never a new independent attempt. Other runnable work continues.

## Account and cash authority
Reject missing or conflicting configured account identities before reservation/authorization writes; if both account config vars present, require agreement. D6 broader: executor cannot choose ANY amount that changes authoritative cash; authority stays in validated settlement/receipt functions with narrow grants. Test upgraded permissions and fresh install. Explicitly check privileged functions' EXECUTE grants (revoke from PUBLIC) and safe search_path for SECURITY DEFINER functions.

## Backfill reports
Preserve the original finding; stamp resolution only after authoritative backfill succeeds. Failed/rolled-back remediation leaves it unresolved.

## Acceptance on retained REL-016
One continuous flow: service-driven qualification -> scheduled entry -> worker death/reclaim -> timely signing -> quote-backed fill -> correctly timed exit -> duplicate/concurrent settlement attempts -> restart -> unchanged accounting. Partial-exit capability test separate from the frozen primary protocol (fixed 60-min exit). Existing negative probes on same artifact with shipped roles. Record which services produced each qualification, outcome, settlement. No feature work or export; holds unchanged.
