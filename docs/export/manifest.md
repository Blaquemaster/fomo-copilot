# Scoped export manifest

Operator: Arvin, from his computer, on 28 November 2026. He connects with his existing SSH session. No new public database port is opened. One export worker. `lock_timeout` is 2 seconds. Ingestion stays running. He cancels the export if the existing ingestion-health checks breach their stop thresholds.

Database role: `fomo_export`, created by the administrator with `infra/sql/fomo-export-role.sql` and removed with `infra/sql/fomo-export-role-remove.sql`. It is not a superuser and it cannot write. There is no existing role with read access to every application table, so this temporary role is the export role. `fomo-deploy-helper backup` is not this export: that command dumps the whole database as the owner.

Storage: an `age` archive on Arvin's computer, outside this repository. `scripts/stream-age-export.sh` pipes `pg_dump` or the filtered copy into `age` with `FOMO_EXPORT_RECIPIENT`. The private identity stays off the droplet and out of this repository. `set -o pipefail` makes a dump, SSH, or encryption failure abort the export and remove a partial archive. `scripts/decrypt-export.sh` decrypts the whole archive to a mode `0600` staging file before `pg_restore`. Tooling revision `2026-11-29.1`. The ciphertext checksum and run id are recorded after each export. The archive is not committed, uploaded as a CI artifact, or pasted into chat. No new paid storage is used.

Retention: delete the raw archive and the unsanitized database once sanitization is verified, and within 72 hours of the export. Delete the sanitized rehearsal dataset within 7 days unless Arvin extends it. `scripts/cleanup-export.sh --verified` performs that deletion and refuses the database name `fomo`.

Anything outside this list stops and returns to Arvin.

## Included tables

Full rows, plus schema and `schema_migrations`:

`candidates`, `ingest_status`, `ingest_daily`, `ingest_month`, `ingest_checkpoint`, `decode_failure`, `ingest_backfill`, `ingest_heap_sample`, `ingest_frame_hourly`, `ingest_recall_audit`, `ingest_venue_coverage`, `ingest_venue_daily`, `ingest_coin`, `ingest_asset`, `ingest_chain_checkpoint`, `ingest_asset_enrich`, `tracked_wallet`, `wallet_fill`, `coin_wallet_signal`, `coin_x_mention`, `ingest_feature_daily`, `wallet_early_buy`, `phasec_score_shadow`, `wallet_backfill_mint`, `wallet_job`, `ingest_chain_event`, `ingest_chain_audit`, `pump_coin`, `pump_trade`, `pump_coin_stats`, `phasec_protocol`, `phasec_alert`, `phasec_position`, `phasec_pause`, `phasec_tier_request`, `phasec_weekly`, `phasec_wallet_snapshot`, `phasec_quote_failure`, `phasec_candidate`, `phasec_config_history`, `phasec_execution`, `phasec_observation`, `phasec_quote_attempt`, `phasec_wallet_list_version`, `ingest_recovery_checkpoint`, `phasec_mint_cache`, `phasec_market_snapshot`, `autobuy_intent`, `completion_decision`, `minute_aggregate`, `creator_event`, `creator_launch`, `creator_holding`, `creator_sale`, `creator_relationship`, `risk_control`, `risk_reservation`, `risk_authorization`, `social_observation`, `owner_service`, `owner_feed`, `owner_position`, `wallet_measure`, `wallet_movement`, `wallet_evidence_report`, `wallet_shared_funding`, `raw_market_evidence`, `cash_entry`, `replay_observation`, `execution_receipt`, `execution_checkpoint`, `workflow_step`, `diagnostic_spend`, `diagnostic_spend_event`.

A table in this list that does not exist yet is skipped and recorded. It is not created on production.

## raw_events filter

Clock is the export start time.

