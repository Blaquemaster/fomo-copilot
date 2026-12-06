# Ingestor changes that are not applied

Nothing in this document has been applied to the droplet. Do not run it as part of a deploy.

## Admission notify

`fomo_admission_notify` is not on `raw_events`. The migration drops that trigger if an earlier boot of this branch created it, and does not recreate it.

The trigger is on `phasec_candidate`. It runs only when the inserted row is `verdict = 'pass'` and `recorded_only = false`, which is a strategy admission. Fail, watch, skipped, and recorded-only rows do not notify. The executor listens on `fomo_admission` and reads those admitted rows. It does not select new work from `raw_events`.

`fomo_intent_notify` is on `autobuy_intent`. The ingestor does not write that table. The executor does, after a buy, so the same loop can wake for the sell.

No column, default, index, or insert statement on `raw_events` changed in this stack. `apps/ingestor/src/loop.ts` and `apps/ingestor/src/main.ts` match the base. Inserts into `raw_events` are unchanged.

`apps/ingestor/src/walletJob.ts` no longer writes one `creator_event` row per stored buy. That write is off the default ingestor. Holdings, sales, launches, and shared-funder links are written by `serviceLoop.js creator` under profile `completion`, which stays off. History and social maintenance still run in the ingestor loop.

`migrate()` also creates `creator_launch`, `creator_holding`, `creator_sale`, `creator_relationship`, `risk_control`, `risk_reservation`, and `risk_authorization` if they are missing. Those statements do not alter `raw_events`. They run the next time a process calls `migrate()`, which this branch does not do on the droplet.

### Rollout

The next process that runs `migrate()` drops `fomo_admission_notify` from `raw_events` if it is present, then creates the trigger on `phasec_candidate`. Stored event rows are not rewritten.

### Rollback

```sql
drop trigger if exists fomo_admission_notify on raw_events;
drop trigger if exists fomo_admission_notify on phasec_candidate;
```

That removes the notify. It does not delete candidates or events. Do not restore an older database snapshot to undo it.

The creator-event write comes back by restoring the `saveCreatorEvents` loop in `walletJob.ts` and restarting the ingestor. Rows already stored stay. The new creator and risk tables can be dropped only while they are unused. Do not drop `raw_events`.

## Least-privilege ingestor role

Status: **configured, not applied to the droplet**. `PERMISSIONS_APPLIED` stays false.

The completed compose ingestor sets `INGESTOR_SKIP_MIGRATE=true` and `POSTGRES_USER=fomo_ingest`. It reads `INGEST_DATABASE_URL`. There is no fallback to the application user. Postgres and the `migrate` service stay on `DATABASE_URL` for user `fomo`. This branch's `deploy.yml` writes those variables and refuses to continue when `INGEST_ROLE_PASSWORD` is missing. It has not been run. `main` still has a push trigger on Deploy; that file was only read.

`infra/sql/fomo-product-roles.sql` names every grant. CI applies that file and does not keep a second grant list. The grants include history (`minute_aggregate`, `raw_market_evidence`), social (`social_observation`), creator (`creator_launch`, `creator_holding`, `creator_sale`, `creator_relationship`, `creator_event`), and pump (`pump_coin`, `pump_trade`, `pump_coin_stats`), plus the ingest bookkeeping tables the loop writes. `raw_events` stays append-only. `fomo_ingest` cannot create tables.

Executor workers do not share a login. `fomo_exec` is a NOLOGIN group that holds the executor grants; `fomo_exec_w1` and `fomo_exec_w2` are separate logins that inherit it without `SET ROLE` to the group or to each other. Each executor process connects as its own worker login, and the lease, checkpoint and park functions take the worker id from `session_user` and refuse a supplied id that names another login. Applying the roles file to a database where `fomo_exec` was a login turns it into the group. `migrate()` does not grant direct claim, park or checkpoint writes; it revokes them on every run.

Entry quotes are evidence the executor cannot write. The quote step in the screener (`fomo_screen`) records a one-SOL reference and the order sized from it through `record_entry_quotes`. The authorizer binds an entry message to one recorded order and its reference and records both ids on the authorization.

`migrate()` runs only in the `migrate` service, as the database owner. The ingestor service sets `INGESTOR_SKIP_MIGRATE=true`, so it does not migrate. `docker compose up` does not start the migrate profile. Postgres keeps `POSTGRES_USER` from `.env`, which stays `fomo`. Do not point that variable at `fomo_ingest`.

### Rollout

This has not been run on the droplet. `raw_events` is not altered. The ingestor's insert statements are unchanged. The connection user changes only when this compose file is what the droplet runs.

1. Set `INGEST_ROLE_PASSWORD` out of band. `deploy.yml` writes `INGEST_DATABASE_URL` from it and stops if it is missing.
2. Apply `infra/sql/fomo-product-roles.sql` with that password. Do not apply it as part of a droplet command from this branch.
3. Run `docker compose --env-file .env -f infra/docker-compose.yml --profile migrate run --rm migrate` as the owner. Confirm `migrate complete`.
4. Start the ingestor. Confirm the log says `fomo_ingest` and `migrate` is false. Confirm a raw insert works and a raw update does not.

### Rollback

Point the ingestor `environment` back at `DATABASE_URL` for user `fomo`, remove `INGESTOR_SKIP_MIGRATE`, and restart only that service. Leave the role in place. Do not drop `raw_events` and do not restore an older database snapshot.
