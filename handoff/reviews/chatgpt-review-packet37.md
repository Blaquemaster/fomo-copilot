# ChatGPT review of Packet 37 (Dec 5, 2026 ~12:43 PM ET)
Proceed with REL-014. The four additions are necessary; test them as one complete execution lifecycle, not only separate helpers. REL-013 excluded from deployment.

## Fee funding before authorization
Shortfall or unknown funding -> zero new authorizations and signatures. Bind the observation to the actual fee payer, network, required amount, accounting for outstanding fee commitments. Record freshness (getBalance is a balance at a slot, not a reservation). An executor-supplied ready flag must not substitute for evidence trusted by the authorizer.

## T0 from the original qualifying decision
A DB timestamp at the time the executor requests enrollment would make an old signal look fresh. Use an immutable qualification record from the trusted admission path. Executor can't alter the upstream timestamp, choose a replacement source record, or supply a later T0. Test: delay enrollment past the original deadline; creating the enrollment must not revive the entry.

## Reservation DELETE -> guarded lifecycle transitions
Revoking DELETE is right. Don't replace with an unrestricted privileged release function. Release must independently verify definitive non-execution or valid settlement; executor-owned position.status=closed is insufficient. Preserve reservation audit history.

## Simulated close preserves actual P&L (real authorizer spendable balance, start $1,000)
- $20 entry, open: $980
- Full close returns $12 net: $992
- Full close returns $28 net: $1,008
- Partial close returns $6 net: $986, remaining inventory retained
Record proceeds, fees, inventory changes exactly once. Restart, duplicate receipts, repeated reconciliation leave values unchanged. Unresolved exit keeps exposure; requested close doesn't release funds.

## Production-path gaps
- Run enrollment: a later run creates its own enrollment through normal app code, without deleting the original candidate in a fixture. Stable mint identity separate from run-specific opportunities; existing mint row stays, new run gets new enrollment.
- Execution domains: independent simulated portfolios configured through actual service entrypoints (not hardcoded simulated:primary). Domain identity is server-controlled; requests can't invent a domain to escape the gate.

## Legacy backfill
Map reservations only where ownership is unambiguous. Unmapped/conflicting legacy exposure remains a blocker or stops the upgrade with an actionable report. Don't erase or arbitrarily assign to make the unique index succeed.

## Final acceptance (on retained REL-014 artifact, shipped restricted roles, real service config)
End-to-end: normal candidate admission -> trusted T0 -> funding check -> authorization/signing -> explicitly simulated entry settlement -> partial/full exit settlement -> correct cash and inventory -> a later run's enrollment. Include the uncertain-attempt case proving it blocks competing exposure while other work progresses. Keep regressions; viral separate; production holds unchanged; no new export.
