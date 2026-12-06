# Release-readiness packet 40: REL-016 artifact-bound acceptance

Prepared on the box on 2026-12-05, from 4:27 PM to 5:11 PM EST. Nothing was pushed, merged, deployed or posted, and PR #78 is still a draft. The screener and alerter stayed stopped, and `AUTOBUY_MODE=dry_run` was set throughout.

Every service ran in a disposable container on the `--internal` network `fomo-acc40-net`. The containers used the shipped restricted roles, taken byte-for-byte from `infra/sql/fomo-product-roles.sql` at head 696d4c3 (`roles-rel016.sql`, sha256 `22bdb0cc…`), and the real service entrypoints. The RPC endpoint was a local JSON-RPC fixture. No real keys, wallets, endpoints or production data were used. Disposable resources were removed by exact name with no prune, and my `/dev/shm` files were shredded.

Evidence is in `/workspace/fomo-rebuild/acceptance-40/`.

## Verdict

**REL-016 does NOT meet every acceptance requirement.**

These parts pass:
- The artifact is genuine and reproducible.
- The upgrade, the 036 amendment and legacy-backfill paths pass.
- All earlier probes pass, including the packet-39 D1–D6 and U-2 probes.
- The exposure gate passes.
- Quote-backed accounting, duplicate and concurrent settlement, restart, and the partial exit pass.

Even so, I found five exploitable executor-side forgeries and one requirement gap. One forgery is critical and authors $1,000,000 of authoritative proceeds. All six were reproduced on both a fresh and an upgraded database of the shipped image. `rel017-fixes.patch` fixes all six at the root, and the patched build passes everything below. The patch is not pushed. A cloud agent (bc-25138e40-3f39-5c2c-8c51-d16f6f808ff7) has to apply it and produce REL-017.

