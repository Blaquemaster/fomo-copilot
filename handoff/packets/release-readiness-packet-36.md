# Release readiness packet 36: artifact-bound acceptance of REL-012

Date: Sat Dec 5, 2026 (America/New_York). Nothing was pushed, posted, merged, deployed, published or restarted. PR #78 stays draft.

## 1. Verdict

**REL-012 is not accepted as built.** Seven defects were found on the exact REL-012 artifact, six of them against Packet 35 cases (deadline, R1 crash/replay, lease renewal and reclamation, uncertain-entry queue) and one in the product role grants. All are fixed at the root in `rel013-fixes.patch` (3 commits on top of 0c466aa4). The patch passes the full suite and all 14 probe cases. It is a source patch; it still needs a cloud-agent branch and a new artifact build. The acceptance cases that already passed on the artifact (transitions a–e, S1, ITT, P1, refuse race, completion restart, upgrade/036, provenance, H4) are kept as regressions.

## 2. Retained candidate (as received, verified independently)

| Item | Value |
|---|---|
| Commit | 0c466aa4dc5b2378c4f63c3dc9d5dfdd3da82331 (tree 8e535389…) |
| CI run | 47536402423 (verify job 145724735999, compose-gates job 145724736151) |
| Artifact id | 15939133990 |
| Archive sha256 | 07ced5bb0d13076357ddbec96155d373060b37bd08a7e459a11c01ad8cf24107 (re-hashed at the end: unchanged) |
| OCI index digest | sha256:99d7728277a9d89b5625e49d6268611b4405cc5c3ac00d7d1f43dfb181e63a7a |
| Image config | sha256:f17ef6c50c44…, 7 layers, linux/amd64, user node (loaded as `fomo-rel012:retained`) |
| Base | node:22.23.4-bookworm-slim@sha256:5ec23b7c… |

Provenance checks (all pass):
- OCI `index.json` sha equals the registry digest; 9 blobs, 0 bad.
- Handoff verification passes with the numeric artifact id plus the GitHub run/artifact JSON, and with the provenance id; 10 negatives all refuse (numeric id with no record, wrong id, REL-011 record, wrong head sha, record from another run, expired, record with wrong id, wrong run id, REL-011 archive, REL-011 handoff).
- Reproducible build: rebuilt from `git archive` of 0c466aa4; dist files 932 identical, 0 differ, 0 missing; non-dist files identical to git 269; 5 not in git are tsbuildinfo caches. `.github/workflows` is identical between 7be7211 and 0c466aa4.
- CI logs read: 98 files / 419 tests; gitleaks 263 commits, no leaks; digest-pinned pull matches; compose-gates pass.
- Registry rehearsal: `copy-tested-oci.sh` to a throwaway local registry returns `digest unchanged sha256:99d77282…`; a wrong expected digest refuses (rc 1).
- `verify-release-pins.sh`: pins match, at 0c466aa4 and at the patched head (the patch touches no pinned file).
- REL-007 image preserved; schema 036 matches the artifact metadata.

## 3. Historical references

REL-007 through REL-011 images (`fomo-rel007`…`fomo-rel011:retained`) are still present and were not rebuilt. REL-008 was used only as the contrast case in the upgrade.

## 4. Upgrade and 036 (90 legacy intents)

| Case | Result |
|---|---|
| Baseline 6555907 fixture | 42 tables, 23 migrations, 90 intents |
| REL-012 upgrade, run 1 and run 2 | rc 0 both; 37 migrations; 78 tables; `risk_control` = signing_halt; intent hash unchanged per DB; no invalid constraints or indexes |
| Fresh DB | REL-012: 36 migrations / 78 tables |
| REL-008 contrast | fresh: 76 tables; on the fixture it leaves risk_control `open` |
| 036 amendment path | REL-010→REL-012 and REL-011→REL-012: `entry_deadline` column present (0 before, 1 after); schema diff versus a direct REL-012 install is 0 |
| `risk_authorization.entry_deadline` | timestamptz, nullable (see D-2 and D-3: legacy null rows are not trusted for new entries) |

## 5. Acceptance run on the artifact (restricted roles)

Roles: executor/reconcile `fomo_exec`; authorizer `fomo_auth`; evaluate `fomo_report`; history `fomo_ingest`; signer has no DB login. Executor, authorizer and signer ran as separate containers on an internal-only network. Real roles file `infra/sql/fomo-product-roles.sql`. Real bootstrap and helper harnesses; no production DB, keys or services.

### 5.1 Transitions and regressions (image 0c466aa4)

