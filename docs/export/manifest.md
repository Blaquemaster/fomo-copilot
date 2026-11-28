# Scoped export manifest

Operator: Arvin, from his computer, on 28 November 2026. He connects with his existing SSH session. No new public database port is opened. One export worker. `lock_timeout` is 2 seconds. Ingestion stays running. He cancels the export if the existing ingestion-health checks breach their stop thresholds.

Database role: `fomo_export`, created by the administrator with `infra/sql/fomo-export-role.sql` and removed with `infra/sql/fomo-export-role-remove.sql`. It is not a superuser and it cannot write. There is no existing role with read access to every application table, so this temporary role is the export role. `fomo-deploy-helper backup` is not this export: that command dumps the whole database as the owner.

Storage: an encrypted `.enc` archive on Arvin's computer, outside this repository. `scripts/encrypt-export.sh` uses AES-256-CBC with a passphrase that stays in `FOMO_EXPORT_PASSPHRASE`. The plaintext is removed. The archive is not committed, uploaded as a CI artifact, or pasted into chat. No new paid storage is used.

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
- Older rows whose `event_kind` is `pump_migrate`, `launchlab_migrate`, or `dbc_migration_damm_v2`.
- Older rows whose `signature` appears in `decode_failure`.

The predicate is `scripts/export-raw-events.sql`, function `export_raw_event_ids(clock)`.

## Exclusions

- Role passwords, `pg_authid`, and `pg_dumpall --roles-only`.
- Rows of `raw_events` older than 7 days that are not one of the named examples.
- Application services, migrations, restarts, and trading. This export does not change production rows.

## Sanitization

`scripts/sanitize-rehearsal.sql` runs after `pg_restore --exit-on-error` and before any application starts. It substitutes connection userinfo, bot tokens, private keys, session strings, and `"chat_id"` destinations. It sets `risk_control.mode` to `signing_halt`. `rehearsal_cohort_alias` replaces the same cohort address with the same `cohort-` value on `tracked_wallet`, `wallet_fill`, `wallet_early_buy`, `wallet_measure`, `wallet_evidence_report`, and `wallet_shared_funding`, so those joins stay intact. Public trade payloads and signatures stay. Each substitution is recorded in `rehearsal_sanitization`. Historical rows are not removed.

Cleanup uses `FOMO_STAGING_URL` as `fomo_staging` and drops only the named disposable instance. `scripts/remove-export-role.sh` is the separate role-removal step. It only removes `fomo_export`.

## Throwaway result

`scripts/exercise-export-rehearsal.sh` runs this manifest against local PostgreSQL 16. It does not accept a remote host.