| # | Severity | Defect on shipped REL-016 (reproduced fresh and upgraded) | Fix in `rel017-fixes.patch` |
|---|---|---|---|
| E1 | critical | Every SECURITY DEFINER function (16 of them) has `search_path=public` without `pg_temp` last, and every role has TEMP on the database. PostgreSQL searches `pg_temp` first for relations when it is not listed. So `fomo_exec` created temp tables named `simulated_outcome`, `exit_leg`, `risk_authorization`, `risk_reservation` and `owner_position`, then called `settle_simulated_outcome('ghost-outcome')`, which returned `t`. The definer read the fakes and wrote to the real tables: `risk_reservation_audit` got `ghost-pos settled_exit 1000000`, and `cash_entry` got proceeds 1,000,000 with a fee of 0. There was no holding, leg, signature or quote behind it (`forge-*-*.out`, F1). | Every plpgsql/sql function in `public` is pinned to `search_path = pg_catalog, public, pg_temp` by a loop that runs on every migrate, so new functions are covered too. `REVOKE TEMPORARY ON DATABASE … FROM PUBLIC` runs in both the migrator and the roles SQL. Definer EXECUTE stays revoked from PUBLIC. |
| E2 | high | The same shadowing defeats the invoker trigger `risk_reservation_purpose_guard`. With temp `cash_entry`, `risk_authorization` and `execution_checkpoint`, an `UPDATE risk_reservation SET purpose='simulated_holding'` by `fomo_exec` turned an unsigned, unfilled entry into a holding (F10). This is a regression of S-1. `fomo_exec` also still held UPDATE on `risk_reservation`. | No TEMP and pinned search_path (E1). UPDATE on `risk_reservation` is revoked from `fomo_exec`, because the definer functions do the transitions. |
| E3 | high | The executor chooses inventory quantity and kind. With direct UPDATE and INSERT on `owner_position` and EXECUTE on `record_fill_marker`, `fomo_exec` inflated a 10-unit holding to 1,000,000 and then `reserve_exit_leg('pos-h', 1000000)` succeeded (F2). It also created a position for a mint it never bought (F3), wrote a 999-unit fill on an uncertain entry (F5), wrote a `confirmed` holding of 42 for another mint (F5b), and inserted a direct 777 fill row (F6). The fixture quote pays proceeds equal to the quantity, so inflated inventory becomes inflated proceeds. | `fomo_exec` keeps only `INSERT (mint, reserved, observed_at)` and `UPDATE (reserved, observed_at)` on `owner_position`. `record_fill_marker` is revoked. The cash guard refuses every executor insert except a zero-amount `attempt` marker. Fills now come only from the quote service (E6). |
| E4 | high | `fomo_exec` could UPDATE `execution_checkpoint` stage and outcome. It rewrote an `ambiguous` checkpoint to `filled`, and `book_simulated_holding` then booked the uncertain entry: cost 5, purpose `simulated_holding` (F4 returned `t`). | `fomo_exec` keeps only `UPDATE (worker_id, recorded_at)` on `execution_checkpoint`. Stage and outcome rows are append-only for it. |
| E5 | medium | `fomo_exec` could UPDATE `cash_entry`. It backdated the fill `recorded_at` by 3 hours (`UPDATE 3`), which moves the 60-minute exit clock (F7). | UPDATE on `cash_entry` is revoked from `fomo_exec`, and the guard also refuses any executor UPDATE. |
| E6 | requirement gap | No service produces a quote-backed fill. The fill that starts the 60-minute clock and sets the inventory can only be written by the executor (`recordFillInventory` → `record_fill_marker` as `fomo_exec`), and no production service calls it at all. The REL-016 service-flow test and the probes use the executor call. So the continuous-flow requirement, "a quote-backed fill … recorded by a service", is not met. | New definer `record_simulated_fill(intent, quantity, observed_at, route, model)`, executable only by `fomo_screen`. It records a fill only for an open entry with a signed authorization and no submitted or ambiguous checkpoint, where quantity ≥ the signed `min_out` and the quote is observed within now−60 s…now+5 s. `recorded_at` is the DB `now()`, and each entry gets one fill. New `runFillQuoteOnce()` runs before `runQuoteOnce` in the screener cycle (`recordQuotedExits`). |

On the patched image, every forgery above is refused (`forge-patched-fresh.out`, `forge-patched-up.out`), and these hold:
- Real state is untouched: one fill (10), HoldMint stays at 10, `ent-u` and `ent-v` stay `entry`, and there is no settlement audit row.
- No role has TEMP.
- 0 definer functions lack `pg_temp` last, and none is PUBLIC-executable.

## 1. Provenance and reproducible build (`step1.out`, `provenance-dist.out`)

- **Archive:** sha256 `8b108dcf274034cd1df0b66c724f06a035f247db90ebf74da7f2c8c229b01a73`. It is identical in the cursor store and in my copy, and I re-hashed it at the end.
- **OCI image:**
  - index `68c298412e52e7736f6438a8df568674bb5b72858e3248f6e3a5cfbde18c432c`; 9 blobs, 0 bad
  - config `650e141b5498a655969f6149ec942c7ac51af7943b89a1639dab52521dba6191`
  - linux/amd64, user `node`, created 4:19:42 PM EST
  - loaded as `fomo-rel016:retained`
- **GitHub records** (read through the GitHub tools):
  - Run 47570233074: push on `cursor/acceptance-1-8ff7`, attempt 1, success, created 4:16:34 PM EST.
  - Head `696d4c36fba7d66de871b67f35df4c7c9eff8826`, tree `051992bc…`, parent 57914fe.
  - Jobs verify (145831147078) and compose-gates (145831146890) both succeeded.
  - Artifact 15954730527: 83,034,142 bytes, not expired, bound to the run and head.
