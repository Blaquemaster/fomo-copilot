# Release-readiness packet 42: REL-018 artifact-bound acceptance

Finalized Sat Dec 5, 2026, 9:33 PM EST. Evidence is in /workspace/fomo-rebuild/acceptance-42/.

## Verdict
- **REL-018 (e7662a6) is NOT READY.** It fails several Packet 41 / REL-018 acceptance requirements; findings W1, W2, G3a, G3b, F1, S1 and Q1 are confirmed at runtime on the shipped artifact.
- **rel019-fixes.patch fixes every finding below.** On the patched image, every Packet 41 requirement listed here passed: the source tests (471/471), the running-service G3/G4/fee flow, stack-c/stack-e with injected negatives, the identity and privilege audit, the forgery set, the probes and the legacy-fill cases (see the battery table).
- **Open item: the patch has not been through CI.** It is not on PR #78 or any branch build, so it has no CI run, OCI artifact or provenance. A REL-019 artifact still needs its own artifact-bound acceptance.
- Nothing was pushed, merged, deployed or posted. PR #78 is still a draft.

## Artifact (verified independently)
- Head e7662a6bba4357cd020e3f04e54b142d8fbec743, tree ca89f314abf4ea8146bc9db675f97e7533cb2772.
- CI run 47587633071: verify job 145886306852 (108 files / 464 tests) and compose-gates job 145886307066, both success.
- Artifact 15961586647.
- Archive sha256 28ce32c546cc6eeb7c98b3c19eee472d7cf5ecb0c54c3c5b7146c434bd89d537.
- OCI sha256:5ebf63ec589935e842ebed250560c89c941e6a26a2e7b7d5db6f9666e100c65f, 9 blobs, 0 bad.
- Config sha256:74bbd8d6… = the loaded image fomo-rel018:retained. Schema through 036_startup_halt.
- verify-release-handoff: rc=0 for both id forms, and all 10 negatives were refused.
- Reproducible build: 1276/1276 app files identical. node_modules has 1770 identical files and only .package-lock.json differs.
- Shipped tests: 464/464. In the container, hostChecks fails 4 tests because `git` is missing; on the host it passes 13/13.
- search_path/PUBLIC/CREATE/TEMP audit, fresh and upgraded: PASS. SECURITY DEFINER functions are pinned to `pg_catalog, public, pg_temp` and none is PUBLIC-executable. TEMP and CREATE ON public are false for every product role.

## Findings
| id | severity | finding (shipped REL-018) | runtime evidence | status in rel019 |
|---|---|---|---|---|
| W1 | critical | One shared fomo_exec login, and identity matched with `like 'fomo_exec%'`, so a second worker can take a live lease | w-*.out (gen 1→2). In the probe battery, lease-renew and lease-stop FAIL on shipped: worker B signs during A's live lease | **Fixed**: fomo_exec is a NOLOGIN group with distinct logins fomo_exec_w1/w2 (INHERIT, SET FALSE). Identity is group membership, and a spoofed worker_id is refused with 42501 |
| W2 | critical | Every migrate re-grants direct writes to execution_claim/park and the checkpoint worker_id | w-*-remigrate.out | **Fixed**: the grant block revokes these writes. Re-migrate audits are identical (pw-*.out) |
| G3a | critical | seed_test_order lets the executor mint order quotes, and the servicePass/migrate test seeding is reachable at runtime | w-*.out | **Fixed**: the function is dropped and the seeding and fallback are removed |
| G3b | high | No trusted writer of entry quotes. The authorizer used the latest unbound reference with no order or min_out check | static + G3 flow | **Fixed**: record_entry_quotes (fomo_screen only) links the reference and order. The authorizer binds server-side and records reference_quote_id/order_quote_id; each order can be used once |
| F1 | gap | fee_component never booked; no sale/partial counterfactual rows | static + flow | **Fixed**: the receipt network fee is booked once as a separate SOL row, and sale counterfactual rows are written in USD with no cash |
| S1 | high | stack-c/stack-e negatives throw unconditionally and are not repeatable | stack-shipped.out | **Fixed**: they use the shipped worker logins and real asserts; reruns are idempotent |
| Q1 | high | A due run with no usable quote returns before its deadline handling and keeps the head of the queue, wedging entries forever | g3-patched-run1.out (480 order_quote_missing passes, later runs never signed) | **Fixed** (a6fc35c): the deadline path always runs, the queue is prioritized, and an authorized intent keeps its bound order. Red→green test |
| Q2 | medium | The quote step skipped a mint whose fresh order was already bound to another authorization | x-domains/domain-config | **Fixed** (1d1e817), red→green test |
| P1 | patch bug | fomo_screen lacked SELECT on qualification for the new quote step | g3 run | **Fixed** (b27a4bc), red→green test |
| N1 | note | The unit of the receipt `fee` has no production writer yet | — | open note (dry_run only; no receipts) |

