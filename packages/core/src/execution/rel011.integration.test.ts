import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { syncMarketMinutes } from "../history/sync.js";
import {
  recordFillInventory,
  runEvaluationOnce,
  runExecutorOnce,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { runSimulatedWorkflow } from "../workflow/run.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel011_test";
const exitMint = "EGedTSu2zdFNT1k7phURksCpcwHNyxepLzSMYGApump";
const entryMint = "9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK";
const evidenceMint = "So11111111111111111111111111111111111111112";

type Calls = { authorize: string[]; sign: { intentId: string; worker: string }[] };

// The authorizer refuses the exit while `blocked.exit` is set, as the packaged authorizer does
// when the bankroll cannot cover the exit reservation.
function clients(calls: Calls, blocked: { exit: boolean }): ExecutorClients {
  let n = 0;
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async (input) => {
      calls.authorize.push(input.intentId);
      if (input.purpose === "exit" && blocked.exit)
        return { ok: false, reason: "reserved_for_exit" };
      return { ok: true, txHash: `hash-${input.intentId}` };
    },
    sign: async (input) => {
      calls.sign.push({ intentId: input.intentId, worker: process.env["WORKER_ID"] ?? "executor" });
      n += 1;
      return { ok: true, signature: `sig-${n}`, reason: "signed", submit: false };
    },
  };
}

async function asWorker<T>(worker: string, run: () => Promise<T>): Promise<T> {
  process.env["WORKER_ID"] = worker;
  try {
    return await run();
  } finally {
    delete process.env["WORKER_ID"];
  }
}