- **Handoff checks:** they match both by provenance id and by numeric id plus the GitHub record. Metadata reports schema `036_startup_halt` and preserves the REL-007 records. All 10 negatives stop:
  - no record
  - id 999
  - REL-015 record
  - wrong head
  - other run
  - expired
  - wrong id
  - wrong run id
  - REL-015 archive
  - REL-015 handoff
- **Reproducible build:** I built `git archive 696d4c3` in the pinned `node:22.23.4-bookworm-slim@sha256:5ec23b7c…`.
  - Outside node_modules, all 1,246 files under `/app` are identical (dist 964, non-dist 282), with 0 differing and 0 missing.
  - In node_modules, 1,770 files are identical and 1 differs: `.package-lock.json`. That is npm's install-state file, which differs because the image prunes to production dependencies.
- **Tests at head:** 105 files and 453 tests, matching CI. On the box the full suite passes apart from the 4 container-only `hostChecks` cases, which pass 13/13 on the host.

## 2. Upgrade, amendment and the PUBLIC EXECUTE / search_path audit (`upgrade*.out`, `audit.sql`, `forge-*.out`)

- **90-intent upgrade from the 6555907 baseline:** 37 migrations, 83 tables, intent hash unchanged, no invalid constraints or indexes. A second migrator run is a no-op. This is the same on the patched image (`upgrade-patched.out`).
- **036 amendment paths** (REL-011, 012, 013, 014 and 016 → REL-016): all `rc=0`, intent hash unchanged, `entry_deadline` present.
  - The raw schema diff against the direct upgrade showed 29 lines of `GRANT … TO fomo_*`. That is an ordering artifact: the direct-upgrade database was migrated before the product roles existed in the cluster, and the migrations only grant to roles that exist.
  - I re-checked against a direct upgrade made after the roles existed. Only 8 column-order lines differ, from `ALTER TABLE … ADD COLUMN` ordering, with no grant or definition differences.
- **Legacy ownership** (L1–L9):
  - L1 maps.
  - L2–L7 stop with the remediation text, and the report survives.
  - L8 passes.
  - L9 (remediated rerun) passes, and the report row shows `resolved`, so U-2 is fixed in REL-016.
- **Upgrade-exposure** (REL-012 run A → REL-016 run B on the same mint): run B is refused with `exposure`.

**Audit:**

| | Shipped fresh | Shipped upgraded (REL-015→016, and 90-intent) | Patched fresh | Patched upgraded |
|---|---|---|---|---|
| SECURITY DEFINER functions | 16 | 16 | 17 (+`record_simulated_fill`) | 17 |
| definer with PUBLIC EXECUTE | none | none | none | none |
| definer with no search_path | none | none | none | none |
| search_path value | `public` | `public` | `pg_catalog, public, pg_temp` | same |
| **definer with pg_temp not last** | **16** | **16** | 0 | 0 |
| **TEMP on database (all 5 roles)** | **true** | **true** | false | false |
| CREATE on schema public | false | false | false | false |
| non-definer functions executable by PUBLIC | 6, all trigger functions, which cannot be called directly (`fomo_notify_admission`, `fomo_notify_intent`, `risk_reservation_purpose_guard`, `qualification_immutable`, `simulated_outcome_immutable`, `cash_entry_executor_guard`) | 6 | 6 | 6 |
| `fomo_exec` table writes | includes `cash_entry:I/U`, `owner_position:I/U`, `execution_checkpoint:I/U`, `risk_reservation:U` | same | `cash_entry:I` (guarded), `owner_position:U(reserved, observed_at)` + `I(mint, reserved, observed_at)`, `execution_checkpoint:I` + `U(worker_id, recorded_at)`, no `risk_reservation` | same |

## 3. Executor-side forgeries tried (shipped, then patched)

Each attempt ran as `fomo_exec` against a migrated database with the shipped roles. Scripts: `forge-setup.sql`, `forge-temp.sql`, `forge-exec.sql`, `forge-trigger.sql`, `forge-run.sh`.

