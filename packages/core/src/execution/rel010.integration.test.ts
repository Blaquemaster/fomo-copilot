import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { spendableCash } from "../phasec/review3.js";
import { inFrozenComparison } from "../evaluation/primary.js";
import { createPool, migrate } from "../index.js";
import { syncMarketMinutes } from "../history/sync.js";
import {
  recordFillInventory,
  runEvaluationOnce,
  runReconcileOnce,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { runExecutorOnce } from "./entryQuotes.testSupport.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel010_test";
const haltedExitMint = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const blockedExitMint = "EGedTSu2zdFNT1k7phURksCpcwHNyxepLzSMYGApump";
const primaryMint = "9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK";
const waveMint = "So11111111111111111111111111111111111111112";

function clients(signCalls: string[]): ExecutorClients {
  let n = 0;
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async () => ({ ok: true, txHash: "hash-1" }),
    sign: async (input) => {
      signCalls.push(input.intentId);
      if (input.intentId === `exit:${blockedExitMint}`) {
        return { ok: false, signature: null, reason: "exit_blocked", submit: false };
      }
      n += 1;
      return { ok: true, signature: `sig-${n}-${input.intentId}`, reason: "signed", submit: false };
    },
  };
}

async function candidate(pool: pg.Pool, mint: string, at: Date, stage: string): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `insert into phasec_candidate
      (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
     values ($1,$2,$3,'wallet','pass','synthetic',false,false,$1)
     returning id::text`,
    [at, mint, stage],
  );
  return inserted.rows[0]?.id ?? "";
}

async function setMode(pool: pg.Pool, mode: string): Promise<void> {
  await pool.query("update risk_control set mode = $1 where id = 1", [mode]);
}

