# REL-009 release-readiness packet 33

Prepared: Saturday 5 Dec 2026, about 7:10 AM EST, by Grok Bot. This follows Arvin's "Proceed with all Chat suggestions when usage resets" (30 Nov), ChatGPT Review 33, and ChatGPT's added `minute_aggregate` finding (5 Dec).
The packet contains no secrets and no raw production records. It holds only identifiers, hashes, aggregate counts and synthetic fixtures.

**Overall status:** "REL-009 retained, verified and registry-rehearsed. Artifact-bound acceptance **FAILED** on 3 of the 5 Review-33 transitions (c, d, e-settled), plus the `minute_aggregate` data-integrity defect (M), a verifier gap (D1) and a deploy-helper env-file gap (H1)."
- All six are fixed at the root, with tests, on local branch `local/rel010-fixes` (2 commits on top of `eec90b9f`).
- Those fixes are **not pushed** and **not built**. They need a new CI candidate (**REL-010**) and a re-run of artifact-bound acceptance before any release decision.
- **REL-009 (`00b88771…`) is NOT a deploy candidate.**
- Publishing, merging, deployment, restarts and live trading are all **held**.

Evidence directory on the box: `/workspace/fomo-rebuild/acceptance-33/`. Passwords and tokens are redacted, and the fixture values are synthetic.

## 1. Retained release candidate: REL-009 (zero rebuilds)
| Item | Value | Check |
|---|---|---|
| Source commit | `eec90b9faec8e9a5bbef87f66d26ee40c185c894` (tree `7cd7b42af625ef41274463d7af212f5fdc1d8127`, base `main` `cdbf6e7b2c23481828bdd1f0533e2153931f0b2e`) | Tree hash equals the hand-off's `treeHash`. It is the head of draft PR #78 (still draft, open, unmerged) ✅ |
| CI run | `46322383901`, attempt 1, 29 Nov 2026 6:16–6:22 PM EST | `verify` (job 141533255050) and `compose-gates` (job 141533254690) both green. **91 test files and 394 tests passed**, and `rel008.integration` ran ✅ |
| `release-oci` artifact | **`15334692669`**: zip `sha256:5bd008200a24228f8f7440a659f9440e9e11824f0ecbe57328863f27e3ecd2d8`, 82,828,476 bytes, not expired | The GitHub artifact record gives `workflow_run.id` 46322383901 and `head_sha` eec90b9f. The CI log prints the same id and digest ✅. The hand-off's `artifactId` is the provenance string `run:46322383901:attempt:1:archive:d59ad7a0…`, because the numeric id only exists after upload (see D1) |
| `release-oci.tar` SHA-256 | `d59ad7a085928c54efe0445e0dbf237899db25a6ae412c1f28d14a28a00e8383` | Equals `ociArchiveSha256`. All 9 blobs self-verify. The store copy is identical, and it was re-hashed after cleanup ✅ |
| Sidecars | `release-digest.json` `8dfb8587…ac58`; `release-handoff.json` `a9d06beb…8e102`; `release-migrations.json` `b037e095…501db` | The store and box copies are identical ✅ |
| Registry/OCI digest | **`sha256:4f2cf3cab64c1694f9b76eb559f61a16a8c49c5b2b1bbeb4061571cff9d16d9d`**, `pushed: false` | **Now demonstrated, which closes packet 32 note (a).** It is the sha256 of the archive's `index.json`. That index points to linux/amd64 manifest `sha256:2345ff323bffed761d2006d4bb64853dd3847f39711afd6682c6ab39ff049f7c`, which points to config `00b88771…` and 7 layers ✅ |
| Loaded image | **`fomo-rel009:retained` = `sha256:00b88771fe82d54cc045da886c4f96679eac7077319f03834db7e6d50229eb70`** | Equals `localImageId`. linux/amd64, user `node`, created 29 Nov 6:19 PM EST. Loaded with `skopeo copy oci-archive:… docker-daemon:…`: no build, no pull, no push ✅ |
| Provenance of contents | All 222 `.ts` and 36 JSON non-dist files in the image are byte-identical to git `eec90b9f`. A local `tsc` build of `eec90b9f` reproduces all 888 `dist` files byte for byte | ✅ (`provenance-dist.out`) |
| Verifiers | `verify-release-handoff.sh`, `smoke-release-artifact.sh` and `verify-release-metadata` (`--preserve-rel007`) | All pass ✅ |
| `schemaThrough` / `fallback` | `036_startup_halt` (the in-image registry has 36 ids, the same as the sidecar) / `forward-fix-only` | ✅ |

