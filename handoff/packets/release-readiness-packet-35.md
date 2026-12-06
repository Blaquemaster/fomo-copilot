# REL-011 release-readiness packet 35

Prepared Saturday 5 Dec 2026, about 9:40 AM EST, by Grok Bot. It follows ChatGPT's Packet-34 review (`chatgpt-review-packet34.md`) and runs it against the exact REL-011 artifact.
This packet contains no secrets and no raw production records. Everything below is an identifier, a hash, an aggregate count or a synthetic fixture.

**Overall status:** REL-011 is retained, verified, reproducible and registry-rehearsed.
- All prior defects stay fixed: D1–D4, M, E1, H1–H3. The zero-bankroll exit cause is gone.
- S1, fee_shortfall and the 90-intent upgrade pass.
- The new Packet-34 acceptance cases found **five defects: P1, ITT-1/2, R1, L1 and H4.** All five are reproduced on the packaged image (or the REL-011 scripts) and fixed at the root.
  - The fixes are on local branch `local/rel012-fixes`: commit `b85d7ee` on `f4b921f4`, exported as `rel012-fixes.patch`.
  - Each new test fails on REL-011 code (negative control) and passes with the fix.
  - The fixes are **not pushed and not built**. They need a REL-012 CI candidate and another artifact-bound run.
- **REL-011 (`5961eb63…`) is NOT a deploy candidate.**
- Exception A stays open. Merge, publish, deploy, real bootstrap installation, restarts and live trading are all **held**.

Evidence directory: `/workspace/fomo-rebuild/acceptance-35/`.

## 1. Retained release candidate: REL-011 (zero rebuilds)
| Item | Value | Check |
|---|---|---|
| Source commit | `f4b921f432a775fad35bea74c04576962b527b31`, tree `db7c6b046f8586470e83c437bd877ce0ddba242d`, base `cdbf6e7b` | The tree equals the hand-off `treeHash`. This is the draft PR #78 branch `cursor/acceptance-1-8ff7`, still draft and unmerged. `9380831` failed CI first; `f4b921f4` is the built head ✅ |
| CI run | `47526994168`, attempt 1, push, success, 5 Dec 8:48–8:55 AM EST | `verify` (job 145695711917) passed: **95 files / 409 tests**. packet34.acceptance (12 tests), packet34.integration, rel011 and rel010 ran. Gitleaks: 255 commits, no leaks. `compose-gates` (job 145695712196) passed: deploy_helper_env=allowlist, backup_ciphertext=root_0700, compose_interpolation=6_ok, backup_prerequisites=rehearsed, digest-pinned pull matches ✅ |
| Artifact | **`15935616976`** `release-oci`. Zip `sha256:f004c128207be448302b72f89136bc3f8d648952c255c30588a6449babd1b132`, 82,880,515 bytes, not expired, created 8:54 AM EST | I fetched the GitHub API record myself: workflow_run 47526994168, head_sha f4b921f4, branch cursor/acceptance-1-8ff7. The CI upload log prints the same id and digest ✅ |
| `release-oci.tar` | `da37c3ff8ca08f44e0a7622569f386619d73bb0f5ed081a95380ae653839cffb` | Equals `ociArchiveSha256`. All 9 blobs self-verify. The store copy is identical ✅ |
| Sidecars | digest `62ffdefc…6c38`, handoff `961f24c7…4666`, migrations `b037e095…01db` (36 ids through `036_startup_halt`) | The provenance id is `run:47526994168:attempt:1:archive:da37c3ff…`, pushed:false ✅ |
| OCI / registry digest | **`sha256:018be4feafb9060a9aaa0224a4e048e7ef8881ed812ddd315719a7af3748859b`** (index.json) | → platform manifest `sha256:f6a38a3a…29236` → config `5961eb63…` plus 7 layers ✅ |
| Loaded image | **`fomo-rel011:retained` = `sha256:5961eb637e3c476bd9e062d8e5c4330282c196d2ffa8ba25de7b29114dc1cd7c`** | Loaded with skopeo from the archive (no build, pull or push). linux/amd64, user node, NODE_VERSION 22.23.4, base `node:22.23.4-bookworm-slim@sha256:5ec23b7c…`, created 8:51 AM EST ✅ |
| Reproducible build | `git archive f4b921f4` built in the pinned node image with `npm ci` and `npm run build` | **dist 916/916 identical, 0 differ, 0 missing.** 265 non-dist files are identical to git. The only extras are 5 `tsconfig.tsbuildinfo` ✅ |
| Verifiers | verify-release-handoff, run with the provenance id **and** with numeric id 15935616976 plus the GitHub record; verify-release-metadata (`--preserve-rel007`) | Pass ✅ |

