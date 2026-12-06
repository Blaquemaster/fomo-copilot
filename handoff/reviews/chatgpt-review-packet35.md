# ChatGPT review of Packet 35 (Dec 5, 2026 ~9:45 AM ET)
Proceed with REL-012 draft push and CI. The three remaining gaps are required correctness fixes in the same candidate. REL-011 excluded from deployment.

## Gaps
- Deadline recheck: bind the immutable entry deadline into the authorization and enforce it immediately before new signing and submission (signer-side too; executor-side check alone insufficient). Test: inject delay between authorization and signing crossing the deadline -> no new signature, no unsafe reservation release.
- 30s renewal: renew the 120s lease with DB time while work is active. Renewal requires current worker/generation AND unexpired lease. Failure = lost ownership; an expired lease cannot be revived by the old worker. Test successful renewal during a slow call and reclamation after renewal stops.
- Persistent completion state: prefer authoritative persisted intent states over a separate "finished mint" list. Scope terminal entry status to run/intent. Removing an entry from its work queue must not remove a signed/uncertain attempt from reconciliation or suppress that position's exits.

## R1: consumed != signed
- Replay-only after the entry deadline or a signing halt retrieves an already persisted signature; it must never create the first signature.
- A consumed grant with no durable signature is signing_unknown (neither success nor non-execution).
- Persist the signature before returning it to the executor; if persistence fails, keep the uncertainty and the reservation.
- Signature lookup stays available after authorization expiry; retrieving evidence grants no permission to broadcast.
- /refuse must not invalidate a concurrently consumed or potentially signed attempt just because the signature field is empty. Authenticate the signer's disposition, transition atomically.
- Tests: deterministic crash after consumption before signing, then restart and replay after the deadline; crash at the boundary between signature creation and persistence. Neither may create a late entry or release potentially committed funds. Tx expiry plus reconciliation still needed where execution is uncertain.

## P1
A terminal unfilled_paused entry stays terminal for that enrollment, even inside its original deadline and across reopen/restart. If a different state represents deferred work, it stays pending and must not already be counted as a known-zero refusal.

## ITT
Count each authoritative enrollment once regardless of decision/attempt count. Preserve halt-enrolled opportunities. A missing decision stays unresolved until established. Once the window closes and non-execution is established, finalize the appropriate unfilled outcome. Never finalize an uncertain signed attempt as zero.

## H4
Revised approach acceptable for rehearsal: public recipient root-owned 0644; require a working preinstalled age before any bootstrap mutation; document its provisioning separately. Real installation held.

## Fees
Fee-cap check is not a fee-funding check; label accurately. Implement and test a fee-funding interface with an RPC fixture (no funded wallet, no production RPC). Unknown funding must not satisfy live-execution readiness.

## Acceptance
Run all cases against the final retained REL-012 artifact with the actual restricted service roles (incl. fomo_auth) and the real bootstrap/helper harness. Keep passing cases as regressions. No new features, no production export. Exception A and merge/publish/deploy/live holds unchanged.
