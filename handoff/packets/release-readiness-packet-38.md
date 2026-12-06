# Release-readiness packet 38: REL-014 artifact-bound acceptance

Prepared 2026-12-05, 1:16 PM to 1:50 PM EST, on the box. Nothing was pushed, merged, deployed or posted. PR #78 is still a draft. The screener and alerter stayed stopped and `AUTOBUY_MODE=dry_run` throughout. Every service ran in a disposable container on the `--internal` network `fomo-acc38-net`, using the shipped restricted roles from `infra/sql/fomo-product-roles.sql` and the real service entrypoints (`serviceLoop.js executor|reconcile|evaluate|history`, `authorizer.js`, `signer.js`). The executor and authorizer both read `SOLANA_RPC_URL`, which pointed at a local JSON-RPC fixture. The domain came from `EXECUTION_DOMAIN`. No real keys, wallets or RPC endpoints were used, and no production data was touched.

## Verdict

**Not ready as built.** The artifact is genuine and reproducible, and the upgrade, the regressions and the funding gate pass. Four defects remain on the shipped REL-014:

- Two are high severity: the authorizer's spendable ignores realized P&L, and the executor can forge a release of an uncertain entry.
- Two are fee-accounting defects.

`rel015-fixes.patch` fixes all four. On the patched image, ChatGPT's whole $980/$992/$1,008/$986 table holds through the real authorizer. One design item is still open and needs a decision (G-1, later runs; see below). The patch does not change it.

| Area | REL-014 as shipped | REL-014 + rel015 patch |
|---|---|---|
| Provenance (GitHub records, 10 negatives, registry) | PASS | n/a |
| Reproducible build | PASS (956/956 dist + 280/280 non-dist identical) | n/a |
| 90-intent upgrade + 036 amendments from REL-011/012/013 | PASS | PASS |
| Legacy ambiguous/unmapped reservations stop the upgrade | PASS (stops with a report in the error message, see U-1) | PASS |
| Regressions (a), S1, (b), (d), M/E1, fail-closed, role negatives | PASS (identical to REL-013) | PASS (identical) |
| (c) two-worker exits, (e) $1,000 D4 accounting | PASS | PASS |
| 14 prior probes (deadline, R1, refuse-race, lease, uncertain-queue, completion, P1, ITT) | 14/14 PASS | 14/14 PASS |
| Exposure gate (8 probes) | 7/8: x-terminal-eligible FAIL (G-1) | 7/8: same, G-1 |
| Funding through the real service path (9 modes) | PASS, except F-2 (`mid`) | PASS |
| Lifecycle P&L through the real authorizer | **FAIL**: $992, $1,008 and $986 are wrong (A-1) | **PASS** |
| No forged release of an uncertain entry | **FAIL** (S-1) | **PASS** |
| Guarded release, no blanket release, audit | PASS | PASS |
| Delayed enrollment doesn't revive the entry; executor can't move T0 | PASS | PASS |
| Later run through normal code | **FAIL** (G-1: born expired, never worked) | FAIL (open) |
| Domains from service config | PASS (mismatch not detected, D-1) | PASS |
| H4 harnesses (bootstrap, helper-env, prerequisites, extended helper) | PASS (identical to REL-013) | n/a (scripts unchanged) |

## 1. Provenance and reproducible build (`acceptance-38/step1.out`, `provenance-dist.out`, `h/registry.out`)

**Archive and image**
- The archive at `/cursor/stores/bc-25138e40-…/release-oci-rel014/release-oci.tar` hashes to sha256 `ac869c63c3e79623fbd03a8176b7ddbe8a68d3dd538159639a486399dfc8c331`.
- OCI index `dff57361…b455ef`. All 9 blobs verify.
- Config `09dbea7326ba…7e26`, linux/amd64, user `node`. It loaded as `fomo-rel014:retained`.

**GitHub records** (fetched unauthenticated)
- Run 47551544346: push on `cursor/acceptance-1-8ff7`, attempt 1, success. Head is `f97aa7ccc6b6…` with tree `9c893950…`, whose parent is 3d789c6. My rel014 patch commit 52822f2 gives tree `b897c66b…`.
- Jobs: verify 145772154547 (103 files, 441 tests passed) and compose-gates 145772154206 ("compose gates passed").
- Artifact 15946007515: 82,982,197 bytes, not expired, bound to the run and head.

**Handoff and metadata checks**
- `verify-release-handoff.sh` matches by both the provenance id and the numeric id plus the GitHub record.
- `verify-release-metadata.mjs` reports schema `036_startup_halt`.

**Negative checks**: all 10 stop. They cover:
- a numeric id without a record, and id 999
- the REL-013 artifact record
- a wrong head sha, another run, an expired artifact, a wrong id, a wrong run id
- the REL-013 archive, and the REL-013 handoff

