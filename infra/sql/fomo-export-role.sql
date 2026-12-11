-- Temporary read-only export role. An administrator applies this once.
-- Missing tables are skipped, so this can run on the current production schema.
-- The role is not a superuser and it cannot write.
-- Remove it with infra/sql/fomo-export-role-remove.sql after the export.

CREATE ROLE fomo_export LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 3 PASSWORD :'role_password';
GRANT CONNECT ON DATABASE :"dbname" TO fomo_export;
GRANT USAGE ON SCHEMA public TO fomo_export;

DO $$
DECLARE
  rel text;
  tables text[] := ARRAY[
    'schema_migrations',
    'raw_events',
    'candidates',
    'ingest_status',
    'ingest_daily',
    'ingest_month',
    'ingest_checkpoint',
    'decode_failure',
    'ingest_backfill',
    'ingest_heap_sample',
    'ingest_frame_hourly',
    'ingest_recall_audit',
    'ingest_venue_coverage',
    'ingest_venue_daily',
    'ingest_coin',
    'ingest_asset',
    'ingest_chain_checkpoint',
    'ingest_asset_enrich',
    'tracked_wallet',
    'wallet_fill',
    'coin_wallet_signal',
    'coin_x_mention',
    'ingest_feature_daily',
    'wallet_early_buy',
    'phasec_score_shadow',
    'wallet_backfill_mint',
    'wallet_job',
    'ingest_chain_event',
    'ingest_chain_audit',
    'pump_coin',
    'pump_trade',
    'pump_coin_stats',
    'phasec_protocol',
    'phasec_alert',
    'phasec_position',
    'phasec_pause',
    'phasec_tier_request',
    'phasec_weekly',
    'phasec_wallet_snapshot',
    'phasec_quote_failure',
    'phasec_candidate',
    'phasec_config_history',
    'phasec_execution',
    'phasec_observation',
    'phasec_quote_attempt',
    'phasec_wallet_list_version',
    'ingest_recovery_checkpoint',
    'phasec_mint_cache',
    'phasec_market_snapshot',
    'autobuy_intent',
    'completion_decision',
    'minute_aggregate',
    'creator_event',
    'creator_launch',
    'creator_holding',
    'creator_sale',
    'creator_relationship',
    'risk_control',
    'risk_reservation',
    'risk_reservation_audit',
    'risk_reservation_backfill_report',
    'qualification',
    'exit_leg',
    'simulated_outcome',
    'risk_authorization',
    'social_observation',
    'owner_service',
    'owner_feed',
    'owner_position',
    'wallet_measure',
    'wallet_movement',
    'wallet_evidence_report',
    'wallet_shared_funding',
    'raw_market_evidence',
    'cash_entry',
    'replay_observation',
    'execution_receipt',
    'execution_checkpoint',
    'execution_park',
    'frozen_enrollment',
    'execution_claim',
    'simulated_quote',
    'reference_quote',
    'fee_component',
    -- Schema-only coverage for migration 037. pg_dump takes ACCESS SHARE locks
    -- even for --schema-only, which requires SELECT. These tables are deliberately
    -- absent from fomo-export-helper's data allowlist; no receipt data is exported.
    'receipt_fee_poll',
    'receipt_fee_revision',
    'modeled_entry_fee',
    'entry_cash_settlement',
    -- Schema-only coverage for migration 038; request events are not in the data allowlist.
    'outcome_quote_day',
    'outcome_quote_request',
    -- Schema only; expanding the data export requires its own scoped approval.
    'phasec_screen_decision',
    'research_run',
    'research_batch',
    'research_enrollment',
    'research_match',
    'research_observation',
    'research_quote_attempt',
    'research_quote_response',
    'workflow_step',
    'diagnostic_spend',
    'diagnostic_spend_event'
  ];
BEGIN
  FOREACH rel IN ARRAY tables LOOP
    IF to_regclass(format('%I.%I', 'public', rel)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO fomo_export', rel);
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.%I FROM fomo_export', rel);
    END IF;
  END LOOP;
END $$;

GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO fomo_export;
