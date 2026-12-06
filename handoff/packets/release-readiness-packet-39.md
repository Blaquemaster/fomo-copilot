# Release-readiness packet 39: REL-015 artifact-bound acceptance

Prepared 2026-12-05, 2:31 PM to 3:40 PM EST, on the box. Nothing was pushed, merged, deployed or posted. PR #78 is still a draft. The screener and alerter stayed stopped and `AUTOBUY_MODE=dry_run` throughout. Every service ran in a disposable container on the `--internal` network `fomo-acc39-net`, with the shipped restricted roles from `infra/sql/fomo-product-roles.sql` and the real service entrypoints (`serviceLoop.js executor|reconcile|evaluate|history`, `authorizer.js`, `signer.js`). The RPC endpoint was a local JSON-RPC fixture. No real keys, wallets, endpoints or production data were used. All disposable resources were removed by exact name (no prune) and my `/dev/shm` files were shredded.

## Verdict

**REL-015 does NOT meet every acceptance requirement so far.** The artifact is genuine and reproducible, and the upgrade, the amendment paths, the legacy-backfill stop, all prior probes and regressions, the quote-backed accounting and the exposure gate pass. But I found seven defects in the shipped artifact, four of them high severity. `rel016-fixes.patch` fixes all seven at the root and passes everything below. The patch is not pushed: a cloud agent (bc-25138e40-3f39-5c2c-8c51-d16f6f808ff7) has to apply it and produce REL-016.

| # | Severity | Defect on shipped REL-015 | Fix in `rel016-fixes.patch` |
|---|---|---|---|
| D1 | high | The 180 s entry due time is enforced only by the executor clock. Called directly, the authorizer granted and the signer signed an entry 20 s after T0 (`due-gate` FAIL). Run B's "scheduled, not signed" rule has no protection behind the executor. | Authorizer refuses `entry_not_due` before T0+180s on its own clock and writes nothing. |
| D2 | high | A second quote outcome for an already-settled leg settles again: double proceeds (gain 14) and inventory driven to 2 (`outcome-dup` FAIL). | `simulated_outcome_one_per_leg` unique index (open or settled); `create_simulated_outcome` returns null for a used leg; `settle_simulated_outcome` locks the leg and settles only from reserved/signed. |
| D3 | high | `fomo_exec` can name an exit leg `exec:candidate:1:...` after the signed entry intent. Settlement accepted the entry's signature, paying +50 with no exit signature (`leg-alias` FAIL). | 3-argument `reserve_exit_leg` requires the id to start `exit-leg:<position>:`; settlement requires a signed authorization on an exit-purpose reservation for that leg, and the quote cluster to match. |
| D4 | high | `nextSimulatedExit` re-selects a signed, unquoted leg on every pass. Entries and other exits starve (the 5th entry in stack-e was never worked; `starve` FAIL). It also exits seconds after entry, contradicting the fixed 60-minute primary policy (`exit-horizon` FAIL). | Exit only when entry_due (or first fill) + `EXPERIMENT_PROTOCOL.horizonMs` <= now; skip positions that already hold a signed reserved/signed leg. |
| D5 | medium | The authorizer has no configured account, so its account check compares the request with itself. A request for another wallet was reserved and authorized before any refusal (`mismatch-nowrite` FAIL: reservation and authorization rows written). | Authorizer takes its configured account from `SIGNER_PUBLIC_KEY` (or `EXECUTION_ACCOUNT`) and refuses `account_mismatch` before any write. The app refuses to start without it. Compose and CI set it. |
| D6 | low-medium | `fomo_exec` can insert `proceeds` (or negative `fee`) cash rows, skewing the report's spendable (`forge-proceeds`: `execInsertCash` succeeded). | `cash_entry_executor_guard` trigger: `fomo_exec*` cannot write proceeds or negative fees (42501). |
| U-2 | low | After the operator remediates a legacy ownership stop, the upgrade passes but the stale report row stays unmarked (L9). | `resolved_at` column; reruns upsert unresolved rows and stamp resolved ones. The report still survives the rollback. |

## 1. Provenance and reproducible build (`step1.out`, `provenance-dist.out`, `h/`)