**D1 (bound artifact record): PASS.** All of these negatives were rejected with rc 1:
- the numeric id without a record, and `999`
- the REL-010 record
- a wrong head_sha, and a record for another run
- an expired record, and a wrong run id
- the REL-010 archive, and the REL-010 handoff

The publish workflow and the verifiers are unchanged since REL-010 (`git diff 7be7211 f4b921f4 -- .github/ verify-release-*` is empty).

## 2. Historical references (untouched, not rebuilt)
REL-007 `906588…`, REL-008 `70472e9b…`, REL-009 `00b88771…` and REL-010 `8b019793…` are all still present. None of them is a deploy candidate.

## 3. Upgrade rehearsal and migration 036 (synthetic PG16)
- **Baseline:** 42 tables, 23 migrations, 90 legacy intents, no risk_control.
- **REL-011 migrator, run 1 and run 2:** both rc 0. Results:
  - 37 entries (last `036_startup_halt`), 78 tables
  - `risk_control (1, signing_halt, 20, 5, 1)`
  - 90 intents, 0 receipts, 0 invalid constraints or indexes
  - The strict intent hash (it includes created_at) is unchanged: `827ca792…`
- New since REL-010: `frozen_enrollment`, `execution_claim`, the evidence event columns and their unique index. New columns: risk_authorization `invalidated_at, last_valid_block_height, signature, signer_status`; completion_decision `arm, enrollment_id, execution_state, stage`.
- **Fresh DB:** 36 entries, signing_halt. REL-008 on the same fixture → open, the expected contrast.
- **A DB already migrated by REL-010** (036 recorded), then migrated by REL-011, gets the new tables, index and columns. This is the 036-amendment path.
- The REL-012 patch does not touch `ingest.ts` or any migration, so the 036 proof stands.

## 4. Artifact-bound acceptance on `fomo-rel011:retained` (5 Dec, 9:00–9:35 AM EST)
| Check | Result |
|---|---|
| (a) controls | entries_paused records `enrolled_unfilled` / `unfilled_paused` with 0 reservations and 0 authorizations. signing_halt records the opportunity and its enrollment. After a restart into open inside the deadline, all three entries signed, with 1 authorization each. **P1 DEFECT** (below): under exits_only, paused mint1 was re-selected on every pass (25 log lines) and mint2 was never processed |
| **S1** deadline | **PASS.** Just inside (T0 = now−228 s): signed. Just outside (T0 = now−245 s): `expired_unfilled`, failed checkpoint, 0 authorizations, enrollment kept. Repeated screen pass: impossible because of the unique mint index, and the expired state stays. Restart: nothing resurrected. Halt→open across the deadline: expired, and T0 was unchanged (deadline 09:06:28 EST). Ambiguous submission crossing the deadline: signed + submitted:ambiguous kept, decision unresolved, entry reservation kept, 1 consumed authorization. Exits are not expired |
| (b) one exit across restarts | **PASS.** After two full restarts, the three exits each still have 1 signed checkpoint, 1 authorization and 1 consumed. 0 sell intents |
| (c) halt park | **PASS.** Two workers, no restart. executor2 signed once and the park resolved |
| Zero-bankroll exit | **PASS.** With $20 of entry reservations outstanding, the exit signed immediately. The cause found earlier (an entry buy-limit check applied to exits) is gone: the authorizer skips the bankroll/reserved test for exits |
| fee_shortfall | **PASS.** With max_fee = −1: refused `fee_shortfall` and parked `block_cleared`. After the retry time it was refused again in the same single episode. After max_fee was restored it signed once and the park resolved. Claim generation went 1→2→3, no container restart. Note: `fee_shortfall` compares the fee with the configured cap (maxFee); it is not a wallet-balance check |
| (d) membership | **PASS** for exclusions: second wave (enrolled=false), legacy, unknown, null stage, other list, other policy, labels-only, simulated run, and a diagnostic enrollment with enrolled=false. **ITT-1 DEFECT:** a second completion_decision pointing at an existing enrollment double-counts it (8→9). **ITT-2 DEFECT:** a halt-enrolled opportunity (enrolled=true, no decision yet) is not counted (9 enrolled, eval shows 8) |
| (e) D4 cash | **PASS.** Four $5 entries → $980 spendable by both the authorizer rule and spendableCash. That held after fills, reconcile, a reconcile restart and a stack restart: 4 simulated_holding reservations, cost legs totalling 20, 4 positions with qty 46000. The uncertain 5th entry stays `entry` (→ $975) |
| M minute coverage | **PASS.** gap=true and volume null, with trades on or off. History reports `written:6:not_observed`: 7 rows, 0 covered, 0 volume |
| **E1** distinct events in one transaction | **PASS.** 3 distinct events in one signature are each stored once, even after 3 syncs. 0 duplicates |
| Fail-closed startup | **PASS.** With the risk_control row deleted, or with `bogus_mode`: signing_halt, 0 authorizations |
| Service refusals | **PASS.** All six refusals exit 1. `resolveAutobuyMode(live)` → off. Egress fails with EAI_AGAIN on an internal network. Only postgres and ingestor are default services. 4 services pin dry_run |
| Local-registry digest rehearsal | **PASS (9:15 AM EST).** Index put 201, digest unchanged (`018be4fe…`). HEAD returned 200 and the served bytes hash to the digest. Tag rel011 resolves to it, the platform manifest is `f6a38a3a…`, and pull-by-digest gives `5961eb63…`. A wrong expected digest → rc 1 |

