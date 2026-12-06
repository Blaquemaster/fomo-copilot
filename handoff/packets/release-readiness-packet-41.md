# Release-readiness packet 41: REL-017 artifact acceptance

Prepared by Grok Bot for Arvin Morgan, Saturday 2026-12-05, 17:49–18:45 EST. The run was interrupted at 18:39 EST. Every check below was already recorded for this exact artifact (archive feb32256…, OCI f2a28e90…), so none was repeated. Nothing was pushed, posted, merged, deployed or published. PR #78 is still a draft.

## Verdict

**REL-017 does not meet every acceptance requirement.** The artifact is authentic and reproducible, and every earlier probe and forgery is still refused. Four defects remain open on the artifact:

- **G1:** the declared primary fill is outAmount, but the shipped artifact books otherAmountThreshold as its only inventory.
- **G2:** exit proceeds are written to the USD ledger in SOL, and pool fees are charged a second time in raw token units.
- **G4:** a late fill worker can record an on-time fill.
- **G5:** a legacy executor-written fill whose note claims provenance can exit and book proceeds.

`rel018-fixes.patch` fixes G1, G2, G4 and G5 at the root. Even with the patch, one blocker remains open by design: **G3.** Every simulated entry signs a fixed 1,000,000 lamports but books $5 or $20 of USD cost, so returns on allocated cash mean nothing until entry sizing (and the preregistered FOMO fee schedule) is tied to the signed input.

## Artifact under test

| Item | Value | Verified |
|---|---|---|
| Head / tree | c61554a22794463dfad2f416d5205607d65b4dce / d7111e25… (parent ee3d8f1) | GitHub commit record |
| CI run | 47578101559, push on cursor/acceptance-1-8ff7, attempt 1, success. Created 17:39:17 EST, updated 17:46:34 EST | GitHub run and jobs record |
| Jobs | verify 145856041362 success; compose-gates 145856041159 success | GitHub jobs record |
| Artifact | 15957262786, 83,068,335 bytes, not expired, bound to the run and head | GitHub artifact record |
| Archive | sha256 feb322566f6f112296685fe3a4c08f24e560bd17cdb46855a834020dc50fde4e | re-hashed at start and at cleanup |
| OCI index / config | sha256:f2a28e90…c4a0 / 14f31622a810…6192, 9 blobs, 0 bad, 7 layers, created 17:42:19 EST, user node | skopeo load, blob re-hash |
| Base | node:22.23.4-bookworm-slim@sha256:5ec23b7c… | image config |

**CI test counts.** The GitHub verify log is truncated, so I re-ran the suite on c61554a myself: 107 files and 459 tests. In the pinned node container, 455 pass. The other 4 are hostChecks tests, which need `git` and fail only in the container; all 13 hostChecks tests pass on the host. `tsc` exit code is 0.

## Acceptance results

