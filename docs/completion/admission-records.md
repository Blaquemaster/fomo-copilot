# Atomic admission records

`PhaseCRepository.insertCandidates` commits a batch's immutable screening history, candidates, trigger-created
qualifications/enrollments, execution observation plans and scheduled horizons in one transaction.
If any write fails, none of that batch remains admitted or scheduled. A retry can repeat the
original batch without creating duplicate records or resetting its clocks.

The shipped screening role gains INSERT on `phasec_execution` and `phasec_observation` so this
existing repository method can persist the plan it already constructs. It still cannot write
authoritative cash, risk controls, reservations or raw ingest events. These observation plans
are not fills, authorizations, or permission to broadcast.

A selected mint does not receive a new plan from a later payload. Previously the candidate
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

## Decision history and selection

Migration `039_screen_decisions` separates every observed decision from the selected admission.
`phasec_screen_decision` keeps the complete decision body and screening inputs, including missing
values and observed zeros. Its identity hashes PostgreSQL's canonical JSON representation and
the observation time; an identical retry adds nothing. Workers cannot edit or delete it.

Non-selected WATCH/fail/skip rows retain their diagnostic outcome records, but no longer reserve
the mint's admission slot. A later selected PASS creates a new candidate and uses that decision's
own T0. Only `is_admission=true` is unique by mint. Once a control or wallet opportunity has a
selected admission, subsequent decisions remain in history without changing its arm, clocks,
qualification or observation plan. Two competing selections keep one admission with matching
qualification and plan clocks.

The upgrade copies every existing candidate into labeled legacy history. It preserves candidate
rows and outcomes; only the new selection flag changes for unselected rows that have neither a
plan nor enrollment. A legacy row with either keeps its slot, even if its old data looks suspect;
this migration does not silently replace existing evidence. Legacy WATCH qualifications cannot
join a later candidate merely by mint. Migrator reruns preserve the archive and do not recreate
the old mint-only index.

The retained-image harness checks WATCH-to-PASS, a control later gaining a wallet signal, distinct
concurrent decisions, the incremental upgrade, stale legacy qualifications, immutability and
restart. These add to the transaction-failure tests above. Diagnostic outcomes remain distinct
from executable net returns; recording more decisions is not permission to bypass quote budgets.

## Remaining admission integration

This fixes repeated screening within the current selected-mint model. Explicit experiment run
identity, durable matched-pair enrollment, control opportunity evaluation, and independent later
product runs still need integration. A passing local/CI fixture is not a scored experiment.

The full screener startup still uses the shared environment and attempts migrations, and its
legacy paper-position flow coexists with the newer execution ledger. Those paths remain open
completion work. No paper/scored window, production change or deployment is authorized here.