- Archive sha256 `fa85fe6cf3a8436014145ad1c33d61b8b8454a8feec9130cb5241443a2bd84a9`, identical in the cursor store and in my copy. OCI index `5d61f7d3f67d738105f64beb1c05ff015fd9b94969c030e22263e63d2a7564a8`, 9 blobs verified, config `17609e6c…`, linux/amd64, user `node`. Loaded as `fomo-rel015:retained`.
- GitHub records: run 47558910323, push on `cursor/acceptance-1-8ff7`, attempt 1, success. Head `0a7b244688b315df8226fb1da390a40e8f84e8c1`, tree `d26a6581…`. Jobs verify 145795394934 (104 files, 446 tests) and compose-gates 145795395162 ("compose gates passed"). Artifact 15949770461, 83,012,726 bytes, not expired, bound to the run and head.
- Handoff checks match both by provenance id and by numeric id plus GitHub record. Metadata reports schema `036_startup_halt`. All 10 negatives stop (no record, id 999, REL-014 record, wrong head, other run, expired, wrong id, wrong run id, REL-014 archive, REL-014 handoff).
- Reproducible build: `git archive 0a7b244` built in `node:22.23.4-bookworm-slim@sha256:5ec23b7c…`. All 1,241 files under `/app` are identical (dist 960, non-dist 281), 0 differing, 0 missing.
- Pins: every Dockerfile pins node 22.23.4@5ec23b7c, and compose pins postgres 64154d0b. A `registry:2` rehearsal kept digest `5d61f7d3…`; a wrong expected digest stopped.
- H4 deploy harnesses (bootstrap, helper-env, prerequisites) pass and are identical to the packet 38 outputs (`h/test-deploy-*-39.out`). The real privileged bootstrap is held; only disposable-container rehearsal ran.

## 2. Upgrade and amendment paths (`upgrade.out`, `upgrade-legacy.out`, `upgrade-exposure.out`)

- 90-intent upgrade from the 6555907 baseline: 37 migrations, 83 tables, intent hash unchanged, no invalid constraints. 036 amendments from REL-011, 012, 013 and 014 all end with schema diff 0 against the direct upgrade.
- Legacy ownership (REL-012 schema + reservations, then the REL-015 migrator): L1 mapped passes; L2-L7 stop with the remediation text ("Next: read risk_reservation_backfill_report, attach the single authorization wallet…"). U-1 holds: the report survives the rollback (table and rows present) while the `account` column and the reservations roll back. L8 passes. L9 (remediated rerun) passes; on shipped REL-015 the stale report row stays unmarked (U-2), on the patch it shows `resolved`.
- Upgrade-exposure: same as REL-014 apart from 83 tables. The patched image gives output identical to shipped for all of the above except the intended U-2 change.

## 3. Transitions and regressions (`regress*.out`, `stack-c*.out`, `stack-e*.out`, `deadline-source*.out`)

- (a)-(e) with entries inside their window (`PASS_AGO=185`): shipped is identical to REL-014; patched is identical to shipped apart from normalised timestamps. At `PASS_AGO=0` the only difference on shipped is that open entries report `scheduled` (expected from REL-015).
- (c) two workers: identical apart from which worker won. (e) $1,000 bankroll, 4 x $5: authorizer spendable 980 and report spendable 980 on both images. **Shipped stack-e starves** (an exit leg is created seconds after fill and re-selected on every pass; the 5th entry is never worked). **Patched stack-e** works the 5th entry (spendable 975, uncertain entry kept, no premature exit leg).
- Deadline source: `fomo_exec` cannot update, delete, truncate or upsert the frozen enrollment, and cannot insert one either (permission denied; new in REL-015, same on the patch). `fomo_auth` reads only what it needs.
- Funding through the real service path (9 modes): matches the REL-014 patched outputs on both images.

## 4. Probes (`probe39-*.out`; source `acceptance-39/probe/p39.mjs`)

Each case runs in a fresh database migrated by the image, with the authorizer configured as `apps/ingestor/src/authorizer.ts` does it.

| Group | Shipped REL-015 | Patched |
|---|---|---|
| 14 prior probes (deadline, R1, refuse-race, lease, uncertain-queue, completion, P1, ITT) | 14/14 PASS | 14/14 PASS |
| Exposure gate (8 probes) | 8/8 PASS | 8/8 PASS |
| e2e (run A ends, B qualifies, partial and remaining exit, cash, duplicates, restart) | PASS | PASS |
| pnl-open 980 / loss 992 / gain 1,008 / partial 986 (A-1 table) | loss and gain PASS; open and partial FAIL (capture starved by D4) | 4/4 PASS |
| forge-proceeds (valid signed exit, forged proceeds) | FAIL (executor cash insert) | PASS |
| quote-unresolved (missing, stale, future, short) | PASS | PASS |
| leg-identity (3 concurrent pools, no oversell) | PASS | PASS |
| outcome-dup | FAIL (D2) | PASS |
| leg-alias | FAIL (D3) | PASS |
| due-gate | FAIL (D1) | PASS |
| mismatch-nowrite (domain, cluster, account) | FAIL (account, D5) | PASS |
| exec-rights (no qualification, enrollment or leg writes) | PASS | PASS |
| starve | FAIL (D4) | PASS |
| exit-horizon | FAIL (D4) | PASS |
| domain-config | PASS | PASS |

