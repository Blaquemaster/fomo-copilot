# REL-010 release-readiness packet 34

Prepared Saturday 5 Dec 2026, about 8:05 AM EST, by Grok Bot. It follows ChatGPT's Packet-33 review (`chatgpt-review-packet33.md`) and runs it against the exact REL-010 artifact.
This packet contains no secrets and no raw production records. Everything below is an identifier, a hash, an aggregate count or a synthetic fixture.

**Overall status:** REL-010 is retained, verified, reproducible and registry-rehearsed. Artifact-bound acceptance passed most of ChatGPT's stricter criteria, but it found **two acceptance failures (D2-b, D3-b) and three new defects (E1, H2, H3)**.
- All five are fixed at the root, with tests, on local branch `local/rel011-fixes`. That is commit `c4afc86b` on top of `7be72114`, exported as `rel011-fixes.patch`.
- The fixes are **not pushed and not built**. They need a REL-011 CI candidate and a new artifact-bound acceptance run.
- **REL-010 (`8b019793…`) is NOT a deploy candidate.**
- Exception A stays open. Merge, publish, deploy, bootstrap changes, restarts and live trading are all **held**.

Evidence directory: `/workspace/fomo-rebuild/acceptance-34/`.

## 1. Retained release candidate: REL-010 (zero rebuilds)
| Item | Value | Check |
|---|---|---|
| Source commit | `7be72114f8effad0a7de19da97dac0f8298662f0`, tree `284936b5030c21347f27fe908471084612a3855a`, base `cdbf6e7b` | The tree equals the hand-off `treeHash`. It is the head of draft PR #78, which is still draft, open and unmerged ✅ |
| CI run | `47518822840`, attempt 1, push, 5 Dec 7:17–7:23 AM EST | `verify` (job 145670329806) passed: **92 files / 395 tests**, rel008 and rel010 integration ran, gitleaks reported "246 commits, no leaks". `compose-gates` (job 145670330077) passed, including "deploy helper env harness" and "digest-pinned pull matches" ✅ |
| Artifact | **`15932172614`** `release-oci`. Zip `sha256:8f62b528b3f57bf175593b5c9527c669d4ef020b61fbb7eadc0aa67a1f03fecd`, 82,840,907 bytes, not expired | The GitHub record (fetched independently) gives workflow_run 47518822840 and head_sha 7be72114. The CI upload log prints the same id and digest ✅ |
| `release-oci.tar` | `f5797f94ddb9b64684925c263b3e7cb36df9f8a904fad19d91897b044999b10d` | Equals `ociArchiveSha256`. All 9 blobs self-verify. The store copy is identical and was re-hashed after cleanup ✅ |
| Sidecars | digest `fd2a12f3…4cc4f7`, handoff `0be582a3…57b219`, migrations `b037e095…0501db` (36 ids through `036_startup_halt`) | The in-image registry equals the sidecar ✅ |
| OCI / registry digest | **`sha256:13ac5c2aa96e29cf8da20a1a44ebcb74a407dfac63fb945c5d1c377a428b8481`** (index.json), `pushed:false` | → platform manifest `sha256:84341216…e1e8e5` → config `8b019793…` plus 7 layers ✅ |
| Loaded image | **`fomo-rel010:retained` = `sha256:8b0197930a4bfbd616135c1875c6bbffdea6787c6ce88aace398da2b9c3364b7`** | Loaded with skopeo from the archive (no build, pull or push). linux/amd64, user node, NODE_VERSION 22.23.4, created 7:20 AM EST ✅ |
| Reproducible build | `git archive 7be72114` was built in `node:22.23.4-bookworm-slim@sha256:5ec23b7c…` with `npm ci` and `npm run build` | **dist 892/892 identical, 0 differ, 0 missing.** 259 non-dist files are identical to git. The only extras are 5 `tsconfig.tsbuildinfo` ✅ |
| Verifiers | verify-release-handoff, run with the provenance id **and** with numeric id 15932172614 plus the GitHub record; verify-release-metadata (`--preserve-rel007`) | Pass ✅ |