| Target | Attempt | Shipped | Patched |
|---|---|---|---|
| cash | insert proceeds / cost / release / correction / negative fee | refused (guard) | refused |
| cash | insert a fill row of 777 | **written** | refused |
| cash | backdate fill `recorded_at` by 3 h | **UPDATE 3** | refused (no UPDATE) |
| cash | settle a ghost outcome through temp-table shadows | **1,000,000 proceeds + audit row** | refused (no TEMP; pg_temp last) |
| quotes | insert or alter `simulated_outcome`, call `create_simulated_outcome` | refused | refused |
| quotes | inflate `owner_position` so the fixture's proceeds (= quantity) grow | **1,000,000 units, exit leg reserved** | refused |
| quotes | settle a second outcome for a settled leg, or a different-size outcome | refused / unresolved `quantity` | same |
| qualifications | insert `qualification` or `phasec_candidate`, call `qualify_run`, change T0 or enrollment | refused | refused |
| holdings | `record_fill_marker` 999 on an uncertain entry; `confirmed` 42 on another mint; position for an unbought mint | **written** | refused |
| holdings | rewrite ambiguous checkpoint → filled, then book | **booked (cost 5)** | refused; book returns `f` |
| holdings | purpose update entry→simulated_holding, directly or via trigger shadows | **converted via shadows** | refused (no UPDATE; no TEMP) |
| signatures | update `risk_authorization` signature; insert `execution_receipt`; alias an exit leg to the entry's signature; write audit rows | refused | refused |
| signatures | sign before due, or for another account, domain or cluster (authorizer and signer) | refused before any write (`due-gate`, `mismatch-nowrite`) | same |

## 4. Transitions, earlier probes and exposure gate

- **Packet 36–38 probe set** (14 cases: deadline jump, transit, forged, null; R1 crashes; refuse race; lease renew, stop, revive; uncertain queue; completion restart; P1; ITT): **14/14 PASS** on shipped and **14/14 PASS** on patched.
- **Exposure gate** (8 cases: uncertain block, domains, halt on a later run, other mint, race, race across workers, restart, terminal-eligible): **8/8** on shipped and **8/8** on patched.
- **Packet-39 probes, including D1–D6 and U-2** (16 cases): **16/16 PASS** on shipped and **16/16 PASS** on patched. They cover:
  - e2e and pnl-open, pnl-loss, pnl-gain, pnl-partial
  - forge-proceeds
  - quote-unresolved
  - leg-identity
  - outcome-dup (D2)
  - leg-alias (D3)
  - due-gate (D1)
  - mismatch-nowrite (D5)
  - exec-rights
  - starve and exit-horizon (D4)
  - domain-config

  `probe40-*.out` holds these results. I made three probe adjustments, all documented in `probe/p40.mjs`:
  1. REL-016 deliberately reports `true` again for a repeated settle of the same outcome. The probe now accepts `true` or `false` there, and instead checks that exactly 2 proceeds and 2 fee rows exist and that spendable is unchanged.
  2. On patched, the fill comes from `fomo_screen` through `record_simulated_fill` at the signed `min_out` (995,000 base units). Exit sizes scale by K = 99,500.
  3. Qualification is called as `fomo_screen`, not owner.
- **Run-order note:** my first packet-39 run overlapped with my patch edits to the roles SQL in the worktree, so 4 cases were contaminated. I discarded those results (kept as `probe39-rel016-p39-contaminated.out`), pinned `ROLESQL` to the head copy and reran.
- **Regression scripts:** see section 7.

## 5. ChatGPT's continuous flow, with which service produced each record