**End-to-end flow (e2e), as run.** Run A ends `expired_unfilled` with its reservation released. Run B qualifies once, and a retry returns the same T0. B is `scheduled` before due with no authorization, signed inside the window, and a third run C past the window is `expired_unfilled` with no authorization. After the simulated fill, a quote-backed partial exit of 4 settles once, then the remaining 6 under a new leg id. Authorizer spendable goes 1000, 995, 1001, 1012, equal to the report's view. Duplicate settlements, a settlement from a new pool (restart) and a further pass change nothing. On shipped REL-015 the e2e passes only because the same worker runs B (see residual R2).

**Hard cases.** A valid signed exit with forged proceeds fails on every path (legacy settlement function, direct outcome insert, update, create function, cash and audit inserts all denied on the patch), and only the immutable quote outcome settles. A missing, stale, future-dated or expired quote leaves the exit unresolved: no proceeds, no release. Concurrent workers converge on one leg id (one signature), a settled leg id is never reused, and nothing is oversold. A domain, cluster or account mismatch is refused before any reservation, authorization or audit row. `fomo_exec` cannot insert or alter qualifications, create extra enrollments, or touch exit legs.

## 5. The patch (`rel016-fixes.patch`)

- 1 commit (`6e2fcc2`) on `local/rel016-fixes` over `0a7b244`: 19 files, +646/-47. `git am` onto a clean `0a7b244` applies and gives an identical tree. A secret scan found nothing (the only credential-looking strings are the existing compose-gate fixture URL and the public fixture trading-account key used as `SIGNER_PUBLIC_KEY`).
- New tests: `rel016.integration.test.ts` (3 tests: entry schedule and account, exit legs and proceeds, horizon and starvation), one `authorizer.test.ts` case, and a U-2 assertion in `rel014.integration.test.ts`. Existing tests now enrol entries 185 s in the past and run exits past the 60-minute horizon, since the authorizer enforces the due time. No test was weakened.
- Negative control: on `0a7b244` code the 3 rel016 tests, the new authorizer test and the rel014 U-2 assertion fail (5 failures). They pass on the patch.
- Gates on the patch: prettier, eslint and `tsc -b` clean. Full vitest on a fresh Postgres 16.14: 105 files, 450 tests. 446 pass in the container; the 4 `hostChecks` tests need the host and pass there (13/13 in that file).
- The patched image (committed tree built on top of the retained REL-015 image, `--network none`) was used for every "patched" column.
- Patch sha256: `110735cb8b58591306d817b28d048c061f419a7f7430ebca9b8814c325440ef8`.
- Deployment note for REL-016: the authorizer service now needs `SIGNER_PUBLIC_KEY` (the trading account) in its environment, or it refuses to start. Compose and CI are updated.

## 6. Residuals, not patched (design items for ChatGPT)

- **R1.** Nothing in production calls `qualify_run` (run-B admission) or `create_simulated_outcome` (quote component). Both exist only as trusted SQL functions exercised by tests and fixtures. Real quote collection is a later authorized step, as agreed in packet 38.
- **R2.** A "scheduled" run's `reserved` checkpoint by worker A excludes worker B, so run B is stranded if A dies before the window (observed: e2e with worker-b returned idle).
- **R3.** `reserve_exit_leg` with an open leg returns that leg whatever quantity is requested.
- **R4.** `exit_leg.state` is never set to `signed`; the signed state is read from the authorization.

## Evidence

`/workspace/fomo-rebuild/acceptance-39/`: `step1.out`, `provenance-dist.out`, `upgrade*.out`, `regress*.out`, `stack-c*.out`, `stack-e*.out`, `deadline-source*.out`, `fee-service*.out`, `probe39-rel015-*.out`, `probe39-patched*.out`, `ci-verify.log`, `ci-compose.log`, `h/`.
