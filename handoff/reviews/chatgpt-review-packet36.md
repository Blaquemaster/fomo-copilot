# ChatGPT review of Packet 36 (Dec 5, 2026 ~11:35 AM ET)
Use run-scoped queue bookkeeping plus an account-and-mint exposure gate spanning runs. A new run must neither inherit an irrelevant old refusal nor bypass an unresolved transaction. Single-wallet system: uncertain exposure is mint-scoped across runs; terminal entry decisions scoped to their original run and intent.

Scopes:
- Enrollment, terminal refusal, expired entry, completed entry dispatch: run + enrollment/intent.
- Uncertain authorization/signing/submission that could create exposure: execution domain + chain/cluster + trading account + mint, across runs.
- Available cash, spending limits, reserved inventory: actual funding account or independent simulated portfolio.
Execution domain distinguishes real execution from independent paper portfolios and test fixtures. Two paper arms must not block each other just because they share a synthetic wallet address; changing run ID or strategy label must not create a new risk account for the same real wallet.

Required behavior:
- Move the original uncertain attempt out of the new-entry queue, keeping its reservation and reconciliation work.
- Block another buy of that mint from the same account (even in a different run) while the earlier attempt could execute.
- Keep processing other mints subject to remaining bankroll; allow valid exits against confirmed inventory.
- Original attempt recovers via its identity and fencing rules; the exposure gate must not block its own reconciliation.
- When uncertainty resolves, replace with the actual result. Confirmed purchase becomes an open-position constraint; doesn't automatically permit another buy.
- Old definitively-unfilled terminal entry doesn't blacklist that mint in a later run.
- Enforce atomically in the authorizer/reservation transaction, not just the queue query.

REL-013 acceptance cases:
- Run A uncertain entry; Run B same mint/account -> blocked, no second authorization.
- Run A terminal definitively unfilled; fresh Run B opportunity -> eligible under normal rules.
- Another mint progresses while first is uncertain, with its reserved cash still deducted.
- Independent simulated portfolios don't interfere.
- Two workers race across runs -> only one active entry attempt.
- Restart preserves uncertainty, reservations, enrollment counts.

Deadline source protection: authorizer-derived deadline is right, but fomo_exec can currently update frozen_enrollment. Give fomo_auth narrow read access; prevent fomo_exec from changing authoritative timing, run identity and frozen-policy fields; keep only the outcome-update permissions it needs.

Fee funding: keep readiness marked incomplete until the intended execution boundary actually calls the gate. Wire it and test through the real service path against an RPC fixture with live execution disabled; a helper with no caller doesn't enforce readiness.

Roles-file changes belong in isolated acceptance tests now; production reapplication held. No new prod export or viral work.