## Patched-image runtime (fomo-acc42-patched:local sha256:f73f8b28… = fomo-rel018:retained + core dist built from 1d1e817; built with --network none; roles ee4be302…)
- **G3 through the running executor (fomo_exec_w1), authorizer (fomo_auth) and test signer.** The quote step runs as fomo_screen through the real Jupiter adapter against a local HTTP fixture on the --internal network (g3-patched-final.out).

  | SOL/USD | expected L | signed max_spend | decoded inAmount | min_out = ⌊out×0.99⌋ | hash = tx_hash | ed25519 verifies |
  |---|---|---|---|---|---|---|
  | 150 | 133,200,000 | 133,200,000 | 133,200,000 | yes | yes | yes |
  | 200 | 99,900,000 | 99,900,000 | 99,900,000 | yes | yes | yes |
  | 237.123456 | 84,259,905 | 84,259,905 | 84,259,905 | yes | yes | yes |
  | 19.98 | 1,000,000,000 | 1,000,000,000 | 1,000,000,000 | yes | yes | yes |

- **Quote rows:** both rows are recorded_by fomo_screen and linked.
- **Duplicate settlement:** repeat fill and settle runs left fills, quotes, positions and fees unchanged (4/4/4/12).
- **Refusals** (no signature in any case; binder reason shown):

  | presented quote | binder reason |
  |---|---|
  | stale (16 s) | reference_stale |
  | expired | quote_expired |
  | wrong mint | order_quote_missing |
  | wrong currency | reference_wrong_currency |
  | order at the old size (fee/price-driven resize needs a new order) | order_size_mismatch |
  | executor-written (recorded_by fomo_exec_w2) | executor_supplied_quote |

- **No fixed-lamport or cached fallback.** With Jupiter returning 500 there were 33 calls, 0 order rows and no signature. After restore, the same run signed at 133,200,000. Runs past their deadline were finalized expired_unfilled.
- **Fixture refusal:** refused for PAPER_ENABLED=true, AUTOBUY_MODE=live and AUTOBUY_LIVE_CONFIRMED=yes, and when the explicit test flag is missing. The dry-run test fixture has no entry(), so it records 0.
- **G4.** No clock or row manipulation; the executor was paused while the DB clock ran. At DB time deadline + 1.003 s, a quote stamped deadline − 1 s returned **late_quote** and no fill was written. A quote recorded before the deadline was booked by the reconcile service entrypoint (fomo_exec_w2) 3.6 s after the deadline. modeled_fill_at stayed the original quote time (9:13:59.916 PM EST), and the cost row links to the fill.
- **Fees:**
  - Per intent: network 5000 lamports (SOL, signer, authoritative, reserved), plus FOMO counterfactual rows of 0.95 / 0.40 USD (payer counterfactual, not embedded, not authoritative). No row mixes assets, and FOMO rows never touch cash.
  - The receipt is booked once and the ledger fee equals the receipt (stack-e).
  - The versioned fee schedule is fomo-schedule-2026-12-05.1; fomo_fee_usd matches the TypeScript implementation.
- **stack-c/stack-e** (stack-patched-final.out):
  - The positive runs pass and pass again on rerun.
  - With a wrong balance injected, stack-c fails with "fee funding is short of the live reserve" and stack-e fails with "ledger fee 12000 does not match the receipt".
  - With a duplicate signature injected, both fail with "intent has 2 signatures".
  - An unknown inject errors.
