# Atomic admission records

`PhaseCRepository.insertCandidates` commits a batch's candidate decisions, trigger-created
qualifications/enrollments, execution observation plans and scheduled horizons in one transaction.
If any write fails, none of that batch remains admitted or scheduled. A retry can repeat the
original batch without creating duplicate records or resetting its clocks.

The shipped screening role gains INSERT on `phasec_execution` and `phasec_observation` so this
existing repository method can persist the plan it already constructs. It still cannot write
authoritative cash, risk controls, reservations or raw ingest events. These observation plans
are not fills, authorizations, or permission to broadcast.

A conflicting mint does not receive a new plan from a later payload. Previously the candidate
insert could be skipped while the later payload still wrote observation rows, mixing one
decision's identity with another decision's timing and group.

The retained-image acceptance script applies the shipped roles, injects a failure at the last
horizon of the second candidate, and verifies zero surviving records in all five related tables.
It then retries, checks a wallet plus recorded-only control, races duplicate batches, reconnects,
and verifies one unchanged plan and eight observations per candidate. It also checks denied
cash, risk-control and raw-event writes.

The same fault test was run locally using `PhaseCRepository` from the verified parent artifact
`16236279354`. It fails with two orphan candidate records. The patched implementation passes
with zero records after failure and a complete batch after retry.

## Remaining admission integration

This change preserves the current one-candidate-per-mint constraint. It does not solve repeated
screening: an earlier WATCH/skip can still prevent a later qualifying decision from becoming a
candidate. Fixing that requires separating decision history from frozen experiment enrollment,
including preserving a control's original group when it later gets a wallet signal. Updating
the old row in place would lose the earlier decision and can introduce selection bias.

The full screener startup still uses the shared environment and attempts migrations, and its
legacy paper-position flow coexists with the newer execution ledger. Those paths remain open
completion work. No paper/scored window, production change or deployment is authorized here.
