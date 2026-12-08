import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { recordFillInventory, type ExecutorClients } from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import { createPostgresAuthorizationStore, authorizeIntent } from "./authorizer.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel } from "./message.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_packet34_test";
const insideMint = encodeBase58(accountFromLabel("packet-inside"));
const outsideMint = encodeBase58(accountFromLabel("packet-outside"));
const pausedMint = encodeBase58(accountFromLabel("packet-paused"));
const ambiguousMint = encodeBase58(accountFromLabel("packet-ambiguous"));
const exitMint = encodeBase58(accountFromLabel("packet-exit"));

function clients(calls: string[]): ExecutorClients {
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async (input) => {
      calls.push(`authorize:${input.intentId}`);
      return { ok: true, txHash: `hash-${input.intentId}` };
    },
    sign: async (input) => {
      calls.push(`sign:${input.intentId}`);
      return { ok: true, signature: `sig-${input.intentId}`, reason: "signed", submit: false };
    },
  };
}

describe.skipIf(!databaseUrl)("packet 34 durable rules", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool: pg.Pool | undefined;

  afterAll(async () => {
    await pool?.end();
    await admin.end();
  });

  it("freezes the entry deadline, refuses resurrection, and fences an exit lease", async () => {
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
    const calls: string[] = [];
    const executor = clients(calls);
    const t0 = new Date("2026-12-05T12:00:00.000Z");

    const inside = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, insideMint],
    );
    const insideRun = `exec:candidate:${inside.rows[0]?.id}`;
    const opened = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 240_000),
      clients: executor,
    });
    expect(opened.state).toBe("signed");
    expect(calls).toContain(`authorize:${insideRun}`);
    const frozen = await db.query<{ t0: Date; due: Date; deadline: Date }>(
      "select t0, entry_due as due, entry_deadline as deadline from frozen_enrollment where id = $1",
      [insideRun],
    );
    const clock = frozen.rows[0];
    if (!clock) throw new Error("enrollment was not frozen");
    expect(clock.due.getTime() - clock.t0.getTime()).toBe(180_000);
    expect(clock.deadline.getTime() - clock.due.getTime()).toBe(60_000);
    await db.query(
      "update phasec_candidate set pass_at = pass_at + interval '1 hour' where id = $1",
      [inside.rows[0]?.id],
    );
    await runExecutorOnce(db, { now: new Date(t0.getTime() + 241_000), clients: executor });
    const still = await db.query<{ t0: Date }>("select t0 from frozen_enrollment where id = $1", [
      insideRun,
    ]);
    expect(still.rows[0]?.t0.getTime()).toBe(t0.getTime());
    expect(calls.filter((call) => call === `sign:${insideRun}`)).toHaveLength(1);

    const outside = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, outsideMint],
    );
    const outsideRun = `exec:candidate:${outside.rows[0]?.id}`;
    const expired = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 240_001),
      clients: executor,
    });
    expect(expired.state).toBe("expired_unfilled");
    expect(calls.some((call) => call === `authorize:${outsideRun}`)).toBe(false);
    const again = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 300_000),
      clients: executor,
    });
    expect(again.state).not.toBe("authorized");
    expect(calls.filter((call) => call === `sign:${outsideRun}`)).toEqual([]);
    const terminal = await db.query<{ execution_state: string }>(
      "select execution_state from completion_decision where id = $1",
      [outsideRun],
    );
    expect(terminal.rows[0]?.execution_state).toBe("expired_unfilled");

    const paused = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [new Date(t0.getTime() + 10_000), pausedMint],
    );
    const pausedRun = `exec:candidate:${paused.rows[0]?.id}`;
    await db.query("update risk_control set mode = 'entries_paused' where id = 1");
    const heldOpen = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 20_000),
      clients: executor,
    });
    expect(heldOpen.state).toBe("unfilled_paused");
    expect(calls.some((call) => call === `authorize:${pausedRun}`)).toBe(false);
    await db.query("update risk_control set mode = 'open' where id = 1");
    const reopened = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 21_000),
      clients: executor,
    });
    expect(reopened.state).toBe("idle");
    expect(calls.some((call) => call === `authorize:${pausedRun}`)).toBe(false);
    const stillPaused = await db.query<{ execution_state: string }>(
      "select execution_state from completion_decision where id = $1",
      [pausedRun],
    );
    expect(stillPaused.rows[0]?.execution_state).toBe("unfilled_paused");

    const ambiguous = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, ambiguousMint],
    );
    const ambiguousRun = `exec:candidate:${ambiguous.rows[0]?.id}`;
    await db.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ($1,'ambiguous','worker-a','ambiguous',$2)`,
      [ambiguousRun, t0],
    );
    const crossed = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 250_000),
      clients: executor,
    });
    expect(crossed.state).toBe("reconcile");
    expect(calls.some((call) => call === `authorize:${ambiguousRun}`)).toBe(false);

    await recordFillInventory(db, {
      mint: exitMint,
      runId: "confirmed-packet",
      chainEventId: "confirmed-packet-sig",
      quantity: 4,
      kind: "confirmed",
      now: t0,
    });
    process.env["WORKER_ID"] = "worker-a";
    await runExecutorOnce(db, { now: t0, clients: executor });
    delete process.env["WORKER_ID"];
    const lease = await db.query<{ worker_id: string; generation: string; held: boolean }>(
      `select worker_id, generation::text, leased_until > now() as held
       from execution_claim where intent_id = 'exit:${exitMint}'`,
    );
    expect(lease.rows[0]).toMatchObject({ worker_id: "worker-a", held: true });
    await db.query(
      `delete from execution_checkpoint where intent_id = 'exit:${exitMint}' and stage = 'signed'`,
    );
    await db.query(
      `update execution_claim set signature = null, leased_until = now() - interval '1 second'
       where intent_id = 'exit:${exitMint}'`,
    );
    process.env["WORKER_ID"] = "worker-b";
    await runExecutorOnce(db, { now: new Date(t0.getTime() + 1_000), clients: executor });
    delete process.env["WORKER_ID"];
    const reclaimed = await db.query<{ worker_id: string; generation: string }>(
      `select worker_id, generation::text from execution_claim where intent_id = 'exit:${exitMint}'`,
    );
    expect(reclaimed.rows[0]?.worker_id).toBe("worker-b");
    expect(Number(reclaimed.rows[0]?.generation)).toBeGreaterThan(
      Number(lease.rows[0]?.generation),
    );
    await db.query(
      `delete from execution_checkpoint where intent_id = 'exit:${exitMint}' and stage = 'signed'`,
    );
    await db.query(
      `update execution_claim
       set signature = 'already-signed', leased_until = now() - interval '1 second'
       where intent_id = 'exit:${exitMint}'`,
    );
    const beforeQty = await db.query<{ quantity: string }>(
      "select quantity::text from owner_position where mint = $1",
      [exitMint],
    );
    const exitSign = `sign:exit:${exitMint}`;
    const signsBefore = calls.filter((call) => call.startsWith(exitSign)).length;
    process.env["WORKER_ID"] = "worker-a";
    const late = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 2_000),
      clients: executor,
    });
    delete process.env["WORKER_ID"];
    expect(late.state).toBe("reconcile");
    const afterQty = await db.query<{ quantity: string }>(
      "select quantity::text from owner_position where mint = $1",
      [exitMint],
    );
    expect(afterQty.rows[0]?.quantity).toBe(beforeQty.rows[0]?.quantity);
    expect(calls.filter((call) => call.startsWith(exitSign))).toHaveLength(signsBefore);

    await db.query(
      "update risk_control set mode = 'open', bankroll = 1000, max_fee = 1000000000 where id = 1",
    );
    await db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ('packet-auth','mint-a','wallet','post_graduation', now() - interval '185 seconds', now() - interval '5 seconds',
         to_timestamp(0), 'v3', '2026-11-28.3', true)`,
    );
    const store = createPostgresAuthorizationStore(db);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    await recordTestEntryQuotes(db, { mints: ["mint-a"] });
    const issued = await authorizeIntent(store, {
      intentId: "packet-auth",
      mint: "mint-a",
      purpose: "entry",
      txMessage: buildDryRunSwap({
        wallet: accountFromLabel("wallet"),
        inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
        outputMint: accountFromLabel("mint"),
        inputTokenProgram: tokenProgram,
        outputTokenProgram: tokenProgram,
        inAmount: 1_000_000,
        quotedOut: 2_000_000,
        slippageBps: 50,
        side: "buy",
      }),
      wallet,
      at: Date.now(),
      entryDeadline: Date.now() + 600_000,
      reservationUsd: 20,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    await store.noteSigner({
      intentId: "packet-auth",
      signer: "unknown",
      signature: null,
      lastValidBlockHeight: 50,
    });
    expect(await store.consume("packet-auth", issued.txHash, Date.now(), 51)).toBeNull();
    const consumed = await store.consume("packet-auth", issued.txHash, Date.now(), 49);
    expect(consumed?.txHash).toBe(issued.txHash);
    expect(
      await store.refuse({
        intentId: "packet-auth",
        txHash: issued.txHash,
        disposition: "refused",
      }),
    ).toBe(false);
  });
});