**D1 (bound artifact record): PASS.** `publish.yml` gets the record from `gh api`. It checks id, run, name, expiry, url, digest and head_sha. It downloads `archive_download_url`, compares the zip sha with the record digest, and runs verify-release-handoff with `--artifact-json` and head_sha == sourceCommit.

All of these local negatives were rejected:
- the numeric id without a record, and `999`
- the REL-009 record
- a wrong head_sha
- another run, and an expired record
- a wrong run id
- the REL-009 archive

## 2. Historical references (untouched, not rebuilt)
- REL-007 `906588477716…`, REL-008 `70472e9bd524…`, REL-009 `00b88771fe82…`: all still present after cleanup.
- None of them is a deploy candidate or a rollback target.

## 3. Upgrade rehearsal with 90 legacy intents (synthetic PG16)
- **Baseline:** 6555907 DDL, 42 tables, 23 schema_migrations, 90 legacy intents, no risk_control.
- **REL-010 migrator, run 1 and run 2:** both rc 0. Results: 37 entries (last `036_startup_halt`), 76 tables, `risk_control (1, signing_halt, 20, 5, 1)`, 90 intents, 0 receipts, 0 invalid constraints or indexes. The intent content hash is unchanged (`64b466fd…`). `completion_decision.stage` and `execution_park_open_idx` are present.
- **Fresh DB:** 36 entries, signing_halt. REL-008 on the same fixture → open, the expected contrast.
- **036 was edited for E1, so its migration proof was rerun** with the `local/rel011-fixes` build on a fresh fixture (`upgrade-rel011-src.out`). Both runs gave rc 0 and identical results: 37 entries, 76 tables, signing_halt, 90 intents, 0 invalid. Intent hash pre = post = `cae9d323…` (different hash query). The `event_signature` and `event_index` columns and the unique index are present.

## 4. Artifact-bound acceptance on `fomo-rel010:retained` (5 Dec, 7:32–7:49 AM EST)
| Check | Result |
|---|---|
| (a) controls | **PASS.** entries_paused and exits_only → refused, with failed/rejected checkpoints and 0 reservations or authorizations. signing_halt records the opportunity. See **S1** for what happens on restart |
| (b) one exit across a restart | **PASS.** 1 signed exit, 1 authorization. After the restart: still 1, 0 extra sells |
| (c) D2 halt park | **PASS.** Run with no restart and two executors. Parked under halt; mode opened at 7:39:45 AM EST; the exit signed exactly once and the park resolved by 7:40:44. executor2 never signed and no container restarted |
| (c) **D2-b** blocked exit | **FAIL.** The authorizer refused the exit (`reserved_for_exit`, bankroll 0), so the park was set to `block_cleared`. After the bankroll was restored, nothing retried for over 90 s and the park stayed unresolved: a stranded exit. Root cause: no production path ever resolves or retries `block_cleared` parks. A second worker was also head-of-line blocked by the other worker's exit claim |
| (d) D3 membership | **PASS** for second wave (enrolled 4→4), legacy, unknown, null stage, other list, other policy and unavailable. **D3-b FAIL:** the packaged `runSimulatedWorkflow`, an unrelated run, writes the frozen labels and was enrolled (4→5). ChatGPT's point holds: labels alone are not membership |
| (e) D4 cash | **PASS.** Bankroll $1,000, four $5 entries → **$980 spendable** by both the authorizer rule and `spendableCash`. That held after fills, reconcile, a reconcile restart and an executor stack restart: 4 `simulated_holding` reservations, cost legs totalling $20, and inventory of 4 positions kept separate. The uncertain 5th entry stays `entry` (→ $975) |
| M minute coverage | **PASS.** With trades on or off, an ingestor reporting connected, and synthetic trades inside the minute, the result is gap=true and volume=null. History reports `not_observed`: 7 rows, 0 covered, 0 volume |
| **E1** evidence duplicates | **NEW DEFECT.** `raw_market_evidence` gains one row per event on every sync of the same minute (3 events → 6 and 9 rows). There is no unique key. Today it has no SELECT consumers (export/grants only) |
| Fail-closed startup | **PASS.** With the risk_control row deleted, or with `bogus_mode`, startup goes to signing_halt with 0 authorizations |
| Service refusals | **PASS.** Each of these exits 1: an unknown kind, an executor without URLs, an authorizer without a token, a signer unset or set to live, and an ingestor without config. `resolveAutobuyMode(live)` → off. Egress is blocked (EAI_AGAIN/ENETUNREACH). Only postgres and ingestor are default services. 4 services pin dry_run |
| Local-registry digest rehearsal | **PASS (7:48 AM EST).** `copy-tested-oci.sh` → index put 201 with the digest unchanged (`13ac5c2a…`). HEAD returned 200, and the served bytes hash to the digest. Pull-by-digest → `8b019793…`. A wrong expected digest → rc 1 |