describe.skipIf(!databaseUrl)("REL-011 corrections", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool: pg.Pool | undefined;

  afterAll(async () => {
    await pool?.end();
    await admin.end();
  });

  it("retries a refused exit after the block clears, once across two workers, keeps unrelated runs out, and stores evidence once", async () => {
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
    await db.query("update risk_control set mode = 'open' where id = 1");
    const calls: Calls = { authorize: [], sign: [] };
    const blocked = { exit: true };
    const executor = clients(calls, blocked);
    const t0 = new Date("2026-12-05T12:00:00.000Z");
    const at = (ms: number): Date => new Date(t0.getTime() + ms);
    const exitRun = `exit:${exitMint}`;
    const episodes = async () =>
      (
        await db.query<{ reason: string; retry_when: string; resolved: boolean }>(
          `select reason, retry_when, resolved_at is not null as resolved
           from execution_park where mint = $1 order by recorded_at, intent_id`,
          [exitMint],
        )
      ).rows;

    await recordFillInventory(db, {
      mint: exitMint,
      runId: "confirmed-exit",
      chainEventId: "confirmed-exit-sig",
      quantity: 10,
      kind: "confirmed",
      now: t0,
    });

    // Worker A asks; the authorizer refuses; the exit parks until it can ask again.
    await asWorker("worker-a", () => runExecutorOnce(db, { now: at(0), clients: executor }));
    expect(calls.authorize).toEqual([exitRun]);
    expect(calls.sign).toEqual([]);
    expect(await episodes()).toEqual([
      { reason: "reserved_for_exit", retry_when: "block_cleared", resolved: false },
    ]);

    // Before the retry time nobody asks again.
    await asWorker("worker-a", () => runExecutorOnce(db, { now: at(30_000), clients: executor }));
    expect(calls.authorize).toEqual([exitRun]);

    // After the retry time the holder asks again. Still refused: the same episode, no signature.
    await asWorker("worker-a", () => runExecutorOnce(db, { now: at(61_000), clients: executor }));
    expect(calls.authorize).toEqual([exitRun, exitRun]);
    expect(calls.sign).toEqual([]);
    expect(await episodes()).toEqual([
      { reason: "reserved_for_exit", retry_when: "block_cleared", resolved: false },
    ]);

    // A second worker does not take the exit worker A holds and is not blocked by it:
    // it executes a ready entry in the same pass.
    const entry = await db.query<{ id: string }>(
      `insert into phasec_candidate
        (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [at(121_500), entryMint],
    );
    const entryRun = `exec:candidate:${entry.rows[0]?.id}`;
    blocked.exit = false;
    const b = await asWorker("worker-b", () =>
      runExecutorOnce(db, { now: at(122_000), clients: executor }),
    );
    expect(b.mint).toBe(entryMint);
    expect(calls.sign).toEqual([{ intentId: entryRun, worker: "worker-b" }]);
    expect(calls.authorize.filter((id) => id === exitRun)).toHaveLength(2);

    // The block is gone: worker A's next due retry signs the exit once and closes the episode.
    const a = await asWorker("worker-a", () =>
      runExecutorOnce(db, { now: at(122_500), clients: executor }),
    );
    expect(a.mint).toBe(exitMint);
    expect(calls.sign.filter((call) => call.intentId === exitRun)).toEqual([
      { intentId: exitRun, worker: "worker-a" },
    ]);
    expect(await episodes()).toEqual([
      { reason: "reserved_for_exit", retry_when: "block_cleared", resolved: true },
    ]);
    const signed = await db.query<{ intent_id: string; worker_id: string }>(
      `select intent_id, worker_id from execution_checkpoint
       where stage = 'signed' order by intent_id`,
    );
    expect(signed.rows).toEqual(
      [
        { intent_id: exitRun, worker_id: "worker-a" },
        { intent_id: entryRun, worker_id: "worker-b" },
      ].sort((x, y) => x.intent_id.localeCompare(y.intent_id)),
    );
    for (const worker of ["worker-a", "worker-b", "worker-a", "worker-b"]) {
      await asWorker(worker, () => runExecutorOnce(db, { now: at(400_000), clients: executor }));
    }
    expect(calls.sign.filter((call) => call.intentId === exitRun)).toHaveLength(1);
    expect(calls.authorize.filter((id) => id === exitRun)).toHaveLength(3);

    // A run that writes frozen-comparison labels without an executor candidate is not membership.
    const before = await runEvaluationOnce(db);
    const simMint = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
    await runSimulatedWorkflow(db, {
      runId: `sim:${simMint}`,
      mint: simMint,
      signature: `simsig-${simMint}`,
      wallet: TEST_SIGNER_WALLET,
      amount: 5,
      now: at(500_000),
      releaseSha: "rel011-test",
      buy: "available",
      sell: "available",
      jupiterNet: null,
    });
    const simulated = await db.query<{ stage: string; readiness: string }>(
      "select stage, readiness from completion_decision where id = $1",
      [`sim:${simMint}`],
    );
    // The simulated run writes the frozen labels; that alone must not enrol it.
    expect(simulated.rows).toEqual([{ stage: "post_graduation", readiness: "ready" }]);
    await db.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, stage, policy_version)
       values ('labels-only','labels-only-mint','','v3','ready',$1,'post_graduation','2026-11-28.3')`,
      [at(500_000)],
    );
    const after = await runEvaluationOnce(db);
    expect(after.enrolled).toBe(before.enrolled);

    // Syncing the same minute twice stores each trade event once.
    const minute = new Date("2026-12-05T12:10:00.000Z");
    for (const [i, kind] of ["pump_buy", "pump_sell", "pump_buy"].entries()) {
      await db.query(
        `insert into raw_events (signature, event_index, slot, program_id, event_kind, mint, pool, payload, byte_length, received_at)
         values ('evidence-sig', $1, 1, 'program', $2, $3, 'pool', '{}', 1, $4)`,
        [i, kind, evidenceMint, new Date(minute.getTime() + 10_000 * (i + 1))],
      );
    }
    const syncAt = new Date("2026-12-05T12:11:30.000Z");
    await syncMarketMinutes(db, syncAt, { tradesSubscribed: true });
    await syncMarketMinutes(db, syncAt, { tradesSubscribed: true });
    const evidence = await db.query<{ n: number; indexes: number[] }>(
      `select count(*)::int as n, array_agg(event_index order by event_index) as indexes
       from raw_market_evidence where mint = $1`,
      [evidenceMint],
    );
    expect(evidence.rows[0]?.n).toBe(3);
    expect(evidence.rows[0]?.indexes).toEqual([0, 1, 2]);
  });
});