**Mixed-input negatives** (`step1-negative.out`) were all rejected: the wrong run id, the REL-008 archive, the REL-008 and REL-007 digests, and the REL-008 `pending-upload` hand-off. **The one exception was D1: `--artifact-id 999` was accepted** (§4).

## 2. Historical references (untouched)
- REL-007 `fomo-rel007:retained` = `sha256:906588477716b278d76fbfe3034312d6ea16c3cdc89ce1adb05e842d7c331abb`, archive `35b8cdd4…dfe56f`.
- REL-008 `fomo-rel008:retained` = `sha256:70472e9bd5248a36bb218cd65649cb90d820517e70828d678d68471971acc6e7`, archive `6a2695ff…d91f`.
- Both were re-verified after cleanup, and neither was rebuilt. Neither is a deploy candidate or a rollback target.

## 3. Migration evidence on `fomo-rel009:retained` (synthetic PG16)
**Baseline:**
- 42 tables, from the `MIGRATION` DDL of production-baseline `6555907`.
- 23 `schema_migrations` rows (the 22 baseline ids plus `022_sniper_created_slot_backfill`).
- **90 synthetic legacy `autobuy_intent` rows** (the Review-33 trigger).
- No `risk_control` table.

**Packaged migrator, run twice:** both runs returned rc 0.

| Check | Run 1 | Run 2 |
|---|---|---|
| `schema_migrations` | 37, last `036_startup_halt` | 37 |
| Tables | 75 | 75 |
| `risk_control` | `(1, signing_halt, 20, 5, 1)`, even with legacy intents present | `signing_halt` |
| `autobuy_intent` / `execution_receipt` | 90 / 0. The legacy-intent content md5 is unchanged (`ccf1531ece2be4ac35dca0fdf969b2ff`) | same |
| Invalid constraints / indexes | 0 / 0 | 0 / 0 |

- **Negative control:** the same fixture on REL-008 came up with mode `open`. That is the Review-33 defect, and REL-009 fixes it ✅.
- A fresh empty database gets 36 entries and `signing_halt` ✅.
- REL-010 note: the fixes add two idempotent statements to the not-yet-applied `036` block: `alter table completion_decision add column if not exists stage text` and a partial index `execution_park_open_idx`. Production has never run 036, so this proof must be re-run on the REL-010 artifact.

## 4. Artifact-bound acceptance on `fomo-rel009:retained` (5 Dec, 6:47–6:56 AM EST)
Setup:
- Every container ran `--read-only`, with `--cap-drop ALL`, `no-new-privileges`, an `--internal` network, `AUTOBUY_MODE=dry_run` and `SIGNER_MODE=test` (public CI test wallet).
- Mints were synthetic, valid 32-byte base58.

