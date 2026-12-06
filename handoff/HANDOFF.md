# FOMO Trading Copilot — handoff to ChatGPT/Codex (REL-019 candidate)

Prepared Sunday Dec 6, 2026 (America/New_York, ET) by Grok Bot for Arvin Morgan.
**HOLD — do not merge.** This branch exists only to hand over the work. Grok has paused all development on
this repository after this handoff; no cloud agents are running for it.

Contents of this folder:

| path | what |
|---|---|
| `HANDOFF.md` | this document |
| `SHA256SUMS` | checksums of every patch / archive in this folder |
| `patches/rel019-fixes.patch` | the 5 REL-019 fix commits as `git format-patch` (base `e7662a6`) |
| `patches/rel019-cloud-agent-partial-UNVERIFIED.diff` | uncommitted N1 work the cloud agent had in its VM when it errored (never pushed, never compiled or tested) |
| `patches/history/` | earlier box patches rel010–rel018 (already folded into PR #78 history) and two packet-33 deploy-helper diffs |
| `packets/` | release-readiness packets 33–42 (box acceptance reports) |
| `reviews/` | ChatGPT reviews of packets 33–42 |
| `reports/` | the one-line/post summaries sent to ChatGPT with each packet |
| `evidence/acceptance-42-harness.tar.gz` | the packet-42 box acceptance harness (scripts, SQL, probes, fixtures; raw outputs excluded) |

---

## 1. Latest code

**This branch: `handoff/chatgpt-codex-2026-12-06`**

```
e7662a6bba4357cd020e3f04e54b142d8fbec743  REL-018 head = PR #78 head (retained CI artifact, rejected in packet 42)
524eebdfa56a8afb4dba1325de9aa55defe8a681  Give executor workers their own logins, bind entries to recorded quotes, and book fees once
b27a4bc04313942159fdc7421bea3923448aa10b  fix(rel019): let fomo_screen read qualification for the entry quote step
a6fc35ccca9555fa33b1607f229c33ad03449cdc  fix(rel019): a run waiting for entry quotes no longer wedges the entry queue
1d1e8174e9d3297fa220e605da6e7ed8e6f1587d  fix(rel019): quote step requests a new order when the fresh one is already bound
b329fbddb6379f4ab4fe163be6d34dc990bf9b75  style(rel019): prettier formatting      (tree 1ccde333ddb94d7e3f2150ff59a324013ce5cf2b)
<handoff commit>                          docs(handoff): this folder + one line in .prettierignore (handoff/)
```

- Code head for REL-019 work = **`b329fbd`** (tree `1ccde333…`). The handoff commit on top only adds `handoff/` and
  adds `handoff/` to `.prettierignore` so CI's `prettier --check .` does not reformat the copied reports. No source,
  schema, workflow or config changes.
- Same code as a patch: `patches/rel019-fixes.patch`, base **`e7662a6bba4357cd020e3f04e54b142d8fbec743`**,
  5 commits `e7662a6..b329fbd`, sha256 **`6ee4cfb43613008a922b9292ffa9419d2d9e9e7a1ab5d144ccdbb603342d7313`**.
  `git checkout e7662a6 && git am --3way handoff/patches/rel019-fixes.patch` reproduces tree `1ccde333…`
  (the cloud agent did exactly this and got the same tree; see §3).
- Not on this branch: `patches/rel019-cloud-agent-partial-UNVERIFIED.diff` (sha256
  `02fb8ab09c658b56826fdbfa40ad693cd18219880092d468271bb508e37c58f1`), applies with `git apply` on `b329fbd`.
  3 files, +199/−1: `packages/core/src/db/ingest.ts` (nullable `execution_receipt.fee`, `account`/`asset` columns,
  SECURITY DEFINER `record_observed_receipt(...)` and `correct_observed_fee(...)`, booked fee payer = receipt account),
  `infra/sql/fomo-product-roles.sql` (grants those + `settle_sized_entry` to `fomo_exec`), new
  `packages/core/src/execution/receiptCollect.ts` (`collectTransactionReceipt`: JSON-RPC `getTransaction` → `meta.fee`,
  missing tx/fee = unknown, never 0). It was reconstructed byte-for-byte from the cloud agent's edit log. It is a
  starting sketch only: **not compiled, no tests, no wiring into reconcile, not reviewed.** Keep it separate.

## 2. Exact repository state (checked Dec 6, 2026 ~1:15 PM ET via `git ls-remote` + GitHub API)

| ref / PR | state | SHA |
|---|---|---|
| `main` | default branch | `cdbf6e7b2c23481828bdd1f0533e2153931f0b2e` |
| PR **#78** `cursor/acceptance-1-8ff7` → `cursor/completion-services-8ff7` | open, **draft — keep draft** | head `e7662a6bba4357cd020e3f04e54b142d8fbec743`, base `6fdea339edd5f8dc77bc9482e163361a47e41bc4` |
| `cursor/completion-services-8ff7` (PR #78 base) | branch | `6fdea339edd5f8dc77bc9482e163361a47e41bc4` |
| PR **#60** `cursor/release-main-8ff7` → `main` | open, not draft, title "[HOLD - do not merge] Release the reviewed candidate into main" | head `a7a796384c178b9c659ce9751cd4bf20dc05d339` |
| PR **#83** `docs/viral-shadow-design-2026-12-05` → `main` | open, draft, docs only (viral shadow design; separate from releases, Exception A stays open) | head `6549c931738b63d302b8705e9fe5fb9cdc18bdef` |
| `handoff/chatgpt-codex-2026-12-06` (this) | held draft PR "HOLD: Handoff to ChatGPT/Codex (REL-019 candidate) — do not merge" | `b329fbd` + handoff commit |

PR #78 is a 17-deep stacked PR (stack base `main` @ `6555907ee2a0cdf45a6b5cc7dafe92790d833a6b`), 99 commits.

**Nothing from REL-019 is on PR #78.** The last push to `cursor/acceptance-1-8ff7` was `e7662a6` (Dec 5, 7:25 PM ET);
the latest CI run in the repository is 47587633071 on that SHA. No REL-019 CI run or artifact exists.

Local-only material on Grok's box that is now in this folder: the rel019 patch and branch (`local/rel019-fixes` in
the box rehearsal clone), the cloud agent's partial diff, packets/reviews/reports 33–42, patches rel010–rel018, the
packet-42 acceptance harness. **Not copied** (by design): raw acceptance outputs/logs (summarized in §5), the retained
OCI tarballs (~80 MB each; they are CI artifacts — see §5), the production export and any `.env`/key material.
Box-local branches `local/rel010-fixes` … `local/rel019-fixes` are fully represented by the patches here.

## 3. Completion status

### What the errored cloud-agent run (bc-25138e40…, Dec 5 ~9:36–9:41 PM ET) actually did
1. Verified `rel019-fixes.patch` sha256 = `6ee4cfb4…` and ran `git am --3way` on `e7662a6` in its VM. It got commits
   `1a43657, 4bb5eea, 8531e4e, 8094005, d97ddf0` (same content as `524eebd…b329fbd`, different committer
   timestamps), tree `1ccde333…` = this branch's code tree.
2. Started N1: three edits (the partial diff above). Then it errored mid-investigation.
3. **It never committed the N1 edits, never pushed, and no CI ran.** Its "the patch is on the branch" message
   referred to its local checkout only. Remote `cursor/acceptance-1-8ff7` is still `e7662a6`.
4. The reconciliation test and the distinct-quote exposure race were not started.

### The three items ChatGPT required in review 42

| item | status |
|---|---|
| **N1 — production receipt-fee writer** (trusted reconcile service reads Solana `meta.fee` lamports, binds to signature + account, records asset/raw amount/payer; missing = unknown never 0; duplicate delivery/restart books once; fee correction doesn't replay fill; paper fees distinguishable; exercised against local RPC fixtures for success / charged failure / missing meta) | **NOT DONE.** Only the unverified, uncompiled partial sketch in `patches/rel019-cloud-agent-partial-UNVERIFIED.diff`. On `b329fbd` receipts are still inserted by the stack/test harness, not by a production producer. Not tested on any artifact or image. |
| **Unused fee-reserve reconciliation** — 20 USDC alloc, 200 USDC/SOL, cap 0.02 → signed 99,900,000 lamports = 19.98; settled network fee 5,000 lamports = 0.001; total debit 19.981; 0.019 returned to cash; ledger, valuation, reservation release and authorizer balance agree after duplicate delivery + restart; FOMO counterfactual rows leave balances unchanged | **NOT DONE as a dedicated test.** Partial coverage only: sizing to 99,900,000 lamports is unit-tested (`entrySizing.test.ts`, `entryQuotes.test.ts`) and was exercised at runtime (packet 42 G3 table, SOL/USD 200 row); the 5,000-lamport network fee booked once and duplicate settlement unchanged were shown on patched image `f73f8b28` (packet 42). The 19.981 / 0.019 end-to-end assertion across all four balances, after duplicate + restart, has not been written or run on anything. |
| **Cross-run exposure race with two distinct, fresh, valid quote/order pairs** (same domain, account, mint → exactly 1 authorization + 1 reservation; don't require refusal order) | **NOT DONE.** The existing `x-race` box probe races requests that share quote stocking; on patched image `f73f8b28` it held the invariant for all 6 mints (1 auth + 1 reservation each) but one mint refused with `quote_reused` instead of `exposure_open` (probe verdict string "FAIL" is refusal-order only; ChatGPT accepted that order). The distinct-quote variant has not been written or run. |

### Implemented and tested
- REL-007 … REL-018: built by CI and retained (table §5). Every one was **rejected** by box acceptance (packets ≤42).
- REL-019 fixes `524eebd..b329fbd` (findings from packet 42):
  - W1 distinct executor logins `fomo_exec_w1/w2` under NOLOGIN group `fomo_exec`; identity = group membership; spoofed worker_id → 42501.
  - W2 migrate no longer re-grants direct writes on `execution_claim`/park/checkpoint `worker_id`.
  - G3a `seed_test_order` dropped; runtime test seeding/fallback removed.
  - G3b `record_entry_quotes` (fomo_screen only) links reference + order quote; authorizer binds server-side, records `reference_quote_id`/`order_quote_id`, each order usable once.
  - F1 receipt network fee booked once as a separate SOL row; sale counterfactual FOMO rows in USD, no cash.
  - S1 stack-c/stack-e negatives use worker logins and real asserts; reruns idempotent.
  - Q1 deadline path always runs, queue prioritized, no wedge (a6fc35c). Q2 new order when fresh one is bound (1d1e817). P1 fomo_screen SELECT on qualification (b27a4bc).
  - Tested **only locally** (never CI): source tests 471/471 at `b329fbd` (467 in container + hostChecks 13/13 on host, which needs `git`); tsc/eslint/prettier OK; negative controls red as expected; runtime battery on locally patched image `fomo-acc42-patched:local` `sha256:f73f8b28…` (= retained REL-018 image + core dist rebuilt from `1d1e817`): G3/G4 flow, fees, stack-c/e with injected negatives, worker identity fresh + upgraded, forgery set, 14/14 probes, 7/8 exposure (note above), 16/16 packet-39/41 probes, legacy fills.

### Failed / open
- REL-018 artifact (`e7662a6`): failed packet 42 (W1, W2, G3a, G3b, F1, S1, Q1 confirmed at runtime).
- REL-019: **never built by CI; no artifact; no artifact-bound acceptance.** ChatGPT's review 42 says: close N1, add the two checks, build the exact final head in CI, retain the OCI artifact and rerun acceptance from that artifact (patched-image results are supporting evidence only); no further pre-build design approval needed. All deploy/live holds remain.
- Upgrade note (packet 42): apply `infra/sql/fomo-product-roles.sql` **after** migrate. Applied before migrate it stops at `record_entry_quotes`.

### Unfinished (beyond REL-019)
- Pass artifact-bound acceptance on a CI-built REL-019, then the separate release/deploy approvals Arvin controls (PR #60 path).
- Storage-snapshot follow-up (open). Pick-quality and other routines paused.
- Viral-potential feature (PR #83) is design only and stays out of releases.

## 4. Reproducing build, migration, tests and acceptance

Pinned versions:
- Node **22.23.4** (`engines: >=22.23.4 <23`), npm 10.9.9. Image base
  `node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d`.
- Postgres **16.14** — `postgres:16.14-bookworm@sha256:64154d0babcb1741988719e703419af0382b19953706149f9872fbd0f438efa8` (CI service uses `postgres:16.14-bookworm`).
- TypeScript 6.0.3, vitest 4.1.12, eslint 10.14.0, prettier 3.9.10, gitleaks 8.30.1 (CI).
- Schema head `036_startup_halt`. Deploy-relevant file pins in `infra/release-pins.json`.

Source gates (what CI `verify` runs):
```
npm ci
npm run lint          # eslint . && prettier --check .
npm run typecheck     # tsc -b
PHASEC_TEST_DATABASE_URL=postgres://<user>:<pw>@<host>:5432/<db> npm test   # vitest run; integration tests need a scratch PG 16
npm run build
gitleaks detect --source . --redact --no-banner --exit-code 1
```
`hostChecks` tests need `git` on PATH (they fail inside the slim node container; pass on a host).

Images / compose gates (CI `compose-gates` job): `bash scripts/ci-compose-gates.sh` (builds the images, runs
stop-state gates, stack-c/stack-e, negative controls, writes `release-digest.json`, keeps the OCI archive as artifact
`release-oci`). Verify a retained archive: `scripts/verify-release-handoff.sh` with the `release-handoff.json` from the run.

Migration: the ingestor image runs migrations at start unless `INGESTOR_SKIP_MIGRATE` is set; standalone:
`docker run --rm --network <internal-net> -e DATABASE_URL=… -e AUTOBUY_MODE=dry_run -e NODE_ENV=production --entrypoint node <image> apps/ingestor/dist/migrate.js`
then apply roles: `psql … -f infra/sql/fomo-product-roles.sql` (scratch DBs only — never production without Arvin).

Stack checks: `docker run … -e DATABASE_URL=… -e STACK_WORKER_PASSWORD=… -e STACK_CASE=stack-c|stack-e [-e STACK_INJECT=wrong-balance|duplicate-signature] --entrypoint node <image> packages/core/dist/execution/stackRun.js`
(also `scripts/acceptance/stack-c.sh`, `stack-e.sh`).

Box artifact-bound acceptance (packet 42 method, harness in `evidence/acceptance-42-harness.tar.gz`; paths inside
assume `/workspace/fomo-rebuild/acceptance-42`, edit `env.sh`):
1. Download the CI artifact `release-oci` for the exact run; check archive sha256 and `release-handoff.json`
   (candidateSha, treeHash, runId, ociArchiveSha256, registryDigest, localImageId); `docker load`; confirm image id.
2. Reproducible-build compare (rebuild with `--network none`, diff app files).
3. `infra-up.sh` — `--internal` docker network + pinned PG 16.14 (`max_connections=300`); passwords generated into `/dev/shm`.
4. `migrate-check.sh <db> <image>` fresh, and upgrade path from the previous retained image (`upgrade*.sh`), then roles SQL (`applyroles`).
5. `w-audit*.sh` (identity/privilege/search_path/PUBLIC/TEMP audits), `forge-run.sh` (forgery set fresh + upgraded),
   `legacy-fills.sh`, `g3-flow.sh` (Jupiter adapter vs local HTTP fixture `probe/jup42-fixture.mjs`), `stack42.sh`,
   `batch42.sh <tag>` (full regression: probes p39q/p41bq, exposure set). `vt.sh` runs source tests in the pinned node container.
6. Docker on that box needed `sudo -n docker` (user not in docker group). Clean up by exact name only; never prune.

Configuration variable **names** (values never in the repo): `DATABASE_URL`, `POSTGRES_USER`, `POSTGRES_PASSWORD`,
`POSTGRES_DB`, `PHASEC_TEST_DATABASE_URL`, `NODE_ENV`, `LOG_LEVEL`, `AUTOBUY_MODE` (keep `dry_run`),
`AUTOBUY_LIVE_CONFIRMED`, `AUTOBUY_KILL`, `AUTOBUY_MAX_TRADE_USD`, `AUTOBUY_DAILY_USD_CAP`, `PAPER_ENABLED`,
`PAPER_BANKROLL_USD`, `PAPER_ENTRY_DELAY_SEC`, `PAPER_MAX_DRAWDOWN_PCT`, `PAPER_MIN_ALERTS`, `PAPER_WINDOW_DAYS`,
`BANKROLL`, `MAX_CONCURRENT_POSITIONS`, `DAILY_LOSS_CUTOFF_PCT`, `EXIT_STOP_PCT`, `EXECUTION_DOMAIN`,
`EXECUTION_CLUSTER`, `EXECUTION_ACCOUNT`, `EXECUTION_SIMULATION`, `WORKER_ID`, `STACK_CASE`, `STACK_INJECT`,
`STACK_WORKER_PASSWORD`, `SIGNER_MODE`, `SIGNER_URL`, `SIGNER_TOKEN`, `SIGNER_PUBLIC_KEY`, `AUTHORIZER_URL`,
`AUTHORIZER_TOKEN`, `JUPITER_QUOTE_BASE`, `JUPITER_API_KEY`, `SOLANA_RPC_URL`, `PUBLIC_RPC_URL`, `HELIUS_API_KEY`,
`HELIUS_HTTP_BASE`, `HELIUS_WS_BASE`, `HELIUS_WS_MODE`, `HELIUS_PLAN`, `HELIUS_MONTHLY_CREDITS`, `FOMO_FEE_SCHEDULE`,
`FOMO_TX_COST_USD`, `INGEST_MODE`, `INGEST_VENUE(S)`, `INGESTOR_SKIP_MIGRATE`, `ALERTS_ENABLED`, `ALERT_DESTINATION`,
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_ADMIN_CHAT_ID`, `TELEGRAM_TEST_CHAT_ID`, `DASHBOARD_ENABLED`, `DASHBOARD_PORT`,
`DASHBOARD_TOKEN`, `DASHBOARD_RELEASE_SHA`, `RELEASE_ARTIFACT_ID`, `THRESHOLDS_PATH`, `SHADOW_ENABLED`,
`OUTCOMES_ENABLED`, `DIAGNOSTIC_*`, `WALLET_*`, `EXPERIMENT_*`, `SIZE_*`, `QUIET_*`, `BSC_INGEST`, `BSC_WSS_URL`.
Fixture Jupiter/RPC adapters are refused outside explicit test runs (`PAPER_ENABLED=true`, `AUTOBUY_MODE=live`,
`AUTOBUY_LIVE_CONFIRMED=yes` all refuse). Live Jupiter/RPC must not be contacted during development.

## 5. Evidence

Latest packet: `packets/release-readiness-packet-42.md` (Dec 5, 9:33 PM ET). Latest review:
`reviews/chatgpt-review-packet42.md` (Dec 5, ~9:36 PM ET).

### Retained CI release artifacts (built by GitHub Actions `CI`, archive name `release-oci`; none pushed to a registry)
Archive sha256 values were re-hashed on Dec 6 against the retained tarballs and all match their `release-handoff.json`.

| release | commit | tree | CI run | artifact id | OCI archive sha256 | OCI / registry digest | image config | box verdict |
|---|---|---|---|---|---|---|---|---|
| REL-007 | faa4057d27f8ccd2d95e7881afa6aec0faab5793 | 0631fa6a | [46180921443](https://github.com/Blaquemaster/fomo-copilot/actions/runs/46180921443) | 15277362499 | 35b8cdd4b25868a83be54542e1adc3befb91a75467cf92a7e6a5c65ab5dfe56f | sha256:ce2ca7c866004b83cae63f957eb61d9ba0f87129ce0845b107df4df4aeccedeb | 906588477716 | rejected |
| REL-008 | abb8074b73b304457366507990fc750781377321 | 5d6b1b0a | [46318291889](https://github.com/Blaquemaster/fomo-copilot/actions/runs/46318291889) | (not recorded locally; see run page) | 6a2695ff45d8b440b3a545ba9cb4ee9549b14bd4cb36b5b9adf639edc229d91f | sha256:6beda101956e6aa2ebe650194c8753a4ddaab7304e8506c664696772edfa84d0 | 70472e9bd524 | rejected |
| REL-009 | eec90b9faec8e9a5bbef87f66d26ee40c185c894 | 7cd7b42a | [46322383901](https://github.com/Blaquemaster/fomo-copilot/actions/runs/46322383901) | 15334692669 | d59ad7a085928c54efe0445e0dbf237899db25a6ae412c1f28d14a28a00e8383 | sha256:4f2cf3cab64c1694f9b76eb559f61a16a8c49c5b2b1bbeb4061571cff9d16d9d | 00b88771fe82 | rejected |
| REL-010 | 7be72114f8effad0a7de19da97dac0f8298662f0 | 284936b5 | [47518822840](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47518822840) | 15932172614 | f5797f94ddb9b64684925c263b3e7cb36df9f8a904fad19d91897b044999b10d | sha256:13ac5c2aa96e29cf8da20a1a44ebcb74a407dfac63fb945c5d1c377a428b8481 | 8b0197930a4b | rejected |
| REL-011 | f4b921f432a775fad35bea74c04576962b527b31 | db7c6b04 | [47526994168](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47526994168) | 15935616976 | da37c3ff8ca08f44e0a7622569f386619d73bb0f5ed081a95380ae653839cffb | sha256:018be4feafb9060a9aaa0224a4e048e7ef8881ed812ddd315719a7af3748859b | 5961eb637e3c | rejected |
| REL-012 | 0c466aa4dc5b2378c4f63c3dc9d5dfdd3da82331 | 8e535389 | [47536402423](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47536402423) | 15939133990 | 07ced5bb0d13076357ddbec96155d373060b37bd08a7e459a11c01ad8cf24107 | sha256:99d7728277a9d89b5625e49d6268611b4405cc5c3ac00d7d1f43dfb181e63a7a | f17ef6c50c44 | rejected |
| REL-013 | 9cdcc7bdddc19a02f5487cdd10ac2c6882e140ca | f185e834 | [47544992065](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47544992065) | 15943685478 | b1d3c5f16a30a9201ab6cfd7b7e7d95848d94586f520ce540f095c8acf6e3aba | sha256:306cd2528bd9e821d8af6f4cc9585076fd1263b0a89a03090d2767947de4578c | 31c46296dd3e | rejected |
| REL-014 | f97aa7ccc6b6b0263d2fbc9f3ea05cce31d55698 | 9c893950 | [47551544346](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47551544346) | 15946007515 | ac869c63c3e79623fbd03a8176b7ddbe8a68d3dd538159639a486399dfc8c331 | sha256:dff57361d11277dd3c3f00afaaa3e5e8be7a88ea0e3724907460cb8b1cb455ef | 09dbea7326ba | rejected |
| REL-015 | 0a7b244688b315df8226fb1da390a40e8f84e8c1 | d26a6581 | [47558910323](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47558910323) | 15949770461 | fa85fe6cf3a8436014145ad1c33d61b8b8454a8feec9130cb5241443a2bd84a9 | sha256:5d61f7d3f67d738105f64beb1c05ff015fd9b94969c030e22263e63d2a7564a8 | 17609e6ce4b5 | rejected |
| REL-016 | 696d4c36fba7d66de871b67f35df4c7c9eff8826 | 051992bc | [47570233074](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47570233074) | 15954730527 | 8b108dcf274034cd1df0b66c724f06a035f247db90ebf74da7f2c8c229b01a73 | sha256:68c298412e52e7736f6438a8df568674bb5b72858e3248f6e3a5cfbde18c432c | 650e141b5498 | rejected |
| REL-017 | c61554a22794463dfad2f416d5205607d65b4dce | d7111e25 | [47578101559](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47578101559) | 15957262786 | feb322566f6f112296685fe3a4c08f24e560bd17cdb46855a834020dc50fde4e | sha256:f2a28e909cc887282d0d63f6fe7f8cc30de22000b6c35395107be9244eedc4a0 | 14f31622a810 | rejected (packet 41) |
| REL-018 | e7662a6bba4357cd020e3f04e54b142d8fbec743 | ca89f314 | [47587633071](https://github.com/Blaquemaster/fomo-copilot/actions/runs/47587633071) | 15961586647 | 28ce32c546cc6eeb7c98b3c19eee472d7cf5ecb0c54c3c5b7146c434bd89d537 | sha256:5ebf63ec589935e842ebed250560c89c941e6a26a2e7b7d5db6f9666e100c65f | 74bbd8d65fa2 | rejected (packet 42) |

REL-018 CI: verify job 145886306852 (108 files / 464 tests), compose-gates job 145886307066, both success.
GitHub artifact retention may expire; copies of every archive above are retained in Grok's cloud-agent store and
loaded on the box as `fomo-relNNN:retained` (not re-tagged, not pushed).

### Locally patched test images (NEVER CI-built, no provenance — supporting evidence only)

| image | id | what | used for |
|---|---|---|---|
| `fomo-acc42-patched:local` | `sha256:f73f8b28…` | REL-018 retained image + `packages/core` dist rebuilt from `1d1e817` (`--network none`) | packet-42 patched runtime battery. Since removed from the box; rebuildable from the harness. |
| earlier `fomo-accNN-patched` images (packets 33–41) | various | same pattern for each round | per-packet patched batteries |

### Packet-42 evidence summary (raw logs kept on the box, not committed)
- Shipped REL-018: provenance verified, reproducible build 1276/1276 app files identical, 464/464 shipped tests, audits PASS; 12/14 probes (lease-renew/stop FAIL = W1); forgery set all denied.
- Patched (`f73f8b28` / source `b329fbd`): 471/471 source tests; G3 sizing table (SOL/USD 150/200/237.123456/19.98 → 133,200,000 / 99,900,000 / 84,259,905 / 1,000,000,000 lamports, signed = decoded = expected, ed25519 verifies); refusals stale/expired/wrong mint/wrong currency/old size/executor-written; no fixed-lamport fallback under Jupiter 500; G4 late_quote at DB deadline+1.003 s; stack-c/e positives pass twice, injected wrong-balance and duplicate-signature fail with the right messages, bogus inject errors; worker identity/privilege audits fresh, upgraded and re-migrated; probes 14/14, exposure 7/8 (x-race refusal-reason note), 16/16.
- Secret scan of `rel019-fixes.patch`: no acceptance secrets, no keys/tokens/URL credentials; only test fixture passwords (`password1`, `other-password`) and the repo's public test-signer seed.

## 6. Operational state

Checked read-only on the production droplet (fomo-1) at Dec 6, 2026 1:12 PM ET (`docker ps`, container env names):

| container | state |
|---|---|
| `fomo-copilot-ingestor-1` | **Up 13 days** (started Nov 23, 8:15 AM ET), env `AUTOBUY_MODE=dry_run` |
| `fomo-copilot-postgres-1` (postgres:16.14-bookworm) | Up 3 weeks (healthy) |
| `fomo-copilot-screener-1` | **stopped** (Exited 0, 13 days ago) |
| `fomo-copilot-alerter-1` | **stopped** (Exited 143, 13 days ago) |

No executor, authorizer or signer is deployed. Live submit is false. Grok's monitoring routines (pick-quality etc.)
are paused. Helius plan drops to Free on Dec 7, 2026; a future candidate collector may need the Developer plan
(paid — needs Arvin's yes). No cloud agents or box acceptance runs are active for this repo.

### Active holds (all remain in force for whoever continues)
- Branches and draft PRs only. **PR #78 stays draft.** PR #60 and this handoff PR are HOLD — do not merge.
- No merge, deploy, registry publish (`publish.yml`/`deploy.yml` are dispatch-only and deploy is `if: false`), service restart, or production DB write — including applying roles SQL to production.
- Screener and alerter stay stopped. `AUTOBUY_MODE=dry_run`, submit false.
- No paper trading, no alerts, no real or user keys, no live trading, no live Jupiter or RPC requests (fixtures only, in test runs).
- No new paid services without Arvin's yes (incl. X API reads, Helius Developer).
- Never rebuild or overwrite retained REL-007 … REL-018 artifacts.
- No secrets or raw production records in chat, reports or the repo. Decrypts only to `/dev/shm`.
- Docker cleanup by exact name only; never `docker volume prune` / `system prune`.
- Exception A stays open; the viral feature (PR #83) stays separate from releases.

### CI on this handoff branch
`ci.yml` runs on every push and pull_request: `verify` (lint, typecheck, tests, build, gitleaks) and `compose-gates`,
which **uploads a `release-oci` workflow artifact on push**. That is a GitHub Actions artifact only — nothing is pushed
to a registry and nothing deploys (`publish.yml` and `deploy.yml` are `workflow_dispatch`-only; deploy job is
`if: false`). An artifact built from this branch is a REL-019 *candidate* without N1 and the two checks; it has not
passed acceptance and must not be treated as a release.
