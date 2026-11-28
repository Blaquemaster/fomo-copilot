import type pg from "pg";

import { creatorRecord } from "../creator/record.js";
import { ExecutionBook, createTestSigner } from "../execution/book.js";
import { executionEconomics } from "../execution/economics.js";
import { signTestRequest, type SignRequest, type SignResult } from "../execution/signer.js";
import { placeSwap } from "../execution/swapClient.js";
import { syncMarketMinutes } from "../history/sync.js";
import { syncSocialObservations } from "../ingest/socialSync.js";
import { walletPersistencePayload } from "../ingest/walletIntelligence.js";
import { admitOne } from "../phasec/admission.js";
import { applyEntryPolicy, POLICY_VERSION, positionWriteAllowed } from "../phasec/policy.js";
import { EXECUTION_ASSUMPTIONS, evaluationRunner, primaryReport } from "../evaluation/primary.js";
import {
  FROZEN_LIST_VERSION,
  decisionTimes,
  eventVisibleToDecision,
  stageAdmission,
} from "../records/decisionFacts.js";
import { sizedFromRoute } from "../records/readiness.js";
import type { EarlyBuy } from "../ingest/wallets.js";

export interface ServiceReport {
  service: string;
  state: string;
  mint: string | null;
  policyVersion: string | null;
  submit: false;
}

export async function runExecutorOnce(
  pool: pg.Pool,
  input: { now: Date; sign?: (request: SignRequest) => Promise<SignResult> | SignResult },
): Promise<ServiceReport> {
  const found = await pool.query<{ mint: string; signature: string }>(
    `select mint, signature from raw_events where mint is not null order by received_at desc limit 1`,
  );
  const row = found.rows[0];
  if (!row)
    return { service: "executor", state: "idle", mint: null, policyVersion: null, submit: false };
  const route = "available" as const;
  const size = sizedFromRoute({ route, amount: 5 });
  const policy = applyEntryPolicy({
    amount: 5,
    bankroll: 20,
    exitReserve: 5,
    route,
    liquidityUsd: 1000,
    fresh: true,
  });
  const allowed = positionWriteAllowed(policy);
  const stage = stageAdmission("post_graduation", size.state === "ready" && allowed.written);
  const admission = allowed.written
    ? admitOne({
        signals: [
          { mint: row.mint, stage: "post_graduation", owner: "primary", amount: 5 },
          { mint: row.mint, stage: "second_wave", owner: "second", amount: 5 },
        ],
        bankroll: 20,
        exitReserve: 5,
      })
    : null;
  const placed = placeSwap({ mint: row.mint, amount: 5 });
  const economics = executionEconomics({ estimatedFee: null });
  const request: SignRequest = {
    txMessage: `${row.mint}:5:${input.now.getTime()}`,
    wallet: "primary",
    mint: row.mint,
    amount: 5,
    instructions: [
      {
        programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        destination: row.mint,
        amount: 5,
        referencedAccounts: [row.mint],
      },
    ],
    allowedAccounts: [row.mint],
  };
  const signed = await (input.sign ?? signTestRequest)(request);
  if (signed.submit !== false || placed.sent !== false) {
    throw new Error("submission boundary refused");
  }
  const book = new ExecutionBook(
    { entriesPaused: false, exitsOnly: false, signingPaused: false },
    createTestSigner(),
    20,
    5,
  );
  const order =
    admission?.admitted && stage.open
      ? book.signal({
          mint: row.mint,
          stage: "post_graduation",
          side: "buy",
          owner: "primary",
          amount: 5,
          coverage: { stage: "post_graduation", buy: "available", sell: "available" },
          instructions: request.instructions,
          allowedAccounts: request.allowedAccounts,
          at: input.now.getTime(),
        })
      : null;
  const times = decisionTimes({
    chainAt: new Date(input.now.getTime() - 60_000),
    observedAt: input.now,
    decisionAt: input.now,
  });
  const runId = `exec:${row.signature}`;
  const late = eventVisibleToDecision(new Date(input.now.getTime() + 60_000), input.now);
  const steps = [
    ["ingest", "ready", `${row.signature}:0`],
    [
      "times",
      "ready",
      `${times.chainAt}|${times.observedAt}|${times.decisionAt}|${times.parserVersion}`,
    ],
    ["late_event", late ? "ready" : "unavailable", "backfill_after_decision"],
    ["stage", stage.readiness, stage.open ? "post_graduation" : "not_opened"],
    ["decision", allowed.written ? "ready" : "unavailable", POLICY_VERSION],
    [
      "admission",
      admission?.admitted ? "ready" : "unavailable",
      admission?.rejected[0]?.reason ?? "none",
    ],
    ["quote", "estimated", economics.quote.estimatedFee === null ? "unknown" : "estimated"],
    ["simulation", "held", signed.reason],
    ["fill", "absent", "no_fill"],
    ["execution", order?.state ?? "not_admitted", order?.reason ?? signed.reason],
    ["reconciliation", "held", "submission_boundary_held"],
    ["ledger", order ? "authorized" : "unavailable", runId],
  ] as const;
  const client = await pool.connect();
  try {
    await client.query("begin");
    for (const [step, state, detail] of steps) {
      await client.query(
        `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (run_id, step) do update set state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at`,
        [runId, step, row.mint, state, detail, input.now],
      );
    }
    await client.query(
      `insert into completion_decision (id, mint, event_ids, list_version, execution_id, readiness, recorded_at)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do update set readiness = excluded.readiness, list_version = excluded.list_version, recorded_at = excluded.recorded_at`,
      [
        runId,
        row.mint,
        `${row.signature}:0`,
        FROZEN_LIST_VERSION,
        order?.id ?? null,
        allowed.written ? "ready" : "unavailable",
        input.now,
      ],
    );
    await client.query(`update completion_decision set policy_version = $2 where id = $1`, [
      runId,
      POLICY_VERSION,
    ]);
    await client.query(
      `insert into cash_entry (run_id, kind, amount, note, recorded_at)
       select $1, 'attempt', 0, 'submission held', $2
       where not exists (select 1 from cash_entry where run_id = $1 and kind = 'attempt')`,
      [runId, input.now],
    );
    const reason = `${runId}:${order?.reason ?? signed.reason}`;
    await client.query(
      `insert into autobuy_intent (kind, mint, arm, stage, size_usd, quote_price, reason, simulated, created_at)
       select 'buy', $1, 'primary', 'post_graduation', 5, null, $2, 'simulated', $3
       where not exists (select 1 from autobuy_intent where reason = $2)`,
      [row.mint, reason, input.now],
    );
    if (admission?.admitted) {
      await client.query(
        `insert into owner_position (mint, reserved, observed_at) values ($1,$2,$3)
         on conflict (mint) do update set reserved = excluded.reserved, observed_at = excluded.observed_at`,
        [row.mint, admission.admitted.reserved, input.now],
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  return {
    service: "executor",
    state: order?.reason ?? signed.reason,
    mint: row.mint,
    policyVersion: POLICY_VERSION,
    submit: false,
  };
}

export async function runReconcileOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const pending = await pool.query<{ run_id: string; mint: string }>(
    `select run_id, mint from workflow_step where step = 'execution' order by recorded_at desc limit 1`,
  );
  const row = pending.rows[0];
  if (!row)
    return { service: "reconcile", state: "idle", mint: null, policyVersion: null, submit: false };
  await pool.query(
    `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
     values ($1,'reconciliation',$2,'held','submission_boundary_held',$3)
     on conflict (run_id, step) do update set state = 'held', detail = 'submission_boundary_held', recorded_at = excluded.recorded_at`,
    [row.run_id, row.mint, now],
  );
  return {
    service: "reconcile",
    state: "held",
    mint: row.mint,
    policyVersion: null,
    submit: false,
  };
}

export async function runHistoryOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const result = await syncMarketMinutes(pool, now);
  return {
    service: "history",
    state: `written:${result.universe}`,
    mint: null,
    policyVersion: null,
    submit: false,
  };
}

export async function runSocialOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const result = await syncSocialObservations(pool, now);
  return {
    service: "social",
    state: `cap_zero:${result.mints}`,
    mint: null,
    policyVersion: null,
    submit: false,
  };
}