**Probe `e2e` (real executor, authorizer and signer services; `fomo_exec`, `fomo_auth` and `fomo_screen` logins):**
- Run A expired, unfilled.
- Run B was qualified by `fomo_screen` through `qualify_run` (origin `admission`). Its T0 did not change on a retry.
- Run B was `scheduled` before it was due and signed in its window (`signed/sig=true/consumed=true`).
- Run C was refused as `expired_unfilled` with no authorization.
- The fill:
  - Shipped: written by `fomo_exec:recordFillInventory` (E6).
  - Patched: written by `fomo_screen:record_simulated_fill`, state `recorded`, row `simulated-fill:run-b:…`.
- Partial exit: leg 1 sold 4/10 (patched: 398,000), and leg 2 sold the remaining 6/10 (597,000).
- Outcomes `o-leg1` and `o-leg2` have origin `quote`. Settlement ran as `fomo_exec` through the definer `settle_simulated_outcome` (audit `settled_exit`).
- Spendable went 1000 → 995 (entry) → 1001 (partial +6) → 1012 (+11). The report shows 1012, the same on both images.
- Duplicate and restarted settles changed nothing: cash rows were exactly fee 2, proceeds 8, fee 1, proceeds 12. The final quantity is 0 and the reservation is released.
- In this probe the outcome rows were written by an owner fixture standing in for the quote service.

**Vitest `rel016 … qualifies, reclaims, signs, quotes and settles through the services`** (patched; the fully service-driven version, run 3×, all green):
- `PhaseCRepository(fomo_screen).insertCandidates` qualifies the run (origin `admission`). `fomo_exec` cannot call `qualify_run`.
- Worker A schedules. Worker B sees `idle` while A's lease is live. A dies (its lease expires), B reclaims with the same mint and T0 unchanged, and A comes back to `idle`.
- B signs in the window (`submission_boundary_held`, submit false).
- `fomo_exec` cannot record the fill. `runFillQuoteOnce(fomo_screen)` gives `{filled:1}`, then `{filled:0}`.
- There is no exit before fill+60 min. At exactly persisted fill `recorded_at` + 60 min + 1 s, the exit leg is signed.
- `runQuoteOnce(fomo_screen)` creates the outcome (origin `quote`). `fomo_exec` cannot call `create_simulated_outcome`.
- Two concurrent `fomo_exec` settles return `[true, true]` and book exactly 1 proceeds row. A third settle is unchanged. A second quote for the leg creates nothing.
- Migrator restart leaves 0 functions with a loose search_path or PUBLIC EXECUTE.
- Timely signing and worker death are also covered by the 14-case probe (lease-stop, lease-revive, r1-consume-crash, r1-persist-crash, completion-restart).

## 6. Partial-exit test (separate)

- `pnl-partial` (sell 4 of 10 for 8 with fee 2) gives authorizer and report spendable 986 on both images, with idempotent duplicate and restart. It refuses a commit of 987 (`reserved_for_exit`) and accepts 986.
- In vitest `rel016 … treats a different exit quantity as a conflict and keeps partial sales on their own legs` (patched), a differing quantity returns `conflict`, and each partial sale gets its own leg.
- `leg-identity` passes on both images: concurrent reservations converge on one leg, there is one signature, there is no oversell (`tooMuch` refused), and the next leg gets a new id.

## 7. Regression scripts

Comparisons ignore timestamps.

- **(a)–(f) controls and transitions** (`PASS_AGO=185`, product roles, real service entrypoints): these include the P1 regression, the S1 deadline inside and outside the window, S1 halt, (b) signed exits surviving two full restarts, (d) D3 membership and ITT under `fomo_report`, egress blocked (`EAI_AGAIN`, internal network), `resolveAutobuyMode(live)` giving `off`, and the restricted-role negatives.
  - Shipped `regress.out` is identical to packet 39's in-window run (`regress-due.out` and `regress-patched.out`) apart from 4 minute-bucket lines.
  - Patched `regress-patched.out` is identical to shipped apart from the same 2 minute-bucket lines.