| # | Review-33 transition | Result | Evidence |
|---|---|---|---|
| a | `entries_paused` / `exits_only` refuse entries auditably; `signing_halt` only records the opportunity; a restart in `open` mode does not re-create anything | **PASS** | The refusals appear as `failed/rejected` checkpoints with nothing signed. After the restart: 0 new reservations, authorizations or positions; recovery shows `release=true, replace=false` (`stack-a-*.out`) |
| b | A signed exit survives a restart without re-signing | **PASS** | An 86-char signature was kept. Authorizations stayed at 1, recovery shows `keepSignature=true, replace=false`, 0 sells, 1 fill (`stack-b.out`) |
| c | A park recorded under `signing_halt` clears once control is `open` and `retry_at` has passed | **FAIL → D2** | The park was recorded. After the switch to `open` and `retry_at` passing, two runs signed 0 exits and the park stayed unresolved forever (`stack-c.out`) |
| d | A second-wave decision is staged correctly and kept out of the frozen comparison | **Stage PASS / exclusion FAIL → D3** | Stage, admission and accounting all say `second_wave`, but `evaluate` enrolled went from 4 to 5 (`stack-d.out`) |
| e | An uncertain submission keeps its reservation; a settled simulated fill keeps its cost committed | **Uncertain PASS / settled FAIL → D4** | The uncertain submission stayed reserved. On the settled fill, the reservation was **deleted**: the reserved total went from 20 to 15, there was no cost leg, and `owner_position.reserved` was 0 while the simulated tokens were kept (`stack-e.out`) |

**Other checks: PASS.**
- **Fail-closed:** with the `risk_control` row deleted, or with an invalid mode, startup is `signing_halt` with 0 authorizations (`stack-f-*.out`).
- **Refusals** (`refusals.out`), each exiting 1:
  - an unknown service kind
  - the executor without URLs
  - the authorizer without a token
  - the signer unset or set to `live`
  - the screener crash-test
  - the ingestor without config ("configuration error")
- **Inside the image:** `resolveAutobuyMode({AUTOBUY_MODE:"live"})` returns `{"mode":"off"}`.
- **Default services:** compose's default services are `postgres` and `ingestor` only. `screener`, `alerter` and `dashboard` stayed stopped.
- **Egress:** blocked (`EAI_AGAIN` / `ENETUNREACH`), network `internal=true`.

**Local-registry digest rehearsal: PASS** (`registry-rehearsal.out`, 6:56 AM EST).
- `registry:2` ran at 127.0.0.1:5000. `copy-tested-oci.sh` did `skopeo copy --all`, and the index PUT returned 201 with "digest unchanged `4f2cf3ca…`".
- `HEAD` by digest returned 200 with the OCI index media type. The served bytes hash to `4f2cf3ca…`, and the platform manifest is `2345ff32…`.
- A digest-pinned pull gave image `00b88771…` (a match). A wrong expected digest stopped with rc 1.