export async function runCreatorOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const buys = await pool.query<{ wallet: string; mint: string }>(
    `select trader as wallet, mint from pump_trade where side = 'buy' and trader is not null limit 20`,
  );
  for (const buy of buys.rows) {
    const record = creatorRecord({
      creator: buy.wallet,
      holdings: [buy.mint],
      sales: [],
      launches: [buy.mint],
    });
    await pool.query(
      `insert into creator_event (creator, kind, mint, detail, recorded_at) values ($1,'launch',$2,$3,$4)`,
      [record.creator, buy.mint, "commonControl=false", now],
    );
  }
  return {
    service: "creator",
    state: "written",
    mint: buys.rows[0]?.mint ?? null,
    policyVersion: null,
    submit: false,
  };
}

export async function runWalletOnce(pool: pg.Pool, now: Date): Promise<ServiceReport> {
  const stored = await pool.query<{ wallet: string; mint: string }>(
    `select trader as wallet, mint from pump_trade where side = 'buy' and trader is not null limit 20`,
  );
  const rows: EarlyBuy[] = stored.rows.map((row) => ({
    wallet: row.wallet,
    mint: row.mint,
    side: "buy",
    graduated: false,
  }));
  const payload = walletPersistencePayload(rows);
  for (const measure of payload.measures) {
    await pool.query(
      `insert into wallet_measure (wallet, mint, kind, status, value, recorded_at)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (wallet, mint, kind) do update set status = excluded.status, value = excluded.value, recorded_at = excluded.recorded_at`,
      [measure.wallet, measure.mint, measure.kind, measure.status, measure.value, now],
    );
  }
  return {
    service: "wallet",
    state: "written",
    mint: rows[0]?.mint ?? null,
    policyVersion: null,
    submit: false,
  };
}

export async function runEvaluationOnce(pool: pg.Pool): Promise<{
  service: "evaluate";
  notAnEdge: true;
  inferentialGoEnabled: false;
  assumptionsVersion: string;
  enrolled: number;
}> {
  const decisions = await pool.query<{ id: string }>(`select id from completion_decision`);
  const report = primaryReport(
    decisions.rows.map(() => ({ enrolled: true, filled: false, outcome: null })),
  );
  const scored = evaluationRunner({
    assumptionsVersion: EXECUTION_ASSUMPTIONS.version,
    rows: decisions.rows.map(() => ({ enrolled: true, filled: false, outcome: null })),
    coverage: [{ stage: "post_graduation", buy: "available", sell: "available" }],
  });
  return {
    service: "evaluate",
    notAnEdge: true,
    inferentialGoEnabled: false,
    assumptionsVersion: scored.scored ? scored.assumptions.version : EXECUTION_ASSUMPTIONS.version,
    enrolled: report.enrolled,
  };
}