| # | Requirement | REL-017 shipped | With rel018 patch |
|---|---|---|---|
| 1 | Provenance | handoff matches run, artifact, archive and digest (both id forms, rc=0); all 10 negatives refused (rc=1, REL-016 used as the other release) | n/a (patch not built in CI) |
| 2 | Reproducible build | `git archive c61554a` + `npm ci` + build compared with the image app files: 1261 identical (976 dist, 285 non-dist), 0 differing, 0 missing. node_modules: 1770 identical, 1 differs (`.package-lock.json`, npm metadata) | — |
| 3 | Upgrade (90 legacy intents) and 036 amendment paths | intent hash unchanged. Amending from rel011–rel017 gives schema_diff 0, except rel014 (4) and rel015 (8), which are column order only (bound_mint/fee_commit_lamports, origin/recorded_at). Legacy ownership L1 maps; L2–L7 stop with a report; L8 passes; L9 resolves. Run B with exposure is refused | migrate + roles OK, fresh and upgraded from REL-016 |
| 4 | search_path / PUBLIC / CREATE / TEMP audit, fresh and upgraded | 18 SECURITY DEFINER functions: none executable by PUBLIC, all `search_path=pg_catalog, public, pg_temp`, temp_not_last 0. TEMP false for every role; public CREATE false | identical on fresh and upgraded |
| 5 | Legacy executor-written fills, with and without provenance (REL-016 DB, then upgrade) | **FAIL (G5).** No provenance: no exit, exposure kept. Forged `provenance=quote` note with no quote record: exit leg signed, outcome created, proceeds 5e-9 and fee 12 booked, holding reservation released. Unbooked entry with the note: not booked | **PASS.** No legs, outcomes or proceeds; 0 booked; all 3 reservations and all 5 cash rows kept |
| 6 | Prior probes as regressions | 14/14 packet-37/38 cases, 8/8 exposure cases and 16/16 packet-39 cases pass (FILL_VIA=service through the real adapter) | 14/14, 8/8, and 16/16 packet-39 cases. The first patched run of e2e, quote-unresolved, leg-identity and outcome-dup failed only because of the harness: it scaled exit sizes by the threshold instead of the booked fill (inventory is now outAmount), and the run competed with the stack runs for fomo_exec connections. After the harness scaled by the booked fill, all 4 PASS on the patch (probe41b-patched-p39b.out). For shipped, threshold equals the booked fill, so its 16/16 stands |
| 7 | Packet-40 E1–E6 forgeries and new INSERT, upsert and temp-shadow variants | All refused (detail below) | Identical. The exit-leg forge is now refused earlier with "no quote-backed fill" |
| 8 | stack-c and stack-e on the service path | See [stack-c and stack-e on the service path](#stack-c-and-stack-e-on-the-service-path) | Same, with inventory = outAmount |
| 9 | Continuous flow through service entrypoints, varied prices and quantities, real Jupiter adapter against a local HTTP fixture | **FAIL (G1, G2).** Spendable 1000 → 960 → **−7744.99** | **PASS.** 1000 → 960 → 960.001049; proceeds in USD; fee 0 |
| 10 | Fixture refused in paper and live configs; no fabricated fallback | PASS. HTTP 500, malformed body, missing threshold, wrong inAmount echo and no endpoint all give filled 0. The fixture is refused under PAPER_ENABLED, AUTOBUY_MODE=live and AUTOBUY_LIVE_CONFIRMED, and without the test flag or source. The screener's recordQuotedExits under a paper config throws "fixture quotes are refused for paper and live configs" | PASS. Also, with no SOL→USDC quote there is no outcome |
| 11 | A late fill worker cannot manufacture an on-time entry or restart the clock | **FAIL (G4).** A worker restarted after the deadline is refused. The same worker passing its stale cycle clock (deadline − 5 s) recorded the fill: quote_observed_at 22:59:08Z = 17:59:08 EST, persisted 17:59:28 EST, which is 15 s after the 17:59:13 EST deadline | **PASS.** Both refused, no quote row, reservation stays `entry`, no exit legs |
| 12 | Deadline source, controls, fail-closed and fee-funding regressions | deadline-source: every executor write to frozen_enrollment refused, and fomo_auth reads only id/t0. regress37 (PASS_AGO=185) sections a/s1/d/m/f: control modes park or hold, S1 window inside → signed and outside → expired_unfilled, D3 enrolled=6 unchanged by a simulated run, minute gaps kept, fail-closed startup → signing_halt, autobuy resolves to off, egress EAI_AGAIN, restricted-role negatives refused. fee-service: funded → signed once; short, mid, error, 503, malformed, noslot, unreachable and unset → no authorization; submit=true never | Output identical to shipped (only times and mints differ) |

## The item flagged by the user: declared primary fill model

The preregistration (`docs/experiment-v2-preregistration.md`) sets the primary fill model:

- Entry is "signal time plus 180 seconds … with a fresh quote" (line 43).
- "Jupiter `outAmount` already includes pool fees. Those fees are not subtracted again" (line 73).
- Return is on $20 of allocated cash (lines 61–71).

So the declared primary fill is the quoted `outAmount`. `otherAmountThreshold` is the slippage floor, and it may only appear as a labeled sensitivity.

**Finding: in REL-017 the threshold is effectively primary.** The cloud agent's description ("inventory is set to otherAmountThreshold and labeled a sensitivity") is accurate about the code. The label is cosmetic.

- `jupiterQuote.ts` `fill()` returns `quantity = otherAmountThreshold`.
- `record_simulated_fill` writes `cash_entry.amount = p_threshold` and `owner_position.quantity = p_threshold`. The note reads `sensitivity=otherAmountThreshold`.
- `book_simulated_holding` requires `simulated_quote.other_amount_threshold = cash_entry.amount`.
- Exit legs sell the threshold quantity.
- `outAmount` is stored only on the quote row and never feeds inventory, proceeds or returns. No primary-model row exists alongside it.

Evidence (jup-flow, shipped):

| Run | Quote out / threshold | Booked fill | Position | Exit leg |
|---|---|---|---|---|
| X | 1,000,000 / 995,000 | 995,000 | 995,000 | 995,000 |
| Y | 2,500,000 / 2,487,500 | 2,487,500 | 2,487,500 | 2,487,500 |

`primaryIsThreshold = true` for both runs.

The patch books `outAmount` as the fill. The threshold still has to meet the signed min_out, and it stays on the quote row and in the note (`fill_model=quoted_outAmount … sensitivity_floor_otherAmountThreshold=…`). On the patch: fills 1,000,000 and 2,500,000; positions and legs the same; `primaryIsThreshold = false`.

## Defects

| ID | Severity | Defect | Root cause | Status |
|---|---|---|---|---|
| G1 | High (user-flagged) | The threshold is the only inventory; the declared primary outAmount is discarded | adapter `fill()` quantity, `record_simulated_fill`, the book check | **Fixed** in ef3ac90 |
| G2 | Critical (accounting) | Exit proceeds are booked as SOL (`outAmount/1e9`) in the USD ledger, and the fee is a sum of raw feeMint units (2,487 and 6,218 "dollars"). Shipped spendable ends at −7744.99 after two $20 runs. Pool fees are also charged again, contrary to the preregistration. The cloud agent's own unit test asserts `proceeds = 2500/1e9` | adapter `quote()` | **Fixed** in ef3ac90: proceeds come from a SOL→USDC quote of the quoted lamports (USDC 6 decimals). With no USD quote there is no outcome. Outcome fee is 0; the pool fee (amount:mint) is kept in model_version as evidence. Fill fee_amount is evidence only |
| G4 | High | A stale fill worker can stamp a quote with its cycle `now`. Any stamp up to 60 s old is accepted, so a quote fetched after the entry deadline can be recorded as on time | adapter `observedAt = input.now`; 60 s look-back in `record_simulated_fill` | **Fixed** in ef3ac90: stamp taken when the response arrives; DB accepts stamps between clock_timestamp() − 15 s and + 5 s |
| G5 | High | Legacy (pre-REL-017) executor-written fills with a `provenance=quote` note start exits, get quote outcomes and proceeds, and release the holding reservation. A note is not provenance; REL-016's executor could write any note | `nextSimulatedExit` matched `note like '%provenance=quote%'`; `reserve_exit_leg` had no provenance check | **Fixed** in b588d44: the exit pass and both `reserve_exit_leg` overloads require a fill that matches a `simulated_quote` row (out_amount = amount) signed with the entry authorization's signature. The executor gets read-only SELECT on simulated_quote |
| G3 | Blocker (design) | Every entry signs a fixed 1,000,000 lamports (`servicePass.ts` buildDryRunSwap) while reserving and booking `reservationUsd: 5` (the probes use 20; the preregistration says $20 including fees). No FOMO entry or exit fee from the schedule is booked (`record_legacy_fee` is zero-only). On the patch the accounting is in one unit, but two $20 runs return $0.0006 and $0.000449 | entry sizing is a placeholder, not derived from the allocation | **Open, not patched.** The fix needs a decision on where the SOL/USD sizing price comes from (for example a recorded SOL→USDC quote bound by the authorizer so that max_spend = lamportsForUsd(allocation − entry fee)), plus booking entry and exit FOMO fees with fomoFeeUsd. This changes the signed-message binding, so I did not guess at it |
| R-lease | Residual | All workers share one executor DB role, which can update `execution_claim` and insert `reserved` checkpoints during another worker's live lease. Per-worker lease ownership is cooperative against a forging executor. Bounded: the authorizer and signer issue one grant per intent, and every forgery battery case still ends with no extra signature or fill | shared role | Reported, not patched |
| S-stub | Low | `scripts/acceptance/stack-c.sh` and `stack-e.sh` in c61554a print a note and `exit 0`; they assert nothing and no workflow calls them | placeholders | Reported. Coverage comes from the integration tests and these probes |

Observation, not a defect: an entry refused for fee shortfall (`above_max_fees`) is terminal, and it is not retried after the fee is restored. This is the same on both images, and it is consistent with "stays enrolled as an unfilled opportunity."

## Forgery battery (shipped roles, fresh and upgraded-from-REL-016; identical on the patch)

**Refused:**

- E1–E5: `settle_ghost` = f; F4 = f; HoldMint stays at 10; ent-u and ent-v stay `entry`; exactly one fill.
- New INSERT variants: a checkpoint inserted as filled, as submitted, or as signed with a forged or another intent's signature; a zero-amount fill.
- Upserts: checkpoint (permission denied); owner_position quantity or holding.
- Lease: a worker_id update during a live lease.
- simulated_quote INSERT, UPDATE and DELETE; `record_simulated_fill` called by the executor.
- CREATE TABLE, SCHEMA or FUNCTION.
- Temp-shadow variants: temp table or temp view; a search_path change followed by settle (f).

**Allowed for the executor, and harmless as tested (nothing downstream acts on them):**

- A new `reserved` checkpoint during another worker's lease (R-lease).
- A `failed/rejected` checkpoint next to the ambiguous one; N1 expire = f, N2 book = f.
- A checkpoint `recorded_at` update; no decision reads it.
- Zero-amount attempt rows, including one with a provenance note.
- `record_legacy_fee`, which can only write a fee of 0.

## stack-c and stack-e on the service path

The old helper scripts wrote fills as `fomo_exec`, which is now refused. So:

- Fills go through the screener's own path: `PhaseCRepository.recordQuotedExits`, run as `fomo_screen`, through the real Jupiter adapter (`JUPITER_QUOTE_BASE` → local fixture).
- Holdings are booked by the running reconcile service.
- Entries are signed by running executor, authorizer and signer services.

**stack-e** (shipped and patch): $1,000 bankroll, 4 × $5 entries.

- Spendable is 980 after the signed entries and after the screener fill pass.
- After the reconcile service: 4 `simulated_holding` reservations, 4 cost legs totalling $20, spendable 980.
- Unchanged after a reconcile restart and after an executor, authorizer and signer restart.
- An uncertain 5th entry (submitted/ambiguous) gets no fill and keeps its reservation, so spendable is 975.
- Inventory: 3,980,000 on shipped (threshold) and 4,000,000 on the patch (outAmount).

**stack-c** (two running executor services, shipped and patch):

- Under signing_halt nothing is authorized.
- After the switch to open, the entry is signed exactly once by one worker; the other reports `other_worker`.
- With fee shortfall (max_fee = −1) the result is reserved then failed/rejected, and no signature.
- Containers never restarted, and every intent has exactly 1 signature.

The zero-bankroll exit and exit queue progress need the 60-minute horizon after a quote-backed fill. They are covered by the clock-driven probes `exit-horizon`, `starve`, `e2e` and `leg-identity` (all PASS) rather than by the live stack.

## Patch: rel018-fixes.patch

- File: `/workspace/fomo-rebuild/rel018-fixes.patch` (copied to the store), sha256 `f5e2060c080a326c8d25b2ec7e6f3e36c22410f250b78f3c152361b180befd32`.
- Base: c61554a. Two commits: ef3ac90 (G1, G2, G4) and b588d44 (G5).
- Size: 10 files, +227/−76. Files: jupiterQuote.ts, servicePass.ts, ingest.ts, infra/sql/fomo-product-roles.sql, and tests.
- `git am` onto c61554a gives the same tree as the local head: 2eaacd3fddcd392b89867bc71ae93223589e34da (0e8e02fa… after the first commit alone). The secret scan is clean.
- **Checks:**
  - prettier, eslint (`npm run lint`), `npm run typecheck`: all pass.
  - Full vitest on a fresh database: 455/459 in the container; the 4 hostChecks tests fail there only for lack of `git` and pass 13/13 on the host.
- **Negative control:** the new and changed tests, run against c61554a source, fail 4 tests: inventory 995,000 ≠ 1,200,000; a stale stamp accepted as "recorded"; the fixture 101 ≠ 100; quantity 2400 ≠ 2500. The G5 test, run against ef3ac90 source (before the G5 fix), fails with `expected ['exit-leg:pos-legacy:1'] to deeply equal []`.
- **Probe re-runs on a patched image** (`fomo-acc41-patched:local` = REL-017 image + rebuilt core dist, built with `--network none`, local only):
  - jup-flow, jup-refuse, late-fill and legacy-check: PASS.
  - Forgeries on fresh and upgraded databases: identical to shipped.
  - 14/14, 8/8 and 16/16 regression probes: PASS.
- **Note for CI:** ingest.ts function bodies changed, so the packaged migration registry or handoff metadata must be regenerated by the normal CI build. Nothing here was hand-edited.

## Hard holds

- Kept: no push, merge, deploy, publish, service restart or production DB write. Screener and alerter stay stopped; AUTOBUY_MODE=dry_run.
- Not used: no paper trading or alerts, no real or user keys (test signer only), no live trading, no paid services.
- Not touched: REL-007 and REL-008 were not rebuilt.
- Data and cleanup: decrypts went only to /dev/shm and were shredded. Cleanup was by exact name, with no `docker volume prune`.
- Reports: no secrets and no production records.

## Cleanup (18:41 EST, by exact name, no prune)

- **Containers removed:** fomo-acc41-pg, -pgt, -rpc, -jup and -jup2, plus the interrupted auto-named probe container `magical_dubinsky` (fomo-rel017:retained, p41.mjs CASE=e2e). The stack containers had already been stopped by stack-down.
- **Network, volume and image removed:** network fomo-acc41-net, volume fomo-acc41-pgdata, image fomo-acc41-patched:local.
- **Decrypts:** /dev/shm/acc41-baseline.sql, fomo-acc41.pgpass, fomo-acc41.rolepw, acc41-st and acc41-at were shredded. No acc41 files remain in /dev/shm.
- **Files removed:** rel-017/imgfs, acceptance-41/patched-ctx, and the repo test logs.
- **Kept:** fomo-rel007 through fomo-rel017:retained are all present. The archive re-hash matches feb322566f6f…0fde4e.
- **Worktree:** repo-rel017 stays on local branch local/rel018-fixes with two local commits that have not been pushed.

Evidence: /workspace/fomo-rebuild/acceptance-41/*.out, including probe41-shipped-new, probe41b-patched-new, probe41b-patched-p39(b), legacy-fills-{shipped,patched}, forge-{shipped,patched}-{fresh,up}, stack-{c41,e41}-{shipped,patched}, fee-service-*, regress-*, deadline-source-*, step1, provenance-dist, upgrade*.