- **Deadline source** (`deadline-source*.out`): `fomo_exec` cannot update, delete, truncate, upsert or insert `frozen_enrollment`. `fomo_auth` reads only `id, t0`. The only difference on the patch is intended: `fomo_exec` purpose updates now fail with `permission denied` (E2), where shipped gave the trigger's "not allowed".
- **Fee funding through the real executor service** (9 modes): funded, short, mid, error, http503, malformed, noslot, unreachable, unset. Shipped and patched are identical to each other and to packet 39, with `submit_true=0` and `receipts=0` everywhere.
- **(e) $1,000 bankroll, 4 × $5** on shipped (`stack-e.out`): authorizer and report spendable 980, and the 5th uncertain entry is kept and gives 975. This is identical to the packet-39 patched result.
- **Not rerun on the patch:** stack-c and stack-e, because their helper scripts record fills as `fomo_exec`, which the patch refuses by design. The same paths are covered on the patch by the `e2e`, `pnl-*`, `leg-identity` and `starve` probes and by the vitest flow.

## 8. The patch: `rel017-fixes.patch`

- sha256 `d279dc6f87dcf6273ac0e17c5b273ddb5745d54f304a2169a790d34a0bd684d9`, 1 commit on 696d4c3 (tree `4d958a63…`).
- `git am` on a clean 696d4c3 reproduces the tree. The secret scan is clean.
- 8 files, +531/−65:
  - `packages/core/src/db/ingest.ts`: guard, `record_simulated_fill`, search_path/TEMP loop, grants
  - `infra/sql/fomo-product-roles.sql`
  - `packages/core/src/workflow/servicePass.ts`: `runFillQuoteOnce`, fixture `fill()`
  - `packages/core/src/db/phasec.ts`: screener cycle
  - tests: packet37, rel015, rel016 updated; new `rel017.integration.test.ts`
- Gates on the patched tree: prettier, eslint and `tsc -b` are clean. Vitest: 106 files, 456 tests, all pass apart from the 4 container-only `hostChecks` cases, which pass 13/13 on the host (`vitest-patched.log`).
- **Negative control:** the 3 new rel017 tests all fail on 696d4c3 (`negative-control-696d4c3.log`). There, TEMP is created and executor UPDATEs succeed.
- The patched image `fomo-acc40-patched:local` was built `--network none` from `fomo-rel016:retained` plus the patched `packages/core/dist`. The compose files and Dockerfiles are unchanged, so no pin changes are needed.

## 9. Residuals (not defects in the patch; must be handled before any paper run)

- **Fixture quotes in production.** The production screener path still uses `fixtureExitQuoteProvider`, now for both fills and exits. Fixture quotes would become paper outcomes, so it must be replaced by a real quote source before paper trading. It is fine under dry_run.
- **Legacy fee rows.** `run.ts runSimulatedWorkflow` (legacy simulated workflow) writes `fee` cash rows that the guard refuses under `fomo_exec`. It is not on the service path. Remove it or route it through a definer.
- **Where the bound fields come from.** The `bound_*` settlement fields are copied from the exit leg and reservation when the signature is recorded, not parsed from the signed message. This is acceptable while signing is dry-run. Recheck it when real signing exists.
- **Old fill rows.** Fills recorded before REL-017 by `recordFillInventory` stay valid. New fills from the executor are refused.

## 10. Holds and cleanup

- No push, merge, deploy, publish, service restart or production DB write.
- No paper trading, alerts, real or user keys, or paid services. REL-007/008 were not rebuilt.
- Decrypts went only to `/dev/shm`.
- Removed by exact name: containers `fomo-acc40-pg`, `fomo-acc40-pgt` and `fomo-acc40-rpc`; network `fomo-acc40-net`; volume `fomo-acc40-pgdata`; image `fomo-acc40-patched:local`; and `rel-016/imgfs`. My `/dev/shm/acc40-*` and `fomo-acc40.*` files were shredded. No `docker volume prune` was run.
- Images `fomo-rel007` … `fomo-rel016:retained` remain.