### 4.1 R1 and lease probe: the packaged code with the real authorizer, signer and Postgres
`probe/r1lease2.mjs` imports `/app/packages/core/dist` from the image. It runs `startAuthorizer` with the Postgres store and `startIsolatedSigner` with the test key. Each case uses its own fresh database. Outputs: `probe-rel011.out`, `probe-rel011-r1b.out`, and `probe-rel012src.out` (fixed build).

| Case | REL-011 (packaged) | REL-012 patch |
|---|---|---|
| R1-a: refusal then recovery (exit). Wrong-wallet signer, then the correct one | **FAIL.** The refusal is not recorded (signer_status none, not invalidated). Every retry gets `single_intent` and a new park: stranded forever | Durable `refused` + invalidated. The next due retry re-authorizes under the same intent and signs once; the park resolves |
| R1-c: lost response after a successful signing (exit) | **FAIL.** The signer signed and consumed, but nothing recorded the signature. Retries by the same worker, and by worker-b after lease expiry, all get `single_intent`: stranded, and the signature is lost | `signer_unknown`; reservation and claim kept; the signer records the signature. The retry replays the **identical** signature and records it once |
| R1-c entry, inside the window | **FAIL.** The retry gets `single_intent` → terminal refused, and the **reservation is deleted while a signature exists** | `signer_unknown`, then the identical signature is recorded; reservation kept; decision unresolved |
| R1-c entry, crossing the deadline | **FAIL.** `expired_unfilled` and the reservation is released despite a consumed, signed authorization | The replay-only request finds the signature → `reconcile`; reservation kept; it leaves the entry queue; the next entry proceeds |
| R1-b: cancellation racing consumption (entry deadline vs a stale signing request), 16 rounds | **16/16 violations.** There is no cancel path: the stale request signs after the entry expired and its reservation was released (the store-level refuse/consume race was atomic, 20/20, but nothing in production calls it) | **0 violations**: 4 rounds consume won (signed recorded, reservation kept) and 12 rounds cancel won (expired, reservation released, the stale request is refused `authorization_not_usable`) |
| L-0: other positions progress while A holds a lease | PASS | PASS |
| L-1: A stalls before authorize, B reclaims, A resumes late | B signs once. **Late A writes a stray `single_intent` park** on the signed exit (no fence) | B signs once; late A → `lost_fence`, no writes |
| L-2: A stalls during signing (signer signed, response held), B reclaims, A resumes | **FAIL.** B parks `single_intent`; then late A, whose lease was lost, **finalizes**: it writes the claim signature and checkpoint and resolves B's park | B replays the identical signature and finalizes; late A → `lost_fence`, no writes |
| L-3: after submission, the lease expires | PASS. B idle, no replacement | PASS |
| One signature per exit | 1 per mint (submission is held, so inventory is not reduced before receipts; 0 sell intents; qty unchanged) | 1 per mint |