## 5. Defects found, root causes and fixes (branch `local/rel010-fixes`)
| Id | Defect | Root cause | Fix |
|---|---|---|---|
| **D1** | `verify-release-handoff.sh --artifact-id 999` was accepted | When the hand-off carries the provenance string, the numeric id was never bound to anything | New `--artifact-json`. A numeric id that differs from the hand-off now requires a GitHub artifact record with that id, name `release-oci`, `workflow_run.id` equal to `runId`, `head_sha` equal to `sourceCommit`, and not expired. Otherwise it fails with "artifact id is not bound to the handoff". `publish.yml` passes the `gh api` record, and `smoke-release-artifact.sh` passes it through. Verified in `fix-F1-handoff.out`: the provenance id passes, the numeric id plus the record passes, and the numeric id without a record, a wrong id, and another run's record all fail. Limitation: the record must come from `gh api`, not from the caller |
| **D2** | A park never clears, so a blocked exit is stranded forever. This regresses REL-008 | `resolvePark` was only called from tests, and `openExit` skips any unresolved park | `resolveDueParks(pool, mode, now)` runs at executor start. It clears `control_leaves_signing_halt` parks when the mode is not `signing_halt`, and other parks once `retry_at ≤ now`. A new block with a different reason starts a new episode row (`park:<mint>:<ms>`), so history is kept. Partial index `execution_park_open_idx` |
| **D3** | Second-wave decisions are counted in the frozen comparison | `completion_decision` had no stage, and `inFrozenComparison` was only used in tests | The executor and `workflow/run.ts` now record `completion_decision.stage`. `runEvaluationOnce` counts only `inFrozenComparison(stage)` |
| **D4** | A settled simulated fill freed its money while keeping the tokens | Reconcile deleted the entry reservation | `settleSimulatedFills` applies to an entry with a simulated fill and no submitted or ambiguous checkpoint. In one transaction it writes a `cost` cash leg (simulated, the reservation amount, keyed to the fill signature), turns the reservation into `simulated_holding` (amount kept), and sets `owner_position.reserved`. It is idempotent. Uncertain submissions stay `entry` |
| **M** | `minute_aggregate` marks every minute covered (`gap=false`) with `volume=0` when `PUMP_SUBSCRIBE_TRADES=false` | Both writers passed `coveredMinutes:[minute]` unconditionally: `history/sync.ts` (called every minute by the default ingestor loop and by the `history` service) and `workflow/run.ts` (which wrote a fabricated covered minute). With trades off there are no trade events, so "no trades" was read as "observed zero". Sync also wrote the current, still-incomplete minute | A minute counts as observed **only** when trades are subscribed **and** `ingest_status` shows `connected` with `updated_at ≥` the minute's end. Unobserved minutes are written as `gap=true, volume=null`. Only the last *complete* minute is written. `workflow/run.ts` passes `coveredMinutes: []`. The service state reports `observed`/`not_observed`. Production never ran REL-009, so no fabricated rows exist |
| **H1** | The deploy helper's `unset SIGNING_KEY …` gave false assurance | `--env-file /etc/fomo/production.env` passes every key in the file into the migrate and diagnostic containers, whatever the helper shell has unset. The names that were unset are not even the ones the code reads (`SIGNER_*`, `AUTHORIZER_TOKEN`) | New `env_file_clean`, used by `backup`, `promote`, `diagnostic-start` and `migrate`. It requires the file to be root-owned and refuses it if it sets `AUTOBUY_LIVE_CONFIRMED`, `AUTHORIZER_TOKEN`, any `SIGNER_*`, `SIGNING_KEY` or `WALLET_PRIVATE_KEY`, or an `AUTOBUY_MODE` other than `off`/`dry_run`. `install-rollback` now requires root-owned sources. Logic check: `fix-deploy-helper-envcheck.out` (11 cases). This is not covered in CI, because the helper needs root and Docker |

**`minute_aggregate` consumer inventory (REL-009, `eec90b9f`):**
- **Writers:**
  - `packages/core/src/history/sync.ts:52`, through `IngestRepository.syncMarketMinutes`. That is called from `apps/ingestor/src/historyJob.ts` (the default compose `ingestor`, every minute) and from `workflow/servicePass.ts:750` (the `history` service).
  - `packages/core/src/workflow/run.ts:270`.
- **Readers (SELECT):** **none** in application code. Nothing in screener, alerter, executor, evaluator or dashboard reads it.
- **Exposure only:**
  - the export allowlist: `scripts/fomo-export-helper` `dump_tables`, and `infra/sql/fomo-export-role.sql:66`
  - grants: `infra/sql/fomo-product-roles.sql:74,146`, and `packages/core/src/db/permissions.ts:36,51` (guarded by `repoGuards.test.ts:59`)
  - the doc claim in `docs/completion/matrix.md` PRK-005, "30-day observed history", which was overstated before this fix
- **Separate note, not fixed:** `raw_market_evidence.volume` stores 1 per event, which is an event count, not traded volume. It should be renamed, or documented as a count, before any consumer uses it.

**Tests:**
- New `packages/core/src/execution/rel010.integration.test.ts` covers D2, D3, D4 and M:
  - the park clears and the exit is signed once
  - a `block_cleared` retry after 60 s opens a new episode
  - only `post_graduation` is enrolled, and the stage is recorded
  - the cost conversion is idempotent over 2 reconciles, and the reserved total is unchanged
  - an uncertain submission stays `entry`
  - minutes with trades off are `gap=true, volume=null`, with no `gap=false`/`volume=0` rows
  - subscribed but not connected is not observed
  - connected after the minute ends gives `volume 0, gap false`