| Case | Result (PASS unless marked) |
|---|---|
| (a) entries_paused / exits_only | entry gives `unfilled_paused`, 0 reservations, 0 authorizations; signing_halt records opportunity + enrollment; after restart in `open` only the halt-enrolled entry signs; paused entries stay terminal |
| S1 deadline | inside the window: signed; outside: `expired_unfilled`, 0 authorizations; restart resurrects nothing; halt→open across the deadline gives `expired_unfilled` |
| (b) signed exits across two restarts | 3 exits: 1 signed, 1 authorization, 1 consumed, 0 sells each |
| (c) D2 halt park, two workers, zero bankroll | `fee_shortfall` parks and recovers; no container restarted (restarts=0); one signature per exit |
| (d) D3 / ITT under `fomo_report` | 8 members; unchanged by the simulated run |
| (e) D4 reconcile under `fomo_exec` | **FAIL on the artifact; PASS on the patch.** On the artifact: `permission denied for table risk_reservation`, 0 cost legs, 4 reservations never converted. Run as owner it converts 4 to `simulated_holding` with 4 cost legs, so the logic was right and the grant was missing (D-7). With the patched grant, under `fomo_exec`: 4 `simulated_holding`, 4 cost legs, total 20, spendable 980 |
| M / E1 minute coverage under `fomo_ingest` | matches Packet 35 |
| Fail-closed startup | missing or invalid `risk_control` gives signing_halt with 0 reservations; `AUTOBUY` live resolves to off; egress EAI_AGAIN |
| Role negatives | `fomo_auth` cannot delete a reservation or read `frozen_enrollment`; `fomo_exec` cannot insert an authorization or change `risk_control`; `fomo_report` cannot write a decision (all permission denied) |

### 5.2 Packet 35 cases, each in a fresh DB with the restricted roles

| Case | Artifact 0c466aa4 | Patch (rel013) |
|---|---|---|
| dl-jump (clock jump between authorize and sign) | PASS |
| dl-transit (deadline crossed between authorize and sign) | **FAIL** |
| dl-forged (request carries an earlier `now`) | **FAIL** |
| dl-null (entry grant without a deadline) | **FAIL** |
| r1-consume-crash (crash after consume, replay after the deadline) | **FAIL** |
| r1-persist-crash (crash at the sign/persist boundary) | **FAIL** |
| refuse-race (/refuse versus consume, 12 iterations) | PASS (exactly one wins; never invalidates a consumed attempt) |
| lease-renew (renewal during a slow sign call) | **FAIL** (84 s left at t+36: tick skipped) | PASS (114 s) |
| lease-stop (reclaim after renewal stops; old worker fenced) | PASS |
| lease-revive (expired lease not revived) | **FAIL** | PASS (`lost_fence`) |
| uncertain-queue | **FAIL** |
| completion-restart (persisted intent-scoped completion state) | PASS |
| p1 (terminal `unfilled_paused` across reopen and restart) | PASS |
| itt (once per enrollment, finalization) | PASS |

The patch column was run from the patched source at commit 7018c0c. Later commits changed only the roles grant, `permissions.ts`, the fee-funding module and tests; no executor/authorizer/signer code. The final head is covered by the full suite.

### 5.3 Fee funding against an RPC fixture

- On the artifact there are only stub-function tests; no JSON-RPC adapter and no caller of `liveExecutionReady` exist.
- Patch: `jsonRpcFeeFunding` (Solana `getBalance`, caller-supplied endpoint, timeout) plus `feeFunding.rpc.test.ts` against a local HTTP fixture. Funded gives ready; below the requirement gives shortfall; an RPC error, HTTP 503, malformed JSON, string/negative/missing value, timeout and unreachable endpoint all give `unknown`, and unknown never satisfies `liveExecutionReady`. 2 tests pass. No funded wallet and no production RPC were used.
- The fee-cap check (`fee_shortfall`) is a separate check and is labelled as such.

### 5.4 H4 rehearsal (disposable containers only; the real privileged bootstrap stays held)

| Harness | Result |
|---|---|
| `test-deploy-bootstrap.sh` (real `setup-deploy-user.sh` + real helper via sudo, real Debian age) | rc 0, `deploy_bootstrap=rehearsed`; every missing or unsafe prerequisite stops before any mutation or image pull: age_missing, recipient_missing, recipient_secret, private_identity_present, backup_dir_missing, recipient_world_writable, recipient_deploy_owned, backup_dir_mode_755, backup_dir_deploy_owned, backup_dir_symlink, env_override_by_sudo, source_only_by_sudo |
| `test-deploy-prerequisites.sh` | rc 0, `backup_prerequisites=rehearsed` |
| `test-deploy-helper-env.sh` | rc 0, `deploy_helper_env=allowlist`, `backup_ciphertext=root_0700`, `deploy_helper_compose_interpolation=6_ok` (standalone docker-compose, sha256 dba9d98e…, checked) |
| Extended helper harness (`--privileged`, real helper, real compose interpolation) | forbidden or duplicate or bare env names stop every env-consuming command; marker values reached a container 0 times; backups root 0700 |

Public recipient root-owned 0644 and a preinstalled working age before any mutation are exercised as in Packet 35. Real installation is held.

## 6. Defects and fixes (all in `rel013-fixes.patch`)