- Every row with `received_at` in the last 7 days.
- Older examples, one earliest row for each distinct `event_kind`, `program_id`, `source`, and `payload->>'parserVersion'`.
- One older example for each migration `event_kind`: `pump_migrate`, `launchlab_migrate`, and `dbc_migration_damm_v2`.
- One older example for each `decode_failure` signature.

The predicate is the single `COPY` statement in `scripts/export-raw-events.sql`. It creates no function or view. Older migration rows are one earliest row per `event_kind`. Older decode-failure rows are one earliest row per signature.

## Exclusions

- Migration 037 receipt tables are schema-only: `receipt_fee_poll`,
  `receipt_fee_revision`, `modeled_entry_fee`, and `entry_cash_settlement`. The
  export role has the SELECT permission PostgreSQL requires for schema-dump locks,
  but the helper's data allowlist excludes them. The rehearsal asserts all four
  definitions are present and no receipt rows are exported or restored. This
  compatibility change authorizes no new production export or role installation.
- Role passwords, `pg_authid`, and `pg_dumpall --roles-only`.
- Rows of `raw_events` older than 7 days that are not one of the named examples.
- Application services, migrations, restarts, and trading. This export does not change production rows.

## Sanitization

`scripts/sanitize-rehearsal.sql` runs after `pg_restore --exit-on-error` and before any application starts. It substitutes connection userinfo, bot tokens, private keys, session strings, and `"chat_id"` destinations. It sets `risk_control.mode` to `signing_halt`. `rehearsal_cohort_alias` replaces the same cohort address with the same `cohort-` value on `tracked_wallet`, `wallet_fill`, `wallet_early_buy`, `wallet_measure`, `wallet_evidence_report`, and `wallet_shared_funding`, so those joins stay intact. Public trade payloads and signatures stay. Each substitution is recorded in `rehearsal_sanitization`. Historical rows are not removed.

Cleanup uses `FOMO_STAGING_URL` as `fomo_staging` and drops only the named disposable instance. `scripts/remove-export-role.sh` is the separate role-removal step. It only removes `fomo_export`.

## Droplet helper

`scripts/setup-export-user.sh` is the export-only bootstrap. It does not install `fomo-deploy-helper` or `/etc/sudoers.d/fomo-deploy`. It installs `fomo-deploy` with a locked password and no `docker` group, `/usr/local/sbin/fomo-export-helper` as `root:root` mode `750`, the pinned SQL under `/usr/local/lib/fomo/export/`, `/etc/fomo/export-helper.json`, and `/etc/sudoers.d/fomo-export` mode `440`. The sudoers file sets `env_reset` and allows only:

`fomo-deploy ALL=(root) NOPASSWD: /usr/local/sbin/fomo-export-helper health, /usr/local/sbin/fomo-export-helper create-role, /usr/local/sbin/fomo-export-helper export-bundle, /usr/local/sbin/fomo-export-helper remove-role`

`export-bundle` reads only as `fomo_export`. It opens one `REPEATABLE READ READ ONLY` transaction, calls `pg_export_snapshot()`, and streams a schema-only dump, a data-only dump of the other manifest tables, and the filtered `raw_events` copy from that snapshot. `remove-role` terminates `fomo_export` sessions, drops only that role, and removes `/etc/fomo/export-role.password`. This has not been run on production.

## Throwaway age rehearsal

`scripts/exercise-age-export.sh` ran on local PostgreSQL 16 as `fomo_staging`. It did not create `fomo_export` and did not use root. The private identity was created under `/tmp` and removed. It is not in this repository.

- run id: `throwaway-20261129T054539Z`
- tooling revision: `2026-11-29.1`
- age: `v1.3.2`
- ciphertext sha256: `e95d148b092eeaac1c9ffddc1260da15d374950c836bc892380a2c5e885b5e9e`

A valid archive restored one row. A wrong key, an altered archive, and a truncated archive were rejected before `pg_restore`. A missing database, a refused SSH connection, and a bad recipient each exited nonzero and left no plaintext.