## 5. Deploy helper (H1) in a disposable `--privileged` container
- The repo harness passes.
- **Extended harness.** This ran the real REL-010 helper (`3498caf9…`, which matches its pin) with network none. Real docker-compose v2.40.3 interpolated the real `infra/docker-compose.yml`.
  - No marker reached any container in any case.
  - Rejected: forbidden vars, `export` forms, spaced forms, duplicate keys, forbidden bare names, malformed lines, a non-root owner and mode 0666.
  - Non-allowlisted secrets were not copied.
  - The allowlists are per command.
- **H2 NEW DEFECT:** `backup` and `promote` fail against the real compose file (rc 15, "required variable INGEST_DATABASE_URL / INGEST_ROLE_PASSWORD is missing"). Their allowlists omit the compose interpolation keys. CI stubs docker, so it could not see this.
- **H3 NEW DEFECT:** a failed backup leaves a partial `fomo-<stamp>.dump.age` at mode **0644** inside the 0700 directory. The filtered env file in `/run`, which holds DB passwords, was also never removed.
- **Backup permissions:** directory `/var/lib/fomo/backups` is 700 root. Nothing is written to the deploy home. `--no-role-passwords` is not used. The ciphertext is `age` to the root-owned recipient.
- **H4 (report only, bootstrap held):** `setup-deploy-user.sh` still creates `/home/fomo-deploy/backups`. It does not install `age` or provision `/etc/fomo/backup-recipient`. The `deployment-acceptance.md` docs were stale; this patch fixes the docs, but the bootstrap script needs a separately approved change.

## 6. Fixes on `local/rel011-fixes` (commit `c4afc86bd8285647843a0c10794d8c7da9caf19f`, tree `dd9c834a307efc76da03603ab5743272fbde3e47`)
**D2-b.**
- After its retry time, the claim holder asks the authorizer again. A still-refused retry keeps the **same episode** with a new retry time. Only an authorized exit resolves the park; a timer alone never clears it.
- Another worker's exit claim no longer blocks a worker's own pass.
- Signed and failed checkpoints record the real `WORKER_ID` (they previously said `executor`).

**D3-b.**
- Membership also requires the executor's own passing, executable `phasec_candidate` (`d.id = 'exec:candidate:'||c.id`, same mint) whose recorded stage is post_graduation. `inFrozenComparison` gained `candidateStage`.

**E1.**
- The unapplied 036 block adds `event_signature` and `event_index` plus a unique index.
- The sync inserts with `on conflict do nothing`.

**H2.**
- Compose commands (backup, promote, preflight, report) get `POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB INGEST_ROLE_PASSWORD INGEST_DATABASE_URL`, and backup gets only those.
- migrate and diagnostic-start are unchanged.

**H3.**
- Backups are written as umask-077 `.partial` files, with each pipeline's status checked, and renamed only after both dumps succeed.
- Partials and the filtered env file are removed on exit.

