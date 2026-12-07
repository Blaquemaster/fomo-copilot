import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import {
  recordFillInventory,
  renewHeldExitLease,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import { authorizeIntent, createPostgresAuthorizationStore } from "./authorizer.js";
import { encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel } from "./message.js";
import { decodeBase58 } from "../ingest/base58.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel012_gaps_test";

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
    cancel: async (intentId) => {
      calls.push(`cancel:${intentId}`);
      return { ok: true };
    },
  };
}

describe.skipIf(!databaseUrl)("REL-012 review gaps", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool: pg.Pool | undefined;
  let authPool: pg.Pool | undefined;

  afterAll(async () => {
    if (pool) {
      await pool
        .query(
          `do $$ begin
             if exists (select 1 from pg_roles where rolname = 'fomo_auth_gap') then
               execute 'drop owned by fomo_auth_gap';
             end if;
           end $$`,
        )
        .catch(() => undefined);
    }
    await authPool?.end();
    await pool?.end();
    await admin.query("drop role if exists fomo_auth_gap").catch(() => undefined);
    await admin.end();
  });

  it("rechecks a jumped deadline before signing, refuses to revive an expired lease, and does not suppress an exit", async () => {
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
    await db.query(
      "update risk_control set mode = 'open', bankroll = 1000, max_fee = 5 where id = 1",
    );
    const t0 = new Date("2026-12-05T15:00:00.000Z");
    const entryMint = encodeBase58(accountFromLabel("gap-entry"));
    const exitMint = encodeBase58(accountFromLabel("gap-exit"));
    const inserted = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, entryMint],
    );
    const runId = `exec:candidate:${inserted.rows[0]?.id}`;
    let now = new Date(t0.getTime() + 190_000);
    const calls: string[] = [];
    const jumped = await runExecutorOnce(db, {
      now,
      clock: () => now,
      clients: {
        signerWallet: TEST_SIGNER_WALLET,
        authorize: async () => {
          now = new Date(t0.getTime() + 241_000);
          calls.push("authorize");
          return { ok: true, txHash: "hash-jump" };
        },
        sign: async () => {
          calls.push("sign");
          return { ok: true, signature: "sig", reason: "signed", submit: false };
        },
        cancel: async () => {
          calls.push("cancel");
          return { ok: true };
        },
      },
    });
    expect(jumped.state).toBe("expired_unfilled");
    expect(calls).toEqual(["authorize", "cancel"]);
    expect(
      (
        await db.query(
          "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
          [runId],
        )
      ).rowCount,
    ).toBe(0);

    const signed = await db.query<{ id: string }>(
      `insert into phasec_candidate
         (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [t0, encodeBase58(accountFromLabel("gap-signed"))],
    );
    const signedRun = `exec:candidate:${signed.rows[0]?.id}`;
    const signedCalls: string[] = [];
    expect(
      (
        await runExecutorOnce(db, {
          now: new Date(t0.getTime() + 190_000),
          clients: clients(signedCalls),
        })
      ).state,
    ).toBe("signed");
    expect(
      (
        await db.query(
          "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
          [signedRun],
        )
      ).rowCount,
    ).toBe(1);
    await recordFillInventory(db, {
      mint: exitMint,
      runId: "gap-exit-fill",
      chainEventId: "gap-exit-fill-sig",
      quantity: 3,
      kind: "confirmed",
      now: t0,
    });
    const exitCalls: string[] = [];
    process.env["WORKER_ID"] = "worker-b";
    const exit = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 2_000),
      clients: clients(exitCalls),
    });
    delete process.env["WORKER_ID"];
    expect(exit.mint).toBe(exitMint);
    expect(exitCalls.some((call) => call.startsWith(`sign:exit:`))).toBe(true);
    const again: string[] = [];
    const blocked = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 3_000),
      clients: clients(again),
    });
    expect(blocked.mint).not.toBe(encodeBase58(accountFromLabel("gap-signed")));
    expect(again.some((call) => call === `sign:${signedRun}`)).toBe(false);

    const exitRun = `exit:${exitMint}`;
    await db.query(
      `update execution_claim set leased_until = now() - interval '1 second', signature = null
       where intent_id = $1`,
      [exitRun],
    );
    await db.query(`delete from execution_checkpoint where intent_id = $1 and stage = 'signed'`, [
      exitRun,
    ]);
    expect(
      await renewHeldExitLease(db, { intentId: exitRun, workerId: "worker-b", generation: 1 }),
    ).toBe(false);
    process.env["WORKER_ID"] = "worker-a";
    const reclaimed = await runExecutorOnce(db, {
      now: new Date(t0.getTime() + 4_000),
      clients: clients([]),
    });
    delete process.env["WORKER_ID"];
    expect(reclaimed.mint).toBe(exitMint);

    await db
      .query(
        `do $$ begin
           if exists (select 1 from pg_roles where rolname = 'fomo_auth_gap') then
             execute 'drop owned by fomo_auth_gap';
           end if;
         end $$`,
      )
      .catch(() => undefined);
    await admin.query("drop role if exists fomo_auth_gap").catch(() => undefined);
    await db.query("create role fomo_auth_gap login password 'password1'");
    await db.query(`grant connect on database ${databaseName} to fomo_auth_gap`);
    await db.query("grant usage on schema public to fomo_auth_gap");
    await db.query("grant select on risk_control to fomo_auth_gap");
    await db.query("grant select, insert on risk_reservation to fomo_auth_gap");
    await db.query("grant select, insert, update on risk_authorization to fomo_auth_gap");
    await db.query("grant select on frozen_enrollment to fomo_auth_gap");
    await db.query("grant select on risk_reservation_audit to fomo_auth_gap");
    await db.query("grant select on exit_leg to fomo_auth_gap");
    await db.query("grant select on reference_quote to fomo_auth_gap");
    await db.query(
      "grant execute on function reserve_entry_fees(text, numeric, numeric, numeric) to fomo_auth_gap",
    );
    const enrolledAt = new Date(Date.now() - 185_000);
    await db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ('auth-role',$1,'wallet','post_graduation',$2,$3,to_timestamp(0),'v3','2026-11-28.3',true)`,
      [entryMint, enrolledAt, new Date(enrolledAt.getTime() + 180_000)],
    );
    const authUrl = new URL(url.toString());
    authUrl.username = "fomo_auth_gap";
    authUrl.password = "password1";
    authPool = createPool(authUrl.toString());
    const store = createPostgresAuthorizationStore(authPool);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    await recordTestEntryQuotes(db, { mints: [entryMint] });
    const issued = await authorizeIntent(store, {
      intentId: "auth-role",
      mint: entryMint,
      purpose: "entry",
      txMessage: buildDryRunSwap({
        wallet: accountFromLabel("wallet"),
        inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
        outputMint: decodeBase58(entryMint),
        inputTokenProgram: tokenProgram,
        outputTokenProgram: tokenProgram,
        inAmount: 1_000_000,
        quotedOut: 2_000_000,
        slippageBps: 50,
        side: "buy",
      }),
      wallet,
      at: Date.now(),
      reservationUsd: 20,
      entryDeadline: 1,
    });
    expect(issued.ok).toBe(true);
    const bound = await db.query<{ ms: string }>(
      `select (extract(epoch from entry_deadline) * 1000)::bigint::text as ms
       from risk_authorization where intent_id = 'auth-role'`,
    );
    expect(Math.abs(Number(bound.rows[0]?.ms) - (enrolledAt.getTime() + 240_000))).toBeLessThan(
      5_000,
    );
    if (!issued.ok) return;
    const consumed = await store.consume("auth-role", issued.txHash, Date.now());
    expect(consumed?.txHash).toBe(issued.txHash);
    expect(
      await store.refuse({ intentId: "auth-role", txHash: issued.txHash, disposition: "refused" }),
    ).toBe(false);
    expect(await store.recordSignature("auth-role", issued.txHash, "persisted-sig")).toBe(true);
    await db.query(
      "update risk_authorization set expires_at = now() - interval '1 hour' where intent_id = 'auth-role'",
    );
    const lookedUp = await store.replay("auth-role", issued.txHash);
    expect(lookedUp?.signature).toBe("persisted-sig");
    expect(
      (
        await authPool.query(
          "select count(*)::int as n from risk_reservation where id = 'auth-role'",
        )
      ).rows[0]?.n,
    ).toBe(1);
  });
});
