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

Status: **not applied**. `PERMISSIONS_APPLIED` stays false.

`infra/sql/fomo-product-roles.sql` names every grant. CI applies that file and does not keep a second grant list. The grants include history (`minute_aggregate`, `raw_market_evidence`), social (`social_observation`), creator (`creator_launch`, `creator_holding`, `creator_sale`, `creator_relationship`, `creator_event`), and pump (`pump_coin`, `pump_trade`, `pump_coin_stats`), plus the ingest bookkeeping tables the loop writes. `raw_events` stays append-only. `fomo_ingest` cannot create tables.

The ingestor still calls `migrate()` on startup. That is the live behavior. `INGESTOR_SKIP_MIGRATE=true` skips it. The default service does not set the flag. Schema changes run as the database owner through the one-shot `migrate` service (`profiles: ["migrate"]`, `restart: "no"`, `node apps/ingestor/dist/migrate.js`). `docker compose up` does not start that profile.

`deploy.yml` still writes `DATABASE_URL` for the application user `fomo`. The compose `ingestor` service still takes that URL. Postgres keeps `POSTGRES_USER` from `.env`. Do not change that variable: the postgres service interpolates it.

### Prepared deploy change

This is not in `.github/workflows/deploy.yml`. Do not add it on this branch.

After the owner `.env` is in place, and after `infra/sql/fomo-product-roles.sql` has been applied out of band with a password that is not in git:

```bash
compose=(docker compose --env-file .env -f infra/docker-compose.yml -f infra/ingestor-image.yml)
"${compose[@]}" --profile migrate run --rm --no-deps migrate
"${compose[@]}" -f infra/ingestor-role.yml up -d --no-deps --no-build ingestor
```

`infra/ingestor-role.yml` is not in the repo. It would be:

```yaml
services:
  ingestor:
    environment:
      POSTGRES_USER: fomo_ingest
      POSTGRES_PASSWORD: "<the role password>"
      DATABASE_URL: postgres://fomo_ingest:<the role password>@postgres:5432/fomo
      INGESTOR_SKIP_MIGRATE: "true"
```

The override is only on the ingestor service. `.env` stays on `fomo`, so postgres and the migrate service stay the owner. `loadEnv` checks that `DATABASE_URL` matches `POSTGRES_USER` and `POSTGRES_PASSWORD` inside that service.

### Rollout

1. Run `migrate` once as the owner, with the command above. Confirm the log says `migrate complete`.
2. Apply `infra/sql/fomo-product-roles.sql` with `-v role_password=... -v dbname=fomo`. Do not apply it as part of this branch.
3. Start one ingestor with the override and confirm `current_user` is `fomo_ingest`, a raw insert works, a raw update is denied, and a position insert is denied.
4. Only after that check, point the deploy script at the override. Until then the running service keeps migrating as `fomo`.

### Rollback

Remove the override file from the compose command and restart the ingestor. It returns to `fomo` and migrates on startup again. Leave the role in place. Do not drop it while a process might still be using it, and do not restore an older snapshot to undo the role.
