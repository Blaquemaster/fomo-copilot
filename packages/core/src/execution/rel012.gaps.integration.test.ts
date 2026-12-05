import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import {
  recordFillInventory,
  renewHeldExitLease,
  runExecutorOnce,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel } from "./message.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel012_gaps_test";

function clients(calls: string[], duringAuthorize?: () => Promise<void>): ExecutorClients {
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async (input) => {
      calls.push(`authorize:${input.purpose}:${input.intentId}`);
      await duringAuthorize?.();
      return { ok: true, txHash: `hash-${input.intentId}` };
    },
    sign: async (input) => {
      calls.push(`sign:${input.intentId}`);
      return { ok: true, signature: `sig-${input.intentId}`, reason: "signed", submit: false };
    },
    cancel: async (intentId) => {
      calls.push(`cancel:${intentId}`);
      return { ok: true };
    },
  };
}

describe.skipIf(!databaseUrl)("REL-012 remaining gaps", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool: pg.Pool | undefined;

  afterAll(async () => {
    await pool?.end();
    await admin.end();
  });

  it("rechecks the deadline and controls before signing, renews an in-flight exit lease from database time, and shares finished mints", async () => {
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
    const t0 = new Date("2026-12-05T15:00:00.000Z");
    const controlsMint = encodeBase58(accountFromLabel("gap-controls"));
    const deadlineMint = encodeBase58(accountFromLabel("gap-deadline"));
    const finishedMint = encodeBase58(accountFromLabel("gap-finished"));
    const exitMint = encodeBase58(accountFromLabel("gap-exit"));

    await db.query(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)`,
      [t0, controlsMint],
    );
    const controlCalls: string[] = [];
    const paused = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 1_000),
      clients: clients(controlCalls, async () => {
        await db.query("update risk_control set mode = 'entries_paused' where id = 1");
      }),
    });
    expect(paused.state).toBe("entries_paused");
    expect(controlCalls.filter((call) => call.startsWith("sign:"))).toEqual([]);
    await db.query(
      `update workflow_step set state = 'refused' where mint = $1 and step = 'execution'`,
      [controlsMint],
    );

    await db.query("update risk_control set mode = 'open' where id = 1");
    const deadline = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, deadlineMint],
    );
    const deadlineRun = `exec:candidate:${deadline.rows[0]?.id}`;
    const deadlineCalls: string[] = [];
    const expired = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 1_000),
      clients: clients(deadlineCalls, async () => {
        await db.query("update frozen_enrollment set entry_deadline = $2 where id = $1", [
          deadlineRun,
          t0,
        ]);
      }),
    });
    expect(expired.state).toBe("expired_unfilled");
    expect(deadlineCalls.filter((call) => call.startsWith("sign:"))).toEqual([]);
    expect(deadlineCalls).toContain(`cancel:${deadlineRun}`);

    const finished = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, finishedMint],
    );
    const finishedRun = `exec:candidate:${finished.rows[0]?.id}`;
    const finishCalls: string[] = [];
    process.env["WORKER_ID"] = "worker-a";
    const done = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 1_000),
      clients: clients(finishCalls),
    });
    delete process.env["WORKER_ID"];
    expect(done.state).toBe("signed");
    await db.query(`delete from workflow_step where mint = $1 and step = 'execution'`, [
      finishedMint,
    ]);
    await db.query(`delete from execution_checkpoint where intent_id = $1 and stage = 'reserved'`, [
      finishedRun,
    ]);
    const again: string[] = [];
    process.env["WORKER_ID"] = "worker-b";
    const blocked = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 2_000),
      clients: clients(again),
    });
    delete process.env["WORKER_ID"];
    expect(blocked.state).toBe("idle");
    expect(again).toEqual([]);
    await db.query("delete from finished_mint where mint = $1", [finishedMint]);
    process.env["WORKER_ID"] = "worker-b";
    const resumed = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 3_000),
      clients: clients(again),
    });
    delete process.env["WORKER_ID"];
    expect(resumed.mint).toBe(finishedMint);
    expect(again).toContain(`sign:${finishedRun}`);

    await recordFillInventory(db, {
      mint: exitMint,
      runId: "gap-exit-fill",
      chainEventId: "gap-exit-fill-sig",
      quantity: 3,
      kind: "confirmed",
      now: t0,
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exitCalls: string[] = [];
    const exitClients: ExecutorClients = {
      signerWallet: TEST_SIGNER_WALLET,
      authorize: async (input) => {
        exitCalls.push(`authorize:${input.intentId}`);
        return { ok: true, txHash: `hash-${input.intentId}` };
      },
      sign: async (input) => {
        exitCalls.push(`sign-start:${input.intentId}`);
        await gate;
        return { ok: true, signature: `sig-${input.intentId}`, reason: "signed", submit: false };
      },
    };
    process.env["WORKER_ID"] = "worker-a";
    const inflight = runExecutorOnce(db, { now: t0, clients: exitClients });
    const exitRun = `exit:${exitMint}`;
    for (let i = 0; i < 50 && !exitCalls.some((call) => call.startsWith("sign-start:")); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(exitCalls.some((call) => call.startsWith("sign-start:"))).toBe(true);
    const fresh = await renewHeldExitLease(db, {
      intentId: exitRun,
      workerId: "worker-a",
      generation: 1,
    });
    expect(fresh).toBe(false);
    await db.query(
      `update execution_claim set leased_until = now() + interval '80 seconds' where intent_id = $1`,
      [exitRun],
    );
    const renewed = await renewHeldExitLease(db, {
      intentId: exitRun,
      workerId: "worker-a",
      generation: 1,
    });
    expect(renewed).toBe(true);
    const extended = await db.query<{ held: boolean }>(
      `select leased_until > now() + interval '100 seconds' as held
       from execution_claim where intent_id = $1 and worker_id = 'worker-a' and generation = 1`,
      [exitRun],
    );
    expect(extended.rows[0]?.held).toBe(true);
    const lost = await renewHeldExitLease(db, {
      intentId: exitRun,
      workerId: "worker-b",
      generation: 1,
    });
    expect(lost).toBe(false);
    release();
    const finishedExit = await inflight;
    delete process.env["WORKER_ID"];
    expect(finishedExit.state).toBe("signed");
  });
});
