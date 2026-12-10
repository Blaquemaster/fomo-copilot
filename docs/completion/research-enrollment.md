# Run-specific research enrollment

This is the enrollment and matching layer for the frozen comparison. It does not start a
collector, schedule an external request, authorize a trade, or produce a return estimate.
No production run is registered or enabled by this change.

## Record boundary

Migration `040_research_enrollment` adds four append-only tables. `research_run` stores an
owner-registered configuration and its canonical JSON hash. `research_batch` records the input
snapshot time, the database decision time and the selection result. `research_enrollment` is
unique on `(run_id, mint)`. `research_match` binds each wallet opportunity to one screened
control and a separate pre-screen benchmark, or explicitly records an unmatched slot. A
comparator cannot be reused within a run, including between the two comparator kinds.

The existing immutable screen-decision journal holds every supplied decision, including skipped,
failed and unknown inputs. Its timestamp describes the supplied snapshot. Enrollment's T0 is
the database clock after that snapshot has been received; it is not the older journal time.
All records for a batch commit together. A failed write rolls back the whole batch. Retrying the
same snapshot, including reordered input, returns its first result without replacing T0.
Concurrent batches serialize within a run before claiming their controls.

The registered configuration names one commit, cohort version, venue, seed and fixed start/end.
It fixes post-graduation, $20 total cash, a 180-second entry delay, 60-second entry lateness,
Jupiter direct costs and a 60-minute holding horizon. Scored configuration requires exactly
60 calendar days. This validates configuration shape; it does not establish venue coverage,
authorize a scored run, or enable inferential Go. Those gates remain separate.

## Selection

The snapshot must be at most 60 seconds old at T0 and cannot be from the future. It must be
inside the registered window. Each eligible coin must be within 30 minutes of observed
graduation, match the frozen venue/cohort, and have measured liquidity. The worker recomputes
the screen from the supplied facts and frozen rules; a caller's `group` or `verdict` does not
choose membership. Missing extension checks cannot produce PASS.

Primary wallet/control classification additionally requires explicit complete wallet coverage,
a wallet observation at most 60 seconds old, and a measured nonnegative integer buyer count.
An omitted count, omitted coverage or stale observation is unknown, not zero. These are input
requirements for the future verified collector, not evidence that the present wallet feed has
met them. The current legacy coin reader does not supply that evidence.

Matching uses the existing fixed rules: same decision moment and venue, same age/liquidity
bands first, then at most one adjacent age band within ten minutes, then one adjacent liquidity
band with the same age bound. The seeded draw is independent of subsequent outcomes; wallet
processing order is seeded as well. Unmatched wallet opportunities stay enrolled. Once selected,
a control stays a control even if a tracked wallet buys later. The pre-screen universe does not
require PASS or zero buyers, but cannot reuse an already enrolled mint. Both match tiers and
absolute liquidity differences are retained.

Portfolio pauses do not suppress research opportunities. Actual fills and fill failures must
be handled by the later quote/outcome layer. The enrollment stores a **holding duration**, not
a fabricated exit deadline before an entry exists. The eventual exit clock must anchor to the
accepted simulated fill time. Research records never write product positions, authorizations,
reservations, cash, legacy quote plans or execution enrollments.

## Permissions and acceptance

The owner registers configurations. `fomo_screen` can read them and insert research evidence;
it cannot change configuration or update/delete/truncate research records. `fomo_report` reads
the four tables. The executor receives no new privileges. Immutable triggers reject updates
and deletes even through the table owner. Migration reruns preserve all records. Export-role
coverage is schema-only; the approved data-export allowlist is unchanged.

`scripts/accept-research-enrollment.mjs` runs packaged code against disposable PostgreSQL 16
using the shipped roles. It asserts frozen configuration, measured-zero/unknown separation,
pre-screen failures, bounded matching, retry/restart identity, later-run isolation, competing
workers, failure rollback, immutable controls, timing and zero trading-state writes. CI executes
it against the retained image without rebuilding or mounting source. Unit tests reject protocol
and configuration drift. Artifact identities and actual CI results belong in the draft PR.

## Still required

The restricted collection service must supply verified wallet coverage and observation facts
to this API. The quote scheduler and evaluator must use `(run_id, mint)` and the persisted pairs,
with common timing and fee treatment for every arm. The old mint-only execution/observation
tables and legacy FOMO paper path cannot substitute for those integrations. This layer does not
make the full experiment or product complete.