### 4.2 H4: the bootstrap harness with the real helper
`scripts/test-deploy-bootstrap.sh` (new) runs in a disposable container. It runs the real `setup-deploy-user.sh`, then the installed helper through `sudo -n` as fomo-deploy, with a recording docker stub and the real Debian `age` and `sudo`. The age identity is generated in a separate throwaway container, and only the public recipient enters.
- **Against the REL-011 scripts: FAIL at the first case.** The bootstrap accepted an `AGE-SECRET-KEY` file as its second argument because it ignores that argument (`h4-bootstrap-rel011.out`). Code review found more REL-011 gaps:
  - the bootstrap still creates `/home/fomo-deploy/backups`
  - it neither installs nor verifies age, and does not provision the recipient
  - the helper does not check the recipient's owner or mode
  - an *executed* helper honours `FOMO_*` overrides, and `FOMO_DEPLOY_HELPER_SOURCE_ONLY=1` makes it a **silent no-op exit 0** (demonstrated)
- **Against the REL-012 patch: PASS** (`h4-bootstrap-rel012.out`):
  - **Bootstrap refusals.** It refuses, before any change (no user, no sudoers, no recipient), each of: a secret key, a malformed recipient, two recipients, no recipient, age missing, age broken, and a private identity present.
  - **Approved bootstrap, run twice.** Results: recipient root:root 644; backups root:root 700; no deploy-user backup directory; `env_reset`; no private key anywhere on the machine.
  - **Promote with prerequisites** pulls.
  - **Stopped before any pull or replacement, for promote, diagnostic-start and migrate:** age missing, recipient missing, recipient secret, private identity present, backup directory missing.
  - **Also stopped (promote):** recipient world-writable, recipient owned by fomo-deploy, backup directory mode 755, owned by fomo-deploy, or a symlink; an env override through sudo; `-E`/SOURCE_ONLY through sudo; and overrides reaching the executed helper directly. Those are ignored and the prerequisites still fail.
- The existing H1 env harness (`test-deploy-helper-env.sh`) passes for both helpers. The extended H1 harness gives identical output for the REL-011 and REL-012 helpers, with 0 markers reaching a container.
- `test-deploy-prerequisites.sh` passes and now also rejects a recipient writable by others.

## 5. Defects found in REL-011 and their root fixes (commit `b85d7ee`)
1. **P1, paused head-of-line.**
   - *Cause:* paused entries stay selectable, and the selector is `limit 1` ordered by pass_at.
   - *Fix:* while entries are paused, a candidate whose decision is `unfilled_paused` inside its frozen deadline is not re-selected. After the deadline it is selected and expired. A signed or possibly submitted entry past its deadline moves to `held`/reconcile and leaves the queue.
2. **ITT-1/ITT-2, membership.**
   - *Cause:* evaluation iterated decisions, not enrollments.
   - *Fix:* evaluation reads one row per `frozen_enrollment`. It left-joins the executor decision whose id equals the enrollment id (and enrollment_id equals it). An enrollment with no decision is a member with an unresolved outcome.
3. **R1, authorization lifecycle.**
   - *Causes:* the signer never invalidated anything; a retry always hit `single_intent`; a lost response was treated as a refusal; there was no cancel.
   - *Fixes, authorizer:*
     - New `/refuse`: on a definitive signer refusal with no signature, the signer invalidates the authorization; recovery re-reserves.
     - New `/signature`: the signer records the signature it produced.
     - New `/cancel`: an atomic competitor of consume, and it only invalidates an unconsumed, unsigned grant.
     - `/consume` gains `replay`: it returns an already-consumed, never-invalidated grant for the same hash, so re-signing yields the identical deterministic Ed25519 signature.
     - An unconsumed grant that lapsed by time may be replaced.
   - *Fixes, executor:*
     - It treats `single_intent` as "retry the same signing request".
     - It treats a thrown or non-2xx signer response as unknown: it keeps the reservation and the claim.
     - It durably records an `authorized` checkpoint before the signing request.
     - At the deadline it sends a replay-only request, then a cancel, then a second replay. Only a won cancellation expires the entry and releases the reservation.
   - Also: the recovered-attempt reservation used `UPDATE risk_reservation`, which `fomo_auth` is not granted (it has SELECT and INSERT only). It is now an INSERT … ON CONFLICT DO NOTHING (found by code review).
