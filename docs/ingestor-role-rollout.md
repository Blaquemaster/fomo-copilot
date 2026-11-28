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

Status: **not applied**.

The designated role is `fomo_ingest` in `infra/sql/fomo-product-roles.sql` and in the CI grants. CI connects as that role, inserts one `raw_events` row, and checks that an update of `raw_events` and an insert into `phasec_position` are denied. `PERMISSIONS_APPLIED` stays false. `deploy.yml` still writes `DATABASE_URL` for the application user `fomo`. The `ingestor` service in `infra/docker-compose.yml` still takes that URL. The running process also calls `migrate()`, which the least-privilege role cannot do.

### Rollout

1. Apply `infra/sql/fomo-product-roles.sql` on a copy of the database, with a password set out of band. Do not apply it on the droplet as part of this branch.
2. Run `migrate()` once as the table owner. `fomo_ingest` must not be the migrator.
3. Grant each table the running loop reads or writes, by name, to `fomo_ingest`. Do not use `ON ALL TABLES`. `infra/sql/fomo-product-roles.sql` grants the ingest and wallet tables. The live loop also writes history, social, creator, and pump tables. Those extra grants are in `scripts/ci-compose-gates.sh` and are not in the product SQL. Do not point the service at `fomo_ingest` until the product SQL lists every one of them.
4. The ingestor process calls `migrate()` on startup. That stays on the owner role. Start the writing process only after migrate has finished.
5. Start one ingestor with `DATABASE_URL` using `fomo_ingest` and confirm `current_user`, a raw insert, a denied raw update, and a denied position insert.
6. Only after that check, point the compose `ingestor` service at that URL. `deploy.yml` must be changed in the same commit, or the generated `.env` will put the process back on `fomo`.

### Rollback

Point `DATABASE_URL` back at `fomo` and restart the ingestor. Leave the role in place. Do not drop it while a process might still be using it, and do not restore an older snapshot to undo the role.