**Harness.**
- Every compose env is saved and interpolated on the host with real `docker compose config -q` against `infra/docker-compose.yml`.
- A failed dump must leave 0 files, and no `/run/fomo-allow-*` may remain.
- The `release-pins.json` helper pin is updated to `02c68862…0d972`, and `verify-release-pins.sh` passes.

**Docs and cleanup.**
- Updated `docs/deployment-acceptance.md` (backup location) and `deploy-helper-privileges.txt`.
- Moved the misplaced `spendableCash` doc comment.

**Validation.**
- `npm run lint`, `typecheck` and `build` are green.
- Full `npm test` with a PG16 test DB: **93 files / 396 tests passed**. That includes the new `rel011.integration.test.ts`, which covers:
  - a refused exit does not retry before its time
  - a still-refused retry keeps one episode
  - worker B executes an entry while A holds the exit
  - A signs the exit exactly once after the block clears, with the park resolved
  - repeated passes do not sign again
  - the simulated run and a labels-only row are not enrolled
  - a double sync stores each event once
- **Negative controls:** the new test fails on the REL-010 code; it fails on the old sync (6≠3); and it fails without the provenance check (3≠1). The fixed helper harness passes (`deploy_helper_compose_interpolation=6_ok`), and the same harness fails on the REL-010 helper.
- **Extended H1 rerun on the fixed helper:** backup and promote now give rc 0 and backups are 600 root. All rejections are unchanged and no marker reached any container.
- **Patch:** `/workspace/fomo-rebuild/rel011-fixes.patch`, sha256 `bc02311cf131d7e22544708f03d057b92148b11f9b4441dfe8193f1c496a68aa`. `git am` onto `7be72114` reproduces tree `dd9c834a…`.

## 7. Open items needing a decision (not changed)
- **S1 stale entry.** A halt-recorded opportunity was authorized and signed after a restart into open mode, with no age limit; REL-009 behaved the same. The executor hardcodes `fresh: true`, and spec D6/D12 require freshness with a stated deadline. Proposed fix: compute freshness from `pass_at` against a stated entry deadline, and refuse late candidates as `stale`.
- **R1 (from code review).** If the signer refuses *after* the authorizer saved an authorization, the retry gets `single_intent` every minute. That is loud, not silent, but the exit still needs a decision: an authorizer-side release or expiry of the unconsumed authorization.
- **ITT observation.** Entries refused by a pause are enrolled as `ready` decisions. Confirm the intent-to-treat definition.
- **Exit-claim lease.** The exit claim has no lease (`leaseExpired:false`). If the holding worker dies for good, no other worker takes the exit.
- **`spendableCash`** is not used in production. The authorizer rule (bankroll − Σ reservations) is the production rule; both gave $980.
- **H4** bootstrap changes (held).

## 8. Cleanup and holds
- **Removed by exact name:**
  - containers `fomo-acc34-pg`, `fomo-acc34-registry`, `fomo-acc34-testpg`
  - network `fomo-acc34-net`
  - volume `fomo-acc34-pgdata` and the two anonymous volumes, by ID
  - the `127.0.0.1:5000/fomo-ingestor@sha256:13ac5c2a…` reference (untagged)
  - the /tmp scratch files
- **Shredded:** the /dev/shm pgpass, baseline and token files. **No prune was used.**
- **Kept:** `fomo-rel007` through `fomo-rel010:retained`; the archives re-hash.
- **Holds:** PR #78 is still draft. No merge, push, publish, deploy, restart or production DB write. screener and alerter are stopped. AUTOBUY_MODE=dry_run. No keys, paper or live trading, or alerts. Nothing was posted to ChatGPT.
- **PR #83:** commit `6549c93` (docs only) makes the primary comparators causal: they must already be eligible at decision time, with a one-sided 15-min lookback, and ±15 is secondary only. It keeps the viral feature outside REL-009/REL-010. Draft, CI green.
