import pg from "pg";
import { migrateReceiptFees } from "./receiptFees.js";
import { migrateQuoteBudget } from "./quoteBudget.js";
import { migrateScreenDecisions } from "./screenDecisions.js";
import { migrateResearchEnrollment } from "./researchEnrollment.js";
import { migrateResearchObservations } from "./researchObservations.js";

import {
  planCandidateWrites,
  type CandidateDraft,
  type CurveMark,
  type GraduationMark,
} from "../ingest/apply.js";
import {
  allowanceCredits,
  formatCredits,
  intakeAllowanceCredits,
  MICROS_PER_CREDIT,
  projectMonthlyCredits,
  utcMonth,
  type HeliusPlan,
} from "../ingest/budget.js";
import type { DecodeFailure, Observation } from "../ingest/decode.js";
import type { FrameHourRow } from "../ingest/frameStats.js";
import { stratifyBackfillMints } from "../ingest/earlyBuyers.js";
import { SCORING_VERSION, walletCreditCapMicros } from "../ingest/wallets.js";
import {
  DLMM_PROGRAM_ID,
  LAUNCHLAB_PROGRAMS,
  METEORA_LAUNCH_PROGRAMS,
  PUMP_PROGRAMS,
  programsForVenue,
  type IngestVenue,
} from "../ingest/programs.js";
import {
  monthUsedPercent,
  formatIngestStatus,
  formatSpotCheck,
  type SpotCheckRow,
} from "../ingest/statusText.js";

const MIGRATION = `
create table if not exists schema_migrations (
  id text primary key,
  applied_at timestamptz not null default now()
);

create table if not exists raw_events (
  id bigserial primary key,
  signature text not null,
  event_index integer not null,
  slot bigint not null,
  program_id text not null,
  event_kind text not null,
  mint text,
  pool text,
  payload jsonb not null,
  byte_length integer not null,
  received_at timestamptz not null default now(),
  unique (signature, event_index)
);

create index if not exists raw_events_received_idx on raw_events (received_at desc);
create index if not exists raw_events_mint_kind_idx on raw_events (mint, event_kind);

create table if not exists candidates (
  id bigserial primary key,
  mint text not null,
  pool text not null unique,
  pool_type text not null,
  creator_wallet text,
  first_seen_slot bigint not null,
  first_seen_at timestamptz not null,
  source_signature text not null,
  curve_completed_slot bigint,
  curve_completed_at timestamptz,
  graduated_pool text,
  graduated_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists candidates_mint_idx on candidates (mint, first_seen_at);

create table if not exists ingest_status (
  id integer primary key,
  state text not null,
  ws_method text not null,
  plan text not null,
  mode text not null,
  paused_nonessential boolean not null default false,
  last_slot bigint,
  last_error text,
  updated_at timestamptz not null default now(),
  constraint ingest_status_singleton check (id = 1)
);

create table if not exists ingest_daily (
  day date primary key,
  streamed_bytes bigint not null default 0,
  messages integer not null default 0,
  stored_events integer not null default 0,
  credit_micros bigint not null default 0
);

create table if not exists ingest_month (
  month text primary key,
  credit_micros bigint not null default 0,
  alerted_60 boolean not null default false,
  alerted_80 boolean not null default false,
  paused boolean not null default false
);

create table if not exists ingest_checkpoint (
  program_id text primary key,
  signature text not null,
  slot bigint not null,
  updated_at timestamptz not null default now()
);

alter table ingest_status add column if not exists soak_started_at timestamptz;
alter table ingest_status add column if not exists credits_since_start bigint not null default 0;

create table if not exists decode_failure (
  id bigserial primary key,
  signature text not null,
  slot bigint not null,
  program_id text not null,
  instruction_name text not null default '',
  error text not null,
  observed_at timestamptz not null default now(),
  unique (signature, slot, program_id, instruction_name, error)
);

create index if not exists decode_failure_observed_idx on decode_failure (observed_at desc);

create table if not exists ingest_backfill (
  id bigserial primary key,
  observed_at timestamptz not null,
  program_id text not null,
  gap_seconds integer,
  gap_slots bigint,
  events_recovered integer not null,
  pages_fetched integer not null,
  signatures_seen integer not null,
  transactions_fetched integer not null,
  reached_checkpoint boolean not null,
  credit_cap_hit boolean not null
);

create index if not exists ingest_backfill_observed_idx on ingest_backfill (observed_at desc);

alter table ingest_backfill add column if not exists unrecovered boolean not null default false;
alter table ingest_backfill add column if not exists gap_from_slot bigint;
alter table ingest_backfill add column if not exists gap_to_slot bigint;
alter table ingest_backfill add column if not exists reason text;

create table if not exists ingest_heap_sample (
  id bigserial primary key,
  sampled_at timestamptz not null,
  uptime_sec integer not null,
  rss_bytes bigint not null,
  heap_total_bytes bigint not null,
  heap_used_bytes bigint not null,
  external_bytes bigint not null,
  array_buffers_bytes bigint not null
);

create index if not exists ingest_heap_sample_uptime_idx on ingest_heap_sample (uptime_sec);

alter table raw_events add column if not exists source text not null default 'stream';
alter table candidates add column if not exists source text not null default 'stream';

create table if not exists ingest_frame_hourly (
  hour timestamptz not null,
  kind text not null,
  drop_reason text not null default '',
  received integer not null default 0,
  queued integer not null default 0,
  dropped integer not null default 0,
  shadow_dropped integer not null default 0,
  bytes bigint not null default 0,
  max_queue_depth integer not null default 0,
  max_handle_ms integer not null default 0,
  p99_handle_ms integer not null default 0,
  slots_seen integer not null default 0,
  slot_gaps integer not null default 0,
  primary key (hour, kind, drop_reason)
);

create table if not exists ingest_recall_audit (
  id bigserial primary key,
  ran_at timestamptz not null,
  program_id text not null,
  window_start_slot bigint not null,
  window_end_slot bigint not null,
  expected integer not null,
  matched integer not null,
  missed integer not null,
  recovered integer not null,
  decode_failed integer not null,
  credits integer not null,
  incomplete boolean not null default false
);

alter table ingest_recall_audit add column if not exists errored boolean not null default false;
alter table ingest_recall_audit add column if not exists error_reason text;
alter table ingest_recall_audit add column if not exists skipped boolean not null default false;

alter table ingest_status add column if not exists venue text;
alter table ingest_status add column if not exists coverage_slot bigint;

create table if not exists ingest_venue_coverage (
  venue text primary key,
  coverage_slot bigint not null,
  updated_at timestamptz not null default now()
);

insert into ingest_venue_coverage (venue, coverage_slot)
select venue, coverage_slot from ingest_status
where id = 1
  and venue in ('pump', 'launchlab', 'meteora')
  and coverage_slot is not null
on conflict (venue) do nothing;

create table if not exists ingest_venue_daily (
  venue text not null,
  day date not null,
  credit_micros bigint not null default 0,
  stored_events integer not null default 0,
  primary key (venue, day)
);

create table if not exists ingest_coin (
  mint text primary key,
  venue text not null,
  launchpad text not null,
  platform_config text,
  quote_mint text,
  transfer_fee_bps integer,
  pool text,
  creator text,
  created_slot bigint not null,
  created_at timestamptz not null,
  signature text not null
);

create table if not exists ingest_asset (
  chain text not null,
  address text not null,
  launchpad text not null,
  quote_address text,
  tax_bps integer,
  buy_tax_bps integer,
  sell_tax_bps integer,
  pool text,
  cl_pool_id text,
  creator text,
  created_block bigint,
  created_at timestamptz not null,
  tx_hash text not null,
  primary key (chain, address)
);

create table if not exists ingest_chain_checkpoint (
  chain text primary key,
  block_number bigint not null,
  coverage_block bigint,
  reconnects integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table ingest_chain_checkpoint add column if not exists reconnects integer not null default 0;

create table if not exists ingest_asset_enrich (
  chain text not null,
  address text not null,
  attempt integer not null,
  due_at timestamptz not null,
  primary key (chain, address)
);

create index if not exists ingest_asset_enrich_due_idx on ingest_asset_enrich (due_at);

create table if not exists tracked_wallet (
  address text primary key,
  hit_rate double precision not null,
  early_entries integer not null,
  early_wins integer not null,
  derivation text not null,
  active boolean not null,
  selected_at timestamptz not null,
  scoring_version integer not null default 1
);

alter table tracked_wallet add column if not exists scoring_version integer not null default 1;

create table if not exists wallet_fill (
  signature text not null,
  event_index integer not null,
  slot bigint not null,
  mint text not null,
  wallet text not null,
  side text not null,
  venue text not null,
  primary key (signature, event_index, wallet)
);

create table if not exists coin_wallet_signal (
  mint text primary key,
  tracked_buyers integer not null,
  tracked_buys integer not null,
  tracked_sells integer not null,
  updated_at timestamptz not null
);

create table if not exists coin_x_mention (
  post_url text primary key,
  mint text,
  ticker text,
  handle text not null,
  mentioned_at timestamptz not null,
  source text not null
);

create table if not exists ingest_feature_daily (
  feature text not null,
  day date not null,
  credit_micros bigint not null default 0,
  stored_events integer not null default 0,
  primary key (feature, day)
);

create table if not exists wallet_early_buy (
  signature text not null,
  event_index integer not null,
  slot bigint not null,
  mint text not null,
  wallet text not null,
  side text not null,
  venue text not null,
  is_creator boolean not null default false,
  primary key (signature, event_index, wallet)
);

create index if not exists wallet_early_buy_mint_idx on wallet_early_buy (mint);
alter table wallet_early_buy add column if not exists sol_amount double precision;
alter table wallet_early_buy add column if not exists token_amount double precision;
alter table wallet_early_buy add column if not exists block_time bigint;
alter table wallet_early_buy add column if not exists funder text;
alter table wallet_early_buy add column if not exists delayed_mark_usd double precision;
alter table wallet_early_buy add column if not exists delayed_mark_at timestamptz;
alter table wallet_early_buy add column if not exists delayed_mark_source text;
alter table wallet_early_buy add column if not exists exit_mark_usd double precision;
alter table wallet_early_buy add column if not exists bought_at timestamptz;
alter table wallet_early_buy add column if not exists exit_mark_at timestamptz;
alter table wallet_fill add column if not exists sol_amount double precision;
alter table wallet_fill add column if not exists token_amount double precision;
alter table wallet_fill add column if not exists block_time bigint;
create table if not exists phasec_score_shadow (
  id integer primary key,
  ranked_count integer not null,
  lookback_start text,
  lookback_end text,
  cutoff text,
  entry_count integer not null default 0,
  scoring_version integer not null,
  test_closed boolean not null default false,
  updated_at timestamptz not null,
  constraint phasec_score_shadow_one check (id = 1)
);

create table if not exists wallet_backfill_mint (
  mint text primary key,
  venue text not null,
  account text not null,
  status text not null,
  pagination_token text,
  buys_kept integer not null default 0,
  pages integer not null default 0,
  credits integer not null default 0,
  failures integer not null default 0,
  last_error text,
  updated_at timestamptz not null
);

alter table wallet_backfill_mint add column if not exists failures integer not null default 0;
alter table wallet_backfill_mint add column if not exists last_error text;
alter table wallet_backfill_mint add column if not exists mark_reread boolean not null default false;

create table if not exists wallet_job (
  id integer primary key,
  finished_at timestamptz
);

create table if not exists ingest_chain_event (
  chain text not null,
  tx_hash text not null,
  log_index integer not null,
  block_number bigint not null,
  event_name text not null,
  address text not null,
  primary key (chain, tx_hash, log_index)
);

create table if not exists ingest_chain_audit (
  id bigserial primary key,
  chain text not null,
  ran_at timestamptz not null,
  from_block bigint not null,
  to_block bigint not null,
  expected integer not null,
  matched integer not null,
  missed integer not null
);

create table if not exists pump_coin (
  mint text primary key,
  bonding_curve text not null,
  creator text,
  created_slot bigint not null,
  created_at timestamptz not null,
  signature text not null
);

create table if not exists pump_trade (
  signature text not null,
  event_index integer not null,
  slot bigint not null,
  mint text not null,
  side text not null,
  trader text,
  is_creator boolean not null default false,
  reason text not null,
  primary key (signature, event_index)
);

create index if not exists pump_trade_mint_slot_idx on pump_trade (mint, slot);
create index if not exists wallet_fill_mint_idx on wallet_fill (mint);
create index if not exists candidates_recent_idx on candidates (first_seen_at desc);
create index if not exists candidates_graduated_idx on candidates (graduated_at desc) where graduated_at is not null;

create table if not exists pump_coin_stats (
  mint text primary key,
  buys integer not null default 0,
  sells integer not null default 0,
  creator_sells integer not null default 0,
  last_slot bigint not null,
  updated_at timestamptz not null
);

create index if not exists ingest_recall_audit_ran_idx on ingest_recall_audit (ran_at desc);

alter table tracked_wallet add column if not exists size_tier text not null default 'base';

create table if not exists phasec_protocol (
  id integer primary key,
  fingerprint text not null,
  body text not null,
  registered_at timestamptz not null,
  constraint phasec_protocol_singleton check (id = 1)
);

create table if not exists phasec_alert (
  id bigserial primary key,
  mint text not null,
  stage text not null,
  arm text not null,
  kind text not null,
  created_at timestamptz not null,
  delivered_at timestamptz,
  held_reason text,
  size_pct double precision,
  strength double precision,
  body text not null
);

create index if not exists phasec_alert_created_idx on phasec_alert (created_at desc);

create table if not exists phasec_position (
  id bigserial primary key,
  mint text not null,
  stage text not null,
  arm text not null,
  status text not null,
  alert_at timestamptz not null,
  entry_after timestamptz not null,
  opened_at timestamptz,
  entry_quote double precision,
  exit_quote double precision,
  closed_at timestamptz,
  exit_reason text,
  net_return double precision,
  size_pct double precision not null,
  exit_plan text not null,
  screen_failed boolean not null default false,
  entry_impact_pct double precision,
  entry_fee_usd double precision,
  entry_size_usd double precision,
  exit_impact_pct double precision,
  exit_fee_usd double precision,
  net_return_2x double precision,
  quote_failure text,
  exit_treatment text
);

alter table phasec_position add column if not exists entry_impact_pct double precision;
alter table phasec_position add column if not exists entry_fee_usd double precision;
alter table phasec_position add column if not exists entry_size_usd double precision;
alter table phasec_position add column if not exists exit_impact_pct double precision;
alter table phasec_position add column if not exists exit_fee_usd double precision;
alter table phasec_position add column if not exists net_return_2x double precision;
alter table phasec_position add column if not exists quote_failure text;
alter table phasec_position add column if not exists exit_treatment text;

create index if not exists phasec_position_status_idx on phasec_position (status);

create table if not exists phasec_pause (
  day date primary key,
  reason text not null,
  paused_at timestamptz not null
);

create table if not exists phasec_tier_request (
  id bigserial primary key,
  wallet text not null,
  from_tier text not null,
  to_tier text not null,
  status text not null,
  requested_at timestamptz not null
);

create unique index if not exists phasec_tier_pending_idx
  on phasec_tier_request (wallet) where status = 'pending';

create table if not exists phasec_weekly (
  week_start date primary key,
  body text not null,
  created_at timestamptz not null
);

create table if not exists phasec_wallet_snapshot (
  address text primary key
);

alter table phasec_position add column if not exists entry_out_amount text;
alter table phasec_position add column if not exists sell_warned boolean not null default false;
alter table phasec_position add column if not exists scaled_at timestamptz;
alter table phasec_position add column if not exists fomo_fee_usd double precision;
alter table phasec_position add column if not exists fee_basis text;
alter table phasec_position add column if not exists alert_price_usd double precision;
alter table phasec_position add column if not exists scale_quote double precision;
alter table phasec_position add column if not exists scale_impact_pct double precision;
alter table phasec_position add column if not exists scale_proceeds_usd double precision;
alter table phasec_position add column if not exists scale_fee_usd double precision;
alter table phasec_position add column if not exists no_route_streak integer not null default 0;
alter table phasec_position add column if not exists no_route_first_at timestamptz;
alter table phasec_position add column if not exists no_route_last_at timestamptz;

create table if not exists phasec_quote_failure (
  id bigserial primary key,
  position_id bigint,
  mint text not null,
  purpose text not null,
  observed_at timestamptz not null,
  http_status integer,
  reason text not null,
  body text,
  source text
);
create index if not exists phasec_quote_failure_position_idx
  on phasec_quote_failure (position_id, observed_at desc);

create table if not exists phasec_candidate (
  id bigserial primary key,
  pass_at timestamptz not null,
  mint text not null,
  stage text not null,
  group_name text not null,
  verdict text not null,
  reason text not null,
  recorded_only boolean not null,
  during_pause boolean not null,
  alert_price_usd double precision,
  outcome_due_at timestamptz not null,
  outcome_price_usd double precision,
  outcome_net double precision,
  outcome_status text not null default 'pending'
);
create index if not exists phasec_candidate_due_idx
  on phasec_candidate (outcome_due_at) where outcome_status = 'pending';
alter table phasec_candidate add column if not exists ingest_gap boolean not null default false;
alter table phasec_candidate add column if not exists decision_facts jsonb;
alter table phasec_candidate add column if not exists is_admission boolean not null default true;
-- Before 039 this is the legacy identity. Never recreate it over retained decision history.
do $$ begin
  if not exists(select 1 from schema_migrations where id='039_screen_decisions') then
    create unique index if not exists phasec_candidate_mint_idx on phasec_candidate(mint);
  end if;
end $$;

create table if not exists phasec_config_history (
  fingerprint text primary key,
  body text not null,
  recorded_at timestamptz not null
);

create table if not exists phasec_execution (
  mint text primary key,
  group_name text not null,
  enrolled_at timestamptz not null,
  entry_at timestamptz not null,
  event_at timestamptz,
  venue text not null,
  intended_spend_usd double precision not null,
  route text not null,
  fee_high_usd double precision,
  fee_low_usd double precision,
  acquired_qty_high double precision,
  acquired_qty_low double precision,
  entry_out_amount text,
  entry_quote_usd double precision,
  entry_quoted_at timestamptz,
  reverse_quote_usd double precision,
  reverse_quoted_at timestamptz,
  reverse_out_amount text,
  decision_latency_ms double precision,
  decision_facts jsonb
);

create table if not exists phasec_observation (
  mint text not null,
  label text not null,
  role text not null,
  due_at timestamptz not null,
  observed_at timestamptz,
  late boolean,
  price_usd double precision,
  status text not null default 'pending',
  claimed_at timestamptz,
  primary key (mint, label)
);
create index if not exists phasec_observation_due_idx
  on phasec_observation (due_at) where status = 'pending';
alter table phasec_observation add column if not exists claimed_at timestamptz;
alter table phasec_observation add column if not exists claim_token text;
alter table phasec_execution add column if not exists entry_due_at timestamptz;
alter table phasec_execution add column if not exists latest_entry_at timestamptz;
alter table phasec_execution add column if not exists chain text not null default 'solana';
alter table phasec_execution add column if not exists process_instance_id text;
alter table phasec_execution add column if not exists enrollment_id text;
alter table phasec_execution add column if not exists run_id text;
create unique index if not exists phasec_execution_run_chain_mint_idx
  on phasec_execution (run_id, chain, mint)
  where run_id is not null;

create table if not exists phasec_quote_attempt (
  id bigserial primary key,
  mint text not null,
  label text not null,
  requested_at timestamptz not null,
  responded_at timestamptz,
  qty text,
  status text not null,
  evidence text
);

create table if not exists phasec_wallet_list_version (
  list_hash text primary key,
  recorded_at timestamptz not null,
  wallet_count integer not null,
  freeze_at timestamptz
);

alter table ingest_backfill add column if not exists recovery_completed_at timestamptz;

create table if not exists ingest_recovery_checkpoint (
  id bigserial primary key,
  program_id text not null,
  from_slot bigint not null,
  to_slot bigint not null,
  page_before text,
  signatures_seen integer not null,
  finished boolean not null,
  recovery_completed_at timestamptz,
  recorded_at timestamptz not null
);

create or replace view phasec_gap_period as
select id, program_id, observed_at, gap_from_slot, gap_to_slot, reason
from ingest_backfill
where unrecovered;
alter table phasec_position add column if not exists quote_source text;
alter table phasec_position add column if not exists restarted_at timestamptz;
alter table phasec_alert add column if not exists fingerprint text;
alter table phasec_alert add column if not exists tradable_in_fomo boolean;
alter table phasec_alert add column if not exists minutes_from_alert_to_listed double precision;
alter table phasec_alert add column if not exists restarted_at timestamptz;
alter table phasec_alert add column if not exists sniper_unmeasured boolean not null default false;
alter table phasec_position add column if not exists sniper_unmeasured boolean not null default false;
create index if not exists wallet_fill_mint_side_idx on wallet_fill (mint, side);

create table if not exists phasec_mint_cache (
  mint text primary key,
  mint_authority_active boolean,
  freeze_authority_active boolean,
  top10_pct double precision,
  sniper_pct double precision,
  curve_liquidity_usd double precision,
  exit_impact_pct double precision,
  exit_impact_at timestamptz,
  fetched_at timestamptz not null
);
alter table phasec_mint_cache add column if not exists sniper_pct double precision;
alter table phasec_mint_cache add column if not exists curve_liquidity_usd double precision;

create table if not exists phasec_market_snapshot (
  mint text not null,
  polled_at timestamptz not null,
  price_usd double precision,
  liquidity_usd double precision,
  volume_1h double precision,
  volume_24h double precision,
  primary key (mint, polled_at)
);
alter table phasec_market_snapshot add column if not exists volume_24h double precision;
alter table phasec_mint_cache add column if not exists exit_impact_pct double precision;
alter table phasec_mint_cache add column if not exists exit_impact_at timestamptz;
alter table phasec_mint_cache add column if not exists entry_impact_pct double precision;
alter table phasec_mint_cache add column if not exists entry_impact_at timestamptz;
alter table phasec_mint_cache add column if not exists top10_method text;
create index if not exists wallet_fill_slot_idx on wallet_fill (slot);
alter table candidates add column if not exists created_slot bigint;
create index if not exists candidates_created_slot_idx on candidates (created_slot) where created_slot is not null;


create table if not exists autobuy_intent (
  id bigserial primary key,
  kind text not null,
  mint text not null,
  arm text not null,
  stage text not null,
  size_usd double precision,
  quote_price double precision,
  expected_out text,
  slippage_bps integer,
  reason text not null,
  simulated text not null,
  created_at timestamptz not null
);

create table if not exists completion_decision (
  id text primary key,
  mint text not null,
  event_ids text not null,
  list_version text,
  execution_id text,
  readiness text not null,
  recorded_at timestamptz not null
);
create table if not exists minute_aggregate (
  mint text not null,
  minute timestamptz not null,
  volume double precision,
  gap boolean not null,
  primary key (mint, minute)
);
create table if not exists creator_event (
  id bigserial primary key,
  creator text not null,
  kind text not null,
  mint text,
  detail text not null,
  recorded_at timestamptz not null
);
create table if not exists creator_launch (
  creator text not null,
  mint text not null,
  recorded_at timestamptz not null,
  primary key (creator, mint)
);
create table if not exists creator_holding (
  creator text not null,
  mint text not null,
  status text not null,
  recorded_at timestamptz not null,
  primary key (creator, mint)
);
create table if not exists creator_sale (
  creator text not null,
  mint text not null,
  signature text not null,
  recorded_at timestamptz not null,
  primary key (signature)
);
create table if not exists creator_relationship (
  creator text not null,
  other_wallet text not null,
  evidence text not null,
  common_control boolean not null,
  recorded_at timestamptz not null,
  primary key (creator, other_wallet, evidence),
  check (common_control = false)
);
create table if not exists risk_control (
  id integer primary key check (id = 1),
  mode text not null,
  bankroll double precision not null,
  exit_reserve double precision not null,
  max_fee double precision not null
);
insert into risk_control (id, mode, bankroll, exit_reserve, max_fee)
values (1, 'open', 20, 5, 1)
on conflict (id) do nothing;
create table if not exists risk_reservation (
  id text primary key,
  mint text not null,
  purpose text not null,
  amount double precision not null,
  created_at timestamptz not null
);
create table if not exists risk_authorization (
  intent_id text primary key,
  reservation_id text not null,
  tx_hash text not null,
  wallet text not null,
  assets text not null,
  max_spend double precision not null,
  max_fees double precision not null,
  min_out double precision not null default 0,
  output_mint text not null default '',
  destination text not null default '',
  alt_pins text not null default '',
  programs text not null default '',
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null
);
alter table risk_authorization add column if not exists min_out double precision not null default 0;
alter table risk_authorization add column if not exists output_mint text not null default '';
alter table risk_authorization add column if not exists destination text not null default '';
alter table risk_authorization add column if not exists alt_pins text not null default '';
alter table risk_authorization add column if not exists programs text not null default '';
create table if not exists social_observation (
  mint text not null,
  observed_at timestamptz not null,
  status text not null,
  mentions integer,
  primary key (mint, observed_at)
);
create table if not exists owner_service (
  name text primary key,
  mode text not null,
  observed_at timestamptz
);
create table if not exists owner_feed (
  name text primary key,
  gap boolean not null,
  observed_at timestamptz
);
create table if not exists owner_position (
  mint text primary key,
  reserved double precision not null,
  observed_at timestamptz not null
);
create table if not exists wallet_measure (
  wallet text not null,
  mint text not null,
  kind text not null,
  status text not null,
  value double precision,
  recorded_at timestamptz not null,
  primary key (wallet, mint, kind)
);
create table if not exists wallet_movement (
  id bigserial primary key,
  instruction_name text not null,
  class text not null,
  recorded_at timestamptz not null
);
create table if not exists wallet_evidence_report (
  wallet text primary key,
  sample_size integer not null,
  missing integer not null,
  holding_period_ms double precision,
  downside double precision,
  concentration double precision,
  recorded_at timestamptz not null
);
create table if not exists wallet_shared_funding (
  funder text not null,
  wallet text not null,
  common_control boolean not null,
  primary key (funder, wallet),
  check (common_control = false)
);
alter table completion_decision add column if not exists policy_version text;
create table if not exists raw_market_evidence (
  id bigserial primary key,
  mint text not null,
  observed_at timestamptz not null,
  volume double precision not null,
  kind text not null
);
create table if not exists cash_entry (
  id bigserial primary key,
  run_id text not null,
  kind text not null,
  amount double precision not null,
  note text not null,
  recorded_at timestamptz not null
);
alter table cash_entry add column if not exists intent_id text;
alter table cash_entry add column if not exists chain_event_id text;
alter table cash_entry add column if not exists quantity_kind text;
create unique index if not exists cash_entry_intent_attempt_idx
  on cash_entry (intent_id, kind) where kind = 'attempt' and intent_id is not null;
create unique index if not exists cash_entry_chain_leg_idx
  on cash_entry (chain_event_id, kind) where chain_event_id is not null;
create table if not exists replay_observation (
  id text primary key,
  observed_at timestamptz not null,
  kind text not null,
  quoted double precision,
  simulated double precision,
  confirmed double precision
);
create table if not exists execution_receipt (
  chain_event_id text primary key,
  intent_id text not null,
  outcome text not null,
  confirmed_out double precision,
  fee double precision not null,
  recorded_at timestamptz not null
);
create table if not exists execution_checkpoint (
  intent_id text not null,
  stage text not null,
  worker_id text not null,
  chain_event_id text,
  outcome text,
  recorded_at timestamptz not null,
  primary key (intent_id, stage)
);
create table if not exists workflow_step (
  run_id text not null,
  step text not null,
  mint text not null,
  state text not null,
  detail text,
  recorded_at timestamptz not null,
  primary key (run_id, step)
);
drop trigger if exists fomo_admission_notify on raw_events;
create or replace function fomo_notify_admission() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform pg_notify('fomo_admission', new.mint);
  return new;
end;
$$;
drop trigger if exists fomo_admission_notify on phasec_candidate;
create trigger fomo_admission_notify
after insert on phasec_candidate
for each row
when (new.is_admission and new.verdict = 'pass' and new.recorded_only = false)
execute function fomo_notify_admission();
create or replace function fomo_notify_intent() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  perform pg_notify('fomo_intent', new.reason);
  return new;
end;
$$;
drop trigger if exists fomo_intent_notify on autobuy_intent;
create trigger fomo_intent_notify
after insert on autobuy_intent
for each row execute function fomo_notify_intent();
`;