**Reproducible build**
- `git archive f97aa7c` was built in `node:22.23.4-bookworm-slim@sha256:5ec23b7c…` with `npm ci` and `npm run build`.
- Every file under `/app` in the image matches the rebuild: dist 956/956 and non-dist 280/280. No files are missing.

**Pins and registry**
- `verify-release-pins.sh` passes.
- In a local `registry:2` rehearsal, `copy-tested-oci.sh` kept digest `dff57361…`. With the REL-013 digest as the expected value, it stopped.

## 2. Upgrade (`upgrade.out`, `upgrade-legacy.out`, `upgrade-exposure-rel014.out`)

**Fixture.** The 6555907 baseline (42 tables), plus 23 `schema_migrations` rows and 90 legacy intents.

**Main upgrade on REL-014**
- Two migrator runs both end at 37 migrations, last `036_startup_halt`, 81 tables.
- The risk mode came up as `signing_halt`.
- There are no invalid constraints or indexes.
- The intent hash is unchanged.

**Fresh databases**
- REL-008 gives 76 tables. REL-014 gives 81.

**036 amendment paths**
- REL-011 → REL-014: `entry_deadline` goes from 0 to 1.
- REL-012 → REL-014 and REL-013 → REL-014 also pass.
- All three end with the intent hash unchanged and a schema diff of 0 against the direct upgrade.

**Legacy reservation ownership** (a REL-012 schema plus reservations, then the REL-014 migrator)

| Case | Result |
|---|---|
| L1 mapped (entry and holding, one wallet each) | rc=0; the account was backfilled from the authorization wallet; no report rows |
| L2 no authorization | rc=1: `legacy exposure backfill stopped: 1 reservation(s) have no unambiguous owner (exec:candidate:7003:no_authorization). The rows were left in place.` |
| L3 two wallets on one reservation | rc=1 `ambiguous_wallet` |
| L4 two reservations, same mint and wallet | rc=1 `exposure_collision` for both |
| L5 empty wallet | rc=1 `no_authorization` |
| L6 REL-013 schema with an `account=''` row | rc=1 |
| L7 re-run of L2 | still rc=1 (no silent pass) |
| L8 exit reservation | not ownership-checked; rc=0 |

In every stop case the whole migration rolled back (`account` column absent, rows untouched).

**Upgrade-exposure.** A REL-012 consumed-unsigned entry still gates REL-013-style run B after the upgrade (`exposure`).

**U-1 (low, not patched).** The stop is correct and names every row and reason. But `risk_reservation_backfill_report` is written inside the same transaction that raises, so it is always empty afterwards. The only report is the error text, and it gives no remediation step. Recommendation: say in the message what the operator does (for example: resolve the owner, or document a sanctioned owner-assignment step), or write the report in a separate transaction.

## 3. Transitions and regressions (`regress.out`, `stack-c.out`, `stack-e.out`, `deadline-source-rel014.out`)

**Regression results**
- They are line-for-line identical to REL-013 (`diff` after normalising times and ids):
  - (a) `entries_paused` / `exits_only` / `signing_halt` / restart
  - S1 deadline inside, outside, restart and halt
  - (b) signed exits across two restarts
  - (d) ITT under `fomo_report`
  - M/E1 under `fomo_ingest`
  - fail-closed on missing and invalid `risk_control`
  - in-image live mode `off`; egress `EAI_AGAIN` (internal)
  - restricted-role negatives
- (c) two-worker exits are identical apart from which worker won. (e) $1,000 / 4 × $5 accounting is identical (980 → 980, uncertain entry kept).

**Deadline source**
- `fomo_exec` cannot update, delete, truncate or upsert the frozen enrollment.
- An insert for a mint with no qualification is now refused: `qualification required` (new behaviour).
- Entry→exit and entry→reconciliation re-purposing are refused.
- `fomo_auth` sees only `(id, t0)`.

## 4. Probes (`probe38-rel014-*.out`, `probe38-patched-*.out`; probe source `acceptance-38/probe/p38.mjs`)

**How the probes run**
- The authorizer runs with `feeFunding: jsonRpcFeeFunding(FEE_URL)` against the fixture, and with the store domain from `serviceExposureConfig()`, exactly as `apps/ingestor/src/authorizer.ts` does it.
- The executor gets `feeFunding`, `executionDomain` and `cluster` the way `serviceLoop.ts` passes them.
- There is one fresh database per case.