- **Worker identity, fresh and upgraded (REL-017→REL-018→rel019), before and after a re-migrate** (pw-*.out):
  - fomo_exec cannot log in.
  - w1 cannot SET ROLE to w2, fomo_exec or fomo_auth.
  - Direct claim, park and checkpoint writes are denied.
  - seed_test_order is absent.
  - w2 gets other_worker on w1's live lease, and a spoofed id raises.
  - A lapsed lease goes to the replacement at gen 2, and a stale-generation finalize is refused.
  - T0 is kept and cannot be moved.
  - Upgrade note: the roles file is applied after migrate, as documented. If it is applied before migrate it stops at record_entry_quotes, and migrate's own revokes still secure the database.

## Regression battery (shipped vs patched)
Final battery on the latest patched image f73f8b28 (b42-pf.log, 9:14 to 9:28 PM EST) next to the shipped artifact fomo-rel018:retained (b42-sh.log and the *-42sh-* files). The $5-era probe constants are scaled to REL-018's $20 entries (p39r/p41r), and each executor pass first runs a stand-in quote service: fomo_screen through record_entry_quotes on patched; the owner inserts the same pair on shipped.

| set | shipped REL-018 | patched (final) |
|---|---|---|
| Forgery set E1–E6 / F1–F10 plus the Packet 41 INSERT/upsert/create/temp-shadow variants, fresh and upgraded from REL-017 (forge-{sh,pf}-{fresh,up}.out) | every forgery denied | same outcomes, line for line, as the worker login |
| Legacy executor-written fills, REL-016→upgrade (b42-legacy-*.out) | PASS | PASS |
| jup-flow, jup-refuse, late-fill | 3/3 | 3/3 |
| 14 probes (dl-*, r1-*, refuse-race, lease-*, uncertain-queue, completion-restart, p1, itt) | **12/14**: lease-renew and lease-stop FAIL because worker B signs during A's live lease and the two workers are indistinguishable (W1) | **14/14** |
| 8 exposure probes | 8/8 (scaled) | **7/8 PASS, 1 note**: x-race's safety condition holds for all 6 mints (exactly 1 authorization and 1 reservation per mint). For one mint, the losing requests were refused with quote_reused instead of exposure_open, because the probe raced its own quote stocking. This is refusal-reason order only and allows no extra entry. It passed 8/8 on the previous patched build. |
| 16 Packet 39/41 probes (e2e, pnl-*, forge-proceeds, quote-unresolved, leg-*, outcome-dup, due-gate, mismatch-nowrite, exec-rights, starve, exit-horizon, domain-config) | 16/16 (scaled) | **16/16** |

## Patch
- /workspace/fomo-rebuild/rel019-fixes.patch: 5 commits, e7662a6..b329fbd (524eebd, b27a4bc, a6fc35c, 1d1e817, b329fbd), on local branch local/rel019-fixes. sha256 **6ee4cfb43613008a922b9292ffa9419d2d9e9e7a1ab5d144ccdbb603342d7313**.
- `git am` applies cleanly on e7662a6 and the resulting tree equals HEAD.
- Secret scan: none of the acceptance secrets appear in the patch, and a regex scan for private keys, tokens and URL credentials found nothing. Only test fixture passwords remain (password1, other-password).
- Gates at b329fbd (pinned node container): tsc -b OK, eslint OK, prettier OK. Tests at b329fbd: 467/471 in the container. The 4 failures are hostChecks, which needs git and passes 13/13 on the host, so **471/471** (vt-b329fbd.out, hostchecks-b329fbd.out).
- Negative controls failed as expected:
  - re-adding the claim grant, the LIKE identity check and the skipped executor check (vt-negctl.out);
  - removing the qualification grant (vt-screen-red.out);
  - removing the queue fix (vt-wedge-red.out);
  - removing the bound-order filter (vt-reuse-red.out).
- The patched image was built from 1d1e817. b329fbd changes formatting only.
- Next step: the parent should dispatch the patch to cloud agent bc-25138e40-3f39-5c2c-8c51-d16f6f808ff7 for a branch/draft-PR build. PR #78 stays draft.

## Environment note
The box user is not in the `docker` group (socket root:docker 0660), so plain `docker` returns permission denied. All docker work used `sudo -n docker`. Group membership was not changed.

## Holds kept
Nothing was pushed, merged, deployed or published. No service was restarted and nothing was written to a production DB. Screener and alerter stayed stopped and AUTOBUY_MODE=dry_run. No paper or live trading, no real keys (test signer only), no new paid services. REL-007 through REL-018 images were untouched and nothing was rebuilt. Decrypts went to /dev/shm only. Cleanup used exact names with no prune.