export function createPool(
  databaseUrl: string,
  options?: { synchronousCommitOff?: boolean; connectionTimeoutMillis?: number },
): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: options?.connectionTimeoutMillis,
    statement_timeout: 10_000,
    options: options?.synchronousCommitOff ? "-c synchronous_commit=off" : undefined,
  });
}

export async function migrate(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local lock_timeout = '3s'");
    await client.query("set local statement_timeout = '60s'");
    await client.query(MIGRATION);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["001_ingest"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["002_liveness_backfill"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["003_unrecovered_gap"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["004_heap_sample"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["005_backfill_reason"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["006_frame_hourly"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["007_event_source"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["008_recall_audit"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["009_recall_error"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["010_pump_coin"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["011_audit_coverage"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["012_skip_stale_audits"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["013_multi_venue"],
    );
    const launchpadTags = await client.query("select 1 from schema_migrations where id = $1", [
      "014_launchpad_tags",
    ]);
    const firstLaunchpadTags = launchpadTags.rowCount === 0;
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["014_launchpad_tags"],
    );
    await client.query("delete from ingest_checkpoint where program_id = $1", [DLMM_PROGRAM_ID]);
    await client.query(`update ingest_coin set launchpad = 'Pump.fun' where launchpad = 'Pump'`);
    await client.query(`update ingest_coin set launchpad = 'BONK.fun' where launchpad = 'Bonk'`);
    await client.query(
      `update ingest_coin
       set launchpad = 'Raydium Launchlab'
       where platform_config = '4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4'
         and launchpad = 'unknown'`,
    );
    await client.query(
      `update ingest_coin
       set launchpad = case platform_config
         when '4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7' then 'StonkFun'
         when '6BwHHDg3u1854jC8PDLXvR4spTcLNaoBxLJNGC4nTESt' then 'StonkFun'
         when 'CUqSiwPs6C4WyntMgaFazLp7wYQfaLp5URbjUP9V7SNi' then 'StonkFun'
         when 'FfYek5vEz23cMkWsdJwG2oa6EphsvXSHrGpdALN4g6W1' then 'BONK.fun'
         when '82NMHVCKwehXgbXMyzL41mvv3sdkypaMCtTxvJ4CtTzm' then 'BONK.fun'
         when '4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4' then 'Raydium Launchlab'
         else launchpad
       end
       where venue = 'launchlab'
         and platform_config in (
           '4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7',
           '6BwHHDg3u1854jC8PDLXvR4spTcLNaoBxLJNGC4nTESt',
           'CUqSiwPs6C4WyntMgaFazLp7wYQfaLp5URbjUP9V7SNi',
           'FfYek5vEz23cMkWsdJwG2oa6EphsvXSHrGpdALN4g6W1',
           '82NMHVCKwehXgbXMyzL41mvv3sdkypaMCtTxvJ4CtTzm',
           '4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4'
         )`,
    );
    if (firstLaunchpadTags) {
      await client.query(
        `delete from ingest_coin c
         where c.venue = 'meteora'
           and not exists (
             select 1 from raw_events e
             where e.mint = c.mint
               and e.event_kind in ('dbc_initialize', 'dbc_migration_damm_v2')
           )`,
      );
    }
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["015_bsc_flap"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["016_bsc_reliability"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["017_wallet_signal"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["018_wallet_backfill"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["019_wallet_balance"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["020_scoring_version"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["021_phase_c"],
    );
    const sniperOrigins = await client.query("select 1 from schema_migrations where id = $1", [
      "022_sniper_created_slot",
    ]);
    if (sniperOrigins.rowCount === 0) {
      await client.query("set local statement_timeout = '60s'");
      await client.query(`
        insert into ingest_coin
          (mint, venue, launchpad, platform_config, quote_mint, transfer_fee_bps, pool, creator,
           created_slot, created_at, signature)
        select distinct on (e.mint)
          e.mint,
          case e.event_kind
            when 'launchlab_initialize' then 'launchlab'
            when 'dbc_initialize' then 'meteora'
            else 'pump'
          end,
          coalesce(e.payload->>'launchpad', 'unknown'),
          e.payload->>'platformConfig',
          e.payload->>'quoteMint',
          nullif(e.payload->>'transferFeeBps', '')::integer,
          case
            when e.event_kind = 'dbc_initialize'
              then coalesce(e.payload->>'virtualPool', e.pool)
            else e.pool
          end,
          e.payload->>'creatorWallet',
          e.slot,
          e.received_at,
          e.signature
        from raw_events e
        where e.event_kind in ('pump_create','pump_create_v2','launchlab_initialize','dbc_initialize')
          and e.mint is not null and e.pool is not null
          and e.received_at > now() - interval '7 days'
        order by e.mint, e.slot asc
        on conflict (mint) do update set
          venue = excluded.venue,
          pool = excluded.pool,
          created_slot = excluded.created_slot,
          created_at = excluded.created_at,
          signature = excluded.signature
        where excluded.created_slot < ingest_coin.created_slot
      `);
      await client.query(`
        insert into pump_coin (mint, bonding_curve, creator, created_slot, created_at, signature)
        select distinct on (e.mint)
          e.mint,
          e.pool,
          e.payload->>'creatorWallet',
          e.slot,
          e.received_at,
          e.signature
        from raw_events e
        where e.event_kind in ('pump_create','pump_create_v2')
          and e.mint is not null and e.pool is not null
          and e.received_at > now() - interval '7 days'
        order by e.mint, e.slot asc
        on conflict (mint) do update set
          bonding_curve = excluded.bonding_curve,
          created_slot = excluded.created_slot,
          created_at = excluded.created_at,
          signature = excluded.signature
        where excluded.created_slot < pump_coin.created_slot
      `);
      await client.query(`
        update candidates c
        set created_slot = e.slot
        from raw_events e
        where c.created_slot is null
          and e.pool = c.pool
          and e.event_kind in ('pump_create','pump_create_v2','launchlab_initialize','dbc_initialize')
          and e.received_at > now() - interval '7 days'
      `);
    }
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["022_sniper_created_slot"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["023_scale_booking"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["024_quote_failure"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["025_wallet_fill_amounts"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["026_candidate_log"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["027_execution_record"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["028_wide_recovery"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["029_review3_records"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["030_observation_claim"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["031_run_identity"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["032_completion_records"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["033_owner_records"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["034_execution_records"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["035_market_evidence"],
    );
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["036_startup_halt"],
    );
    await client.query(`
      create table if not exists execution_park (
        intent_id text primary key,
        mint text not null,
        reason text not null,
        retry_when text not null,
        retry_at timestamptz,
        recorded_at timestamptz not null,
        resolved_at timestamptz
      )
    `);
    await client.query(
      "alter table execution_park add column if not exists resolved_at timestamptz",
    );
    await client.query(
      "create index if not exists execution_park_open_idx on execution_park (mint) where resolved_at is null",
    );
    await client.query("alter table completion_decision add column if not exists stage text");
    await client.query(
      "alter table completion_decision add column if not exists enrollment_id text",
    );
    await client.query("alter table completion_decision add column if not exists arm text");
    await client.query(
      "alter table completion_decision add column if not exists execution_state text",
    );
    await client.query(`
      create table if not exists frozen_enrollment (
        id text primary key,
        mint text not null,
        arm text not null,
        stage text not null,
        t0 timestamptz not null,
        entry_due timestamptz not null,
        entry_deadline timestamptz not null,
        list_version text not null,
        policy_version text not null,
        enrolled boolean not null
      )
    `);
    await client.query(`
      create table if not exists execution_claim (
        intent_id text primary key,
        worker_id text,
        generation bigint not null default 0,
        leased_until timestamptz,
        signature text
      )
    `);
    await client.query(
      "alter table risk_authorization add column if not exists invalidated_at timestamptz",
    );
    await client.query(
      "alter table risk_authorization add column if not exists last_valid_block_height bigint",
    );
    await client.query(
      "alter table risk_authorization add column if not exists signer_status text not null default 'none'",
    );
    await client.query("alter table risk_authorization add column if not exists signature text");
    await client.query(
      "alter table risk_authorization add column if not exists entry_deadline timestamptz",
    );
    await client.query(
      "alter table risk_authorization add column if not exists entry_due timestamptz",
    );
    await client.query(
      "alter table risk_authorization add column if not exists bound_position text",
    );
    await client.query("alter table risk_authorization add column if not exists bound_leg text");
    await client.query(
      "alter table risk_authorization add column if not exists bound_quantity double precision",
    );
    await client.query("alter table risk_authorization add column if not exists bound_domain text");
    await client.query(
      "alter table risk_authorization add column if not exists bound_account text",
    );
    await client.query("alter table risk_authorization add column if not exists bound_mint text");
    await client.query(
      "alter table risk_reservation add column if not exists execution_domain text not null default 'simulated:primary'",
    );
    await client.query(
      "alter table risk_reservation add column if not exists cluster text not null default 'solana'",
    );
    await client.query(
      "alter table risk_reservation add column if not exists account text not null default ''",
    );
    await client.query("alter table risk_authorization add column if not exists fee_slot bigint");
    await client.query(
      "alter table risk_authorization add column if not exists fee_observed_at timestamptz",
    );
    await client.query(
      "alter table risk_authorization add column if not exists fee_commit_lamports bigint",
    );
    await client.query(`
      create table if not exists qualification (
        mint text primary key,
        qualified_at timestamptz not null,
        candidate_id bigint not null,
        recorded_at timestamptz not null default now()
      )
    `);
    await client.query(`
      create table if not exists risk_reservation_audit (
        audit_id bigserial primary key,
        reservation_id text not null,
        mint text not null,
        purpose text not null,
        amount double precision not null,
        execution_domain text not null,
        cluster text not null,
        account text not null,
        transition text not null,
        detail text not null,
        recorded_at timestamptz not null default now()
      )
    `);
    // The authorizer reads realized simulated cash from these columns, written only by
    // apply_simulated_settlement. cash_entry is executor-writable and is not a funding source.
    await client.query(
      "alter table risk_reservation_audit add column if not exists proceeds double precision not null default 0",
    );
    await client.query(
      "alter table risk_reservation_audit add column if not exists fee double precision not null default 0",
    );
    // Only an authorization that names exactly one wallet is unambiguous. Anything else is
    // reported and stops the upgrade; rows are not deleted or assigned a guessed account.
    await client.query(`
      update risk_reservation r
      set account = w.wallet
      from (
        select reservation_id, min(wallet) as wallet
        from risk_authorization
        where coalesce(wallet, '') <> ''
        group by reservation_id
        having count(distinct wallet) = 1
      ) w
      where r.id = w.reservation_id
        and r.account = ''
        and r.purpose in ('entry', 'simulated_holding')
        and not exists (
          select 1 from risk_reservation other
          where other.id <> r.id
            and other.purpose in ('entry', 'simulated_holding')
            and other.execution_domain = r.execution_domain
            and other.cluster = r.cluster
            and other.mint = r.mint
            and (
              other.account = w.wallet
              or other.account = ''
            )
        )
    `);
    const unmapped = await client.query<{ id: string; mint: string; reason: string }>(`
      select r.id, r.mint,
        case
          when (
            select count(distinct a.wallet) from risk_authorization a
            where a.reservation_id = r.id and coalesce(a.wallet, '') <> ''
          ) > 1 then 'ambiguous_wallet'
          when (
            select count(distinct a.wallet) from risk_authorization a
            where a.reservation_id = r.id and coalesce(a.wallet, '') <> ''
          ) = 0 then 'no_authorization'
          else 'exposure_collision'
        end as reason
      from risk_reservation r
      where r.account = '' and r.purpose in ('entry', 'simulated_holding')
      order by r.id
    `);
    if ((unmapped.rowCount ?? 0) > 0) {
      // Commit the report on another connection so the stop does not erase it.
      const reporter = await pool.connect();
      try {
        await reporter.query("begin");
        await reporter.query(`
          create table if not exists risk_reservation_backfill_report (
            reservation_id text primary key,
            mint text not null,
            reason text not null,
            recorded_at timestamptz not null default now()
          )
        `);
        await reporter.query(
          "alter table risk_reservation_backfill_report add column if not exists resolved_at timestamptz",
        );
        // The report lists what is unresolved now. A row resolved by a later run keeps its history.
        for (const row of unmapped.rows) {
          await reporter.query(
            `insert into risk_reservation_backfill_report (reservation_id, mint, reason)
             values ($1, $2, $3)
             on conflict (reservation_id) do update
               set reason = excluded.reason
               where risk_reservation_backfill_report.resolved_at is null`,
            [row.id, row.mint, row.reason],
          );
        }
        await reporter.query("commit");
      } catch (error) {
        await reporter.query("rollback");
        throw error;
      } finally {
        reporter.release();
      }
      const sample = unmapped.rows.map((row) => `${row.id}:${row.reason}`).join(", ");
      throw new Error(
        `legacy exposure backfill stopped: ${unmapped.rowCount} reservation(s) have no unambiguous owner (${sample}). The rows were left in place. Next: read risk_reservation_backfill_report, attach the single authorization wallet that owns each reservation or remove the extra open entry when two share a mint, then run the migrator again.`,
      );
    }
    await client.query(`
      create table if not exists risk_reservation_backfill_report (
        reservation_id text primary key,
        mint text not null,
        reason text not null,
        recorded_at timestamptz not null default now()
      )
    `);
    await client.query(
      "alter table risk_reservation_backfill_report add column if not exists resolved_at timestamptz",
    );
    // Stamp only rows whose reservation now has an owner. A later failure rolls this back
    // with the migration, so a failed remediation stays unresolved.
    await client.query(`
      update risk_reservation_backfill_report report
      set resolved_at = now()
      where report.resolved_at is null
        and not exists (
          select 1 from risk_reservation r
          where r.id = report.reservation_id
            and r.account = ''
            and r.purpose in ('entry', 'simulated_holding')
        )
    `);
    // The executor may settle an entry into a simulated holding only when a simulated fill
    // already exists. Any other purpose change is refused.
    await client.query(`
      create or replace function risk_reservation_purpose_guard() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        if new.purpose is distinct from old.purpose
           and not (old.purpose = 'entry' and new.purpose = 'simulated_holding') then
          raise exception 'risk_reservation purpose % -> % is not allowed', old.purpose, new.purpose
            using errcode = '42501';
        end if;
        if old.purpose = 'entry' and new.purpose = 'simulated_holding' then
          if not exists (
            select 1 from cash_entry
            where intent_id = old.id and kind = 'fill' and quantity_kind = 'simulated'
          ) then
            raise exception 'simulated holding requires a simulated fill'
              using errcode = '42501';
          end if;
          if exists (
            select 1 from execution_checkpoint
            where intent_id = old.id
              and (stage in ('submitted', 'ambiguous') or outcome = 'ambiguous')
          ) then
            raise exception 'uncertain submission cannot be settled'
              using errcode = '42501';
          end if;
          -- The fill row and the inventory are executor-written. The signature is recorded by
          -- the authorizer from the signer, so an entry that was never signed stays an entry.
          if not exists (
            select 1 from risk_authorization a
            where a.intent_id = old.id and a.signature is not null
          ) then
            raise exception 'simulated holding requires a signed entry'
              using errcode = '42501';
          end if;
        end if;
        return new;
      end
      $$
    `);
    await client.query("drop trigger if exists qualification_immutable on qualification");
    await client.query("alter table qualification add column if not exists run_id text");
    await client.query("alter table qualification add column if not exists chain text");
    await client.query("alter table qualification add column if not exists policy_version text");
    await client.query("alter table qualification add column if not exists stage text");
    await client.query("alter table qualification add column if not exists list_version text");
    await client.query(`
      update qualification
      set run_id = 'exec:candidate:' || candidate_id::text,
          chain = 'solana',
          policy_version = coalesce(policy_version, '2026-11-28.3'),
          stage = coalesce(stage, 'post_graduation'),
          list_version = coalesce(list_version, 'v3')
      where run_id is null and candidate_id is not null
    `);
    await client.query(`
      do $$
      begin
        if exists (
          select 1 from pg_constraint
          where conrelid = 'qualification'::regclass and contype = 'p' and conname = 'qualification_pkey'
        ) and not exists (
          select 1 from pg_constraint where conname = 'qualification_run_pk'
        ) then
          alter table qualification drop constraint qualification_pkey;
        end if;
        if not exists (select 1 from pg_constraint where conname = 'qualification_run_pk') then
          alter table qualification alter column run_id set not null;
          alter table qualification alter column chain set not null;
          alter table qualification alter column policy_version set not null;
          alter table qualification alter column stage set not null;
          alter table qualification alter column list_version set not null;
          alter table qualification alter column candidate_id drop not null;
          alter table qualification add column if not exists origin text not null default 'admission';
          alter table qualification add constraint qualification_run_pk primary key (run_id, chain, mint);
        end if;
      end $$
    `);
    await client.query(`
      create or replace function record_qualification() returns trigger
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        -- An admitted pass is a qualifying decision. qualify_run records that T0 once.
        if new.is_admission and new.verdict = 'pass' and new.recorded_only = false then
          perform qualify_run(
            'exec:candidate:' || new.id::text,
            'solana',
            new.mint,
            new.pass_at,
            '2026-11-28.3',
            new.stage
          );
        end if;
        return new;
      end
      $$
    `);
    await client.query(
      "alter table qualification add column if not exists origin text not null default 'admission'",
    );
    await client.query("drop trigger if exists record_qualification on phasec_candidate");
    await client.query(`
      create trigger record_qualification
      after insert on phasec_candidate
      for each row execute function record_qualification()
    `);
    await client.query(`
      create or replace function qualification_immutable() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        raise exception 'qualification is immutable' using errcode = '42501';
      end
      $$
    `);
    await client.query("drop trigger if exists qualification_immutable on qualification");
    await client.query(`
      create trigger qualification_immutable
      before update or delete on qualification
      for each row execute function qualification_immutable()
    `);
    // Executor workers are distinct logins that inherit the NOLOGIN fomo_exec group. Identity is
    // membership in that group, not a name pattern: LIKE 'fomo_exec%' treats "_" as a wildcard
    // and would admit any role whose name merely starts that way.
    await client.query(`
      create or replace function is_execution_worker(p_role text) returns boolean
      language sql stable set search_path = pg_catalog, public, pg_temp as $$
        select p_role = 'fomo_exec' or exists (
          select 1
          from pg_catalog.pg_auth_members m
          join pg_catalog.pg_roles g on g.oid = m.roleid
          join pg_catalog.pg_roles u on u.oid = m.member
          where g.rolname = 'fomo_exec' and u.rolname = p_role
        )
      $$
    `);
    // A worker cannot name another worker. A supplied id that differs from the login is refused,
    // not silently replaced, so a spoof attempt is visible.
    await client.query(`
      create or replace function execution_worker_id(p_worker text) returns text
      language plpgsql stable set search_path = pg_catalog, public, pg_temp as $$
      begin
        if is_execution_worker(session_user::text) then
          if nullif(p_worker, '') is not null and p_worker <> session_user::text then
            raise exception 'worker id is not the session login' using errcode = '42501';
          end if;
          return session_user::text;
        end if;
        return coalesce(nullif(p_worker, ''), session_user::text);
      end $$
    `);
    await client.query(`
      create or replace function freeze_enrollment_t0() returns trigger
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        qualified timestamptz;
      begin
        if not is_execution_worker(session_user::text) then
          return new;
        end if;
        select qualified_at into qualified
        from qualification
        where run_id = new.id and mint = new.mint and chain = 'solana';
        if qualified is null then
          raise exception 'qualification required for %', new.mint using errcode = '42501';
        end if;
        new.t0 := qualified;
        new.entry_due := qualified + interval '180 seconds';
        new.entry_deadline := qualified + interval '240 seconds';
        return new;
      end
      $$
    `);
    await client.query(`
      insert into qualification
        (run_id, chain, mint, qualified_at, candidate_id, policy_version, stage, list_version)
      select 'exec:candidate:' || id::text, 'solana', mint, pass_at, id, '2026-11-28.3', stage, 'v3'
      from phasec_candidate
      where is_admission and verdict='pass' and not recorded_only
      on conflict (run_id, chain, mint) do nothing
    `);
    await client.query("drop trigger if exists freeze_enrollment_t0 on frozen_enrollment");
    await client.query(`
      create trigger freeze_enrollment_t0
      before insert on frozen_enrollment
      for each row execute function freeze_enrollment_t0()
    `);
    await client.query(`
      create or replace function reservation_expire_unfilled(p_id text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        rec risk_reservation%rowtype;
      begin
        select * into rec from risk_reservation where id = p_id for update;
        if not found then
          return false;
        end if;
        if rec.purpose = 'simulated_holding' then
          return false;
        end if;
        if exists (
          select 1 from risk_authorization a
          where a.intent_id = p_id
            and (
              a.signature is not null
              or a.consumed_at is not null
              or coalesce(a.signer_status, 'none') in ('signed', 'unknown', 'signing_unknown')
            )
        ) then
          return false;
        end if;
        if exists (select 1 from risk_authorization a where a.intent_id = p_id) then
          if not exists (
            select 1 from risk_authorization a
            where a.intent_id = p_id
              and a.signature is null
              and a.consumed_at is null
              and (a.invalidated_at is not null or (a.entry_deadline is not null and a.entry_deadline < now()))
          ) then
            return false;
          end if;
        end if;
        insert into risk_reservation_audit
          (reservation_id, mint, purpose, amount, execution_domain, cluster, account, transition, detail)
        values
          (rec.id, rec.mint, rec.purpose, rec.amount, rec.execution_domain, rec.cluster, rec.account,
           'expired_unfilled', 'unsigned and not consumed');
        delete from risk_reservation where id = p_id;
        return true;
      end
      $$
    `);
    await client.query(`
      create or replace function apply_simulated_settlement(
        p_intent text,
        p_event text,
        p_proceeds double precision,
        p_fee double precision,
        p_quantity double precision
      ) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        rec risk_reservation%rowtype;
        qty double precision;
        hold text;
      begin
        -- Proceeds in the arguments are not evidence. Settlement is by outcome id only.
        raise exception 'forged proceeds are not a settlement' using errcode = '42501';
        if p_proceeds < 0 or p_fee < 0 or p_quantity <= 0 or p_event is null or p_event = '' then
          raise exception 'settlement receipt is not valid' using errcode = '42501';
        end if;
        if exists (
          select 1 from cash_entry where chain_event_id = p_event and kind = 'proceeds'
        ) then
          return false;
        end if;
        select * into rec from risk_reservation where id = p_intent and purpose = 'simulated_holding' for update;
        if not found then
          raise exception 'no simulated holding to settle' using errcode = '42501';
        end if;
        -- A settlement names the signed exit it settles. The signature is authorizer-recorded,
        -- so the executor cannot settle (and release) a holding nobody signed an exit for.
        if not exists (
          select 1 from risk_authorization a
          where a.signature is not null
            and a.signature = p_event
            and (
              a.intent_id = 'exit:' || rec.mint
              or a.intent_id like 'exit:' || rec.mint || ':%'
            )
        ) then
          raise exception 'settlement requires the signed exit for this holding' using errcode = '42501';
        end if;
        select quantity, holding into qty, hold from owner_position where mint = rec.mint for update;
        if hold is distinct from 'simulated' or qty is null or qty < p_quantity then
          raise exception 'inventory does not cover the settlement' using errcode = '42501';
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values
          (p_intent, p_intent, p_event, 'proceeds', p_proceeds, 'quantity=simulated', 'simulated', now()),
          (p_intent, p_intent, p_event, 'fee', p_fee, 'quantity=simulated', 'simulated', now());
        update owner_position
        set quantity = quantity - p_quantity, observed_at = now()
        where mint = rec.mint and holding = 'simulated';
        insert into risk_reservation_audit
          (reservation_id, mint, purpose, amount, execution_domain, cluster, account, transition, detail,
           proceeds, fee)
        values (
          rec.id, rec.mint, rec.purpose, rec.amount, rec.execution_domain, rec.cluster, rec.account,
          case when qty = p_quantity then 'settled_exit' else 'partial_exit' end,
          p_event, p_proceeds, p_fee
        );
        if qty = p_quantity then
          delete from risk_reservation where id = p_intent and purpose = 'simulated_holding';
        end if;
        return true;
      end
      $$
    `);
    await client.query(`
      create or replace function enroll_admitted_run(p_mint text) returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        cid bigint;
        stage text;
        qualified timestamptz;
        run_id text;
        admitted boolean;
      begin
        select c.id, c.stage, q.qualified_at
          into cid, stage, qualified
        from phasec_candidate c
        join qualification q
          on q.run_id = 'exec:candidate:' || c.id::text and q.mint = c.mint and q.chain = 'solana'
        where c.mint = p_mint and c.is_admission;
        if cid is null or qualified is null then
          raise exception 'qualification required for %', p_mint using errcode = '42501';
        end if;
        run_id := 'exec:candidate:' || cid::text;
        admitted := stage = 'post_graduation';
        insert into frozen_enrollment
          (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
        values (
          run_id, p_mint, 'wallet', stage, qualified,
          qualified + interval '180 seconds', qualified + interval '240 seconds',
          'v3', '2026-11-28.3', admitted
        )
        on conflict (id) do nothing;
        return run_id;
      end
      $$
    `);
    await client.query("revoke all on function enroll_admitted_run(text) from public");
    await client.query(`
      create or replace function qualify_run(
        p_run text, p_chain text, p_mint text, p_at timestamptz, p_policy text, p_stage text
      ) returns timestamptz
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        stored timestamptz;
      begin
        if p_run is null or p_chain is null or p_mint is null or p_at is null then
          raise exception 'qualification is incomplete' using errcode = '42501';
        end if;
        insert into qualification
          (run_id, chain, mint, qualified_at, policy_version, stage, list_version, origin)
        values (p_run, p_chain, p_mint, p_at, p_policy, p_stage, 'v3', 'admission')
        on conflict (run_id, chain, mint) do nothing;
        select qualified_at into stored
        from qualification
        where run_id = p_run and chain = p_chain and mint = p_mint;
        insert into frozen_enrollment
          (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
        values (
          p_run, p_mint, 'wallet', p_stage, stored,
          stored + interval '180 seconds', stored + interval '240 seconds',
          'v3', p_policy, p_stage = 'post_graduation'
        )
        on conflict (id) do nothing;
        return stored;
      end
      $$
    `);
    await client.query(
      "revoke all on function qualify_run(text, text, text, timestamptz, text, text) from public",
    );
    await client.query(`
      create table if not exists exit_leg (
        id text primary key,
        position_id text not null,
        mint text not null,
        quantity double precision not null,
        state text not null,
        recorded_at timestamptz not null default now()
      )
    `);
    await client.query(`
      create table if not exists simulated_outcome (
        id text primary key,
        position_id text not null,
        exit_leg_id text not null,
        quantity double precision not null,
        domain text not null,
        chain text not null,
        account text not null,
        proceeds double precision not null,
        fee double precision not null,
        quote_observed_at timestamptz not null,
        quote_expires_at timestamptz not null,
        route text not null,
        model_version text not null,
        state text not null,
        origin text not null default 'quote',
        recorded_at timestamptz not null default now()
      )
    `);
    await client.query(
      "alter table simulated_outcome add column if not exists origin text not null default 'quote'",
    );
    await client.query(`
      create unique index if not exists simulated_outcome_one_per_leg
        on simulated_outcome (exit_leg_id) where state in ('open', 'settled')
    `);
    await client.query(`
      create or replace function simulated_outcome_immutable() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        if new.proceeds is distinct from old.proceeds
           or new.fee is distinct from old.fee
           or new.quantity is distinct from old.quantity
           or new.position_id is distinct from old.position_id
           or new.exit_leg_id is distinct from old.exit_leg_id
           or new.domain is distinct from old.domain then
          raise exception 'simulated outcome evidence is immutable' using errcode = '42501';
        end if;
        return new;
      end
      $$
    `);
    await client.query("drop trigger if exists simulated_outcome_immutable on simulated_outcome");
    await client.query(`
      create trigger simulated_outcome_immutable
      before update on simulated_outcome
      for each row execute function simulated_outcome_immutable()
    `);
    await client.query(`
      create or replace function reserve_exit_leg(p_position text, p_quantity double precision)
      returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        mint text;
        available double precision;
        reserved double precision;
        open_id text;
        next_id text;
        n int;
      begin
        select p.mint, p.quantity into mint, available
        from owner_position p
        where exists (
          select 1 from risk_reservation r where r.id = p_position and r.mint = p.mint
        )
        for update;
        if mint is null then
          raise exception 'no position for %', p_position using errcode = '42501';
        end if;
        -- Only a quote-backed fill can be sold: the fill row must match a recorded quote for the same
        -- intent, signed with the authorization's signature. A note that says provenance=quote is not
        -- proof (a pre-REL-017 executor could write any note), so a legacy fill keeps its exposure.
        if not exists (
          select 1 from cash_entry c
          join simulated_quote q on q.intent_id = c.intent_id and q.out_amount = c.amount
          join risk_authorization a on a.intent_id = c.intent_id and a.signature = q.signature
          where c.intent_id = p_position and c.kind = 'fill' and c.quantity_kind = 'simulated'
        ) then
          raise exception 'no quote-backed fill for %', p_position using errcode = '42501';
        end if;
        select id, quantity into open_id, reserved from exit_leg
        where position_id = p_position and state in ('reserved', 'signed')
        order by recorded_at
        limit 1;
        if open_id is not null then
          if reserved is distinct from p_quantity then
            return 'conflict';
          end if;
          return open_id;
        end if;
        select coalesce(sum(quantity), 0) into reserved
        from exit_leg
        where position_id = p_position and state in ('reserved', 'signed');
        if reserved + p_quantity > available then
          raise exception 'exit quantity exceeds the position' using errcode = '42501';
        end if;
        select count(*) + 1 into n from exit_leg where position_id = p_position;
        next_id := 'exit-leg:' || p_position || ':' || n::text;
        insert into exit_leg (id, position_id, mint, quantity, state)
        values (next_id, p_position, mint, p_quantity, 'reserved');
        return next_id;
      end
      $$
    `);
    await client.query(
      "revoke all on function reserve_exit_leg(text, double precision) from public",
    );
    await client.query(`
      create or replace function reserve_exit_leg(p_position text, p_quantity double precision, p_id text)
      returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        mint text;
        available double precision;
        reserved double precision;
        open_id text;
      begin
        select p.mint, p.quantity into mint, available
        from owner_position p
        where exists (select 1 from risk_reservation r where r.id = p_position and r.mint = p.mint)
        for update;
        if mint is null then
          raise exception 'no position for %', p_position using errcode = '42501';
        end if;
        -- Only a quote-backed fill can be sold: the fill row must match a recorded quote for the same
        -- intent, signed with the authorization's signature. A note that says provenance=quote is not
        -- proof (a pre-REL-017 executor could write any note), so a legacy fill keeps its exposure.
        if not exists (
          select 1 from cash_entry c
          join simulated_quote q on q.intent_id = c.intent_id and q.out_amount = c.amount
          join risk_authorization a on a.intent_id = c.intent_id and a.signature = q.signature
          where c.intent_id = p_position and c.kind = 'fill' and c.quantity_kind = 'simulated'
        ) then
          raise exception 'no quote-backed fill for %', p_position using errcode = '42501';
        end if;
        -- A leg id names this position's exit. It cannot borrow another intent's id (for example
        -- the signed entry), because settlement looks for the signed authorization of the leg id.
        if p_id is null
           or left(p_id, length('exit-leg:' || p_position || ':')) <> 'exit-leg:' || p_position || ':'
           or length(p_id) = length('exit-leg:' || p_position || ':') then
          raise exception 'exit leg id must belong to position %', p_position using errcode = '42501';
        end if;
        select id, quantity into open_id, reserved from exit_leg
        where position_id = p_position and state in ('reserved', 'signed')
        order by recorded_at
        limit 1;
        if open_id is not null then
          if reserved is distinct from p_quantity then
            return 'conflict';
          end if;
          return open_id;
        end if;
        if exists (select 1 from exit_leg where id = p_id) then
          raise exception 'exit leg % is already used', p_id using errcode = '42501';
        end if;
        select coalesce(sum(quantity), 0) into reserved
        from exit_leg where position_id = p_position and state in ('reserved', 'signed');
        if reserved + p_quantity > available then
          raise exception 'exit quantity exceeds the position' using errcode = '42501';
        end if;
        insert into exit_leg (id, position_id, mint, quantity, state)
        values (p_id, p_position, mint, p_quantity, 'reserved');
        return p_id;
      end
      $$
    `);
    await client.query(
      "revoke all on function reserve_exit_leg(text, double precision, text) from public",
    );
    await client.query(`
      create or replace function create_simulated_outcome(
        p_id text,
        p_position text,
        p_leg text,
        p_quantity double precision,
        p_domain text,
        p_chain text,
        p_account text,
        p_proceeds double precision,
        p_fee double precision,
        p_observed timestamptz,
        p_expires timestamptz,
        p_route text,
        p_model text,
        p_now timestamptz
      ) returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        leg_qty double precision;
      begin
        if p_expires <= p_now or p_observed > p_now then
          return null;
        end if;
        select quantity into leg_qty from exit_leg
        where id = p_leg and position_id = p_position and state in ('reserved', 'signed')
        for update;
        if leg_qty is null or leg_qty <> p_quantity then
          return null;
        end if;
        -- One outcome per leg. A second quote for the same leg is not a second sale.
        if exists (
          select 1 from simulated_outcome o
          where o.exit_leg_id = p_leg and o.state in ('open', 'settled')
        ) then
          return null;
        end if;
        insert into simulated_outcome (
          id, position_id, exit_leg_id, quantity, domain, chain, account,
          proceeds, fee, quote_observed_at, quote_expires_at, route, model_version, state, origin
        ) values (
          p_id, p_position, p_leg, p_quantity, p_domain, p_chain, p_account,
          p_proceeds, p_fee, p_observed, p_expires, p_route, p_model, 'open', 'quote'
        );
        return p_id;
      exception
        when unique_violation then
          return null;
      end
      $$
    `);
    await client.query(`
      create or replace function settle_simulated_outcome(p_outcome text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        outcome simulated_outcome%rowtype;
        rec risk_reservation%rowtype;
        qty double precision;
        hold text;
        leg_state text;
      begin
        select * into outcome from simulated_outcome where id = p_outcome for update;
        if not found then
          return false;
        end if;
        -- The same outcome id is the stored result. A second call does not move cash again.
        if outcome.state = 'settled' then
          return true;
        end if;
        if outcome.state <> 'open' then
          return false;
        end if;
        if outcome.quote_expires_at <= now() then
          update simulated_outcome set state = 'unresolved' where id = p_outcome;
          return false;
        end if;
        select state into leg_state from exit_leg
        where id = outcome.exit_leg_id and position_id = outcome.position_id
        for update;
        if leg_state is null or leg_state not in ('reserved', 'signed') then
          return false;
        end if;
        if not exists (
          select 1 from risk_authorization a
          join risk_reservation x on x.id = a.reservation_id and x.purpose = 'exit'
          join exit_leg leg on leg.id = a.bound_leg
          where a.intent_id = outcome.exit_leg_id
            and a.signature is not null
            -- Bound fields must equal the signed message (wallet, sold mint, sold quantity,
            -- and a sell into WSOL), not only the current leg or reservation rows.
            and a.bound_account = a.wallet
            and a.bound_quantity = a.max_spend
            and a.bound_mint = split_part(a.assets, ',', 1)
            and a.output_mint = 'So11111111111111111111111111111111111111112'
            and a.bound_position = outcome.position_id
            and a.bound_leg = outcome.exit_leg_id
            and a.bound_quantity = outcome.quantity
            and a.bound_quantity = leg.quantity
            and a.bound_domain = outcome.domain
            and a.bound_domain = x.execution_domain
            and a.bound_account = outcome.account
            and a.bound_mint = leg.mint
            and leg.position_id = outcome.position_id
        ) then
          raise exception 'settlement requires the signed exit leg' using errcode = '42501';
        end if;
        select * into rec from risk_reservation
        where id = outcome.position_id and purpose = 'simulated_holding' for update;
        if not found then
          raise exception 'no simulated holding to settle' using errcode = '42501';
        end if;
        if rec.execution_domain <> outcome.domain or rec.cluster <> outcome.chain then
          raise exception 'outcome domain does not match the position' using errcode = '42501';
        end if;
        select quantity, holding into qty, hold from owner_position where mint = rec.mint for update;
        if hold is distinct from 'simulated' or qty is null or qty < outcome.quantity then
          raise exception 'inventory does not cover the settlement' using errcode = '42501';
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values
          (rec.id, rec.id, p_outcome, 'proceeds', outcome.proceeds, 'quantity=simulated', 'simulated', now()),
          (rec.id, rec.id, p_outcome, 'fee', outcome.fee, 'quantity=simulated', 'simulated', now());
        update owner_position
        set quantity = quantity - outcome.quantity, observed_at = now()
        where mint = rec.mint and holding = 'simulated';
        update exit_leg set state = 'settled' where id = outcome.exit_leg_id;
        if to_regprocedure('record_sale_counterfactual_fees(text, text, numeric)') is not null then
          perform record_sale_counterfactual_fees(
            outcome.exit_leg_id, p_outcome, outcome.proceeds::numeric
          );
        end if;
        insert into risk_reservation_audit
          (reservation_id, mint, purpose, amount, execution_domain, cluster, account, transition, detail,
           proceeds, fee)
        values (
          rec.id, rec.mint, rec.purpose, rec.amount, rec.execution_domain, rec.cluster, rec.account,
          case when qty = outcome.quantity then 'settled_exit' else 'partial_exit' end,
          p_outcome, outcome.proceeds, outcome.fee
        );
        if qty = outcome.quantity then
          delete from risk_reservation where id = rec.id and purpose = 'simulated_holding';
        end if;
        update simulated_outcome set state = 'settled' where id = p_outcome;
        return true;
      end
      $$
    `);
    await client.query(
      "revoke all on function create_simulated_outcome(text, text, text, double precision, text, text, text, double precision, double precision, timestamptz, timestamptz, text, text, timestamptz) from public",
    );
    await client.query("revoke all on function settle_simulated_outcome(text) from public");
    await client.query("revoke all on function reservation_expire_unfilled(text) from public");
    await client.query(
      "revoke all on function apply_simulated_settlement(text, text, double precision, double precision, double precision) from public",
    );
    await client.query("drop trigger if exists risk_reservation_purpose_guard on risk_reservation");
    await client.query(`
      create trigger risk_reservation_purpose_guard
      before update of purpose on risk_reservation
      for each row execute function risk_reservation_purpose_guard()
    `);
    // Sale proceeds come only from a settled quote outcome (security definer, owner rights).
    // The executor writes only its zero-amount attempt marker directly. Fills, costs, fees,
    // corrections and proceeds come from validated security-definer functions, which run as
    // the owner, so current_user is not fomo_exec there and those writes still land.
    await client.query(`
      create or replace function cash_entry_executor_guard() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        if is_execution_worker(session_user::text) and is_execution_worker(current_user::text) then
          if tg_op = 'UPDATE' then
            raise exception 'cash rows are not edited by the executor' using errcode = '42501';
          end if;
          if not (new.kind = 'attempt' and new.amount = 0) then
            raise exception 'cash amounts are not chosen by the executor' using errcode = '42501';
          end if;
        end if;
        return new;
      end
      $$
    `);
    // The quoted output and the slippage floor are different numbers. The declared primary fill
    // is the quoted outAmount (the preregistered entry is the quote; outAmount already includes
    // pool fees). otherAmountThreshold is the slippage floor: it must meet the signed minimum and
    // is kept on the quote row as a labeled sensitivity, never as the inventory. Three clocks stay
    // separate: when the quote was observed, when the fill is modeled, and when this row is persisted.
    await client.query(`
      create table if not exists simulated_quote (
        id text primary key,
        intent_id text not null unique,
        signature text not null,
        account text not null,
        input_mint text not null,
        output_mint text not null,
        in_amount double precision not null,
        out_amount double precision not null,
        other_amount_threshold double precision not null,
        quote_observed_at timestamptz not null,
        modeled_fill_at timestamptz not null,
        persisted_at timestamptz not null default now(),
        route text,
        model text,
        provider text,
        fee_amount double precision not null default 0
      )
    `);
    await client.query(`
      create or replace function simulated_quote_immutable() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        raise exception 'quote records are immutable';
      end
      $$
    `);
    await client.query("drop trigger if exists simulated_quote_no_edit on simulated_quote");
    await client.query(`
      create trigger simulated_quote_no_edit
      before update or delete on simulated_quote
      for each row execute function simulated_quote_immutable()
    `);
    await client.query(
      "alter table cash_entry add column if not exists quote_observed_at timestamptz",
    );
    await client.query(
      "alter table cash_entry add column if not exists modeled_fill_at timestamptz",
    );
    // An executor insert or upsert can add a checkpoint row. It cannot assert a submission,
    // an ambiguous or filled outcome, or a signature it does not hold. Changing worker_id
    // while another worker's lease is live is refused. recorded_at on the checkpoint is not
    // the fill clock.
    await client.query(`
      create or replace function execution_checkpoint_executor_guard() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        if is_execution_worker(session_user::text) and is_execution_worker(current_user::text) then
          if tg_op = 'INSERT' then
            if new.stage not in ('reserved', 'authorized', 'signed', 'failed')
               or coalesce(new.outcome, 'none') not in ('none', 'rejected') then
              raise exception 'a checkpoint insert cannot assert an outcome' using errcode = '42501';
            end if;
            if new.stage = 'signed' and not exists (
              select 1 from risk_authorization a
              where a.intent_id = new.intent_id
                and a.signature is not null
                and a.signature = new.chain_event_id
            ) then
              raise exception 'a signed checkpoint requires the stored signature' using errcode = '42501';
            end if;
          end if;
          if tg_op = 'UPDATE' then
            if new.stage is distinct from old.stage
               or new.outcome is distinct from old.outcome
               or new.intent_id is distinct from old.intent_id
               or new.chain_event_id is distinct from old.chain_event_id then
              raise exception 'checkpoint identity is append-only' using errcode = '42501';
            end if;
            if new.worker_id is distinct from old.worker_id and exists (
              select 1 from execution_claim c
              where c.intent_id = old.intent_id
                and c.leased_until > now()
                and c.signature is null
                and c.worker_id is distinct from new.worker_id
            ) then
              raise exception 'checkpoint worker change bypasses a live lease' using errcode = '42501';
            end if;
          end if;
        end if;
        return new;
      end
      $$
    `);
    await client.query(
      "drop trigger if exists execution_checkpoint_executor_guard on execution_checkpoint",
    );
    await client.query(`
      create trigger execution_checkpoint_executor_guard
      before insert or update on execution_checkpoint
      for each row execute function execution_checkpoint_executor_guard()
    `);
    await client.query(
      "drop function if exists record_simulated_fill(text, double precision, timestamptz, text, text)",
    );
    await client.query(`
      create or replace function record_simulated_fill(
        p_intent text,
        p_out_amount double precision,
        p_threshold double precision,
        p_in_amount double precision,
        p_observed timestamptz,
        p_route text,
        p_model text,
        p_provider text,
        p_fee double precision,
        p_account text,
        p_input_mint text,
        p_output_mint text
      ) returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        rec risk_reservation%rowtype;
        auth risk_authorization%rowtype;
        deadline timestamptz;
      begin
        select * into rec from risk_reservation where id = p_intent for update;
        if not found or rec.purpose <> 'entry' then
          return 'not_an_open_entry';
        end if;
        if exists (select 1 from cash_entry where intent_id = p_intent and kind = 'fill') then
          return 'duplicate';
        end if;
        select * into auth
        from risk_authorization
        where intent_id = p_intent and signature is not null;
        if not found then
          return 'not_signed';
        end if;
        if exists (
          select 1 from execution_checkpoint k
          where k.intent_id = p_intent
            and (k.stage in ('submitted', 'ambiguous') or k.outcome = 'ambiguous')
        ) then
          return 'uncertain';
        end if;
        if p_threshold is null or p_threshold <= 0 or p_threshold < auth.min_out then
          return 'below_signed_minimum';
        end if;
        if p_out_amount is null or p_out_amount < p_threshold then
          return 'quote_inconsistent';
        end if;
        if p_in_amount is distinct from auth.max_spend
           or p_account is distinct from auth.wallet
           or p_output_mint is distinct from auth.output_mint
           or (
             position(',' in auth.assets) > 0
             and p_input_mint is distinct from split_part(auth.assets, ',', 1)
           ) then
          return 'not_bound';
        end if;
        -- The adapter stamps a quote when its response arrives and records it at once. A wide
        -- look-back would let a worker that stalled past the entry deadline record a late quote
        -- under an earlier, on-time stamp. Fifteen seconds bounds how far a stamp can trail
        -- the moment it is persisted.
        if p_observed is null or p_observed > clock_timestamp() + interval '5 seconds'
           or p_observed < clock_timestamp() - interval '15 seconds' then
          return 'stale_quote';
        end if;
        select e.entry_deadline into deadline from frozen_enrollment e where e.id = p_intent;
        -- Freshness is not deadline grace. A stamp from before the deadline is still late
        -- when the database clock has already passed the deadline.
        if found and (p_observed > deadline or clock_timestamp() > deadline) then
          return 'late_quote';
        end if;
        insert into simulated_quote (
          id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider, fee_amount
        ) values (
          'quote:' || p_intent, p_intent, auth.signature, p_account, p_input_mint, p_output_mint,
          p_in_amount, p_out_amount, p_threshold, p_observed, p_observed,
          p_route, p_model, p_provider, coalesce(p_fee, 0)
        );
        insert into cash_entry (
          run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at,
          quote_observed_at, modeled_fill_at
        ) values (
          p_intent, p_intent, 'simulated-fill:' || p_intent, 'fill', p_out_amount,
          'quantity=simulated provenance=quote fill_model=quoted_outAmount'
            || ' outAmount=' || p_out_amount::text
            || ' sensitivity_floor_otherAmountThreshold=' || p_threshold::text
            || ' route=' || coalesce(p_route, '')
            || ' model=' || coalesce(p_model, ''),
          'simulated', now(), p_observed, p_observed
        );
        insert into owner_position (mint, reserved, observed_at, holding, quantity)
        values (rec.mint, 0, now(), 'simulated', p_out_amount)
        on conflict (mint) do update
          set holding = case
                when owner_position.holding = 'confirmed' then owner_position.holding
                else excluded.holding
              end,
              quantity = case
                when owner_position.holding = 'confirmed' then owner_position.quantity
                else excluded.quantity
              end,
              observed_at = excluded.observed_at;
        return 'recorded';
      end
      $$
    `);
    await client.query(
      "revoke all on function record_simulated_fill(text, double precision, double precision, double precision, timestamptz, text, text, text, double precision, text, text, text) from public",
    );
    await client.query(`
      create or replace function book_simulated_holding(p_intent text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        amt double precision;
        fill text;
      begin
        select r.amount, min(c.chain_event_id) into amt, fill
        from risk_reservation r
        join cash_entry c
          on c.intent_id = r.id and c.kind = 'fill' and c.quantity_kind = 'simulated'
        where r.id = p_intent and r.purpose = 'entry'
          and c.note like '%provenance=quote%'
          and exists (
            select 1 from risk_authorization a
            where a.intent_id = r.id and a.signature is not null
          )
          and exists (
            select 1 from simulated_quote q
            where q.intent_id = r.id
              and q.out_amount = c.amount
              and q.signature = (
                select a.signature from risk_authorization a
                where a.intent_id = r.id and a.signature is not null
              )
          )
          and not exists (
            select 1 from execution_checkpoint k
            where k.intent_id = r.id
              and (k.stage in ('submitted', 'ambiguous') or k.outcome = 'ambiguous')
          )
        group by r.amount;
        if amt is null then
          return false;
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values (p_intent, p_intent, fill, 'cost', amt, 'quantity=simulated', 'simulated', now())
        on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        update risk_reservation set purpose = 'simulated_holding'
        where id = p_intent and purpose = 'entry';
        return true;
      end
      $$
    `);
    await client.query("revoke all on function book_simulated_holding(text) from public");
    await client.query(`
      create or replace function record_fill_marker(
        p_intent text, p_event text, p_quantity double precision, p_kind text, p_mint text
      ) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        if p_quantity <= 0 or p_kind not in ('simulated', 'confirmed') or p_event is null then
          return false;
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values (
          p_intent, p_intent, p_event, 'fill', p_quantity,
          'quantity=' || p_kind, p_kind, now()
        )
        on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        insert into owner_position (mint, reserved, observed_at, holding, quantity)
        values (p_mint, 0, now(), p_kind, p_quantity)
        on conflict (mint) do update
          set holding = case
                when owner_position.holding = 'confirmed' and excluded.holding <> 'confirmed'
                  then owner_position.holding
                else excluded.holding
              end,
              quantity = case
                when owner_position.holding = 'confirmed' and excluded.holding <> 'confirmed'
                  then owner_position.quantity
                else excluded.quantity
              end,
              observed_at = excluded.observed_at;
        return true;
      end
      $$
    `);
    await client.query(
      "revoke all on function record_fill_marker(text, text, double precision, text, text) from public",
    );
    await client.query(`
      create or replace function apply_execution_receipt(p_event text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        rec execution_receipt%rowtype;
      begin
        select * into rec from execution_receipt where chain_event_id = p_event;
        if not found or rec.outcome = 'ambiguous' then
          return false;
        end if;
        if rec.fee > 0 then
          insert into cash_entry
            (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
          values (rec.intent_id, rec.intent_id, rec.chain_event_id, 'fee', rec.fee,
                  'quantity=confirmed', 'confirmed', now())
          on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        end if;
        if rec.outcome = 'confirmed' and rec.confirmed_out is not null then
          insert into cash_entry
            (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
          values (rec.intent_id, rec.intent_id, rec.chain_event_id, 'fill', rec.confirmed_out,
                  'quantity=confirmed', 'confirmed', now())
          on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        end if;
        if to_regprocedure('book_receipt_network_fee(text)') is not null then
          perform book_receipt_network_fee(p_event);
        end if;
        return true;
      end
      $$
    `);
    await client.query("revoke all on function apply_execution_receipt(text) from public");
    await client.query(`
      create or replace function record_partial_marker(p_intent text, p_event text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        if p_event is null or p_event = '' then
          return false;
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values (p_intent, p_intent, p_event, 'correction', 0, 'quantity=simulated', 'simulated', now())
        on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        return true;
      end
      $$
    `);
    await client.query("revoke all on function record_partial_marker(text, text) from public");
    await client.query(`
      create or replace function record_checkpoint_fee(p_intent text, p_event text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        if p_event is null or p_event = '' then
          return false;
        end if;
        insert into cash_entry
          (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
        values (p_intent, p_intent, p_event, 'fee', 0, 'quantity=simulated', 'simulated', now())
        on conflict (chain_event_id, kind) where chain_event_id is not null do nothing;
        return true;
      end
      $$
    `);
    await client.query("revoke all on function record_checkpoint_fee(text, text) from public");
    await client.query(`
      create or replace function record_legacy_fee(p_run text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        insert into cash_entry (run_id, kind, amount, note, recorded_at)
        select p_run, 'fee', 0, 'fee unknown until a real acknowledgement', now()
        where not exists (select 1 from cash_entry where run_id = p_run and kind = 'fee');
        return true;
      end
      $$
    `);
    await client.query("revoke all on function record_legacy_fee(text) from public");
    await client.query(`
      create or replace function mark_exit_leg_signed(p_id text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        update exit_leg set state = 'signed'
        where id = p_id and state = 'reserved'
          and exists (
            select 1 from risk_authorization a
            where a.intent_id = p_id and a.signature is not null
          );
        return found;
      end
      $$
    `);
    await client.query("revoke all on function mark_exit_leg_signed(text) from public");
    await client.query("drop trigger if exists cash_entry_executor_guard on cash_entry");
    await client.query(`
      create trigger cash_entry_executor_guard
      before insert or update on cash_entry
      for each row execute function cash_entry_executor_guard()
    `);
    await client.query(`
      create unique index if not exists risk_reservation_exposure_idx
      on risk_reservation (execution_domain, cluster, account, mint)
      where purpose in ('entry', 'simulated_holding')
    `);
    // Each raw trade event is evidence once, however often the minute sync runs.
    await client.query(
      "alter table raw_market_evidence add column if not exists event_signature text",
    );
    await client.query(
      "alter table raw_market_evidence add column if not exists event_index integer",
    );
    await client.query(
      `create unique index if not exists raw_market_evidence_event_idx
       on raw_market_evidence (event_signature, event_index)`,
    );
    await client.query(
      "alter table owner_position add column if not exists holding text not null default 'none'",
    );
    await client.query(
      "alter table owner_position add column if not exists quantity double precision not null default 0",
    );
    await client.query(`
      update risk_control
      set mode = 'signing_halt'
      where id = 1
        and mode = 'open'
        and not exists (select 1 from execution_receipt)
    `);
    await client.query(`
      do $$
      begin
        if exists (select 1 from pg_roles where rolname = 'fomo_exec') then
          -- Park, claim and checkpoint rows are written only through the lease functions,
          -- which take the worker id from session_user. Every migrate removes direct writes.
          execute 'grant select on table execution_park to fomo_exec';
          execute 'revoke insert, update, delete, truncate on table execution_park from fomo_exec';
          execute 'grant select on table frozen_enrollment to fomo_exec';
          execute 'revoke insert, update, delete, truncate on table frozen_enrollment from fomo_exec';
          execute 'grant execute on function enroll_admitted_run(text) to fomo_exec';
          execute 'revoke update (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled) on table frozen_enrollment from fomo_exec';
          execute 'grant select on table execution_claim to fomo_exec';
          execute 'revoke insert, update, delete, truncate on table execution_claim from fomo_exec';
          execute 'revoke delete, truncate on table risk_reservation from fomo_exec';
          execute 'grant execute on function reservation_expire_unfilled(text) to fomo_exec';
          execute 'grant execute on function settle_simulated_outcome(text) to fomo_exec';
          execute 'grant execute on function apply_simulated_settlement(text, text, double precision, double precision, double precision) to fomo_exec';
          execute 'grant execute on function reserve_exit_leg(text, double precision) to fomo_exec';
          execute 'grant execute on function reserve_exit_leg(text, double precision, text) to fomo_exec';
          execute 'grant execute on function book_simulated_holding(text) to fomo_exec';
          -- Read-only: the exit pass checks that a holding's fill matches a recorded quote.
          execute 'grant select on table simulated_quote to fomo_exec';
          execute 'revoke execute on function record_fill_marker(text, text, double precision, text, text) from fomo_exec';
          -- Quantities, holdings, cash amounts and checkpoint outcomes are not executor-chosen.
          execute 'revoke update on table cash_entry from fomo_exec';
          execute 'revoke insert, update on table owner_position from fomo_exec';
          execute 'grant insert (mint, reserved, observed_at), update (reserved, observed_at) on table owner_position to fomo_exec';
          execute 'revoke insert, update, delete, truncate on table execution_checkpoint from fomo_exec';
          execute 'revoke update (worker_id, recorded_at) on table execution_checkpoint from fomo_exec';
          execute 'revoke update on table risk_reservation from fomo_exec';
          execute 'grant execute on function apply_execution_receipt(text) to fomo_exec';
          execute 'grant execute on function record_partial_marker(text, text) to fomo_exec';
          execute 'grant execute on function record_checkpoint_fee(text, text) to fomo_exec';
          execute 'grant execute on function record_legacy_fee(text) to fomo_exec';
          execute 'grant execute on function mark_exit_leg_signed(text) to fomo_exec';
          execute 'grant select on table qualification to fomo_exec';
          execute 'grant select on table exit_leg to fomo_exec';
        end if;
        if exists (select 1 from pg_roles where rolname = 'fomo_screen') then
          execute 'grant execute on function qualify_run(text, text, text, timestamptz, text, text) to fomo_screen';
          execute 'grant execute on function create_simulated_outcome(text, text, text, double precision, text, text, text, double precision, double precision, timestamptz, timestamptz, text, text, timestamptz) to fomo_screen';
          execute 'grant select on table exit_leg, simulated_outcome, risk_authorization, risk_reservation to fomo_screen';
          execute 'grant select on table cash_entry, execution_checkpoint to fomo_screen';
          execute 'grant select on table qualification to fomo_screen';
          execute 'grant execute on function record_simulated_fill(text, double precision, double precision, double precision, timestamptz, text, text, text, double precision, text, text, text) to fomo_screen';
          if to_regprocedure('record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text)') is not null then
            execute 'grant execute on function record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) to fomo_screen';
          end if;
        end if;
        if exists (select 1 from pg_roles where rolname = 'fomo_export') then
          execute 'grant select on table execution_park to fomo_export';
          execute 'revoke insert, update, delete, truncate on table execution_park from fomo_export';
          execute 'grant select on table frozen_enrollment to fomo_export';
          execute 'revoke insert, update, delete, truncate on table frozen_enrollment from fomo_export';
          execute 'grant select on table execution_claim to fomo_export';
          execute 'revoke insert, update, delete, truncate on table execution_claim from fomo_export';
          execute 'grant select on table exit_leg to fomo_export';
          execute 'grant select on table simulated_outcome to fomo_export';
          execute 'grant select on table simulated_quote to fomo_export';
          execute 'grant select on table qualification to fomo_export';
        end if;
        if exists (select 1 from pg_roles where rolname = 'fomo_auth') then
          execute 'revoke select, insert, update, delete, truncate on table frozen_enrollment from fomo_auth';
          execute 'grant select (id, t0) on table frozen_enrollment to fomo_auth';
          execute 'grant select on table qualification to fomo_auth';
          execute 'grant select on table exit_leg to fomo_auth';
          execute 'grant select on table risk_reservation_audit to fomo_auth';
          execute 'revoke insert, update, delete, truncate on table risk_reservation_audit from fomo_auth';
        end if;
        if exists (select 1 from pg_roles where rolname = 'fomo_report') then
          execute 'grant select on table frozen_enrollment to fomo_report';
        end if;
      end $$
    `);
    await client.query(
      `update ingest_recall_audit a
       set skipped = true,
           error_reason = 'before_coverage'
       from ingest_venue_coverage c
       where a.skipped = false
         and a.window_start_slot < c.coverage_slot
         and (
           (c.venue = 'pump' and a.program_id = any($1::text[]))
           or (c.venue = 'launchlab' and a.program_id = any($2::text[]))
           or (c.venue = 'meteora' and a.program_id = any($3::text[]))
         )`,
      [[...PUMP_PROGRAMS], [...LAUNCHLAB_PROGRAMS], [...METEORA_LAUNCH_PROGRAMS]],
    );
    await client.query(`
      create table if not exists reference_quote (
        id text primary key,
        kind text not null,
        input_mint text not null,
        output_mint text not null,
        in_amount text not null,
        out_amount text not null,
        request_at timestamptz not null,
        response_at timestamptz not null,
        provider text not null,
        provider_id text,
        expires_at timestamptz,
        slippage_bps integer not null,
        persisted_at timestamptz not null default now()
      )
    `);
    await client.query(`
      create table if not exists fee_component (
        id text primary key,
        intent_id text not null,
        profile text not null,
        asset text not null,
        raw_amount numeric not null,
        payer text not null,
        source text not null,
        embedded boolean not null,
        authoritative boolean not null,
        booked boolean not null default false,
        recorded_at timestamptz not null default now()
      )
    `);
    await client.query(`
      create or replace function reference_quote_immutable() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        raise exception 'reference quotes are immutable';
      end $$
    `);
    await client.query("drop trigger if exists reference_quote_no_edit on reference_quote");
    await client.query(`
      create trigger reference_quote_no_edit
      before update or delete on reference_quote
      for each row execute function reference_quote_immutable()
    `);
    await client.query(`
      drop function if exists claim_execution(text);
      create or replace function claim_execution(p_intent text, p_worker text)
      returns table(ok boolean, generation bigint, reason text)
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        w text := execution_worker_id(p_worker);
        rec execution_claim%rowtype;
        next_gen bigint;
      begin
        select * into rec from execution_claim where intent_id = p_intent for update;
        if found and rec.signature is not null and rec.worker_id is distinct from w then
          return query select false, rec.generation, 'reconcile_first'::text;
          return;
        end if;
        if found and rec.leased_until > now() and rec.worker_id is distinct from w
           and rec.signature is null then
          return query select false, rec.generation, 'other_worker'::text;
          return;
        end if;
        if not found then
          insert into execution_claim (intent_id, worker_id, generation, leased_until)
          values (p_intent, w, 1, now() + interval '120 seconds');
          return query select true, 1::bigint, null::text;
          return;
        end if;
        update execution_claim
           set worker_id = w,
               generation = execution_claim.generation + 1,
               leased_until = now() + interval '120 seconds'
         where intent_id = p_intent
         returning execution_claim.generation into next_gen;
        return query select true, next_gen, null::text;
      end $$
    `);
    await client.query(`
      drop function if exists renew_execution(text, bigint);
      create or replace function renew_execution(p_intent text, p_generation bigint, p_worker text)
      returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        w text := execution_worker_id(p_worker);
      begin
        update execution_claim
           set leased_until = now() + interval '120 seconds'
         where intent_id = p_intent
           and worker_id = w
           and generation = p_generation
           and signature is null
           and leased_until > now();
        return found;
      end $$
    `);
    await client.query(`
      drop function if exists release_execution(text, bigint);
      create or replace function release_execution(p_intent text, p_generation bigint, p_worker text)
      returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        w text := execution_worker_id(p_worker);
      begin
        update execution_claim
           set leased_until = now()
         where intent_id = p_intent
           and worker_id = w
           and generation = p_generation
           and signature is null;
        return found;
      end $$
    `);
    await client.query(`
      drop function if exists finalize_execution(text, bigint, text);
      create or replace function finalize_execution(
        p_intent text, p_generation bigint, p_signature text, p_worker text
      ) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        w text := execution_worker_id(p_worker);
      begin
        if p_signature is null or p_signature = '' then
          return false;
        end if;
        update execution_claim
           set signature = p_signature
         where intent_id = p_intent
           and worker_id = w
           and generation = p_generation
           and leased_until > now()
           and (signature is null or signature = p_signature);
        return found;
      end $$
    `);
    await client.query(`
      drop function if exists record_checkpoint(text, bigint, text, text, text);
      create or replace function record_checkpoint(
        p_intent text, p_generation bigint, p_stage text, p_outcome text, p_event text, p_worker text
      ) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        wrote text;
        w text := execution_worker_id(p_worker);
      begin
        if p_stage not in ('reserved', 'authorized', 'signed', 'failed')
           or coalesce(p_outcome, 'none') not in ('none', 'rejected') then
          return false;
        end if;
        if not exists (
          select 1 from execution_claim c
          where c.intent_id = p_intent
            and c.worker_id = w
            and c.generation = p_generation
            and c.leased_until > now()
        ) then
          return false;
        end if;
        if p_stage = 'signed' and is_execution_worker(session_user::text) and not exists (
          select 1 from risk_authorization a
          where a.intent_id = p_intent and a.signature is not null and a.signature = p_event
        ) then
          return false;
        end if;
        insert into execution_checkpoint
          (intent_id, stage, worker_id, chain_event_id, outcome, recorded_at)
        values (p_intent, p_stage, w, p_event, coalesce(p_outcome, 'none'), now())
        on conflict (intent_id, stage) do update
          set worker_id = w,
              recorded_at = now()
        where execution_checkpoint.outcome is not distinct from excluded.outcome
          and (
            execution_checkpoint.worker_id = w
            or exists (
              select 1 from execution_claim c
              where c.intent_id = execution_checkpoint.intent_id
                and c.worker_id = w
                and c.generation = p_generation
                and c.leased_until > now()
                and c.signature is null
            )
          )
        returning intent_id into wrote;
        return wrote is not null;
      end $$
    `);
    await client.query(`
      create or replace function park_blocked(
        p_mint text, p_reason text, p_retry_when text, p_recorded timestamptz, p_retry timestamptz
      ) returns void
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        n integer;
      begin
        update execution_park set resolved_at = p_recorded
         where mint = p_mint and resolved_at is null and reason <> p_reason;
        update execution_park
           set retry_when = p_retry_when, retry_at = p_retry, recorded_at = p_recorded
         where mint = p_mint and resolved_at is null;
        get diagnostics n = row_count;
        if n > 0 then
          return;
        end if;
        insert into execution_park (intent_id, mint, reason, retry_when, retry_at, recorded_at)
        values ('park:' || p_mint || ':' || extract(epoch from p_recorded)::text,
                p_mint, p_reason, p_retry_when, p_retry, p_recorded)
        on conflict (intent_id) do nothing;
      end $$
    `);
    await client.query(`
      create or replace function resolve_park(p_mint text, p_now timestamptz) returns void
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        update execution_park set resolved_at = p_now
         where mint = p_mint and resolved_at is null;
      end $$
    `);
    await client.query(`
      create or replace function resolve_due_parks(p_now timestamptz, p_mode text) returns integer
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        n integer;
      begin
        update execution_park set resolved_at = p_now
         where resolved_at is null
           and retry_at is not null
           and retry_at <= p_now
           and retry_when = 'control_leaves_signing_halt'
           and p_mode <> 'signing_halt';
        get diagnostics n = row_count;
        return n;
      end $$
    `);
    await client.query(`
      create or replace function reserve_entry_fees(
        p_intent text, p_network_lamports numeric, p_higher numeric, p_lowest numeric
      ) returns void
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        insert into fee_component
          (id, intent_id, profile, asset, raw_amount, payer, source, embedded, authoritative, booked)
        values
          ('fee:' || p_intent || ':network', p_intent, 'jupiter_direct', 'SOL', p_network_lamports,
           'signer', 'fee_funding_reserve', false, true, false),
          ('fee:' || p_intent || ':fomo-higher', p_intent, 'fomo_higher', 'USD', p_higher,
           'counterfactual', 'fomo-schedule-2026-12-05.1', false, false, false),
          ('fee:' || p_intent || ':fomo-lowest', p_intent, 'fomo_lowest', 'USD', p_lowest,
           'counterfactual', 'fomo-schedule-2026-12-05.1', false, false, false)
        on conflict (id) do nothing;
      end $$
    `);
    // Entry quotes are evidence. The executor cannot write them: there is no test seeding path,
    // no session switch and no environment-dependent insert. Quotes enter only through
    // record_entry_quotes, which the quote service role executes.
    await client.query("drop function if exists seed_test_order(text, text)");
    await client.query(
      "alter table reference_quote add column if not exists recorded_by text not null default session_user",
    );
    await client.query("alter table reference_quote add column if not exists reference_id text");
    await client.query(`
      create or replace function reference_quote_stamp() returns trigger
      language plpgsql set search_path = pg_catalog, public, pg_temp as $$
      begin
        new.recorded_by := session_user::text;
        new.persisted_at := now();
        return new;
      end $$
    `);
    await client.query("drop trigger if exists reference_quote_stamp on reference_quote");
    await client.query(`
      create trigger reference_quote_stamp
      before insert on reference_quote
      for each row execute function reference_quote_stamp()
    `);
    await client.query(`
      create or replace function entry_lamports_for(p_usdc_atoms numeric) returns numeric
      language sql immutable set search_path = pg_catalog, public, pg_temp as $$
        select case when p_usdc_atoms is null or p_usdc_atoms <= 0 then null
                    else div((20000000 - 20000)::numeric * 1000000000, p_usdc_atoms) end
      $$
    `);
    await client.query(`
      create or replace function record_entry_quotes(
        p_mint text,
        p_ref_out text,
        p_ref_request_at timestamptz,
        p_ref_response_at timestamptz,
        p_ref_expires_at timestamptz,
        p_ref_provider_id text,
        p_order_in text,
        p_order_out text,
        p_order_request_at timestamptz,
        p_order_response_at timestamptz,
        p_order_expires_at timestamptz,
        p_order_provider_id text,
        p_provider text
      ) returns text
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        ref_id text := 'ref:' || gen_random_uuid()::text;
        order_id text := 'order:' || gen_random_uuid()::text;
        sized numeric;
      begin
        if is_execution_worker(session_user::text) then
          raise exception 'the executor does not supply quote evidence' using errcode = '42501';
        end if;
        if p_mint is null or p_mint = ''
           or p_ref_out !~ '^[1-9][0-9]*$' or p_order_in !~ '^[1-9][0-9]*$'
           or p_order_out !~ '^[1-9][0-9]*$' then
          raise exception 'entry quote is not valid' using errcode = '22023';
        end if;
        if p_ref_request_at is null or p_ref_response_at is null or p_order_request_at is null
           or p_order_response_at is null
           or p_ref_response_at < p_ref_request_at or p_order_response_at < p_order_request_at
           or p_ref_request_at < clock_timestamp() - interval '15 seconds'
           or p_order_request_at < clock_timestamp() - interval '15 seconds'
           or p_ref_response_at > clock_timestamp() + interval '5 seconds'
           or p_order_response_at > clock_timestamp() + interval '5 seconds'
           or abs(extract(epoch from (p_order_response_at - p_ref_response_at))) > 5 then
          raise exception 'entry quote is stale or skewed' using errcode = '22023';
        end if;
        sized := entry_lamports_for(p_ref_out::numeric);
        if sized is null or sized <= 0 or p_order_in::numeric <> sized then
          raise exception 'order is not sized from its reference' using errcode = '22023';
        end if;
        insert into reference_quote
          (id, kind, input_mint, output_mint, in_amount, out_amount, request_at, response_at,
           provider, provider_id, expires_at, slippage_bps)
        values
          (ref_id, 'reference', 'So11111111111111111111111111111111111111112',
           'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '1000000000', p_ref_out,
           p_ref_request_at, p_ref_response_at, p_provider, p_ref_provider_id, p_ref_expires_at, 50);
        insert into reference_quote
          (id, kind, input_mint, output_mint, in_amount, out_amount, request_at, response_at,
           provider, provider_id, expires_at, slippage_bps, reference_id)
        values
          (order_id, 'order', 'So11111111111111111111111111111111111111112', p_mint, p_order_in,
           p_order_out, p_order_request_at, p_order_response_at, p_provider, p_order_provider_id,
           p_order_expires_at, 100, ref_id);
        return order_id;
      end $$
    `);
    await client.query(`
      do $$
      begin
        execute 'revoke all on function record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) from public';
        if exists (select 1 from pg_roles where rolname = 'fomo_screen') then
          execute 'grant execute on function record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) to fomo_screen';
        end if;
      end $$
    `);
    await client.query(
      "alter table risk_authorization add column if not exists reference_quote_id text",
    );
    await client.query(
      "alter table risk_authorization add column if not exists order_quote_id text",
    );
    // One order quote backs at most one authorization.
    await client.query(
      `create unique index if not exists risk_authorization_order_quote_idx
       on risk_authorization (order_quote_id) where order_quote_id is not null`,
    );
    // FOMO counterfactual schedules, mirrored from fomoFeeUsd. They are paper rows only.
    await client.query(`
      create or replace function fomo_fee_usd(p_notional numeric, p_schedule text) returns numeric
      language sql immutable set search_path = pg_catalog, public, pg_temp as $$
        select case
          when p_notional is null or p_notional <= 0 then 0
          when p_schedule = 'solana_other' then greatest(0.95, p_notional * 0.005)
          when p_notional < 5 then 0.10
          when p_notional <= 47.5 then p_notional * 0.02
          when p_notional <= 190 then 0.95
          else p_notional * 0.005
        end
      $$
    `);
    // A sale, including a partial one, gets its own counterfactual rows. They never touch cash.
    await client.query(`
      create or replace function record_sale_counterfactual_fees(
        p_leg text, p_outcome text, p_proceeds_usd numeric
      ) returns void
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      begin
        insert into fee_component
          (id, intent_id, profile, asset, raw_amount, payer, source, embedded, authoritative, booked)
        values
          ('fee:' || p_outcome || ':fomo-higher', p_leg, 'fomo_higher', 'USD',
           fomo_fee_usd(p_proceeds_usd, 'solana_other'), 'counterfactual',
           'fomo-schedule-2026-12-05.1', false, false, false),
          ('fee:' || p_outcome || ':fomo-lowest', p_leg, 'fomo_lowest', 'USD',
           fomo_fee_usd(p_proceeds_usd, 'solana_lowest_fee'), 'counterfactual',
           'fomo-schedule-2026-12-05.1', false, false, false)
        on conflict (id) do nothing;
      end $$
    `);
    // The network fee is reserved at authorization and booked once, from a receipt, as its own
    // row. The reservation row is not edited, so reserved and booked amounts stay separate.
    await client.query(`
      create or replace function book_receipt_network_fee(p_event text) returns boolean
      language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
      declare
        rec execution_receipt%rowtype;
      begin
        select * into rec from execution_receipt where chain_event_id = p_event;
        if not found or rec.outcome = 'ambiguous' or rec.fee is null or rec.fee < 0
           or rec.fee <> trunc(rec.fee) then
          return false;
        end if;
        insert into fee_component
          (id, intent_id, profile, asset, raw_amount, payer, source, embedded, authoritative, booked)
        values
          ('fee:' || rec.intent_id || ':network:booked', rec.intent_id, 'jupiter_direct', 'SOL',
           rec.fee::numeric, 'signer', 'execution_receipt:' || rec.chain_event_id, false, true, true)
        on conflict (id) do nothing;
        return true;
      end $$
    `);
    await migrateReceiptFees(client);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["037_receipt_fee_evidence"],
    );
    await migrateQuoteBudget(client);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["038_outcome_quote_budget"],
    );
    await migrateScreenDecisions(client);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["039_screen_decisions"],
    );
    await migrateResearchEnrollment(client);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["040_research_enrollment"],
    );
    await migrateResearchObservations(client);
    await client.query(
      "insert into schema_migrations (id) values ($1) on conflict (id) do nothing",
      ["041_research_observations"],
    );
    // Every function this migration owns resolves names in pg_catalog, then public, and only
    // then pg_temp. Without pg_temp last, a caller's temporary table named like a real one is
    // searched first, and a security-definer or trigger function would read it. Nobody needs
    // temporary tables, so PUBLIC loses TEMPORARY on this database as well.
    await client.query(`
      do $$
      declare
        fn record;
      begin
        for fn in
          select p.oid::regprocedure as sig, p.prosecdef as definer
          from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_language l on l.oid = p.prolang
          where n.nspname = 'public'
            and p.prokind = 'f'
            and l.lanname in ('plpgsql', 'sql')
            and pg_get_userbyid(p.proowner) = current_user
        loop
          if fn.definer then
            execute format('revoke all on function %s from public', fn.sig);
          end if;
          execute format('alter function %s set search_path = pg_catalog, public, pg_temp', fn.sig);
        end loop;
        begin
          execute format('revoke temporary on database %I from public', current_database());
        exception
          when insufficient_privilege then null;
        end;
        begin
          execute 'revoke create on schema public from public';
        exception
          when insufficient_privilege then null;
        end;
        begin
          execute 'revoke create on schema public from fomo_ingest, fomo_screen, fomo_exec, fomo_auth, fomo_report, fomo_export';
        exception
          when insufficient_privilege then null;
          when undefined_object then null;
        end;
      end $$
    `);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export class IngestRepository {
  constructor(private readonly pool: pg.Pool) {}

  async saveOwnerWalletRecords(input: {
    recordedAt: Date;
    measures: readonly {
      wallet: string;
      mint: string;
      kind: string;
      status: string;
      value: number | null;
    }[];
    movements: readonly { instructionName: string; class: string }[];
    evidence: readonly {
      wallet: string;
      sampleSize: number;
      missing: number;
      holdingPeriodMs: number | null;
      downside: number | null;
      concentration: number | null;
    }[];
    funding: readonly { funder: string; wallet: string }[];
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      for (const row of input.measures) {
        await client.query(
          `insert into wallet_measure (wallet, mint, kind, status, value, recorded_at)
           values ($1,$2,$3,$4,$5,$6)
           on conflict (wallet, mint, kind) do update
           set status = excluded.status, value = excluded.value, recorded_at = excluded.recorded_at`,
          [row.wallet, row.mint, row.kind, row.status, row.value, input.recordedAt],
        );
      }
      for (const row of input.movements) {
        await client.query(
          `insert into wallet_movement (instruction_name, class, recorded_at) values ($1,$2,$3)`,
          [row.instructionName, row.class, input.recordedAt],
        );
      }
      for (const row of input.evidence) {
        await client.query(
          `insert into wallet_evidence_report
            (wallet, sample_size, missing, holding_period_ms, downside, concentration, recorded_at)
           values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (wallet) do update set
            sample_size = excluded.sample_size,
            missing = excluded.missing,
            holding_period_ms = excluded.holding_period_ms,
            downside = excluded.downside,
            concentration = excluded.concentration,
            recorded_at = excluded.recorded_at`,
          [
            row.wallet,
            row.sampleSize,
            row.missing,
            row.holdingPeriodMs,
            row.downside,
            row.concentration,
            input.recordedAt,
          ],
        );
      }
      for (const row of input.funding) {
        await client.query(
          `insert into wallet_shared_funding (funder, wallet, common_control)
           values ($1,$2,false)
           on conflict (funder, wallet) do nothing`,
          [row.funder, row.wallet],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async syncMarketMinutes(
    now: Date,
    observation: { tradesSubscribed: boolean },
  ): Promise<{ universe: number; observed: boolean }> {
    const { syncMarketMinutes } = await import("../history/sync.js");
    return syncMarketMinutes(this.pool, now, observation);
  }

  async syncSocialObservations(now: Date): Promise<{ mints: number; chargedReads: number }> {
    const { syncSocialObservations } = await import("../ingest/socialSync.js");
    return syncSocialObservations(this.pool, now);
  }

  async saveCreatorEvents(input: {
    creator: string;
    mint: string;
    detail: string;
    recordedAt: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into creator_event (creator, kind, mint, detail, recorded_at)
       values ($1,'launch',$2,$3,$4)`,
      [input.creator, input.mint, input.detail, input.recordedAt],
    );
  }

  async insertRaw(
    observation: Observation,
    byteLength: number,
    receivedAt: Date,
    source: "stream" | "backfill" | "audit" = "stream",
  ): Promise<boolean> {
    const result = await this.pool.query(
      `insert into raw_events
        (signature, event_index, slot, program_id, event_kind, mint, pool, payload, byte_length, received_at, source)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
       on conflict (signature, event_index) do nothing`,
      [
        observation.signature,
        observation.eventIndex,
        observation.slot,
        observation.programId,
        observation.kind,
        observation.mint,
        observation.pool,
        JSON.stringify(eventPayload(observation)),
        byteLength,
        receivedAt.toISOString(),
        source,
      ],
    );
    return result.rowCount === 1;
  }

  /**
   * One transaction for the raw row, the candidate side effects, and the checkpoint.
   * The checkpoint cannot move ahead of the row. source 'audit' is stored and is not
   * a tradable or alertable launch.
   */
  async persistEvent(input: {
    observation: Observation;
    byteLength: number;
    receivedAt: Date;
    source: "stream" | "backfill" | "audit";
  }): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const inserted = await client.query(
        `insert into raw_events
          (signature, event_index, slot, program_id, event_kind, mint, pool, payload, byte_length, received_at, source)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
         on conflict (signature, event_index) do nothing`,
        [
          input.observation.signature,
          input.observation.eventIndex,
          input.observation.slot,
          input.observation.programId,
          input.observation.kind,
          input.observation.mint,
          input.observation.pool,
          JSON.stringify(eventPayload(input.observation)),
          input.byteLength,
          input.receivedAt.toISOString(),
          input.source,
        ],
      );
      if (inserted.rowCount !== 1) {
        await client.query("commit");
        return false;
      }
      const seenAt = input.observation.blockTimeMs ?? input.receivedAt.getTime();
      let earliest: number | null = null;
      if (input.observation.mint) {
        const prior = await client.query<{ first_seen_at: Date }>(
          `select c.first_seen_at
           from candidates c
           where c.mint = $1
           order by c.first_seen_at asc
           limit 1`,
          [input.observation.mint],
        );
        const value = prior.rows[0]?.first_seen_at;
        earliest = value ? new Date(value).getTime() : null;
      }
      const plan = planCandidateWrites({
        observation: input.observation,
        nowMs: seenAt,
        earliestFirstSeenMs: earliest,
      });
      if (plan.candidate) {
        await client.query(
          `insert into candidates
            (mint, pool, pool_type, creator_wallet, first_seen_slot, first_seen_at, source_signature, source, created_slot)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           on conflict (pool) do nothing`,
          [
            plan.candidate.mint,
            plan.candidate.pool,
            plan.candidate.poolType,
            plan.candidate.creatorWallet,
            plan.candidate.firstSeenSlot,
            new Date(plan.candidate.firstSeenAtMs).toISOString(),
            plan.candidate.sourceSignature,
            input.source,
            plan.candidate.createdSlot ?? null,
          ],
        );
      }
      if (plan.curve) {
        await client.query(
          `update candidates
           set curve_completed_slot = $2, curve_completed_at = $3
           where pool = $1 and curve_completed_slot is null`,
          [plan.curve.pool, plan.curve.slot, new Date(plan.curve.atMs).toISOString()],
        );
      }
      if (plan.graduation) {
        await client.query(
          `update candidates
           set graduated_pool = $2, graduated_at = $3
           where pool = $1 and graduated_pool is null`,
          [
            plan.graduation.virtualPool,
            plan.graduation.graduatedPool,
            new Date(plan.graduation.atMs).toISOString(),
          ],
        );
      }
      await client.query(
        `insert into ingest_checkpoint (program_id, signature, slot, updated_at)
         values ($1,$2,$3,$4)
         on conflict (program_id) do update set
           signature = excluded.signature,
           slot = excluded.slot,
           updated_at = excluded.updated_at
         where excluded.slot >= ingest_checkpoint.slot`,
        [
          input.observation.programId,
          input.observation.signature,
          input.observation.slot,
          input.receivedAt.toISOString(),
        ],
      );
      await client.query("commit");
      return true;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async insertCandidate(candidate: CandidateDraft): Promise<void> {
    await this.pool.query(
      `insert into candidates
        (mint, pool, pool_type, creator_wallet, first_seen_slot, first_seen_at, source_signature, created_slot)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (pool) do nothing`,
      [
        candidate.mint,
        candidate.pool,
        candidate.poolType,
        candidate.creatorWallet,
        candidate.firstSeenSlot,
        new Date(candidate.firstSeenAtMs).toISOString(),
        candidate.sourceSignature,
        candidate.createdSlot ?? null,
      ],
    );
  }

  async markCurve(mark: CurveMark): Promise<void> {
    await this.pool.query(
      `update candidates
       set curve_completed_slot = $2, curve_completed_at = $3
       where pool = $1 and curve_completed_slot is null`,
      [mark.pool, mark.slot, new Date(mark.atMs).toISOString()],
    );
  }

  async markGraduation(mark: GraduationMark): Promise<void> {
    await this.pool.query(
      `update candidates
       set graduated_pool = $2, graduated_at = $3
       where pool = $1 and graduated_pool is null`,
      [mark.virtualPool, mark.graduatedPool, new Date(mark.atMs).toISOString()],
    );
  }

  async earliestFirstSeenMs(mint: string): Promise<number | null> {
    const result = await this.pool.query<{ first_seen_at: Date }>(
      "select first_seen_at from candidates where mint = $1 order by first_seen_at asc limit 1",
      [mint],
    );
    const value = result.rows[0]?.first_seen_at;
    return value ? new Date(value).getTime() : null;
  }

  async addUsage(input: {
    now: Date;
    streamedBytes: bigint;
    messages: number;
    storedEvents: number;
    creditMicros: bigint;
    venue?: string;
  }): Promise<void> {
    const day = input.now.toISOString().slice(0, 10);
    const month = utcMonth(input.now);
    await this.pool.query(
      `insert into ingest_daily (day, streamed_bytes, messages, stored_events, credit_micros)
       values ($1,$2,$3,$4,$5)
       on conflict (day) do update set
         streamed_bytes = ingest_daily.streamed_bytes + excluded.streamed_bytes,
         messages = ingest_daily.messages + excluded.messages,
         stored_events = ingest_daily.stored_events + excluded.stored_events,
         credit_micros = ingest_daily.credit_micros + excluded.credit_micros`,
      [
        day,
        input.streamedBytes.toString(),
        input.messages,
        input.storedEvents,
        input.creditMicros.toString(),
      ],
    );
    await this.pool.query(
      `insert into ingest_month (month, credit_micros)
       values ($1,$2)
       on conflict (month) do update set
         credit_micros = ingest_month.credit_micros + excluded.credit_micros`,
      [month, input.creditMicros.toString()],
    );
    await this.pool.query(
      `insert into ingest_status
        (id, state, ws_method, plan, mode, soak_started_at, credits_since_start, updated_at)
       values (1, 'starting', 'parsed', 'developer', 'dry-run', $2, $1, $2)
       on conflict (id) do update set
         credits_since_start = ingest_status.credits_since_start + excluded.credits_since_start,
         soak_started_at = coalesce(ingest_status.soak_started_at, excluded.soak_started_at)`,
      [input.creditMicros.toString(), input.now.toISOString()],
    );
    if (input.venue && input.creditMicros !== 0n) {
      await this.addVenueCredits(input.now, input.venue, input.creditMicros, input.storedEvents);
    }
  }

  private async addVenueCredits(
    now: Date,
    venue: string,
    creditMicros: bigint,
    storedEvents: number,
  ): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    await this.pool.query(
      `insert into ingest_venue_daily (venue, day, credit_micros, stored_events)
       values ($1,$2,$3,$4)
       on conflict (venue, day) do update set
         credit_micros = ingest_venue_daily.credit_micros + excluded.credit_micros,
         stored_events = ingest_venue_daily.stored_events + excluded.stored_events`,
      [venue, day, creditMicros.toString(), storedEvents],
    );
  }

  async flushAccounting(input: {
    now: Date;
    streamedBytes: bigint;
    messages: number;
    storedEvents: number;
    creditMicros: bigint;
    frames: readonly FrameHourRow[];
    venueCredits?: Readonly<Record<string, bigint>>;
    venueStored?: Readonly<Record<string, number>>;
    featureCredits?: Readonly<Record<string, bigint>>;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const day = input.now.toISOString().slice(0, 10);
      const month = utcMonth(input.now);
      if (
        input.streamedBytes !== 0n ||
        input.messages !== 0 ||
        input.storedEvents !== 0 ||
        input.creditMicros !== 0n
      ) {
        await client.query(
          `insert into ingest_daily (day, streamed_bytes, messages, stored_events, credit_micros)
           values ($1,$2,$3,$4,$5)
           on conflict (day) do update set
             streamed_bytes = ingest_daily.streamed_bytes + excluded.streamed_bytes,
             messages = ingest_daily.messages + excluded.messages,
             stored_events = ingest_daily.stored_events + excluded.stored_events,
             credit_micros = ingest_daily.credit_micros + excluded.credit_micros`,
          [
            day,
            input.streamedBytes.toString(),
            input.messages,
            input.storedEvents,
            input.creditMicros.toString(),
          ],
        );
        await client.query(
          `insert into ingest_month (month, credit_micros)
           values ($1,$2)
           on conflict (month) do update set
             credit_micros = ingest_month.credit_micros + excluded.credit_micros`,
          [month, input.creditMicros.toString()],
        );
        await client.query(
          `insert into ingest_status
            (id, state, ws_method, plan, mode, soak_started_at, credits_since_start, updated_at)
           values (1, 'starting', 'parsed', 'developer', 'dry-run', $2, $1, $2)
           on conflict (id) do update set
             credits_since_start = ingest_status.credits_since_start + excluded.credits_since_start,
             soak_started_at = coalesce(ingest_status.soak_started_at, excluded.soak_started_at)`,
          [input.creditMicros.toString(), input.now.toISOString()],
        );
      }
      const venueNames = new Set([
        ...Object.keys(input.venueCredits ?? {}),
        ...Object.keys(input.venueStored ?? {}),
      ]);
      for (const venue of venueNames) {
        const micros = input.venueCredits?.[venue] ?? 0n;
        const storedEvents = input.venueStored?.[venue] ?? 0;
        if (micros === 0n && storedEvents === 0) continue;
        const day = input.now.toISOString().slice(0, 10);
        await client.query(
          `insert into ingest_venue_daily (venue, day, credit_micros, stored_events)
           values ($1,$2,$3,$4)
           on conflict (venue, day) do update set
             credit_micros = ingest_venue_daily.credit_micros + excluded.credit_micros,
             stored_events = ingest_venue_daily.stored_events + excluded.stored_events`,
          [venue, day, micros.toString(), storedEvents],
        );
      }
      for (const [feature, micros] of Object.entries(input.featureCredits ?? {})) {
        if (micros === 0n) continue;
        const day = input.now.toISOString().slice(0, 10);
        await client.query(
          `insert into ingest_feature_daily (feature, day, credit_micros, stored_events)
           values ($1,$2,$3,0)
           on conflict (feature, day) do update set
             credit_micros = ingest_feature_daily.credit_micros + excluded.credit_micros`,
          [feature, day, micros.toString()],
        );
      }
      for (const row of input.frames) {
        await client.query(
          `insert into ingest_frame_hourly
            (hour, kind, drop_reason, received, queued, dropped, shadow_dropped, bytes,
             max_queue_depth, max_handle_ms, p99_handle_ms, slots_seen, slot_gaps)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           on conflict (hour, kind, drop_reason) do update set
             received = ingest_frame_hourly.received + excluded.received,
             queued = ingest_frame_hourly.queued + excluded.queued,
             dropped = ingest_frame_hourly.dropped + excluded.dropped,
             shadow_dropped = ingest_frame_hourly.shadow_dropped + excluded.shadow_dropped,
             bytes = ingest_frame_hourly.bytes + excluded.bytes,
             max_queue_depth = greatest(ingest_frame_hourly.max_queue_depth, excluded.max_queue_depth),
             max_handle_ms = greatest(ingest_frame_hourly.max_handle_ms, excluded.max_handle_ms),
             p99_handle_ms = greatest(ingest_frame_hourly.p99_handle_ms, excluded.p99_handle_ms),
             slots_seen = ingest_frame_hourly.slots_seen + excluded.slots_seen,
             slot_gaps = ingest_frame_hourly.slot_gaps + excluded.slot_gaps`,
          [
            row.hour,
            row.kind,
            row.dropReason,
            row.received,
            row.queued,
            row.dropped,
            row.shadowDropped,
            row.bytes.toString(),
            row.maxQueueDepth,
            row.maxHandleMs,
            row.p99HandleMs,
            row.slotsSeen,
            row.slotGaps,
          ],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async monthUsage(now: Date): Promise<{
    creditMicros: bigint;
    alerted60: boolean;
    alerted80: boolean;
    paused: boolean;
  }> {
    const result = await this.pool.query<{
      credit_micros: string;
      alerted_60: boolean;
      alerted_80: boolean;
      paused: boolean;
    }>("select credit_micros, alerted_60, alerted_80, paused from ingest_month where month = $1", [
      utcMonth(now),
    ]);
    const row = result.rows[0];
    if (!row) {
      return { creditMicros: 0n, alerted60: false, alerted80: false, paused: false };
    }
    return {
      creditMicros: BigInt(row.credit_micros),
      alerted60: row.alerted_60,
      alerted80: row.alerted_80,
      paused: row.paused,
    };
  }

  async markBudgetAlert(now: Date, level: "warn60" | "warn80" | "pause"): Promise<void> {
    const column = level === "warn60" ? "alerted_60" : level === "warn80" ? "alerted_80" : "paused";
    await this.pool.query(
      `insert into ingest_month (month, ${column}) values ($1, true)
       on conflict (month) do update set ${column} = true`,
      [utcMonth(now)],
    );
  }

  async clearPause(now: Date): Promise<void> {
    await this.pool.query("update ingest_month set paused = false where month = $1", [
      utcMonth(now),
    ]);
  }

  async writeStatus(input: {
    state: string;
    wsMethod: string;
    plan: string;
    mode: string;
    paused: boolean;
    lastSlot: number | null;
    lastError: string | null;
    now: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_status
        (id, state, ws_method, plan, mode, paused_nonessential, last_slot, last_error, updated_at)
       values (1,$1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set
         state = excluded.state,
         ws_method = excluded.ws_method,
         plan = excluded.plan,
         mode = excluded.mode,
         paused_nonessential = excluded.paused_nonessential,
         last_slot = coalesce(excluded.last_slot, ingest_status.last_slot),
         last_error = excluded.last_error,
         updated_at = excluded.updated_at,
         soak_started_at = coalesce(ingest_status.soak_started_at, excluded.updated_at)`,
      [
        input.state,
        input.wsMethod,
        input.plan,
        input.mode,
        input.paused,
        input.lastSlot,
        input.lastError,
        input.now.toISOString(),
      ],
    );
  }

  async insertDecodeFailure(failure: DecodeFailure, observedAt: Date): Promise<void> {
    const error = failure.error.slice(0, 500);
    const instructionName = (failure.instructionName ?? "").slice(0, 200);
    await this.pool.query(
      `insert into decode_failure
        (signature, slot, program_id, instruction_name, error, observed_at)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (signature, slot, program_id, instruction_name, error) do nothing`,
      [
        failure.signature,
        failure.slot,
        failure.programId,
        instructionName,
        error,
        observedAt.toISOString(),
      ],
    );
  }

  async insertBackfill(input: {
    observedAt: Date;
    programId: string;
    gapSeconds: number | null;
    gapSlots: number | null;
    eventsRecovered: number;
    pagesFetched: number;
    signaturesSeen: number;
    transactionsFetched: number;
    reachedCheckpoint: boolean;
    creditCapHit: boolean;
    unrecovered: boolean;
    gapFromSlot: number | null;
    gapToSlot: number | null;
    reason: string | null;
    recoveryCompletedAt?: Date | null;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_backfill
        (observed_at, program_id, gap_seconds, gap_slots, events_recovered, pages_fetched,
         signatures_seen, transactions_fetched, reached_checkpoint, credit_cap_hit,
         unrecovered, gap_from_slot, gap_to_slot, reason, recovery_completed_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        input.observedAt.toISOString(),
        input.programId,
        input.gapSeconds,
        input.gapSlots,
        input.eventsRecovered,
        input.pagesFetched,
        input.signaturesSeen,
        input.transactionsFetched,
        input.reachedCheckpoint,
        input.creditCapHit,
        input.unrecovered,
        input.gapFromSlot,
        input.gapToSlot,
        input.reason,
        input.recoveryCompletedAt?.toISOString() ?? null,
      ],
    );
  }

  async insertRecoveryCheckpoint(input: {
    programId: string;
    fromSlot: number;
    toSlot: number;
    pageBefore: string | null;
    signaturesSeen: number;
    finished: boolean;
    recoveryCompletedAt: Date | null;
    recordedAt: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_recovery_checkpoint
        (program_id, from_slot, to_slot, page_before, signatures_seen, finished,
         recovery_completed_at, recorded_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        input.programId,
        input.fromSlot,
        input.toSlot,
        input.pageBefore,
        input.signaturesSeen,
        input.finished,
        input.recoveryCompletedAt?.toISOString() ?? null,
        input.recordedAt.toISOString(),
      ],
    );
  }

  async clearCheckpoint(programId: string): Promise<void> {
    await this.pool.query("delete from ingest_checkpoint where program_id = $1", [programId]);
  }

  async lastLiveSlot(): Promise<number | null> {
    return (await this.ingestCursor()).slot;
  }

  async ingestCursor(): Promise<{
    slot: number | null;
    venue: string | null;
    coverageSlot: number | null;
  }> {
    const result = await this.pool.query<{
      last_slot: string | null;
      venue: string | null;
      coverage_slot: string | null;
    }>("select last_slot, venue, coverage_slot from ingest_status where id = 1");
    const row = result.rows[0];
    const slot = row?.last_slot == null ? null : Number(row.last_slot);
    const coverage = row?.coverage_slot == null ? null : Number(row.coverage_slot);
    return {
      slot: slot !== null && Number.isFinite(slot) ? slot : null,
      venue: row?.venue ?? null,
      coverageSlot: coverage !== null && Number.isFinite(coverage) ? coverage : null,
    };
  }

  async recordVenueCoverage(input: {
    venue: string;
    coverageSlot: number;
    now: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_venue_coverage (venue, coverage_slot, updated_at)
       values ($1, $2, $3)
       on conflict (venue) do update set
         coverage_slot = excluded.coverage_slot,
         updated_at = excluded.updated_at`,
      [input.venue, input.coverageSlot, input.now.toISOString()],
    );
  }

  async venueCoverages(): Promise<Map<string, number>> {
    const result = await this.pool.query<{ venue: string; coverage_slot: string }>(
      "select venue, coverage_slot from ingest_venue_coverage",
    );
    const out = new Map<string, number>();
    for (const row of result.rows) {
      const slot = Number(row.coverage_slot);
      if (Number.isFinite(slot)) out.set(row.venue, slot);
    }
    return out;
  }

  async rememberCoin(input: {
    mint: string;
    venue: string;
    launchpad: string;
    platformConfig: string | null;
    quoteMint: string | null;
    transferFeeBps: number | null;
    pool: string | null;
    creator: string | null;
    createdSlot: number;
    createdAt: Date;
    signature: string;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_coin
        (mint, venue, launchpad, platform_config, quote_mint, transfer_fee_bps, pool, creator,
         created_slot, created_at, signature)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (mint) do update set
         venue = excluded.venue,
         launchpad = case
           when ingest_coin.launchpad in ('unknown', '') then excluded.launchpad
           else ingest_coin.launchpad
         end,
         platform_config = coalesce(ingest_coin.platform_config, excluded.platform_config),
         quote_mint = coalesce(ingest_coin.quote_mint, excluded.quote_mint),
         transfer_fee_bps = coalesce(ingest_coin.transfer_fee_bps, excluded.transfer_fee_bps),
         pool = excluded.pool,
         creator = coalesce(ingest_coin.creator, excluded.creator),
         created_slot = excluded.created_slot,
         created_at = excluded.created_at,
         signature = excluded.signature
       where excluded.created_slot < ingest_coin.created_slot`,
      [
        input.mint,
        input.venue,
        input.launchpad,
        input.platformConfig,
        input.quoteMint,
        input.transferFeeBps,
        input.pool,
        input.creator,
        input.createdSlot,
        input.createdAt.toISOString(),
        input.signature,
      ],
    );
  }

  async insertHeapSample(input: {
    sampledAt: Date;
    uptimeSec: number;
    rssBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_heap_sample
        (sampled_at, uptime_sec, rss_bytes, heap_total_bytes, heap_used_bytes, external_bytes, array_buffers_bytes)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        input.sampledAt.toISOString(),
        input.uptimeSec,
        input.rssBytes,
        input.heapTotalBytes,
        input.heapUsedBytes,
        input.externalBytes,
        input.arrayBuffersBytes,
      ],
    );
  }

  async knownSignatures(signatures: readonly string[]): Promise<Set<string>> {
    if (signatures.length === 0) return new Set();
    const result = await this.pool.query<{ signature: string }>(
      "select signature from raw_events where signature = any($1::text[])",
      [signatures],
    );
    return new Set(result.rows.map((row) => row.signature));
  }

  async checkpoint(programId: string): Promise<{ signature: string; slot: number } | null> {
    const result = await this.pool.query<{ signature: string; slot: string }>(
      "select signature, slot from ingest_checkpoint where program_id = $1",
      [programId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { signature: row.signature, slot: Number(row.slot) };
  }

  async saveCheckpoint(
    programId: string,
    signature: string,
    slot: number,
    now: Date,
  ): Promise<void> {
    await this.pool.query(
      `insert into ingest_checkpoint (program_id, signature, slot, updated_at)
       values ($1,$2,$3,$4)
       on conflict (program_id) do update set
         signature = excluded.signature,
         slot = excluded.slot,
         updated_at = excluded.updated_at
       where excluded.slot >= ingest_checkpoint.slot`,
      [programId, signature, slot, now.toISOString()],
    );
  }

  async recentEvents(limit: number): Promise<SpotCheckRow[]> {
    const result = await this.pool.query<{
      signature: string;
      slot: string;
      event_kind: string;
      mint: string | null;
      pool: string | null;
    }>(
      `select signature, slot, event_kind, mint, pool
       from raw_events
       order by received_at desc, id desc
       limit $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      signature: row.signature,
      slot: row.slot,
      kind: row.event_kind,
      mint: row.mint,
      pool: row.pool,
    }));
  }

  private async statusBody(input: {
    plan: HeliusPlan;
    allowanceOverride: number | undefined;
    now: Date;
  }): Promise<string> {
    const status = await this.pool.query<{
      state: string;
      ws_method: string;
      plan: string;
      mode: string;
      paused_nonessential: boolean;
      last_slot: string | null;
      updated_at: Date;
      soak_started_at: Date | null;
      credits_since_start: string | null;
    }>(
      `select state, ws_method, plan, mode, paused_nonessential, last_slot, updated_at,
              soak_started_at, credits_since_start
       from ingest_status where id = 1`,
    );
    const row = status.rows[0];
    const day = input.now.toISOString().slice(0, 10);
    const daily = await this.pool.query<{
      streamed_bytes: string;
      stored_events: number;
      credit_micros: string;
    }>("select streamed_bytes, stored_events, credit_micros from ingest_daily where day = $1", [
      day,
    ]);
    const month = await this.monthUsage(input.now);
    const allowance = intakeAllowanceCredits(input.allowanceOverride);
    const dailyRow = daily.rows[0];
    const soakStarted = row?.soak_started_at ? new Date(row.soak_started_at) : null;
    const elapsed = soakStarted ? input.now.getTime() - soakStarted.getTime() : 0;
    const creditsToday = BigInt(row?.credits_since_start ?? dailyRow?.credit_micros ?? "0");
    const updatedAt = row ? new Date(row.updated_at) : null;
    return formatIngestStatus({
      state: row?.state ?? "down",
      wsMethod: row?.ws_method ?? "none",
      plan: row?.plan ?? input.plan,
      mode: row?.mode ?? "dry-run",
      pausedNonEssential: month.paused,
      lastSlot: row?.last_slot ?? null,
      updatedAt: updatedAt?.toISOString() ?? null,
      eventsToday: dailyRow?.stored_events ?? 0,
      bytesToday: dailyRow?.streamed_bytes ?? "0",
      creditsToday: formatCredits(creditsToday),
      projected30d: projectMonthlyCredits({ creditsTodayMicros: creditsToday, elapsedMs: elapsed }),
      allowance: allowance.toString(),
      monthUsedPct: monthUsedPercent(month.creditMicros, allowance),
      stale: updatedAt === null || input.now.getTime() - updatedAt.getTime() > 90_000,
    });
  }

  async statusReport(input: {
    plan: HeliusPlan;
    allowanceOverride: number | undefined;
    now: Date;
  }): Promise<string> {
    const base = await this.statusBody(input);
    const since = new Date(input.now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const cursor = await this.ingestCursor();
    const coverages = await this.venueCoverages();
    const venues: IngestVenue[] =
      coverages.size > 0
        ? [...coverages.keys()].filter(
            (venue): venue is IngestVenue =>
              venue === "pump" || venue === "launchlab" || venue === "meteora",
          )
        : [cursor.venue === "meteora" ? "meteora" : "pump"];
    const lines = [base];
    for (const venue of venues) {
      const coverageSlot = coverages.get(venue) ?? cursor.coverageSlot;
      const week = await this.recallTotals(since, {
        programIds: programsForVenue(venue),
        coverageSlot,
      });
      const unseen = await this.creationUnseen(venue, coverageSlot);
      const loss =
        week.expected === 0 ? "n/a" : `${((week.missed / week.expected) * 100).toFixed(2)}%`;
      lines.push(
        `${venue} recall loss 7d: ${loss} (${week.missed.toString()}/${week.expected.toString()})`,
        `${venue} creation unseen: ${unseen.toString()}`,
      );
    }
    const bsc = await this.chainCheckpoint("bsc");
    if (bsc) lines.push(`bsc reconnects: ${bsc.reconnects.toString()}`);
    const bscAudit = await this.latestChainAudit("bsc");
    if (bscAudit) {
      lines.push(
        `bsc recall: ${bscAudit.missed.toString()}/${bscAudit.expected.toString()} missed (${bscAudit.matched.toString()} matched)`,
      );
    }
    const configured = allowanceCredits(input.plan, input.allowanceOverride);
    const walletCap = walletCreditCapMicros(configured * MICROS_PER_CREDIT, 25);
    const walletSpent = await this.featureMonthMicros("wallet_subscribe", utcMonth(input.now));
    lines.push(
      `wallet_subscribe: ${formatCredits(walletSpent)} / ${formatCredits(walletCap)} ${walletSpent >= walletCap ? "stopped" : "open"}`,
    );
    return lines.join("\n");
  }

  async earlyBuys(): Promise<
    Array<{
      wallet: string;
      mint: string;
      side: "buy" | "sell";
      graduated: boolean;
      slot: number | null;
      createdSlot: number | null;
      createdAt: Date | null;
      venue: string | null;
      solAmount: number | null;
      tokenAmount: number | null;
      blockTimeSec: number | null;
      funder: string | null;
      delayedMarkUsd: number | null;
      delayedMarkSource: "jupiter" | "curve_modeled" | "history_swap" | null;
      exitMarkUsd: number | null;
      signature: string | null;
    }>
  > {
    const result = await this.pool.query<{
      wallet: string;
      mint: string;
      side: string;
      graduated: boolean;
      slot: string | null;
      created_slot: string | null;
      created_at: Date | null;
      venue: string | null;
      sol_amount: number | null;
      token_amount: number | null;
      block_time: string | null;
      funder: string | null;
      delayed_mark_usd: number | null;
      delayed_mark_source: string | null;
      exit_mark_usd: number | null;
      signature: string | null;
    }>(
      `select t.wallet, t.mint, t.side, t.slot, c.created_slot, c.created_at, c.venue,
              t.sol_amount, t.token_amount, t.block_time, t.funder,
              t.delayed_mark_usd, t.delayed_mark_source, t.exit_mark_usd, t.signature,
              exists (
                select 1 from raw_events g
                where g.mint = t.mint
                  and g.event_kind in ('pump_migrate', 'launchlab_migrate', 'dbc_migration_damm_v2')
              ) as graduated
       from (
         select trader as wallet, mint, side, slot,
                null::double precision as sol_amount, null::double precision as token_amount,
                null::bigint as block_time, null::text as funder,
                null::double precision as delayed_mark_usd, null::text as delayed_mark_source,
                null::double precision as exit_mark_usd, signature
         from pump_trade
         where trader is not null and is_creator = false and side in ('buy', 'sell')
         union all
         select wallet, mint, side, slot, sol_amount, token_amount, block_time, funder,
                delayed_mark_usd, delayed_mark_source, exit_mark_usd, signature
         from wallet_early_buy
         where is_creator = false and side in ('buy', 'sell')
       ) t
       left join ingest_coin c on c.mint = t.mint`,
    );
    return result.rows.map((row) => ({
      wallet: row.wallet,
      mint: row.mint,
      side: row.side === "sell" ? "sell" : "buy",
      graduated: row.graduated,
      slot: row.slot === null ? null : Number(row.slot),
      createdSlot: row.created_slot === null ? null : Number(row.created_slot),
      createdAt: row.created_at,
      venue: row.venue,
      solAmount: row.sol_amount === null ? null : Number(row.sol_amount),
      tokenAmount: row.token_amount === null ? null : Number(row.token_amount),
      blockTimeSec: row.block_time === null ? null : Number(row.block_time),
      funder: row.funder,
      delayedMarkUsd: row.delayed_mark_usd === null ? null : Number(row.delayed_mark_usd),
      delayedMarkSource: ((): "jupiter" | "curve_modeled" | "history_swap" | null => {
        const source = row.delayed_mark_source;
        if (source === "history_swap" || source === "jupiter" || source === "curve_modeled") {
          return source;
        }
        return null;
      })(),
      exitMarkUsd: row.exit_mark_usd === null ? null : Number(row.exit_mark_usd),
      signature: row.signature,
      boughtAt: row.block_time === null ? null : new Date(Number(row.block_time) * 1000),
    }));
  }

  async requeueMarkBackfillOnce(): Promise<number> {
    const result = await this.pool.query(
      `update wallet_backfill_mint
       set status = 'open', pagination_token = null, mark_reread = true, updated_at = now()
       where status in ('done', 'skipped') and mark_reread = false`,
    );
    return result.rowCount ?? 0;
  }

  async saveHistoryMarks(
    rows: ReadonlyArray<{
      signature: string;
      wallet: string;
      mint: string;
      delayedMarkUsd: number;
      delayedMarkAt: Date;
      exitMarkUsd: number;
      boughtAt: Date;
    }>,
  ): Promise<void> {
    for (const row of rows) {
      await this.pool.query(
        `update wallet_early_buy
         set delayed_mark_usd = $4, delayed_mark_at = $5, delayed_mark_source = 'history_swap',
             exit_mark_usd = $6, exit_mark_at = $5, bought_at = $7
         where signature = $1 and wallet = $2 and mint = $3 and delayed_mark_usd is null`,
        [
          row.signature,
          row.wallet,
          row.mint,
          row.delayedMarkUsd,
          row.delayedMarkAt.toISOString(),
          row.exitMarkUsd,
          row.boughtAt.toISOString(),
        ],
      );
    }
  }

  async saveScoreShadow(input: {
    rankedCount: number;
    lookbackStart: string | null;
    lookbackEnd: string | null;
    cutoff: string | null;
    entryCount: number;
    scoringVersion: number;
  }): Promise<void> {
    await this.pool.query(
      `insert into phasec_score_shadow
        (id, ranked_count, lookback_start, lookback_end, cutoff, entry_count, scoring_version, updated_at)
       values (1, $1, $2, $3, $4, $5, $6, now())
       on conflict (id) do update set
         ranked_count = excluded.ranked_count,
         lookback_start = excluded.lookback_start,
         lookback_end = excluded.lookback_end,
         cutoff = excluded.cutoff,
         entry_count = excluded.entry_count,
         scoring_version = excluded.scoring_version,
         updated_at = now()`,
      [
        input.rankedCount,
        input.lookbackStart,
        input.lookbackEnd,
        input.cutoff,
        input.entryCount,
        input.scoringVersion,
      ],
    );
  }

  async paperTestClosed(): Promise<boolean> {
    const result = await this.pool.query<{ test_closed: boolean }>(
      "select test_closed from phasec_score_shadow where id = 1",
    );
    return result.rows[0]?.test_closed === true;
  }

  async activeScoringVersion(): Promise<number | null> {
    const result = await this.pool.query<{ version: string | number | null }>(
      "select min(scoring_version) as version from tracked_wallet where active = true",
    );
    const version = result.rows[0]?.version;
    if (version === null || version === undefined) return null;
    const parsed = Number(version);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async paperTestOpen(): Promise<boolean> {
    const result = await this.pool.query("select 1 from phasec_protocol where id = 1");
    return (result.rowCount ?? 0) > 0;
  }

  async activeTrackedWallets(): Promise<string[]> {
    const result = await this.pool.query<{ address: string }>(
      "select address from tracked_wallet where active = true order by hit_rate desc, early_wins desc, address",
    );
    return result.rows.map((row) => row.address);
  }

  async saveTrackedWallets(
    rows: Array<{
      address: string;
      hitRate: number;
      earlyEntries: number;
      earlyWins: number;
      derivation: string;
    }>,
    now: Date,
  ): Promise<void> {
    for (const row of rows) {
      await this.pool.query(
        `insert into tracked_wallet
          (address, hit_rate, early_entries, early_wins, derivation, active, selected_at, scoring_version)
         values ($1,$2,$3,$4,$5,true,$6,$7)
         on conflict (address) do update set
           hit_rate = excluded.hit_rate,
           early_entries = excluded.early_entries,
           early_wins = excluded.early_wins,
           derivation = excluded.derivation,
           active = true,
           selected_at = excluded.selected_at,
           scoring_version = excluded.scoring_version`,
        [
          row.address,
          row.hitRate,
          row.earlyEntries,
          row.earlyWins,
          row.derivation,
          now.toISOString(),
          SCORING_VERSION,
        ],
      );
    }
  }

  async insertWalletFill(input: {
    signature: string;
    eventIndex: number;
    slot: number;
    mint: string;
    wallet: string;
    side: "buy" | "sell" | "swap";
    venue: string;
    solAmount?: number | null;
    tokenAmount?: number | null;
  }): Promise<void> {
    const inserted = await this.pool.query(
      `insert into wallet_fill
        (signature, event_index, slot, mint, wallet, side, venue, sol_amount, token_amount)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (signature, event_index, wallet) do update set
         sol_amount = coalesce(wallet_fill.sol_amount, excluded.sol_amount),
         token_amount = coalesce(wallet_fill.token_amount, excluded.token_amount)
       returning (xmax = 0) as inserted`,
      [
        input.signature,
        input.eventIndex,
        input.slot,
        input.mint,
        input.wallet,
        input.side,
        input.venue,
        input.solAmount ?? null,
        input.tokenAmount ?? null,
      ],
    );
    if (inserted.rows[0]?.inserted !== true) return;
    await this.pool.query(
      `insert into coin_wallet_signal
        (mint, tracked_buyers, tracked_buys, tracked_sells, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (mint) do update set
         tracked_buys = coin_wallet_signal.tracked_buys + excluded.tracked_buys,
         tracked_sells = coin_wallet_signal.tracked_sells + excluded.tracked_sells,
         tracked_buyers = (
           select count(distinct wallet) from wallet_fill
           where mint = excluded.mint and side in ('buy', 'swap')
         ),
         updated_at = now()`,
      [
        input.mint,
        input.side === "sell" ? 0 : 1,
        input.side === "buy" ? 1 : 0,
        input.side === "sell" ? 1 : 0,
      ],
    );
  }

  async insertXMentions(
    rows: Array<{
      mint: string | null;
      ticker: string | null;
      handle: string;
      postUrl: string;
      mentionedAt: Date;
      source: string;
    }>,
  ): Promise<number> {
    let stored = 0;
    for (const row of rows) {
      const result = await this.pool.query(
        `insert into coin_x_mention (post_url, mint, ticker, handle, mentioned_at, source)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (post_url) do nothing`,
        [row.postUrl, row.mint, row.ticker, row.handle, row.mentionedAt.toISOString(), row.source],
      );
      stored += result.rowCount ?? 0;
    }
    return stored;
  }

  async featureMonthMicros(feature: string, month: string): Promise<bigint> {
    const result = await this.pool.query<{ micros: string }>(
      `select coalesce(sum(credit_micros), 0)::text as micros
       from ingest_feature_daily
       where feature = $1 and to_char(day, 'YYYY-MM') = $2`,
      [feature, month],
    );
    return BigInt(result.rows[0]?.micros ?? "0");
  }

  async recordFeatureSpend(input: {
    feature: string;
    creditMicros: bigint;
    storedEvents: number;
    now: Date;
  }): Promise<void> {
    if (input.creditMicros <= 0n && input.storedEvents <= 0) return;
    const day = input.now.toISOString().slice(0, 10);
    const month = utcMonth(input.now);
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      if (input.creditMicros > 0n) {
        await client.query(
          `insert into ingest_daily (day, streamed_bytes, messages, stored_events, credit_micros)
           values ($1, 0, 0, $2, $3)
           on conflict (day) do update set
             stored_events = ingest_daily.stored_events + excluded.stored_events,
             credit_micros = ingest_daily.credit_micros + excluded.credit_micros`,
          [day, input.storedEvents, input.creditMicros.toString()],
        );
        await client.query(
          `insert into ingest_month (month, credit_micros)
           values ($1, $2)
           on conflict (month) do update set
             credit_micros = ingest_month.credit_micros + excluded.credit_micros`,
          [month, input.creditMicros.toString()],
        );
      }
      await client.query(
        `insert into ingest_feature_daily (feature, day, credit_micros, stored_events)
         values ($1, $2, $3, $4)
         on conflict (feature, day) do update set
           credit_micros = ingest_feature_daily.credit_micros + excluded.credit_micros,
           stored_events = ingest_feature_daily.stored_events + excluded.stored_events`,
        [input.feature, day, input.creditMicros.toString(), input.storedEvents],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async nextBackfillMints(limit: number): Promise<
    Array<{
      mint: string;
      venue: string;
      account: string;
      creator: string | null;
      graduated: boolean;
      paginationToken: string | null;
      buysKept: number;
      pages: number;
      failures: number;
    }>
  > {
    const half = Math.max(1, Math.floor(limit / 2));
    const result = await this.pool.query<{
      mint: string;
      venue: string;
      account: string;
      creator: string | null;
      graduated: boolean;
      pagination_token: string | null;
      buys_kept: number;
      pages: number;
      failures: number;
      stage: string;
    }>(
      `with coins as (
         select c.mint,
                c.venue,
                coalesce(p.bonding_curve, c.pool) as account,
                coalesce(p.creator, c.creator) as creator,
                exists (
                  select 1 from raw_events g
                  where g.mint = c.mint
                    and g.event_kind in ('pump_migrate', 'launchlab_migrate', 'dbc_migration_damm_v2')
                ) as graduated
         from ingest_coin c
         left join pump_coin p on p.mint = c.mint
         where coalesce(p.bonding_curve, c.pool) is not null
       ),
       open_rows as (
         select c.mint, c.venue, c.account, c.creator, c.graduated,
                b.pagination_token, b.buys_kept, b.pages, b.failures, 'open' as stage
         from coins c
         join wallet_backfill_mint b on b.mint = c.mint
         where b.status = 'open'
         limit $1
       ),
       fresh_winners as (
         select c.mint, c.venue, c.account, c.creator, c.graduated,
                null::text as pagination_token, 0 as buys_kept, 0 as pages, 0 as failures,
                'fresh' as stage
         from coins c
         where c.graduated
           and not exists (select 1 from wallet_backfill_mint b where b.mint = c.mint)
         order by c.mint
         limit $2
       ),
       fresh_losses as (
         select c.mint, c.venue, c.account, c.creator, c.graduated,
                null::text as pagination_token, 0 as buys_kept, 0 as pages, 0 as failures,
                'fresh' as stage
         from coins c
         where not c.graduated
           and not exists (select 1 from wallet_backfill_mint b where b.mint = c.mint)
         order by c.mint
         limit $2
       )
       select * from open_rows
       union all
       select * from fresh_winners
       union all
       select * from fresh_losses`,
      [limit, half],
    );
    const mapped = result.rows.map((row) => ({
      mint: row.mint,
      venue: row.venue,
      account: row.account,
      creator: row.creator,
      graduated: row.graduated,
      paginationToken: row.pagination_token,
      buysKept: row.buys_kept,
      pages: row.pages,
      failures: row.failures,
      stage: row.stage,
    }));
    return stratifyBackfillMints(
      mapped.filter((row) => row.stage === "open"),
      mapped.filter((row) => row.stage === "fresh"),
      limit,
    );
  }

  async saveEarlyBuyers(
    rows: ReadonlyArray<{
      signature: string;
      eventIndex: number;
      slot: number;
      mint: string;
      wallet: string;
      side: string;
      venue: string;
      isCreator: boolean;
      solAmount?: number | null;
      tokenAmount?: number | null;
      blockTimeSec?: number | null;
      funder?: string | null;
    }>,
  ): Promise<number> {
    let stored = 0;
    for (const row of rows) {
      const result = await this.pool.query(
        `insert into wallet_early_buy
          (signature, event_index, slot, mint, wallet, side, venue, is_creator,
           sol_amount, token_amount, block_time, funder)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         on conflict (signature, event_index, wallet) do update set
           sol_amount = coalesce(excluded.sol_amount, wallet_early_buy.sol_amount),
           token_amount = coalesce(excluded.token_amount, wallet_early_buy.token_amount),
           block_time = coalesce(excluded.block_time, wallet_early_buy.block_time),
           funder = coalesce(excluded.funder, wallet_early_buy.funder)`,
        [
          row.signature,
          row.eventIndex,
          row.slot,
          row.mint,
          row.wallet,
          row.side,
          row.venue,
          row.isCreator,
          row.solAmount ?? null,
          row.tokenAmount ?? null,
          row.blockTimeSec ?? null,
          row.funder ?? null,
        ],
      );
      await this.pool.query(
        `insert into wallet_fill
          (signature, event_index, slot, mint, wallet, side, venue, sol_amount, token_amount, block_time)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (signature, event_index, wallet) do update set
           sol_amount = coalesce(excluded.sol_amount, wallet_fill.sol_amount),
           token_amount = coalesce(excluded.token_amount, wallet_fill.token_amount),
           block_time = coalesce(excluded.block_time, wallet_fill.block_time)`,
        [
          row.signature,
          row.eventIndex,
          row.slot,
          row.mint,
          row.wallet,
          row.side,
          row.venue,
          row.solAmount ?? null,
          row.tokenAmount ?? null,
          row.blockTimeSec ?? null,
        ],
      );
      stored += result.rowCount ?? 0;
    }
    return stored;
  }

  async saveBackfillCheckpoint(input: {
    mint: string;
    venue: string;
    account: string;
    status: string;
    paginationToken: string | null;
    buysKept: number;
    pages: number;
    creditDelta: number;
    failures?: number;
    lastError?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `insert into wallet_backfill_mint
        (mint, venue, account, status, pagination_token, buys_kept, pages, credits, failures,
         last_error, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       on conflict (mint) do update set
         venue = excluded.venue,
         account = excluded.account,
         status = excluded.status,
         pagination_token = excluded.pagination_token,
         buys_kept = excluded.buys_kept,
         pages = excluded.pages,
         credits = wallet_backfill_mint.credits + excluded.credits,
         failures = excluded.failures,
         last_error = excluded.last_error,
         updated_at = now()`,
      [
        input.mint,
        input.venue,
        input.account,
        input.status,
        input.paginationToken,
        input.buysKept,
        input.pages,
        input.creditDelta,
        input.failures ?? 0,
        input.lastError ?? null,
      ],
    );
  }

  async walletJobFinishedAt(): Promise<Date | null> {
    const result = await this.pool.query<{ finished_at: Date | null }>(
      "select finished_at from wallet_job where id = 1",
    );
    return result.rows[0]?.finished_at ?? null;
  }

  async markWalletJob(now: Date): Promise<void> {
    await this.pool.query(
      `insert into wallet_job (id, finished_at) values (1, $1)
       on conflict (id) do update set finished_at = excluded.finished_at`,
      [now.toISOString()],
    );
  }

  async applyWalletRefresh(
    input: {
      keep: readonly string[];
      upsert: ReadonlyArray<{
        address: string;
        hitRate: number;
        earlyEntries: number;
        earlyWins: number;
        derivation: string;
      }>;
      scoringVersion?: number;
    },
    now: Date,
  ): Promise<void> {
    const version = input.scoringVersion ?? SCORING_VERSION;
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      if (input.keep.length === 0) {
        await client.query(
          "update tracked_wallet set active = false, scoring_version = $1 where active = true",
          [version],
        );
        await client.query("commit");
        return;
      }
      await client.query(
        "update tracked_wallet set active = false, scoring_version = $2 where active = true and address <> all($1::text[])",
        [input.keep, version],
      );
      for (const row of input.upsert) {
        await client.query(
          `insert into tracked_wallet
            (address, hit_rate, early_entries, early_wins, derivation, active, selected_at, scoring_version)
           values ($1,$2,$3,$4,$5,true,$6,$7)
           on conflict (address) do update set
             hit_rate = excluded.hit_rate,
             early_entries = excluded.early_entries,
             early_wins = excluded.early_wins,
             derivation = excluded.derivation,
             active = true,
             selected_at = excluded.selected_at,
             scoring_version = excluded.scoring_version`,
          [
            row.address,
            row.hitRate,
            row.earlyEntries,
            row.earlyWins,
            row.derivation,
            now.toISOString(),
            version,
          ],
        );
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async spotCheckText(limit = 20): Promise<string> {
    return formatSpotCheck(await this.recentEvents(limit));
  }

  async insertRecall(input: {
    ranAt: Date;
    programId: string;
    windowStartSlot: number;
    windowEndSlot: number;
    expected: number;
    matched: number;
    missed: number;
    recovered: number;
    decodeFailed: number;
    credits: number;
    incomplete: boolean;
    errored: boolean;
    errorReason: string | null;
    skipped: boolean;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_recall_audit
        (ran_at, program_id, window_start_slot, window_end_slot, expected, matched, missed,
         recovered, decode_failed, credits, incomplete, errored, error_reason, skipped)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        input.ranAt.toISOString(),
        input.programId,
        input.windowStartSlot,
        input.windowEndSlot,
        input.expected,
        input.matched,
        input.missed,
        input.recovered,
        input.decodeFailed,
        input.credits,
        input.incomplete,
        input.errored,
        input.errorReason,
        input.skipped,
      ],
    );
  }

  async recallTotals(
    since: Date,
    scope?: { programIds: readonly string[]; coverageSlot: number | null },
  ): Promise<{ missed: number; expected: number; windows: number }> {
    const result = await this.pool.query<{
      missed: string;
      expected: string;
      windows: string;
    }>(
      `select coalesce(sum(missed), 0)::text as missed,
              coalesce(sum(expected), 0)::text as expected,
              count(*)::text as windows
       from ingest_recall_audit
       where ran_at >= $1
         and incomplete = false
         and errored = false
         and skipped = false
         and ($2::text[] is null or program_id = any($2::text[]))
         and ($3::bigint is null or window_start_slot >= $3)`,
      [since.toISOString(), scope ? [...scope.programIds] : null, scope?.coverageSlot ?? null],
    );
    const row = result.rows[0];
    return {
      missed: Number(row?.missed ?? 0),
      expected: Number(row?.expected ?? 0),
      windows: Number(row?.windows ?? 0),
    };
  }

  async chainCheckpoint(chain: string): Promise<{
    blockNumber: number;
    coverageBlock: number | null;
    reconnects: number;
  } | null> {
    const result = await this.pool.query<{
      block_number: string;
      coverage_block: string | null;
      reconnects: string | null;
    }>(
      "select block_number, coverage_block, reconnects from ingest_chain_checkpoint where chain = $1",
      [chain],
    );
    const row = result.rows[0];
    if (!row) return null;
    const coverage = row.coverage_block == null ? null : Number(row.coverage_block);
    return {
      blockNumber: Number(row.block_number),
      coverageBlock: coverage !== null && Number.isFinite(coverage) ? coverage : null,
      reconnects: Number(row.reconnects ?? 0),
    };
  }

  async noteChainReconnect(chain: string): Promise<number> {
    const result = await this.pool.query<{ reconnects: string }>(
      `update ingest_chain_checkpoint
       set reconnects = reconnects + 1, updated_at = now()
       where chain = $1
       returning reconnects`,
      [chain],
    );
    return Number(result.rows[0]?.reconnects ?? 0);
  }

  async saveChainCheckpoint(input: {
    chain: string;
    blockNumber: number;
    coverageBlock: number | null;
    now: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_chain_checkpoint (chain, block_number, coverage_block, updated_at)
       values ($1,$2,$3,$4)
       on conflict (chain) do update set
         block_number = greatest(ingest_chain_checkpoint.block_number, excluded.block_number),
         coverage_block = coalesce(ingest_chain_checkpoint.coverage_block, excluded.coverage_block),
         updated_at = excluded.updated_at`,
      [input.chain, input.blockNumber, input.coverageBlock, input.now.toISOString()],
    );
  }

  async rememberAsset(input: {
    chain: string;
    address: string;
    launchpad: string;
    quoteAddress: string | null;
    taxBps: number | null;
    buyTaxBps: number | null;
    sellTaxBps: number | null;
    pool: string | null;
    clPoolId: string | null;
    creator: string | null;
    createdBlock: number | null;
    createdAt: Date;
    txHash: string;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_asset
        (chain, address, launchpad, quote_address, tax_bps, buy_tax_bps, sell_tax_bps, pool,
         cl_pool_id, creator, created_block, created_at, tx_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       on conflict (chain, address) do update set
         quote_address = coalesce(ingest_asset.quote_address, excluded.quote_address),
         tax_bps = coalesce(ingest_asset.tax_bps, excluded.tax_bps),
         buy_tax_bps = coalesce(ingest_asset.buy_tax_bps, excluded.buy_tax_bps),
         sell_tax_bps = coalesce(ingest_asset.sell_tax_bps, excluded.sell_tax_bps),
         pool = coalesce(excluded.pool, ingest_asset.pool),
         cl_pool_id = coalesce(ingest_asset.cl_pool_id, excluded.cl_pool_id),
         creator = coalesce(ingest_asset.creator, excluded.creator),
         created_block = coalesce(ingest_asset.created_block, excluded.created_block)`,
      [
        input.chain,
        input.address,
        input.launchpad,
        input.quoteAddress,
        input.taxBps,
        input.buyTaxBps,
        input.sellTaxBps,
        input.pool,
        input.clPoolId,
        input.creator,
        input.createdBlock,
        input.createdAt.toISOString(),
        input.txHash,
      ],
    );
  }

  async insertChainEvent(input: {
    chain: string;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    eventName: string;
    address: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `insert into ingest_chain_event
        (chain, tx_hash, log_index, block_number, event_name, address)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (chain, tx_hash, log_index) do nothing`,
      [
        input.chain,
        input.txHash,
        input.logIndex,
        input.blockNumber,
        input.eventName,
        input.address,
      ],
    );
    return result.rowCount === 1;
  }

  async chainEventKeys(chain: string, fromBlock: number, toBlock: number): Promise<Set<string>> {
    const result = await this.pool.query<{ tx_hash: string; log_index: number }>(
      `select tx_hash, log_index from ingest_chain_event
       where chain = $1 and block_number >= $2 and block_number <= $3`,
      [chain, fromBlock, toBlock],
    );
    return new Set(result.rows.map((row) => `${row.tx_hash}:${row.log_index.toString()}`));
  }

  async scheduleAssetEnrich(input: {
    chain: string;
    address: string;
    attempt: number;
    dueAt: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_asset_enrich (chain, address, attempt, due_at)
       values ($1,$2,$3,$4)
       on conflict (chain, address) do update set
         attempt = excluded.attempt,
         due_at = excluded.due_at`,
      [input.chain, input.address, input.attempt, input.dueAt.toISOString()],
    );
  }

  async dueAssetEnrich(
    now: Date,
    limit = 20,
  ): Promise<Array<{ chain: string; address: string; attempt: number }>> {
    const result = await this.pool.query<{ chain: string; address: string; attempt: number }>(
      `select chain, address, attempt from ingest_asset_enrich
       where due_at <= $1
       order by due_at
       limit $2`,
      [now.toISOString(), limit],
    );
    return result.rows;
  }

  async clearAssetEnrich(chain: string, address: string): Promise<void> {
    await this.pool.query("delete from ingest_asset_enrich where chain = $1 and address = $2", [
      chain,
      address,
    ]);
  }

  async latestChainAudit(chain: string): Promise<{
    expected: number;
    matched: number;
    missed: number;
  } | null> {
    const result = await this.pool.query<{ expected: number; matched: number; missed: number }>(
      `select expected, matched, missed from ingest_chain_audit
       where chain = $1
       order by ran_at desc
       limit 1`,
      [chain],
    );
    return result.rows[0] ?? null;
  }

  async insertChainAudit(input: {
    chain: string;
    ranAt: Date;
    fromBlock: number;
    toBlock: number;
    expected: number;
    matched: number;
    missed: number;
  }): Promise<void> {
    await this.pool.query(
      `insert into ingest_chain_audit
        (chain, ran_at, from_block, to_block, expected, matched, missed)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        input.chain,
        input.ranAt.toISOString(),
        input.fromBlock,
        input.toBlock,
        input.expected,
        input.matched,
        input.missed,
      ],
    );
  }

  /** Graduations whose mint has no create row, inside the live venue and coverage. */
  async creationUnseen(
    venue: IngestVenue = "pump",
    coverageSlot: number | null = null,
  ): Promise<number> {
    const laterKinds =
      venue === "pump"
        ? ["pump_migrate"]
        : venue === "launchlab"
          ? ["launchlab_migrate"]
          : ["dbc_migration_damm_v2", "dbc_curve_complete"];
    const createKinds =
      venue === "pump"
        ? ["pump_create", "pump_create_v2"]
        : venue === "launchlab"
          ? ["launchlab_initialize"]
          : ["dbc_initialize"];
    const result = await this.pool.query<{ unseen: string }>(
      `select count(*)::text as unseen
       from raw_events later
       where later.event_kind = any($1::text[])
         and later.mint is not null
         and ($3::bigint is null or later.slot >= $3)
         and not exists (
           select 1 from raw_events init
           where init.mint = later.mint and init.event_kind = any($2::text[])
         )`,
      [laterKinds, createKinds, coverageSlot],
    );
    return Number(result.rows[0]?.unseen ?? 0);
  }

  async rememberPumpCoin(input: {
    mint: string;
    bondingCurve: string;
    creator: string | null;
    createdSlot: number;
    createdAt: Date;
    signature: string;
  }): Promise<void> {
    await this.pool.query(
      `insert into pump_coin (mint, bonding_curve, creator, created_slot, created_at, signature)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (mint) do update set
         bonding_curve = excluded.bonding_curve,
         creator = coalesce(pump_coin.creator, excluded.creator),
         created_slot = excluded.created_slot,
         created_at = excluded.created_at,
         signature = excluded.signature
       where excluded.created_slot < pump_coin.created_slot`,
      [
        input.mint,
        input.bondingCurve,
        input.creator,
        input.createdSlot,
        input.createdAt.toISOString(),
        input.signature,
      ],
    );
  }

  async pumpCoin(mint: string): Promise<{ createdSlot: number; creator: string | null } | null> {
    const result = await this.pool.query<{ created_slot: string; creator: string | null }>(
      "select created_slot, creator from pump_coin where mint = $1",
      [mint],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { createdSlot: Number(row.created_slot), creator: row.creator };
  }

  async insertPumpTrade(input: {
    signature: string;
    eventIndex: number;
    slot: number;
    mint: string;
    side: "buy" | "sell";
    trader: string | null;
    isCreator: boolean;
    reason: string;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `insert into pump_trade
        (signature, event_index, slot, mint, side, trader, is_creator, reason)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (signature, event_index) do nothing`,
      [
        input.signature,
        input.eventIndex,
        input.slot,
        input.mint,
        input.side,
        input.trader,
        input.isCreator,
        input.reason,
      ],
    );
    return result.rowCount === 1;
  }

  async bumpPumpStats(input: {
    mint: string;
    slot: number;
    side: "buy" | "sell";
    creatorSell: boolean;
    at: Date;
  }): Promise<void> {
    await this.pool.query(
      `insert into pump_coin_stats (mint, buys, sells, creator_sells, last_slot, updated_at)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (mint) do update set
         buys = pump_coin_stats.buys + excluded.buys,
         sells = pump_coin_stats.sells + excluded.sells,
         creator_sells = pump_coin_stats.creator_sells + excluded.creator_sells,
         last_slot = greatest(pump_coin_stats.last_slot, excluded.last_slot),
         updated_at = excluded.updated_at`,
      [
        input.mint,
        input.side === "buy" ? 1 : 0,
        input.side === "sell" ? 1 : 0,
        input.creatorSell ? 1 : 0,
        input.slot,
        input.at.toISOString(),
      ],
    );
  }

  async alertableCandidates(limit: number): Promise<
    Array<{
      mint: string;
      pool: string;
      source: string;
      firstSeenAt: Date;
    }>
  > {
    const result = await this.pool.query<{
      mint: string;
      pool: string;
      source: string;
      first_seen_at: Date;
    }>(
      `select mint, pool, source, first_seen_at
       from candidates
       where source <> 'audit'
       order by first_seen_at desc
       limit $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      mint: row.mint,
      pool: row.pool,
      source: row.source,
      firstSeenAt: new Date(row.first_seen_at),
    }));
  }
}

function eventPayload(observation: Observation): Record<string, unknown> {
  return {
    kind: observation.kind,
    poolType: observation.poolType,
    mint: observation.mint,
    pool: observation.pool,
    creatorWallet: observation.creatorWallet,
    virtualPool: observation.virtualPool,
    quoteMint: observation.quoteMint,
    instructionName: observation.instructionName ?? null,
    launchpad: observation.launchpad ?? null,
    platformConfig: observation.platformConfig ?? null,
    transferFeeBps: observation.transferFeeBps ?? null,
  };
}