**Results**
- **14 prior probes:** 14/14 PASS on both images.
- **Exposure gate (the six cases ChatGPT named, eight probes)**
  - PASS: x-uncertain-block (run B gets nothing while run A is consumed-unsigned), x-other-mint (another mint progresses, and X's $5 stays deducted), x-domains, x-race (6 mints × 4 concurrent requests, exactly 1 each), x-race-workers, x-restart, x-halt-later-run.
  - **x-terminal-eligible FAIL**: run B, re-admitted 20 s ago, is `expired_unfilled` at once. Its enrollment T0 is forced to the mint's first qualification, 600 s earlier. This passed on REL-013. See G-1.

**Lifecycle (REL-014 → patched)**

| Case | REL-014 | Patched |
|---|---|---|
| pnl-open: real executor pass, $20 entry, fee slot 1 and 5,000-lamport commitment recorded by the authorizer, real signer, simulated fill, reconcile settlement as `fomo_exec` | 980 PASS | 980 PASS |
| pnl-loss: full close, $15 proceeds, $3 fee | authorizer **1,000** (report 992); the authorizer **accepted $993** | 992; refuses $993, accepts $992; duplicate and new-pool restart → false |
| pnl-gain: full close, $30 proceeds, $2 fee | authorizer **1,000** (report 1,008); refuses $1,008 | 1,008; refuses $1,009, accepts $1,008 |
| pnl-partial: 4 of 10 sold, $8 proceeds, $2 fee | authorizer **980** (report 986); 6 kept | 986; 6 kept, holding reservation kept |
| forge-release | `fomo_exec` released run A's consumed-unsigned entry (forged fill + inventory + purpose flip + `apply_simulated_settlement(…,1000000,0,10)`); run B for the same mint was **authorized and signed**; report spendable became $1,000,990 | flip refused `42501`, settlement refused `42501`; A keeps $5; B idle |
| release-guards | signed → false, live-unsigned → false, missing → false, past-deadline unsigned → true, with an `expired_unfilled` audit row; `fomo_exec` can execute only `reservation_expire_unfilled` and `apply_simulated_settlement` | same |
| late-enroll: qualified 250 s ago, enrolled now | T0 = qualification, `expired_unfilled`, no authorization; a forged `fomo_exec` enrollment with t0=now is stored with the qualification T0; `fomo_exec` cannot update or insert `qualification` or insert candidates | same |
| later-run (`admitQualifiedCandidate` + `openEntryRun`) | **FAIL**: candidate kept, `exec:candidate:1:2` opened with T0 = run A's (deadline already past); 3 executor passes `idle`; direct authorize → `entry_deadline` | FAIL (G-1, open) |
| domain-config | PASS: `EXECUTION_DOMAIN` alpha and beta authorizers write alpha and beta whatever the request says; alpha twice → `exposure_open`; over-long domain refused | PASS |

**Real-stack domain check (`domain-service-rel014.out`).** With executor and authorizer both set to `EXECUTION_DOMAIN=simulated:alpha`, the reservation is in `simulated:alpha`. With executor `alpha` and authorizer default, it lands in `simulated:primary`. See D-1.

**Funding through the real service path (`fee-service-*.out`; executor and authorizer both on the fixture)**
- `funded`: signed, with fee_slot=1 and commitment 5,000.
- `short` (4,999): zero authorizations.
- `error`, `http503`, `malformed`, `noslot`, `unreachable` and `unset`: `fee_funding_unknown` with zero authorizations. A request's `ready:true` is ignored.
- **F-2 on REL-014:** on a fresh database at 7,500 lamports, the authorizer issued the grant (fee_slot 1) and then refused to sign it (`fee_funding_shortfall`). It held the reservation until the deadline. On the patched image the same case signs.

## 5. Defects (all fixed at the root in `rel015-fixes.patch`, except G-1, D-1, U-1 and the residuals)

**A-1 (high): the authorizer's spendable ignores realized P&L.**
- `createPostgresAuthorizationStore().reservedTotal` sums open reservations only. A full close deletes the reservation, so the authorizer forgets the cost and the proceeds and returns $1,000 after both the loss and the gain. A partial close keeps $980.
- After the $8 loss it accepted a $993 entry, which over-commits.
- The packet37 test asserted the table with the report helper `spendableCash`, not the authorizer.
- **Fix:** committed cash = open reservations + cost of fully settled holdings − net settled proceeds, all read from `risk_reservation_audit`. Only the settlement function writes that table. The authorizer does not read executor-writable `cash_entry`. New audit columns are `proceeds` and `fee`, and `fomo_auth` gets SELECT on the audit table (in both the roles SQL and the migrate grant block).

**S-1 (high): executor-owned evidence releases an uncertain entry.**
- `fomo_exec` can INSERT into `cash_entry` and `owner_position`, which satisfies the purpose guard. It can then call the SECURITY DEFINER `apply_simulated_settlement` with any proceeds. The exposure is released and a competing run enters.
- ChatGPT said executor-owned close state is not enough.
- **Fix:** entry→`simulated_holding` now also requires a signature on that intent's `risk_authorization`. The authorizer records it from the signer, and `fomo_exec` cannot write there. `apply_simulated_settlement` requires the signed exit authorization `exit:<mint>` and takes its signature as the event id. `settleSimulatedFills` skips unsigned entries, so reconcile does not crash-loop on them.

**F-2 (medium): the consume-time funding recheck counts the grant's own commitment twice.**
- It needs 10,000 lamports for a single 5,000-lamport fee.
- **Fix:** exclude the grant from the "others" sum.

**F-3 (low): a simulated holding keeps its 5,000-lamport fee commitment forever.**
- Its entry was never broadcast, so that fee is not outstanding. Each open holding still permanently reduced fee headroom.
- **Fix:** commitments count only reservations that are not `simulated_holding`. A rel015 test shows the third entry fits once the first becomes a holding.

## 6. Open items (not patched; decisions needed)

**G-1 (blocking for "later run through normal code").**
- `qualification` is keyed by mint with `on conflict (mint) do nothing`, and the freeze trigger forces every `fomo_exec` enrollment of that mint to the first qualification time.
- So a later run opened by `openEntryRun` (`exec:candidate:<id>:<n>`) inherits run A's T0 and is born past its deadline. The packet37 test asserts this (`later.t0 === opened.t0`).
- Separately, `runExecutorOnce` only works `exec:candidate:<candidate id>`, so `:n` runs are never picked up. `admitQualifiedCandidate` and `openEntryRun` have no production caller.
- The packet does not say what a later run's T0 is. If it is its own qualifying decision, qualification must be per opportunity: a run id with its own `qualified_at`, written by the trusted admission path, with the executor queue iterating opportunities. That is a design decision for ChatGPT, not a patch.

**D-1 (low).**
- Executor and authorizer read `EXECUTION_DOMAIN` independently, and nothing detects a mismatch. With executor `alpha` and authorizer default, the authorization lands in `primary` while the executor's eligibility looks in `alpha`. The authorizer still gates correctly.
- Suggest the authorizer return its domain and the executor refuse on a mismatch.

**R-1.** `fomo_exec` can still insert extra `frozen_enrollment` rows with arbitrary ids (T0 is forced correctly). This can inflate enrollment and ITT counts.

**R-2.** Simulated proceeds remain simulator-reported. After the patch they can be stated only once per signed exit, but there is no independent price source in simulation.

**R-3.** Exit intents are `exit:<mint>`, the authorization primary key. After a partial exit, no second exit authorization can be issued for the remaining quantity.

**R-4.** There is no service path that exits a simulated holding (exits select `holding='confirmed'`). The patched probes drive the real authorizer and signer with the same sell message `signSwap` builds.

**U-1.** See section 2.

## 7. Patch `rel015-fixes.patch`

- **Commit:** b8ff07a on `local/rel015-fixes`, on top of f97aa7c. It applies cleanly with `git am` to a fresh f97aa7c checkout, giving tree `6d8cd65a7be63f092a82404ecc056db4ee3fcbba`.
- **sha256:** `65595a3acef560778aebe30d417629ca52b1ab1f46c7b829df8ff1e422730048`, 813 lines.
- **Files:** `infra/sql/fomo-product-roles.sql`, `packages/core/src/db/ingest.ts`, `execution/authorizer.ts`, `workflow/servicePass.ts`.
- **Tests:**
  - New file: `rel015.integration.test.ts` (2 tests).
  - packet37 now drives a real signer and signed exits, and asserts the authorizer's spendable (980 / 972 / 980 / 966 cumulative) plus the forged-settlement refusal.
  - Fixture updates record the signer's signature in packet36, rel008, rel010, rel012.gaps, rel013 and rel014.
- **Checks**
  - On a fresh Postgres 16.14: build, typecheck, eslint and prettier are clean. 104 files and 443 tests pass, except the 4 hostChecks tests that refuse to run in a container. Those pass on the host: 13/13.
  - The unpatched f97aa7c (container) shows the same 4 hostChecks failures.
  - **Negative control:** the patched tests on the f97aa7c code fail 4 of 7: packet37, the rel014 purpose test, and both rel015 tests.
  - A secret scan of the patch is clean.
- **Patched image:** `FROM fomo-rel014:retained` plus the rebuilt `core/dist`, `ingestor/dist` and roles SQL, built offline for acceptance only. Results are in the table above.

## Not done / limits

- The real privileged bootstrap was not run. Only the disposable-container H4 rehearsals ran.
- No real RPC, wallet or registry push.
- `ci-compose-gates.sh` (changed in REL-014 to start a fee fixture) was verified from the CI log, not re-run locally.
- The pinned Postgres image was not on the box before this run, so earlier acceptance runs used another 16.x tag. This run used the compose-pinned `postgres:16.14-bookworm@sha256:64154d0b…`.
