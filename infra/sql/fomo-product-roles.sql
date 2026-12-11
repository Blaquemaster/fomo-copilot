-- DO NOT APPLY to the droplet from this branch.
-- Runtime roles do not own tables and cannot grant to themselves.
-- Every grant names its table. There is no ON ALL TABLES.
-- Append-only tables reject update and delete.
-- The signer has no database login.
--
-- Apply only as the table owner, after migrate:
-- Supply dbname and seven independently generated credentials through a protected psql
-- variables file: ingest_password, screen_password, auth_password, report_password,
-- exec_w1_password, exec_w2_password, receipt_password. Do not put secrets in argv.
-- CI uses this same file with seven distinct fixture passwords and adds no grants.
\set ON_ERROR_STOP on
SELECT count(DISTINCT pw)=7 AND min(length(pw)) >= 12 AS credentials_separate
FROM (VALUES (:'ingest_password'), (:'screen_password'), (:'auth_password'),
  (:'report_password'), (:'exec_w1_password'), (:'exec_w2_password'), (:'receipt_password')) AS c(pw)
\gset
\if :credentials_separate
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'refused: each service and worker needs its own credential (minimum 12 characters)';
  END $$;
\endif

CREATE ROLE fomo_ingest LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 4 PASSWORD :'ingest_password';
CREATE ROLE fomo_screen LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 4 PASSWORD :'screen_password';
-- fomo_exec is the executor privilege group. It cannot log in. Each executor worker is its
-- own login that inherits the group's grants and cannot SET ROLE to the group or a sibling,
-- so a lease holder is identified by session_user and one worker cannot act as another.
CREATE ROLE fomo_exec NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE fomo_auth LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 4 PASSWORD :'auth_password';
CREATE ROLE fomo_report LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 4 PASSWORD :'report_password';

-- Upgrade from a database where fomo_exec was a login: it becomes the NOLOGIN group.
ALTER ROLE fomo_exec NOLOGIN PASSWORD NULL;
SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT CONNECTION LIMIT 4 PASSWORD %L',
  r, pw)
FROM (VALUES ('fomo_exec_w1', :'exec_w1_password'), ('fomo_exec_w2', :'exec_w2_password')) AS workers(r,pw)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
\gexec
-- An existing worker must not retain a previously shared password on an approved role rollout.
SELECT format('ALTER ROLE %I PASSWORD %L', r, pw)
FROM (VALUES ('fomo_exec_w1', :'exec_w1_password'), ('fomo_exec_w2', :'exec_w2_password')) AS workers(r,pw)
\gexec
GRANT fomo_exec TO fomo_exec_w1, fomo_exec_w2 WITH INHERIT TRUE, SET FALSE;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM fomo_ingest, fomo_screen, fomo_exec, fomo_exec_w1, fomo_exec_w2,
  fomo_auth, fomo_report;
-- No service needs temporary tables. A temporary table can shadow a real one by name.
REVOKE TEMPORARY ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"dbname" TO fomo_ingest, fomo_screen, fomo_exec, fomo_exec_w1, fomo_exec_w2,
  fomo_auth, fomo_report;
GRANT USAGE ON SCHEMA public TO fomo_ingest, fomo_screen, fomo_exec, fomo_auth, fomo_report;