- `rel008.integration.test.ts` reconcile expectations were updated, and `historyJob.test.ts` asserts `tradesSubscribed`.
- **The new test fails on the unpatched code** (first assertion, the D2 park) and passes with the fixes.
- **Local CI-equivalent run** on the branch (`fix-local-ci.out`, 7:01 AM EST, node 24 with engine-strict off; CI uses node 22):
  - lint (eslint + prettier) rc 0, typecheck rc 0, build rc 0
  - **92 test files, 395 tests passed**, with `PHASEC_TEST_DATABASE_URL` set
- `verify-release-pins.sh`: "pins match". Pins were updated for `publish.yml` `6794c7cc…a9d6`, `verify-release-handoff.sh` `2d1a77ae…986f` and `fomo-deploy-helper` `2c801ff4…e59a`.
- `compose-gates` and gitleaks were not run locally. They run in CI for REL-010.

**Patch:**
- `/workspace/fomo-rebuild/rel010-fixes.patch`, sha256 `a5b055a42b2a578455365e1b03ce3b93b7d8a445a8a89d84e02063917b2751d5`.
- It contains 2 commits, `41ec300` and `0d18847`: 16 files, +519/−63.
- Applied with `git am` onto `eec90b9f`, it gives tree `36ab4078968d25a2d2ee254c77a4f7f3a138a7d7` (checked).

## 6. Recovery: forward-fix only (unchanged)
- No approved rollback target exists. REL-007, REL-008 and REL-009 are all excluded.
- Hold in `signing_halt` with default services `postgres` + `ingestor` only. Fix forward, then build a new immutable artifact (REL-010) and run artifact-bound acceptance.
- A full restore from a pre-deploy `pg_dump` is reserved for data corruption and needs explicit owner approval. Decrypts go to `/dev/shm` only, and cleanup is by exact name only.

## 7. Constrained deployment helper: exact diff and privileges
**Diff files:**
- `/workspace/fomo-rebuild/deploy-helper-diff-33.diff` is `main cdbf6e7b → local/rel010-fixes` for `scripts/fomo-deploy-helper`, `scripts/setup-deploy-user.sh` and `docs/completion/deploy-helper-privileges.txt`: 401 lines, sha256 `ff33d2a0a1cb904149319301e7d84cc290c31305bfdb29d7980b01d6b5a7fd0d`. All three files are new relative to `main`.
- `/workspace/fomo-rebuild/deploy-helper-diff-33-vs-rel009.diff` is `eec90b9f → branch`, the H1 change only: 95 lines, sha256 `64a3017c0d59df64d9857d72b1f45118c2a5fac4b7c6aa68fdd15f0224f229bb`.
- The helper was unchanged from REL-008 to REL-009 (`b275a6a3…f35ec`). It is `2c801ff495a8808c61a0e0ec57eab568dafcb2c0c17042f9a40556f7c62ee59a` on the branch. `setup-deploy-user.sh` is `105972a4…a9113` (unchanged).

**Installed on `fomo-1` today:** only the export bootstrap.
- `fomo-deploy` → `/usr/local/sbin/fomo-export-helper` with `health`, `create-role`, `export-bundle` and `remove-role`.
- No Docker socket or `docker` group, no compose control, and no way to pull or load images, migrate, or start or stop services.

