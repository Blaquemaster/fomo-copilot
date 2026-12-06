# Release readiness packet 37: artifact-bound acceptance of REL-013

Date: Sat Dec 5, 2026 (America/New_York). Nothing was pushed, posted, merged, deployed, published or restarted. PR #78 stays draft.

## 1. Verdict

**REL-013 is not accepted as built.**
- **What holds on the artifact:** provenance and reproducible build; the 90-intent upgrade and 036; transitions (a)–(e); all 14 Packet 36 probe cases; all six of ChatGPT's exposure-gate cases (plus a two-worker variant); deadline-source protection; the H4 harnesses.
- **What fails on the artifact:** four defects (section 6).
  - E-1, a legacy reservation bypasses the exposure gate after the upgrade.
  - E-2, `fomo_exec` can re-purpose an open exposure out of the gate.
  - E-3, halt-mode opportunity bookkeeping is still mint-scoped.
  - F-1, the real executor service never calls the fee-funding RPC.
- **The patch:** all four are fixed at the root in `rel014-fixes.patch`, one commit on 9cdcc7b. With it, every case passes on a patched image.
- **Next step:** this is a source patch. It needs a cloud-agent branch and a new artifact build.

## 2. Retained candidate (as received, verified independently)

| Item | Value |
|---|---|
| Head | 9cdcc7bdddc19a02f5487cdd10ac2c6882e140ca, tree f185e834d857… (GitHub commit record agrees; parent a100634) |
| History | 1293917, e2b2655, 91d76be = the rel013 patch applied to 0c466aa4 (tree c7cd100e…, verified), then 75b526f (deadline from T0), a100634 (exposure gate + fee boundary), 9cdcc7b (test-only candidate replacement) |
| CI run | 47544992065, push on `cursor/acceptance-1-8ff7`, attempt 1, success; verify job 145751523384, compose-gates job 145751523674 |
| Artifact | id 15943685478, `release-oci`, 82,949,877 bytes, zip digest sha256:e8519dc4…, not expired, workflow_run head_sha 9cdcc7b |
| Archive sha256 | b1d3c5f16a30a9201ab6cfd7b7e7d95848d94586f520ce540f095c8acf6e3aba (re-hashed at the end: unchanged) |
| OCI index | sha256:306cd2528bd9e821d8af6f4cc9585076fd1263b0a89a03090d2767947de4578c |
| Image | config 31c46296dd3e…, 7 layers, linux/amd64, user node, created 16:59:53 UTC; loaded as `fomo-rel013:retained` |

