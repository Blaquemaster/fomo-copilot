# Current completion status

This page supersedes the inherited matrix's blanket completion claims. The matrix still defines
scope; its historical evidence is not proof that today's entire service chain is complete.
No production system has been contacted during the Codex handoff work.

## Verified held builds

| Draft PR | Tested head | Evidence and scope                                                                                                                                                                                                |
| -------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #85      | `56423bd`   | Receipt-fee writer, fee-reserve release, distinct-quote exposure race, credential boundaries and executor disconnect handling. CI `47964052422`, artifact `16125211641`; 483 tests.                               |
| #86      | `db8ade4`   | Independent quote worker, response-time checks, deadline enforcement, single-worker ownership and process restart. CI `48063124684`, artifact `16169401413`; 489 tests; 1,044 packaged files matched source.      |
| #87      | `8399ab4`   | Durable request budget, retry accounting, no idle polling, no requests on budget failure. CI `48203215880`, artifact `16236279354`; 497 tests; 1,060 packaged files matched source.                               |
| #88      | `08a89e1`   | Atomic admission batches, rollback, retries, restart and frozen plans. CI `48284176822`, artifact `16274052265`; 497 tests; 1,060 packaged files matched source.                                                  |
| #89      | `83a7728`   | Immutable decisions, WATCH-to-PASS, frozen controls and selected-candidate clocks. CI `48358913058`, artifact `16310929542`; 498 tests; 1,064 packaged files matched source.                                      |
| #90      | `d92be48`   | Mint-extension/authority refresh, malformed RPC rejection and packaged screen-cycle checks. CI `48455555445`, artifact `16359106870`; 501 tests; 1,068 packaged files matched source.                             |
| #91      | `b5488b0`   | Frozen run configuration, immutable enrollment, contemporaneous matched controls and coverage-aware wallet eligibility. CI `48538788798`, artifact `16402934377`; 504 tests; 1,080 packaged files matched source. |

These candidates have scoped acceptance evidence. They are not full-product release approvals.
All remain unmerged, unpublished and undeployed. No live key, funding, trading or paid service
is authorized. The deploy job stays disabled.

## Active work

The active change adds a separate restricted process for shadow quote observations of every
enrolled arm. It records attempts, provider failures, entry/reverse quotes and 15/30/45/60-minute
horizons under the shared durable request budget. Missing external costs remain unknown, and the
database forbids treating these quote-only rows as scored primary returns. Its artifact-bound
evidence must be recorded separately. See [research enrollment](research-enrollment.md) and
[research observations](research-observer.md).

## Remaining completion work, in dependency order

1. **Experiment enrollment.** Complete explicit experiment run identity, durable matched-pair
   records and controls in the outcome evaluator. Keep primary membership frozen while allowing
   separately identified subsequent product runs. The decision-history change addresses early
   WATCH/skip suppression; it does not complete this wider integration.
2. **Screening runtime.** `apps/screener/src/main.ts` still loads the shared environment and calls
   `migrate`. Its permissions do not cover the entire cycle. Give it a dedicated restricted
   startup and test actual collection-to-admission behavior. Reconcile its legacy FOMO paper
   position path with the Jupiter execution ledger; one must not masquerade as the other.
3. **Outcome-based evaluation.** `runEvaluationOnce` currently counts enrollment, then passes
   `filled: false` and `outcome: null` to its evaluator. Connect outcomes and cash evidence,
   matched controls, missingness, quote/receipt distinctions and fee sensitivities. Keep
   inferential Go disabled until its calibration and frozen protocol checks pass.
4. **Evidence collectors and reporting.** Audit wallet, creator, history, coverage and monitoring
   service paths for real input/output behavior. An unavailable row or a successful fixture
   loop is not proof of a complete collector. Market-wide trade and holder inputs remain absent;
   the separate viral-score proposal does not enter this release by assumption. X spending
   remains zero.
5. **Full workflow and release.** Exercise actual screening, admission, quotes, simulated
   execution, settlement, reporting and evaluation with restricted roles, failures and restarts.
   Bind one final retained artifact to that entire tested head. Prospective data qualification
   and any production/live activation remain separate from building and offline acceptance.

This list records inspected gaps; it is not a claim that no further defect can be found. A green
test run is not evidence of profitable edge.