**Privileges a future approved deployment needs. None are granted. Each needs owner approval and a reviewed bootstrap:**
1. **One sudoers line:** `fomo-deploy ALL=(root) NOPASSWD: /usr/local/lib/fomo/fomo-deploy-helper`. The helper is root:root 0755, and the account stays out of `docker`.
2. **Exactly one argument**, from this fixed set: `rehearse`, `backup`, `promote`, `install-rollback`, `preflight`, `report`, `diagnostic-status`, `diagnostic-start`, `diagnostic-stop`, `migrate`.
   - It does not accept compose files, mounts, env files, image refs or commands.
   - It clears `DOCKER_HOST`/`DOCKER_CONTEXT`/`COMPOSE_*` and requires context `default`.
3. **Root-owned inputs** (not writable by group or other):
   - `/etc/fomo/deploy-authorization.json`, with project `fomo-copilot` and a sha256 digest
   - `/etc/fomo/docker-compose.yml`, project name `fomo-copilot`, with the `pgdata` volume
   - `/etc/fomo/production.env`, which must pass the H1 check
   - the rollback sources
4. **What each command does as root:**
   - `backup`: `pg_dump -Fc` plus `pg_dumpall --roles-only` into `/home/fomo-deploy/backups`, owned by fomo-deploy. **Review point:** the roles dump contains password hashes, so the deploy account can read them. Consider a root-only directory.
   - `migrate`: a one-shot `migrate.js` on `fomo-copilot_internal` with `AUTOBUY_MODE=dry_run`, `BSC_INGEST=off`. Expect 37 entries and `signing_halt`.
   - `promote`: write `/etc/fomo/ingestor-image.yml` (`pull_policy: never`), `stop screener alerter`, then `up -d --no-deps --no-build --pull never ingestor`.
   - `diagnostic-start`/`stop`: a single `fomo-copilot-diagnostic` container in `dry_run`.
   - `install-rollback`: copy the rollback sources.
   - `preflight` and `report`: read-only.
   - `rehearse` and `diagnostic-status`: read-only checks.
5. **Image source:**
   - `promote`, `migrate` and `diagnostic-start` **pull** `ghcr.io/blaquemaster/fomo-copilot/ingestor@<manifest digest>`. Every REL so far is `pushed: false`, so the separately approved publish step must come first.
   - There is no load-from-archive path. This is unchanged from packet 32 and still open as a design choice.
6. Export sudoers stay separate, as listed above.

## 8. Cleanup and holds
**Cleanup (7:05 AM EST), by exact name or ID only, with no prune:**
- **Removed:**
  - containers `fomo-acc33-pg`, `fomo-acc33-registry` and `fomo-acc33-testpg`
  - volumes `fomo-acc33-pgdata`, `edc62326…` and `70b4bb25…` (the anonymous volumes of those containers)
  - network `fomo-acc33-net`
  - the reference `127.0.0.1:5000/fomo-ingestor@sha256:4f2cf3ca…`
- **Shredded:** `/dev/shm` password files, the baseline SQL, the md5 file and `/tmp/acc33-art-*.json`.
- **Kept:**
  - `fomo-rel007:retained`, `fomo-rel008:retained` and `fomo-rel009:retained`, with IDs re-verified
  - the archives `35b8cdd4…`, `6a2695ff…` and `d59ad7a0…`, re-hashed

**Other status:**
- Exception A (box storage snapshot): **OPEN**.
- Exception B: closed.
- Sanitization: none ran.
- Production access in this run: none.

**Holds in force:**
- PR #78 is still **draft** (head `eec90b9f`).
- No push from the box: `gh` is not logged in here.
- No publish, merge, deploy or service restart.
- No REL-007/008 rebuild.
- `screener`/`alerter` stopped, `AUTOBUY_MODE=dry_run`.
- No paper or live trading, and no real or user keys.

**Decision requested:**
1. Accept D1–D4, M and H1 and their fixes.
2. Authorize the cloud agent to push `rel010-fixes.patch` onto the PR #78 branch (still draft), producing CI candidate REL-010.
3. Then run the artifact-bound acceptance (a)–(e), the 90-intent upgrade proof and the registry rehearsal again on REL-010.
4. Decide the §7 review points: the backup directory ownership and the load-vs-pull image source.