| Id | Defect on the artifact | Root fix |
|---|---|---|
| D-1 | The signer trusted the request's `now`, so in-transit delay or a forged time produced a late signature | Signer uses its own clock (injectable for tests); the request's `now` is diagnostic only |
| D-2 | An entry grant with no deadline was accepted | `issueAuthorization` refuses a missing/non-finite deadline (`entry_deadline_missing`) and one already passed (`entry_deadline`) |
| D-3 | Authorizer consume did not enforce the deadline | Consume SQL (and the memory store) reject a consume after the deadline; reason `entry_deadline` |
| D-4 | At the expiry pass, a consumed-but-unsigned grant (crash after consume, or a persist failure) was finalized as `expired_unfilled` and its reservation deleted, scoring it zero in ITT | New `holdUncertain`: keeps the reservation, writes `signing_unknown`, never finalizes an entry whose consumption cannot be proven unsigned |
| D-5 | An uncertain entry blocked the entry queue forever | Uncertain entries leave the queue but keep the reservation and stay reconcilable |
| D-6 | The fence revived an expired lease with no successor; the renewal guard skipped the 30 s tick so renewal happened only at 60 s | `fenced()` requires `leased_until > now()`; renewal runs on every tick |
| D-7 | Under `fomo_exec`, reconcile cannot settle simulated fills (`permission denied for table risk_reservation`) | `GRANT UPDATE (purpose) ON risk_reservation TO fomo_exec` only (the executor still cannot insert a reservation or change an amount); `permissions.ts` updated; a test applies the shipped `fomo_exec` statements to a scratch role and settles under it |

The patch also adds the fee-funding RPC reader and fixture test (section 5.3).

Negative control: the 5 new rel013 tests fail 5/5 on 0c466aa4 and pass 5/5 on the patch. Six existing test files only gained an entry deadline in their fixtures (mechanical); rel012.gaps moved its deadline to +60 s.

Patch:
- `rel013-fixes.patch`, 3 commits (7018c0c, fcc6b57, bdbecd1) on 0c466aa4, 14 files, +723/−20.
- sha256 `25d92b91505b485c2687796889845b83dea4bbf74d48c452bb35ebe40407fb34`.
- `git am` onto a fresh 0c466aa4 checkout succeeds and yields the same tree (c7cd100e…) as the working branch. Regex secret scan of the patch is clean.
- Prettier, lint and typecheck pass. Full suite: 99 files / 423 tests in the container (maxWorkers=2); the hostChecks file (3 tests) refuses to run inside a container by design and passes on the host, 13/13. Total 426 tests, all passing. CI had 98 files / 419 tests.
- Deploying the ROLE-1 fix needs the roles SQL re-applied on the database. That is a production DB write and is held.

## 7. Open items and disclosures

1. The patch must go out as a branch from cloud agent bc-25138e40-3f39-5c2c-8c51-d16f6f808ff7 and be rebuilt as a new artifact (REL-013). Nothing here changes REL-007 or REL-008.
2. The entry deadline value comes from the executor (`frozen_enrollment`). `fomo_auth` cannot read that table and `fomo_exec` can update it. The authorizer should derive the deadline itself. Not changed (design decision).
3. Queue terminal gating is mint-scoped, not run-scoped. Policy decision.
4. `finalizedUnfilledState` is dead code with a tautological ternary; finalization really happens on the expiry pass after reopen.
5. `liveExecutionReady` still has no caller on the live path; live execution is held. Wiring the adapter in is a new feature.
6. `inFrozenComparison` excludes readiness `unavailable`.
7. DB tests are flaky at high parallelism (duplicate pg_type keys, deadlocks); use `--maxWorkers=2` as CI does. One run had extra failures from a leftover role in my test database; a clean DB passes.
8. Disclosure: the first runs of this acceptance used a Docker network that was not internal; it was recreated with `--internal` at about 11:15 and the stack rerun. Earlier runs showed DNS failures and no external endpoints. All reported results above are from the internal network.
9. The simulated run needs owner access for fixtures; the fomo_report run is for evaluation only.

## 8. Holds

Branches and draft PRs only; PR #78 stays draft. No merge, deploy, publish, service restart, or production DB write. Screener and alerter stay stopped; AUTOBUY_MODE=dry_run. No paper trading, alerts, real or user keys, live trading, or new paid services. REL-007 and REL-008 not rebuilt. No secrets or raw production records in this report. No `docker volume prune`. Decrypts only to /dev/shm.

Cleanup (exact names, no prune): removed containers `fomo-acc36-pg`, `fomo-acc36-testpg` (recreated once for the final test run), `fomo-acc36-registry`; network `fomo-acc36-net`; volume `fomo-acc36-pgdata` and the anonymous volume of the test DB; image `fomo-acc36-testnode:local`; worktrees repo-rel012-neg and the temporary am checkout; /tmp/acc36-*. Shredded /dev/shm/acc36-baseline.sql, acc36-st, acc36-at, fomo-acc36.pgpass and fomo-acc36.rolepw. Images fomo-rel007…rel012 `:retained` remain; the archive hash is unchanged. Evidence is in /workspace/fomo-rebuild/acceptance-36/.
