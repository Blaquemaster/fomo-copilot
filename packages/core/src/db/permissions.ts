/**
 * Written permission map. These roles are not applied to production.
 * The signer has no database login. Migrate runs as the database owner.
 * The default ingestor still uses the application role until
 * docs/ingestor-role-rollout.md is run. PERMISSIONS_APPLIED stays false.
 */
export const PERMISSION_MAP = [
  {
    process: "migrate",
    role: "database owner",
    reads: [],
    writes: ["schema"],
  },
  {
    process: "ingestor",
    role: "fomo_ingest",
    reads: [
      "raw_events",
      "owner_position",
      "phasec_position",
      "phasec_candidate",
      "phasec_protocol",
    ],
    writes: [
      "raw_events",
      "ingest_status",
      "ingest_checkpoint",
      "ingest_backfill",
      "ingest_daily",
      "ingest_month",
      "candidates",
      "decode_failure",
      "pump_coin",
      "pump_trade",
      "pump_coin_stats",
      "minute_aggregate",
      "social_observation",
      "raw_market_evidence",
      "tracked_wallet",
      "wallet_fill",
      "wallet_early_buy",
      "wallet_measure",
      "wallet_movement",
      "phasec_score_shadow",
    ],
  },
  {
    process: "history",
    role: "fomo_ingest",
    reads: ["raw_events", "owner_position", "phasec_position"],
    writes: ["minute_aggregate", "raw_market_evidence", "owner_service"],
  },
  {
    process: "social",
    role: "fomo_ingest",
    reads: ["raw_events"],
    writes: ["social_observation", "owner_service"],
  },
  {
    process: "creator",
    role: "fomo_ingest",
    reads: ["pump_coin", "pump_trade", "wallet_shared_funding"],
    writes: [
      "creator_launch",
      "creator_holding",
      "creator_sale",
      "creator_relationship",
      "owner_service",
    ],
  },
  {
    process: "wallet-job",
    role: "fomo_ingest",
    reads: ["pump_trade"],
    writes: ["wallet_measure", "owner_service"],
  },
  {
    process: "screener",
    role: "fomo_screen",
    reads: ["raw_events", "pump_trade", "wallet_fill", "tracked_wallet"],
    writes: ["phasec_candidate", "phasec_alert"],
  },
  {
    process: "execution-records",
    role: "fomo_exec",
    reads: ["phasec_candidate", "phasec_position"],
    writes: ["autobuy_intent", "phasec_execution", "phasec_quote_attempt", "phasec_quote_failure"],
    appendOnly: true,
  },
  {
    process: "executor",
    role: "fomo_exec",
    reads: [
      "phasec_candidate",
      "workflow_step",
      "owner_position",
      "risk_control",
      "risk_authorization",
      "execution_checkpoint",
      "execution_park",
      "replay_observation",
    ],
    writes: [
      "workflow_step",
      "completion_decision",
      "cash_entry",
      "owner_position",
      "owner_service",
      "autobuy_intent",
      "execution_checkpoint",
      "execution_park",
      "risk_reservation.purpose",
    ],
  },
  {
    process: "risk-authorizer",
    role: "fomo_auth",
    reads: ["risk_control", "risk_reservation", "frozen_enrollment.id", "frozen_enrollment.t0"],
    writes: ["risk_reservation", "risk_authorization"],
  },
  {
    process: "reporting",
    role: "fomo_report",
    reads: [
      "raw_events",
      "phasec_candidate",
      "phasec_alert",
      "phasec_position",
      "phasec_execution",
      "autobuy_intent",
      "diagnostic_spend",
      "ingest_month",
    ],
    writes: [],
  },
  { process: "signer", role: null, reads: [], writes: [] },
] as const;

export const PERMISSIONS_APPLIED = false;