-- Reporting reads diagnostic_spend. The table is created here so this grant has a target.
-- infra/sql/fomo-shadow-diagnostic.sql creates the same tables for the shadow role.
CREATE TABLE IF NOT EXISTS diagnostic_spend (
  scope text PRIMARY KEY,
  helius_credits bigint NOT NULL DEFAULT 0,
  jupiter_quotes bigint NOT NULL DEFAULT 0,
  public_rpc_calls bigint NOT NULL DEFAULT 0,
  spent_usd_micros bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS diagnostic_spend_event (
  id bigserial PRIMARY KEY,
  scope text NOT NULL,
  provider text NOT NULL,
  method text NOT NULL,
  units bigint NOT NULL,
  process_id text NOT NULL,
  accepted boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- fomo_ingest. raw_events stays append-only. The role cannot migrate.
GRANT SELECT, INSERT ON TABLE raw_events TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE raw_events_id_seq TO fomo_ingest;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE raw_events FROM fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE
  ingest_status, ingest_checkpoint, ingest_backfill, ingest_daily, ingest_month,
  ingest_venue_daily, ingest_feature_daily, ingest_frame_hourly, ingest_venue_coverage,
  ingest_coin, ingest_heap_sample, ingest_recovery_checkpoint, ingest_recall_audit
  TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE
  ingest_backfill_id_seq, ingest_heap_sample_id_seq, ingest_recovery_checkpoint_id_seq,
  ingest_recall_audit_id_seq
  TO fomo_ingest;
GRANT DELETE ON TABLE ingest_checkpoint TO fomo_ingest;

GRANT SELECT, INSERT ON TABLE decode_failure TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE decode_failure_id_seq TO fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE candidates TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE candidates_id_seq TO fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE pump_coin, pump_trade, pump_coin_stats TO fomo_ingest;
GRANT SELECT ON TABLE phasec_candidate, phasec_position, phasec_protocol, owner_position TO fomo_ingest;
GRANT SELECT, INSERT, UPDATE ON TABLE phasec_score_shadow TO fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE
  minute_aggregate, social_observation, raw_market_evidence, owner_service
  TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE raw_market_evidence_id_seq TO fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE
  creator_event, creator_launch, creator_holding, creator_sale, creator_relationship
  TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE creator_event_id_seq TO fomo_ingest;

GRANT SELECT, INSERT, UPDATE ON TABLE
  wallet_measure, wallet_evidence_report, wallet_shared_funding,
  tracked_wallet, wallet_fill, wallet_early_buy, wallet_backfill_mint, wallet_job,
  coin_wallet_signal, coin_x_mention
  TO fomo_ingest;
GRANT SELECT, INSERT ON TABLE wallet_movement TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE wallet_movement_id_seq TO fomo_ingest;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE wallet_movement FROM fomo_ingest;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  ingest_asset, ingest_chain_checkpoint, ingest_asset_enrich, ingest_chain_event
  TO fomo_ingest;
GRANT SELECT, INSERT ON TABLE ingest_chain_audit TO fomo_ingest;
GRANT USAGE, SELECT ON SEQUENCE ingest_chain_audit_id_seq TO fomo_ingest;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  phasec_position, phasec_candidate, phasec_alert, autobuy_intent,
  risk_authorization, risk_reservation, risk_control, schema_migrations
  FROM fomo_ingest;

-- fomo_screen writes admissions. It does not write raw events.
GRANT SELECT ON TABLE raw_events, pump_trade, wallet_fill, tracked_wallet, ingest_backfill TO fomo_screen;
GRANT SELECT, INSERT ON TABLE phasec_candidate, phasec_alert TO fomo_screen;
GRANT SELECT, INSERT ON TABLE phasec_screen_decision TO fomo_screen;
GRANT SELECT ON TABLE phasec_screen_decision TO fomo_report;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE phasec_screen_decision FROM fomo_screen, fomo_exec, fomo_report;
-- Research records have their own run identity; they never authorize execution.
GRANT SELECT ON TABLE research_run TO fomo_screen;
GRANT SELECT, INSERT ON TABLE research_batch, research_enrollment, research_match TO fomo_screen;
GRANT SELECT ON TABLE research_run, research_batch, research_enrollment, research_match TO fomo_report;
GRANT SELECT ON TABLE research_observation,research_quote_attempt,research_quote_response TO fomo_report;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE research_run FROM fomo_screen, fomo_exec, fomo_report;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE research_batch, research_enrollment, research_match
  FROM fomo_screen, fomo_exec, fomo_report;
GRANT EXECUTE ON FUNCTION qualify_run(text, text, text, timestamptz, text, text) TO fomo_screen;
GRANT EXECUTE ON FUNCTION create_simulated_outcome(text, text, text, double precision, text, text, text, double precision, double precision, timestamptz, timestamptz, text, text, timestamptz) TO fomo_screen;
GRANT SELECT ON TABLE exit_leg TO fomo_screen;
GRANT SELECT ON TABLE risk_reservation TO fomo_screen;
GRANT SELECT ON TABLE simulated_outcome TO fomo_screen;
GRANT SELECT ON TABLE risk_authorization TO fomo_screen;
-- The quote service records simulated entry fills from a fresh quote, through a checked function.
GRANT SELECT ON TABLE cash_entry, execution_checkpoint TO fomo_screen;
GRANT EXECUTE ON FUNCTION record_simulated_fill(text, double precision, double precision, double precision, timestamptz, text, text, text, double precision, text, text, text) TO fomo_screen;
-- The quote service records entry quotes. The executor reads them and cannot write them.
GRANT EXECUTE ON FUNCTION record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) TO fomo_screen;
GRANT SELECT ON TABLE reference_quote TO fomo_screen;
-- The entry quote step reads which runs are inside their window. It cannot write qualification.
GRANT SELECT ON TABLE qualification TO fomo_screen;
GRANT SELECT (id, entry_deadline) ON TABLE frozen_enrollment TO fomo_screen;
GRANT EXECUTE ON FUNCTION reserve_outcome_quote(integer, integer) TO fomo_screen;
GRANT SELECT ON TABLE outcome_quote_day, outcome_quote_request TO fomo_report;
-- The admission batch records its observation plan in the same transaction as the candidate.
GRANT INSERT ON TABLE phasec_execution, phasec_observation TO fomo_screen;
-- Independent quote worker: observation evidence only, never cash or authorization writes.
GRANT SELECT ON TABLE phasec_execution, phasec_observation TO fomo_screen;
GRANT UPDATE (claimed_at, claim_token, observed_at, late, price_usd, status)
  ON TABLE phasec_observation TO fomo_screen;
GRANT UPDATE (entry_out_amount, entry_quoted_at, entry_quote_usd,
              reverse_quote_usd, reverse_quoted_at, reverse_out_amount)
  ON TABLE phasec_execution TO fomo_screen;
GRANT UPDATE (outcome_status, outcome_price_usd, outcome_net)
  ON TABLE phasec_candidate TO fomo_screen;
GRANT INSERT ON TABLE phasec_quote_attempt TO fomo_screen;
GRANT USAGE, SELECT ON SEQUENCE phasec_quote_attempt_id_seq TO fomo_screen;
GRANT USAGE, SELECT ON SEQUENCE phasec_candidate_id_seq, phasec_alert_id_seq TO fomo_screen;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE raw_events FROM fomo_screen;

-- fomo_exec. Execution-record tables stay append-only. Workflow rows are updated in place.
GRANT SELECT ON TABLE
  raw_events, phasec_candidate, phasec_position, pump_trade, autobuy_intent, owner_position
  TO fomo_exec;
GRANT SELECT, INSERT ON TABLE
  autobuy_intent, phasec_execution, phasec_quote_attempt, phasec_quote_failure
  TO fomo_exec;
GRANT USAGE, SELECT ON SEQUENCE
  autobuy_intent_id_seq, cash_entry_id_seq, phasec_quote_attempt_id_seq, phasec_quote_failure_id_seq
  TO fomo_exec;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE
  autobuy_intent, phasec_execution, phasec_quote_attempt, phasec_quote_failure, raw_events
  FROM fomo_exec;
GRANT SELECT, INSERT, UPDATE ON TABLE
  workflow_step, completion_decision, owner_service, execution_park, execution_claim
  TO fomo_exec;
-- Cash amounts, fills, holdings and checkpoint outcomes are not executor-chosen. The executor
-- inserts its zero-amount attempt marker and checkpoints, renews checkpoint ownership, and
-- records the admitted reservation on owner_position. Everything else goes through the
-- checked functions below.
GRANT SELECT, INSERT ON TABLE cash_entry, execution_checkpoint TO fomo_exec;
REVOKE UPDATE ON TABLE cash_entry, execution_checkpoint, owner_position FROM fomo_exec;
GRANT UPDATE (worker_id, recorded_at) ON TABLE execution_checkpoint TO fomo_exec;
REVOKE INSERT ON TABLE owner_position FROM fomo_exec;
GRANT INSERT (mint, reserved, observed_at), UPDATE (reserved, observed_at) ON TABLE owner_position TO fomo_exec;
-- The executor inserts a frozen enrollment once. It cannot change timing (t0, entry_due,
-- entry_deadline), run identity (id), or frozen-policy fields. Outcome updates stay on
-- completion_decision, which the executor already updates.
GRANT SELECT ON TABLE frozen_enrollment TO fomo_exec;
GRANT SELECT ON TABLE qualification TO fomo_exec;
GRANT SELECT ON TABLE exit_leg TO fomo_exec;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE frozen_enrollment FROM fomo_exec;
-- One canonical enrollment per admitted candidate. The executor cannot pick another id.
GRANT EXECUTE ON FUNCTION enroll_admitted_run(text) TO fomo_exec;
REVOKE UPDATE (
  id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled
) ON TABLE frozen_enrollment FROM fomo_exec;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  risk_authorization, risk_reservation, risk_control
  FROM fomo_exec;
REVOKE DELETE, TRUNCATE ON TABLE risk_reservation FROM fomo_exec;
-- These functions check the facts themselves. A reason string from the executor is not enough.
GRANT EXECUTE ON FUNCTION reservation_expire_unfilled(text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION settle_simulated_outcome(text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION apply_simulated_settlement(text, text, double precision, double precision, double precision) TO fomo_exec;
GRANT EXECUTE ON FUNCTION reserve_exit_leg(text, double precision) TO fomo_exec;
GRANT EXECUTE ON FUNCTION reserve_exit_leg(text, double precision, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION book_simulated_holding(text) TO fomo_exec;
-- Read-only: the exit pass checks that a holding's fill matches a recorded quote.
GRANT SELECT ON TABLE simulated_quote TO fomo_exec;
REVOKE EXECUTE ON FUNCTION record_fill_marker(text, text, double precision, text, text) FROM fomo_exec;
GRANT EXECUTE ON FUNCTION apply_execution_receipt(text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION record_partial_marker(text, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION record_checkpoint_fee(text, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION record_legacy_fee(text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION mark_exit_leg_signed(text) TO fomo_exec;
-- Settlement turns an entry reservation into a simulated holding inside book_simulated_holding.
-- The executor cannot create a reservation, change its amount or change its purpose.
REVOKE UPDATE ON TABLE risk_reservation FROM fomo_exec;
GRANT SELECT ON TABLE
  risk_control, risk_reservation, risk_authorization, replay_observation, execution_receipt
  TO fomo_exec;
-- Claim, checkpoint and park writes go through functions. The worker id is session_user, and a
-- supplied id that names another login is refused.
REVOKE INSERT, UPDATE, DELETE ON TABLE execution_claim FROM fomo_exec;
REVOKE INSERT, UPDATE ON TABLE execution_checkpoint FROM fomo_exec;
REVOKE UPDATE (worker_id, recorded_at) ON TABLE execution_checkpoint FROM fomo_exec;
REVOKE INSERT, UPDATE ON TABLE execution_park FROM fomo_exec;
GRANT EXECUTE ON FUNCTION claim_execution(text, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION renew_execution(text, bigint, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION release_execution(text, bigint, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION finalize_execution(text, bigint, text, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION record_checkpoint(text, bigint, text, text, text, text) TO fomo_exec;
GRANT EXECUTE ON FUNCTION park_blocked(text, text, text, timestamptz, timestamptz) TO fomo_exec;
GRANT EXECUTE ON FUNCTION resolve_park(text, timestamptz) TO fomo_exec;
GRANT EXECUTE ON FUNCTION resolve_due_parks(timestamptz, text) TO fomo_exec;
GRANT SELECT ON TABLE reference_quote TO fomo_exec;

-- fomo_auth issues one authorization and does not delete it. It reads only the enrollment
-- identity and T0 it needs to derive the entry deadline.
GRANT SELECT ON TABLE risk_control TO fomo_auth;
REVOKE SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE frozen_enrollment FROM fomo_auth;
GRANT SELECT (id, t0) ON TABLE frozen_enrollment TO fomo_auth;
GRANT SELECT ON TABLE qualification TO fomo_auth;
GRANT SELECT ON TABLE exit_leg TO fomo_auth;
GRANT SELECT ON TABLE reference_quote TO fomo_auth;
GRANT EXECUTE ON FUNCTION reserve_entry_fees(text, numeric, numeric, numeric) TO fomo_auth;
-- Spendable cash counts settled simulated exits from the settlement audit, which only the
-- settlement function writes. It does not read executor-written cash rows.
GRANT SELECT ON TABLE risk_reservation_audit TO fomo_auth;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE risk_reservation_audit FROM fomo_auth;
GRANT SELECT, INSERT ON TABLE risk_reservation TO fomo_auth;
GRANT SELECT, INSERT, UPDATE ON TABLE risk_authorization TO fomo_auth;
REVOKE DELETE, TRUNCATE ON TABLE risk_reservation, risk_authorization FROM fomo_auth;

-- fomo_report reads. It does not write.
GRANT SELECT ON TABLE
  raw_events, phasec_candidate, phasec_alert, phasec_position, phasec_execution,
  autobuy_intent, diagnostic_spend, ingest_month,
  owner_service, owner_feed, owner_position, wallet_measure, wallet_movement,
  wallet_evidence_report, wallet_shared_funding, workflow_step, completion_decision,
  cash_entry, minute_aggregate, social_observation, frozen_enrollment
  TO fomo_report;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  raw_events, risk_authorization, risk_reservation, risk_control
  FROM fomo_report;
-- Receipt collection is a separate login, with no executor membership or signing credentials.
CREATE ROLE fomo_receipt LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  CONNECTION LIMIT 3 PASSWORD :'receipt_password';
GRANT CONNECT ON DATABASE :"dbname" TO fomo_receipt;
GRANT USAGE ON SCHEMA public TO fomo_receipt;
GRANT EXECUTE ON FUNCTION claim_receipt_fees(integer) TO fomo_receipt;
GRANT EXECUTE ON FUNCTION record_receipt_fee(text,text,text,text,text,text,numeric,bigint,text,text,numeric) TO fomo_receipt;
GRANT EXECUTE ON FUNCTION record_modeled_entry_fee(text,numeric,text) TO fomo_screen;
GRANT SELECT ON TABLE receipt_fee_revision TO fomo_auth;