Provenance (all pass):
- `index.json` sha equals the registry digest; 9 blobs, 0 bad.
- Handoff verification passes with the provenance id, and with the numeric id plus the GitHub artifact record.
- `verify-release-metadata`: REL-007 records preserved; schema 036 matches.
- 10 negatives all refuse: numeric id with no record, id 999, REL-012 record, wrong head sha, record from another run, expired, record with wrong id, wrong run id, REL-012 archive, REL-012 handoff.
- CI logs (read through the GitHub connector): 101 files / 436 tests, including packet36 (8), rel013 (5) and feeFunding (2+2); gitleaks scanned 269 commits, no leaks; digest-pinned pull matches 306cd252…; handoff matches; `deploy_bootstrap=rehearsed`, `backup_prerequisites=rehearsed`, `deploy_helper_compose_interpolation=6_ok`.
- Reproducible build from `git archive` 9cdcc7b in the pinned node image: dist 948 identical, 0 differ, 0 missing; non-dist 273 identical to git; 5 not in git, all tsbuildinfo.
- `scripts/`, `infra/docker-compose.yml` and `.github/` are identical between 0c466aa4 and 9cdcc7b. `verify-release-pins.sh` matches at 9cdcc7b and at the patched head.
- Registry rehearsal: `copy-tested-oci.sh` to a throwaway local registry returns `digest unchanged sha256:306cd252…`; a wrong expected digest (REL-012's) refuses with rc 1.

## 3. Environment

- **Network:** `fomo-acc37-net`, created `--internal` from the start (`internal=true`); egress test gives EAI_AGAIN.
- **Database:** postgres:16 on that network.
- **Roles:** the artifact's `infra/sql/fomo-product-roles.sql`.
  - executor and reconcile: `fomo_exec`
  - authorizer: `fomo_auth`
  - evaluate: `fomo_report`
  - history: `fomo_ingest`
  - signer: no DB login
- **Services:** executor, authorizer and signer ran as separate read-only, cap-dropped containers.
- **Excluded:** no production data, keys, RPC or services.

## 4. Upgrade and 036 (90 legacy intents)

| Case | Result |
|---|---|
| Baseline 6555907 fixture | 42 tables, 23 migrations, 90 intents |
| REL-013 upgrade, runs 1 and 2 | rc 0; 37 migrations; 78 tables; signing_halt; intent hash unchanged; 0 invalid constraints or indexes |
| Fresh DB | REL-013: 36 migrations / 78 tables. REL-008 contrast: 76 tables, and `open` on the fixture |
| 036 amendment path | REL-011→REL-013 (entry_deadline 0→1) and REL-012→REL-013: intent hash unchanged; schema diff versus direct install 0 |
| Legacy exposure across the upgrade | **FAIL on the artifact (E-1).** A REL-012 consumed-unsigned entry reservation keeps account '' after the upgrade, and REL-013 then authorizes run B for the same mint and wallet: 2 reservations, 2 authorizations. Patched: account backfilled from the authorization, run B gets `exposure`, 1 authorization |

## 5. Acceptance results

### 5.1 Transitions and regressions (artifact, and again on the patched image: same results)

| Case | Result |
|---|---|
| (a) entries_paused / exits_only / signing_halt | `unfilled_paused` with 0 reservations and 0 authorizations; signing_halt records opportunity + enrollment; restart in `open` signs only the halt-enrolled entry; paused entries stay terminal |
| S1 deadline | inside the window: signed; outside: `expired_unfilled`, 0 authorizations; restart resurrects nothing; halt→open across the deadline: `expired_unfilled` |
| (b) signed exits across restarts | 3 exits: each 1 signed, 1 authorization, 1 consumed, 0 sells |
| (c) D2 halt park, two workers, zero bankroll | `fee_shortfall` parks and recovers to authorized; no container restarted |
| (d) D3 / ITT under `fomo_report` | 6 enrollments (2 expired_unfilled, 2 unfilled_paused, 2 unresolved); unchanged by the simulated run |
| (e) D4 reconcile under `fomo_exec` | 4 reservations become `simulated_holding`, 4 cost legs, total 20, spendable 980; the uncertain 5th keeps its entry reservation (975) |
| M / E1 under `fomo_ingest` | coverage recorded, gaps marked |
| Fail-closed | missing or invalid control gives signing_halt with 0 reservations; AUTOBUY live resolves to off |
| Role negatives | `fomo_auth` cannot delete a reservation; `fomo_exec` cannot insert an authorization or change control; `fomo_report` cannot write a decision |

### 5.2 Packet 36 probe cases (each in a fresh DB with the restricted roles; in-process image code)

| Case | Artifact | Patched |
|---|---|---|
| dl-jump, dl-transit, dl-forged | PASS | PASS |
| dl-null (REL-013 semantics: the request deadline is ignored; the bound deadline is T0+240 from the frozen enrollment even with a missing or forged far-future request deadline; no enrollment gives `entry_deadline_missing`; nothing signs after it) | PASS | PASS |
| r1-consume-crash, r1-persist-crash | PASS | PASS |
| refuse-race | PASS | PASS |
| lease-renew (114–116 s left after each tick), lease-stop, lease-revive | PASS | PASS |
| uncertain-queue, completion-restart, p1, itt | PASS | PASS |

The first dl-null run on the artifact failed only because the probe still expected the REL-012 behaviour (refuse a request with no deadline). REL-013 deliberately ignores the request's deadline. I rewrote the case to check the derived deadline; evidence is in `probe37-rel013-14.out` and `probe37-rel013-dlnull.out`.

### 5.3 ChatGPT's exposure-gate cases

| Case | Artifact | Patched |
|---|---|---|
| Run A uncertain (consumed, unsigned); run B same mint/account: no second authorization, B not signed | PASS (1 authorization, 1 reservation) | PASS |
| Run A `expired_unfilled`; fresh run B eligible and signs | PASS | PASS |
| Another mint progresses while X is uncertain; X's $5 stays deducted (bankroll 15, exit reserve 5: Y signs, Z `reserved_for_exit`, reserved 10) | PASS | PASS |
| Independent simulated domains (primary, arm-b, arm-c, one synthetic wallet) do not block each other; a new run id inside a domain gets `exposure_open` | PASS | PASS |
| Race: 4 concurrent cross-run authorizations per mint × 6 mints → exactly one each, the rest `exposure_open`; two executor workers on two runs of one mint → one attempt | PASS | PASS |
| Restart (new worker, past the deadline) keeps the uncertainty, the reservation and the enrollment count; run B still blocked | PASS | PASS |
| Extra: a later run of a mint seen in an earlier halt gets its own opportunity and enrollment | **FAIL (E-3)**: opportunity keyed `opportunity:<mint>`, run B never enrolled | PASS |

### 5.4 Deadline-source protection (artifact roles; the same results after the artifact migrate re-runs, and on the patched image)

- **`fomo_exec`:** every UPDATE of `frozen_enrollment` is denied: t0, entry_due, entry_deadline, id, mint, arm, stage, list_version, policy_version, enrolled. So are DELETE, TRUNCATE and upsert-do-update. A duplicate id hits the primary key, the row is unchanged, and there are no column UPDATE privileges.
- **What `fomo_exec` keeps:** insert-once (needed to create the enrollment) and its outcome updates on `completion_decision` and `workflow_step`.
- **`fomo_auth`:** column SELECT on `frozen_enrollment.id` and `.t0` only. mint, entry_deadline, entry_due, policy_version, enrolled and `*` are denied, as are update and insert. It has no access to `phasec_candidate`, `completion_decision` or `execution_claim`.
- **Exposure integrity (artifact):** `fomo_exec` can change an open entry reservation's purpose to `exit` or `reconciliation` (UPDATE 1), which drops it out of the gate (E-2). Account, mint, domain and amount changes are denied. Patched: both re-purposes are refused by the guard.

### 5.5 Fee funding through the real service path (`serviceLoop.js executor` container + the local JSON-RPC fixture on the internal network; live disabled)

| RPC mode | Artifact `fee_funding` step | Patched |
|---|---|---|
| funded (5,000,000 lamports) | unknown | **ready** |
| short (4,999) | unknown | **shortfall** |
| JSON-RPC error / HTTP 503 / malformed | unknown | unknown |
| unreachable host / `SOLANA_RPC_URL` unset | unknown | unknown |
| fixture requests received | **0** (F-1) | 5 `getBalance` |

In every mode: `submit:false` and 0 receipts, and one signature per entry at the submission boundary.

### 5.6 H4 (disposable containers only; the real privileged bootstrap stays held)

| Harness | Result |
|---|---|
| `test-deploy-bootstrap.sh` | rc 0, `deploy_bootstrap=rehearsed` |
| Bootstrap refusals | secret.txt, malformed.pub, two.pub, no_recipient, age_missing, age_broken, private_identity_present |
| Stops before replacement (promote, diagnostic-start, migrate) | age/recipient/secret/identity/backup-dir prerequisites, unsafe ownership and modes, symlink, and sudo env overrides |
| `test-deploy-prerequisites.sh` | rc 0 |
| `test-deploy-helper-env.sh` | rc 0, allowlist, ciphertext root 0700, 6 compose interpolations ok (docker-compose sha256 dba9d98e… checked) |
| Extended helper harness | 93 refusals, 0 secret markers reached a container |

## 6. Defects and fixes (`rel014-fixes.patch`)

| Id | Defect on the artifact | Root fix |
|---|---|---|
| E-1 | Reservations written before the exposure columns get `account=''`; the gate matches the wallet exactly, so a pre-upgrade uncertain entry does not block a new run of the same mint (2nd authorization issued) | migrate backfills `account` from the authorization's wallet; the queue and authorizer gates also treat an unknown ('') account as the wallet's (single-wallet, fail-closed) |
| E-2 | `fomo_exec` holds `UPDATE (purpose)` (needed to settle simulated fills) and can turn an open entry reservation into `exit`/`reconciliation`, removing it from the purpose-filtered exposure index and gate | `risk_reservation_purpose_guard` trigger: the only allowed purpose change is entry → simulated_holding (applies to every role) |
| E-3 | Halt-mode opportunity bookkeeping is keyed `opportunity:<mint>` and the queue filter is mint-scoped, so a later run of a mint seen in an earlier halt never gets its own opportunity or enrollment (breaks ITT once-per-enrollment) | key `opportunity:exec:candidate:<id>` and filter by run |
| F-1 | `serviceLoop` never passes a fee-funding reader to `runExecutorOnce`, so the real service always records `unknown` and the RPC is never called; the boundary gate is wired only in tests | the executor service builds `jsonRpcFeeFunding` from `SOLANA_RPC_URL`; unset stays unknown; the funding API is exported from core |

Patch facts:
- **File:** `rel014-fixes.patch`, 1 commit (a402795) on 9cdcc7b, 6 files, +219/−5.
- **sha256:** `e0332cc6fc6b736c4dcf5c622691c4d5732564dbabb927725762e039b7688811`.
- **Apply check:** `git am` on a clean 9cdcc7b gives the same tree as the working branch (b897c66b…). Regex secret scan is clean.
- **New tests:** `rel014.integration.test.ts`, 3 tests. All fail on 9cdcc7b and pass on the patch (negative control).
- **Checks:** prettier, lint and typecheck pass. Full suite: 102 files, 436 tests in the container (maxWorkers=2); the 3 hostChecks tests refuse to run inside a container by design and pass on the host, 13/13. Total 439, all passing.
- **Container-level reruns on a patched image** (the artifact plus rebuilt dist; acceptance only, not a release build) all pass: upgrade exposure, deadline source, fee service, (a)–(e), all 22 probe cases.

## 7. Open items and disclosures

1. **Next build:** the patch must go out as a branch from cloud agent bc-25138e40-3f39-5c2c-8c51-d16f6f808ff7 and be rebuilt (REL-014). Re-applying roles or migrate on production is held.
2. **Cross-run cases are unreachable in production today:** `PhaseCRepository.insertCandidates` does `on conflict (mint) do nothing`, and nothing deletes candidates. A later run of the same mint never arises, contrary to 9cdcc7b's commit message ("a fresh run deletes that row"). The cross-run cases were exercised by deleting the candidate row in fixtures, as the CI tests do. The gate is still correct defence in depth.
3. **Initial T0 is still set by the executor:** `fomo_exec` inserts the first `frozen_enrollment` row and chooses its T0. It can never change it afterwards. A DB-side derivation from the candidate time would close this.
4. **The executor can delete reservations:** `fomo_exec` keeps DELETE on `risk_reservation` for refusals and finalization, so a compromised executor could still delete an uncertain reservation. Code paths only delete after a definitive refusal or non-execution.
5. **Simulated holdings are never released:** `simulated_holding` reservations are not released when a position closes. That cannot be reached while exits are held at the submission boundary, but it will blacklist the mint once exits fill.
6. **Funding is read late:** fee funding is read after signing, before the attempt is persisted (an RPC call of up to 5 s inside that window). Before enabling live, read it before authorizing.
7. **Upgrade can stop on duplicates:** the exposure unique index would stop a migration if two legacy entry/holding rows share domain, account and mint after the backfill (fail-closed; not seen in fixtures).
8. **No domain setting in the real service:** the authorizer service has no execution-domain setting (always `simulated:primary`). Independent portfolios are code-level configuration.
9. **Probe change:** dl-null was rewritten for REL-013's derive-from-T0 design (section 5.2).

## 8. Holds

- Branches and draft PRs only; PR #78 stays draft.
- No merge, deploy, publish, service restart or production DB write.
- Screener and alerter stay stopped; AUTOBUY_MODE=dry_run.
- No paper trading, alerts, real or user keys, live trading or new paid services.
- REL-007 and REL-008 not rebuilt.
- No secrets or raw production records in this report.
- No `docker volume prune`.
- Decrypts only to /dev/shm.

Cleanup (exact names, no prune):
- **Removed:**
  - containers `fomo-acc37-pg`, `fomo-acc37-rpc`, `fomo-acc37-registry`, `fomo-acc37-export` and all `fomo-acc37-*` stack containers;
  - network `fomo-acc37-net` and volume `fomo-acc37-pgdata`;
  - images `fomo-acc37-testnode:local` and `fomo-acc37-patched:local`;
  - temporary worktrees and /tmp/acc37-*.
- **Shredded:** /dev/shm `acc37-baseline.sql`, `acc37-st`, `acc37-at`, `fomo-acc37.pgpass` and `fomo-acc37.rolepw`.
- **Remaining:**
  - `fomo-rel007`…`fomo-rel013:retained`;
  - the archive hash is unchanged;
  - branch `local/rel014-fixes` in `/workspace/fomo-rehearsal/repo-rel013`.

Evidence: `/workspace/fomo-rebuild/acceptance-37/`.