describe.skipIf(!databaseUrl)("REL-010 corrections", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool: pg.Pool | undefined;

  afterAll(async () => {
    await pool?.end();
    await admin.end();
  });

  it("clears parks, keeps second wave out of the comparison, settles simulated cost, and never invents minutes", async () => {
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = $1 and pid <> pg_backend_pid()`,
      [databaseName],
    );
    await admin.query(`drop database if exists ${databaseName}`);
    await admin.query(`create database ${databaseName}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${databaseName}`;
    pool = createPool(url.toString());
    const db = pool;
    await migrate(db);
    const signCalls: string[] = [];
    const executor = clients(signCalls);
    const t0 = new Date("2026-12-05T12:00:00.000Z");
    const at = (ms: number): Date => new Date(t0.getTime() + ms);

    // The same process rechecks the halt condition and the deadline. Neither one alone clears it.
    await setMode(db, "signing_halt");
    await recordFillInventory(db, {
      mint: haltedExitMint,
      runId: "confirmed-halted",
      chainEventId: "confirmed-halted-sig",
      quantity: 10,
      kind: "confirmed",
      now: t0,
    });
    await runExecutorOnce(db, { now: at(0), clients: executor });
    expect(signCalls).toEqual([]);
    const parked = await db.query<{ reason: string; resolved: boolean }>(
      "select reason, resolved_at is not null as resolved from execution_park where mint = $1",
      [haltedExitMint],
    );
    expect(parked.rows).toEqual([{ reason: "signing_halt", resolved: false }]);
    await db.query("update execution_park set retry_at = $2 where mint = $1", [
      haltedExitMint,
      at(-1),
    ]);
    await runExecutorOnce(db, { now: at(1000), clients: executor });
    expect(signCalls).toEqual([]);
    await setMode(db, "open");
    await db.query("update execution_park set retry_at = $2 where mint = $1", [
      haltedExitMint,
      at(9_000_000),
    ]);
    await runExecutorOnce(db, { now: at(1500), clients: executor });
    expect(signCalls).toEqual([]);
    await db.query("update execution_park set retry_at = $2 where mint = $1", [
      haltedExitMint,
      at(1600),
    ]);
    const exited = await runExecutorOnce(db, { now: at(2000), clients: executor });
    expect(exited.mint).toBe(haltedExitMint);
    expect(signCalls).toEqual([`exit:${haltedExitMint}`]);
    const afterExit = await db.query<{ reason: string; resolved: boolean }>(
      "select reason, resolved_at is not null as resolved from execution_park where mint = $1",
      [haltedExitMint],
    );
    expect(afterExit.rows).toEqual([{ reason: "signing_halt", resolved: true }]);
    process.env["WORKER_ID"] = "worker-b";
    await runExecutorOnce(db, { now: at(2500), clients: executor });
    delete process.env["WORKER_ID"];
    expect(signCalls.filter((id) => id === `exit:${haltedExitMint}`)).toHaveLength(1);

    // A past retry time does not clear an exit block, and a second worker does not sign it.
    await recordFillInventory(db, {
      mint: blockedExitMint,
      runId: "confirmed-blocked",
      chainEventId: "confirmed-blocked-sig",
      quantity: 10,
      kind: "confirmed",
      now: t0,
    });
    await runExecutorOnce(db, { now: at(3000), clients: executor });
    await runExecutorOnce(db, { now: at(4000), clients: executor });
    expect(signCalls.filter((id) => id === `exit:${blockedExitMint}`)).toHaveLength(1);
    await db.query(
      "update execution_park set retry_at = $2 where mint = $1 and resolved_at is null",
      [blockedExitMint, at(0)],
    );
    // A parked exit releases processing ownership (its reservation stays), so once the retry
    // time passes another worker may ask again. Still refused: no signature, same episode.
    process.env["WORKER_ID"] = "worker-b";
    await runExecutorOnce(db, { now: at(70_000), clients: executor });
    delete process.env["WORKER_ID"];
    expect(signCalls.filter((id) => id === `exit:${blockedExitMint}`)).toHaveLength(2);
    expect(
      (
        await db.query(
          "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
          [`exit:${blockedExitMint}`],
        )
      ).rowCount,
    ).toBe(0);
    const episodes = await db.query<{ reason: string; resolved: boolean }>(
      `select reason, resolved_at is not null as resolved from execution_park
       where mint = $1 order by recorded_at`,
      [blockedExitMint],
    );
    expect(episodes.rows).toEqual([{ reason: "exit_blocked", resolved: false }]);
    await db.query(
      `insert into autobuy_intent (kind, mint, arm, stage, size_usd, quote_price, reason, simulated, created_at)
       values ('sell', $1, 'primary', 'post_graduation', 5, null, 'stop-blocked-exit', 'confirmed', $2)`,
      [blockedExitMint, t0],
    );

    // Second wave keeps its stage and stays out of the frozen comparison.
    const before = await runEvaluationOnce(db);
    await candidate(db, primaryMint, at(80_000), "post_graduation");
    await runExecutorOnce(db, { now: at(270_000), clients: executor });
    const waveId = await candidate(db, waveMint, at(81_000), "second_wave");
    await runExecutorOnce(db, { now: at(271_000), clients: executor });
    const stages = await db.query<{ mint: string; stage: string }>(
      "select mint, stage from completion_decision where mint in ($1,$2) order by mint",
      [primaryMint, waveMint],
    );
    expect(stages.rows).toEqual(
      [
        { mint: primaryMint, stage: "post_graduation" },
        { mint: waveMint, stage: "second_wave" },
      ].sort((a, b) => a.mint.localeCompare(b.mint)),
    );
    await db.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, stage, policy_version)
       values
         ('legacy-stage','legacy-mint','','v3','ready',$1,'legacy','2026-11-28.3'),
         ('unknown-stage','unknown-mint','','v3','ready',$1,'trench','2026-11-28.3'),
         ('other-list','other-list','','v2','ready',$1,'post_graduation','2026-11-28.3'),
         ('other-policy','other-policy','','v3','ready',$1,'post_graduation','other'),
         ('unrelated-run','unrelated','','v0','unavailable',$1,'post_graduation',null),
         ('simulated-run','simulated-mint','','v3','ready',$1,'post_graduation','2026-11-28.3')`,
      [at(82_000)],
    );
    const after = await runEvaluationOnce(db);
    expect(after.enrolled).toBe(before.enrolled + 1);
    expect(
      inFrozenComparison({
        stage: "post_graduation",
        listVersion: "v3",
        policyVersion: "2026-11-28.3",
        readiness: "ready",
        candidateStage: "post_graduation",
        enrollmentId: "frozen-1",
        arm: "wallet",
        enrolled: true,
      }),
    ).toBe(true);
    // Labels without the frozen enrollment are not membership. A missing candidate stage is only
    // a consistency check, so the enrollment and arm still count.
    expect(
      inFrozenComparison({
        stage: "post_graduation",
        listVersion: "v3",
        policyVersion: "2026-11-28.3",
        readiness: "ready",
        candidateStage: null,
        enrollmentId: null,
        arm: "wallet",
        enrolled: false,
      }),
    ).toBe(false);
    expect(
      inFrozenComparison({
        stage: "post_graduation",
        listVersion: "v3",
        policyVersion: "2026-11-28.3",
        readiness: "ready",
        candidateStage: null,
        enrollmentId: "frozen-1",
        arm: "wallet",
        enrolled: true,
      }),
    ).toBe(true);
    expect(
      inFrozenComparison({
        stage: "second_wave",
        listVersion: "v3",
        policyVersion: "2026-11-28.3",
        readiness: "ready",
        candidateStage: "post_graduation",
        enrollmentId: "wave",
        arm: "wallet",
        enrolled: true,
      }),
    ).toBe(false);

    // A simulated fill turns its reservation into the recorded cost and holding.
    const runId = `exec:candidate:${waveId}`;
    const signature = await db.query<{ sig: string }>(
      "select chain_event_id as sig from execution_checkpoint where intent_id = $1 and stage = 'signed'",
      [runId],
    );
    // The stub authorizer does not write reservations; the packaged authorizer does.
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at)
       values ($1,$2,'entry',20,$3)`,
      [runId, waveMint, at(81_000)],
    );
    await db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signer_status, signature)
       values ($1, $1, 'fixture-' || $1, 'fixture-wallet', '', 5, 0, now(), now(), 'signed', $2)`,
      [runId, signature.rows[0]?.sig ?? ""],
    );
    await recordFillInventory(db, {
      mint: waveMint,
      runId,
      chainEventId: signature.rows[0]?.sig ?? "",
      quantity: 3,
      kind: "simulated",
      now: at(82_000),
    });
    const quoteSig = signature.rows[0]?.sig ?? "";
    await db.query(
      `update cash_entry
         set note = note || ' provenance=quote',
             quote_observed_at = recorded_at,
             modeled_fill_at = recorded_at
       where intent_id = $1 and kind = 'fill'`,
      [runId],
    );
    await db.query(
      `insert into simulated_quote
         (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider)
       values ($1, $2, $3, 'fixture-wallet', $4, $5, 5, 3, 3, $6, $6, 'fixture', 'fixture-v1', 'test')`,
      [
        `quote:${runId}`,
        runId,
        quoteSig,
        "So11111111111111111111111111111111111111112",
        waveMint,
        at(82_000),
      ],
    );
    await runReconcileOnce(db, at(83_000));
    await runReconcileOnce(db, at(84_000));
    const reservation = await db.query<{ purpose: string; amount: number }>(
      "select purpose, amount from risk_reservation where id = $1",
      [runId],
    );
    expect(reservation.rows).toEqual([{ purpose: "simulated_holding", amount: 20 }]);
    const costs = await db.query<{ intent_id: string; amount: number }>(
      "select intent_id, amount from cash_entry where kind = 'cost'",
    );
    const reservations = await db.query<{ id: string; purpose: string; amount: number }>(
      "select id, purpose, amount from risk_reservation",
    );
    const spendable = () =>
      spendableCash({
        bankroll: 1000,
        reservations: reservations.rows,
        costs: costs.rows.map((row) => ({ intentId: row.intent_id, amount: Number(row.amount) })),
      });
    expect(spendable()).toBe(980);
    const held = await db.query<{ holding: string; quantity: number }>(
      "select holding, quantity from owner_position where mint = $1",
      [waveMint],
    );
    expect(held.rows).toEqual([{ holding: "simulated", quantity: 3 }]);
    await runReconcileOnce(db, at(84_500));
    const restarted = createPool(url.toString());
    await runReconcileOnce(restarted, at(84_600));
    await restarted.end();
    const again = await db.query<{ purpose: string; amount: number }>(
      "select purpose, amount from risk_reservation where id = $1",
      [runId],
    );
    expect(again.rows).toEqual([{ purpose: "simulated_holding", amount: 20 }]);
    expect(
      (
        await db.query<{ quantity: number }>(
          "select quantity from owner_position where mint = $1",
          [waveMint],
        )
      ).rows[0]?.quantity,
    ).toBe(3);
    const primaryRun = await db.query<{ id: string }>(
      "select id::text from phasec_candidate where mint = $1",
      [primaryMint],
    );
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at)
       values ($1,$2,'entry',5,$3)`,
      [`exec:candidate:${primaryRun.rows[0]?.id}`, primaryMint, at(80_000)],
    );
    await db.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ($1,'submitted','executor','ambiguous',$2)`,
      [`exec:candidate:${primaryRun.rows[0]?.id}`, at(85_000)],
    );
    await recordFillInventory(db, {
      mint: primaryMint,
      runId: `exec:candidate:${primaryRun.rows[0]?.id}`,
      chainEventId: "uncertain-primary",
      quantity: 2,
      kind: "simulated",
      now: at(85_000),
    });
    await runReconcileOnce(db, at(86_000));
    const uncertain = await db.query<{ purpose: string }>(
      "select purpose from risk_reservation where id = $1",
      [`exec:candidate:${primaryRun.rows[0]?.id}`],
    );
    expect(uncertain.rows).toEqual([{ purpose: "entry" }]);

    // With the trade stream off, a quiet minute is not observed: gap, volume null.
    await db.query(
      `insert into raw_events (signature, event_index, slot, program_id, event_kind, mint, pool, payload, byte_length, received_at)
       values ('lifecycle-1', 0, 1, 'program', 'pump_create', $1, 'pool', '{}', 1, $2)`,
      [waveMint, at(90_000)],
    );
    const minuteNow = new Date("2026-12-05T12:03:30.000Z");
    const off = await syncMarketMinutes(db, minuteNow, { tradesSubscribed: false });
    expect(off.observed).toBe(false);
    const offRows = await db.query<{ minute: Date; volume: number | null; gap: boolean }>(
      "select minute, volume, gap from minute_aggregate where mint = $1",
      [waveMint],
    );
    expect(offRows.rows).toEqual([
      { minute: new Date("2026-12-05T12:02:00.000Z"), volume: null, gap: true },
    ]);
    expect(
      (await db.query("select 1 from minute_aggregate where gap = false and volume = 0")).rows,
    ).toEqual([]);
    await db.query(
      `insert into ingest_status (id, state, ws_method, plan, mode, updated_at)
       values (1, 'connected', 'parsed', 'developer', 'dry-run', $1)
       on conflict (id) do update set state = excluded.state, updated_at = excluded.updated_at`,
      [new Date("2026-12-05T12:03:05.000Z")],
    );
    const connected = await syncMarketMinutes(db, minuteNow, { tradesSubscribed: true });
    expect(connected.observed).toBe(false);
    const connectedRow = await db.query<{ volume: number | null; gap: boolean }>(
      "select volume, gap from minute_aggregate where mint = $1 and minute = $2",
      [waveMint, new Date("2026-12-05T12:02:00.000Z")],
    );
    expect(connectedRow.rows).toEqual([{ volume: null, gap: true }]);
  });
});