4. **L1, lease fencing.**
   - *Cause:* the generation was checked only before authorize.
   - *Fix:* every authorize or sign request and every state change needs the current (worker, generation). Renewing the lease on DB time is the fence check. Finalize and refusal-parking are generation-guarded in one transaction, so a late worker neither finalizes nor parks. A parked exit releases processing ownership (leased_until = now()) and keeps its reservation.
   - The REL-010 and REL-011 integration tests were updated to this rule. Another worker may retry a due park, and still only one signature results.
5. **H4, bootstrap.**
   - The bootstrap now takes the recipient file. Before any change, it validates exactly one age1 public key with no secret material, no private identity, and age present and running. It verifies age by encrypting to the recipient.
   - It installs `/etc/fomo/backup-recipient` root:root 0644, stops creating `/home/fomo-deploy/backups`, and adds `Defaults!…fomo-deploy-helper env_reset`.
   - The helper detects sourcing with `return` and ignores overrides and SOURCE_ONLY when executed. It requires a root-owned, non-writable, non-symlink recipient and backup directory.
   - CI (`ci-compose-gates.sh`) installs age, generates the identity off the bootstrap target, passes the recipient, asserts the installed modes, and runs the new harness.

**Verification of the patch:**
- `npm run lint`, `typecheck`, `test` (with PHASEC_TEST_DATABASE_URL on a disposable PG16) and `build` all pass: **96 files / 414 tests**.
- The new `rel012.integration.test.ts` covers P1, ITT, refusal→recovery, lost response, both cancel/consume race outcomes, and the late-worker fence. **All 5 fail on the REL-011 code** (negative control) and pass with the patch.
- `signer.test` now expects a repeated request for a consumed message to replay the identical signature (the old test expected a refusal, which contradicts R1).
- Release pins were updated for `fomo-deploy-helper` and `setup-deploy-user.sh`, and `verify-release-pins.sh` passes.
- `git am` onto `f4b921f4` in a temporary worktree gives tree `bb57578b3028fb1bea68533ea64d95c98ba5da54`, identical to the branch.
- **Patch:** `/workspace/fomo-rebuild/rel012-fixes.patch`, sha256 `7eb69721e19456417cb8315c6350b87dd171e6b8ba6b70e305329ccac7b1fa3e` (15 files, 2 of them new; 1232 insertions(+), 133 deletions(-)).

## 6. Open items
- **REL-012 build.** Apply the patch to the PR #78 branch (draft, no merge), run CI, and repeat this artifact-bound acceptance against the REL-012 artifact. This includes `probe-run.sh` against the packaged image and `test-deploy-bootstrap.sh` in compose-gates.
- **Minor, not fixed:**
  - The S1 deadline is not rechecked between authorize and sign within one pass; a pass takes milliseconds against a 60 s grace.
  - `fee_shortfall` is a fee-cap check, not a wallet-balance check; a real balance read needs the live RPC, which is held.
  - Lease renewal happens at each phase boundary, not on a 30 s timer; phases are short.
  - `finishedMints` is per-process memory.
- Exception A stays open. The real privileged bootstrap on the droplet is held; it was rehearsed only in disposable containers.

## 7. Holds honoured
- Branches and local commits only; nothing was pushed and PR #78 stays draft.
- No merge, deploy, publish, service restart or production DB write. Screener and alerter stay stopped. AUTOBUY_MODE=dry_run.
- No paper or live trading, alerts, real or user keys, or new paid services.
- REL-007 and REL-008 were not rebuilt. There was no `docker volume prune`; cleanup was by exact name. Decrypts went only to /dev/shm.
- Nothing was posted to ChatGPT.
