import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { fomoFeeUsd } from "../phasec/quote.js";
import { runEntryQuoteOnce } from "../workflow/servicePass.js";
import { createPostgresAuthorizationStore } from "./authorizer.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const W1 = "fomo_exec_r19a";
const W2 = "fomo_exec_r19b";
// "_" is a LIKE wildcard: this name matched 'fomo_exec%' without being a worker.
const LOOKALIKE = "fomo_execxr19";
const SCREEN = "fomo_screen_r19";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function roleStatements(role: string): string[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const file = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
  return file
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => new RegExp(`\\b(TO|FROM) ${role}$`).test(statement));
}

describe.skipIf(!databaseUrl)("rel019 worker identity, entry quotes and fee booking", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];
  const names: string[] = [];

  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const name of names) {
      const url = new URL(databaseUrl ?? "");
      url.pathname = `/${name}`;
      const db = createPool(url.toString());
      await db.query(`drop owned by ${W1}, ${W2}, ${LOOKALIKE}, ${SCREEN}`).catch(() => undefined);
      await db.end();
    }
    for (const role of [W1, W2, LOOKALIKE, SCREEN]) {
      await admin.query(`drop role if exists ${role}`).catch(() => undefined);
    }
    await admin.end();
  });

  async function setup(name: string): Promise<{
    db: pg.Pool;
    w1: pg.Pool;
    w2: pg.Pool;
    look: pg.Pool;
    login: (role: string) => pg.Pool;
  }> {
    await admin.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'fomo_exec') then
          create role fomo_exec nologin;
        end if;
        if not exists (select 1 from pg_roles where rolname = '${W1}') then
          create role ${W1} login password 'password1' in role fomo_exec;
        end if;
        if not exists (select 1 from pg_roles where rolname = '${W2}') then
          create role ${W2} login password 'password1' in role fomo_exec;
        end if;
        if not exists (select 1 from pg_roles where rolname = 'fomo_screen') then
          create role fomo_screen nologin;
        end if;
        if not exists (select 1 from pg_roles where rolname = '${SCREEN}') then
          create role ${SCREEN} login password 'password1' in role fomo_screen;
        end if;
        if not exists (select 1 from pg_roles where rolname = '${LOOKALIKE}') then
          create role ${LOOKALIKE} login password 'password1';
        end if;
      end $$
    `);
    names.push(name);
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    await db.query(`grant connect on database ${name} to fomo_exec, ${LOOKALIKE}`);
    await db.query(`grant usage on schema public to fomo_exec, ${LOOKALIKE}`);
    for (const statement of roleStatements("fomo_exec")) await db.query(statement);
    const login = (role: string): pg.Pool => {
      const u = new URL(url.toString());
      u.username = role;
      u.password = "password1";
      const pool = createPool(u.toString());
      pools.push(pool);
      return pool;
    };
    return { db, w1: login(W1), w2: login(W2), look: login(LOOKALIKE), login };
  }

  it("keeps workers distinct, refuses spoofed ids and direct writes, and migrate does not re-grant them", async () => {
    const { db, w1, w2, look } = await setup("fomo_rel019_identity");
    // A second migrate (every deploy) must not hand direct lease writes back.
    await migrate(db);
    const privileges = await db.query<{ claim: boolean; park: boolean; checkpoint: boolean }>(
      `select has_table_privilege($1, 'execution_claim', 'INSERT') as claim,
              has_table_privilege($1, 'execution_park', 'INSERT') as park,
              has_column_privilege($1, 'execution_checkpoint', 'worker_id', 'UPDATE') as checkpoint`,
      [W1],
    );
    expect(privileges.rows[0]).toEqual({ claim: false, park: false, checkpoint: false });
    await expect(
      w1.query(
        "insert into execution_claim (intent_id, worker_id, generation, leased_until) values ('r19-d', 'x', 9, now())",
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      w1.query(
        "insert into execution_checkpoint (intent_id, stage, worker_id, recorded_at) values ('r19-d', 'signed', 'x', now())",
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(w1.query(`set role ${W2}`)).rejects.toThrow();
    const first = await w1.query<{ ok: boolean }>("select ok from claim_execution('r19-l', null)");
    expect(first.rows[0]?.ok).toBe(true);
    const second = await w2.query<{ ok: boolean; reason: string | null }>(
      "select ok, reason from claim_execution('r19-l', null)",
    );
    expect(second.rows[0]).toEqual({ ok: false, reason: "other_worker" });
    await expect(w2.query(`select * from claim_execution('r19-l', '${W1}')`)).rejects.toThrow(
      /not the session login/,
    );
    const holder = await db.query<{ worker_id: string }>(
      "select worker_id from execution_claim where intent_id = 'r19-l'",
    );
    expect(holder.rows[0]?.worker_id).toBe(W1);
    // The name pattern no longer grants executor identity or executor functions.
    const lookalike = await db.query<{ w: boolean }>("select is_execution_worker($1) as w", [
      LOOKALIKE,
    ]);
    expect(lookalike.rows[0]?.w).toBe(false);
    await expect(look.query("select * from claim_execution('r19-x', null)")).rejects.toThrow(
      /permission denied/,
    );
  }, 120_000);

  it("has no executor path to quote evidence and records quotes only through the quote function", async () => {
    const { db, w1 } = await setup("fomo_rel019_quotes");
    const seeded = await db.query<{ n: string }>("select count(*)::text as n from reference_quote");
    expect(seeded.rows[0]?.n).toBe("0");
    const seeder = await db.query("select 1 from pg_proc where proname = 'seed_test_order'");
    expect(seeder.rowCount).toBe(0);
    await expect(
      w1.query(
        `insert into reference_quote (id, kind, input_mint, output_mint, in_amount, out_amount, request_at, response_at, provider, slippage_bps)
         values ('x', 'order', '${SOL}', 'M', '1', '1', now(), now(), 'exec', 1)`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      w1.query(
        "select record_entry_quotes('M', '200000000', now(), now(), null, null, '99900000', '5', now(), now(), null, null, 'exec')",
      ),
    ).rejects.toThrow(/permission denied/);
    // Even with the function granted, an executor session is refused.
    await db.query(
      "grant execute on function record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) to fomo_exec",
    );
    await expect(
      w1.query(
        "select record_entry_quotes('M', '200000000', now(), now(), null, null, '99900000', '5', now(), now(), null, null, 'exec')",
      ),
    ).rejects.toThrow(/does not supply quote evidence/);
    await db.query(
      "revoke execute on function record_entry_quotes(text, text, timestamptz, timestamptz, timestamptz, text, text, text, timestamptz, timestamptz, timestamptz, text, text) from fomo_exec",
    );
    // The writer refuses an order not sized from its reference, a stale request and skew.
    await expect(
      db.query(
        "select record_entry_quotes('M', '200000000', now(), now(), null, null, '99900001', '5', now(), now(), null, null, 't')",
      ),
    ).rejects.toThrow(/not sized/);
    await expect(
      db.query(
        "select record_entry_quotes('M', '200000000', now() - interval '16 seconds', now(), null, null, '99900000', '5', now(), now(), null, null, 't')",
      ),
    ).rejects.toThrow(/stale or skewed/);
    await expect(
      db.query(
        "select record_entry_quotes('M', '200000000', now(), now(), null, null, '99900000', '5', now(), now() + interval '6 seconds', null, null, 't')",
      ),
    ).rejects.toThrow(/stale or skewed/);
    const recorded = await db.query<{ id: string }>(
      "select record_entry_quotes('M', '200000000', now(), now(), null, null, '99900000', '5', now(), now(), null, null, 't') as id",
    );
    const rows = await db.query<{ kind: string; recorded_by: string; reference_id: string | null }>(
      "select kind, recorded_by, reference_id from reference_quote order by kind",
    );
    expect(rows.rows.map((row) => row.kind)).toEqual(["order", "reference"]);
    expect(rows.rows[0]?.reference_id).not.toBeNull();
    expect(rows.rows.every((row) => row.recorded_by !== W1)).toBe(true);
    // The authorizer binds a matching message and refuses one sized differently.
    const store = createPostgresAuthorizationStore(db);
    const bound = await store.boundEntry?.({
      mint: "M",
      intentId: "r19-e",
      inAmount: 99_900_000,
      minOut: 4,
    });
    expect(bound).toMatchObject({ ok: true, lamports: 99_900_000, orderId: recorded.rows[0]?.id });
    const resized = await store.boundEntry?.({
      mint: "M",
      intentId: "r19-e",
      inAmount: 100_000_000,
      minOut: 4,
    });
    expect(resized).toMatchObject({ ok: true, lamports: 99_900_000 });
    const other = await store.boundEntry?.({
      mint: "other-mint",
      intentId: "r19-e",
      inAmount: 99_900_000,
      minOut: 4,
    });
    expect(other).toEqual({ ok: false, reason: "order_quote_missing" });
    // Freshness is counted from request dispatch, not from the response time.
    await db.query(
      `insert into reference_quote (id, kind, input_mint, output_mint, in_amount, out_amount, request_at, response_at, provider, slippage_bps)
       values ('ref-old', 'reference', '${SOL}', '${USDC}', '1000000000', '200000000', now() - interval '20 seconds', now(), 'owner', 50)`,
    );
    await db.query(
      `insert into reference_quote (id, kind, input_mint, output_mint, in_amount, out_amount, request_at, response_at, provider, slippage_bps, reference_id)
       values ('ord-old', 'order', '${SOL}', 'M2', '99900000', '5', now(), now(), 'owner', 100, 'ref-old')`,
    );
    const stale = await store.boundEntry?.({
      mint: "M2",
      intentId: "r19-s",
      inAmount: 99_900_000,
      minOut: 4,
    });
    expect(stale).toEqual({ ok: false, reason: "reference_stale" });
    await expect(
      db.query("update reference_quote set out_amount = '1' where id = 'ord-old'"),
    ).rejects.toThrow(/immutable/);
  }, 120_000);

  it("books a receipt fee once, keeps the reservation, and adds sale counterfactuals without cash", async () => {
    const { db, w1 } = await setup("fomo_rel019_fees");
    await db.query("select reserve_entry_fees('r19-f', 5000, 0.95, 0.4)");
    await db.query(
      `insert into execution_receipt (chain_event_id, intent_id, outcome, confirmed_out, fee, recorded_at)
       values ('r19-rcpt', 'r19-f', 'confirmed', 10, 5125, now())`,
    );
    for (let i = 0; i < 2; i += 1) {
      await w1.query("select apply_execution_receipt('r19-rcpt')");
    }
    const fees = await db.query<{ id: string; raw: string; booked: boolean; asset: string }>(
      "select id, raw_amount::text as raw, booked, asset from fee_component where intent_id = 'r19-f' order by id",
    );
    expect(fees.rows).toEqual([
      { id: "fee:r19-f:fomo-higher", raw: "0.95", booked: false, asset: "USD" },
      { id: "fee:r19-f:fomo-lowest", raw: "0.4", booked: false, asset: "USD" },
      { id: "fee:r19-f:network", raw: "5000", booked: false, asset: "SOL" },
      { id: "fee:r19-f:network:booked", raw: "5125", booked: true, asset: "SOL" },
    ]);
    await db.query("select record_sale_counterfactual_fees('leg-1', 'outcome-1', 12.5)");
    await db.query("select record_sale_counterfactual_fees('leg-1', 'outcome-1', 12.5)");
    const sale = await db.query<{ profile: string; raw: string }>(
      "select profile, raw_amount::text as raw from fee_component where intent_id = 'leg-1' order by profile",
    );
    expect(sale.rows.map((row) => [row.profile, Number(row.raw)])).toEqual([
      ["fomo_higher", fomoFeeUsd(12.5, "solana_other")],
      ["fomo_lowest", fomoFeeUsd(12.5, "solana_lowest_fee")],
    ]);
    const cash = await db.query<{ n: string }>(
      "select count(*)::text as n from cash_entry where intent_id = 'leg-1'",
    );
    expect(cash.rows[0]?.n).toBe("0");
    for (const notional of [0.5, 4.99, 5, 20, 47.5, 47.51, 100, 190, 190.01, 1000]) {
      for (const schedule of ["solana_other", "solana_lowest_fee"] as const) {
        const sql = await db.query<{ fee: string }>("select fomo_fee_usd($1, $2)::text as fee", [
          notional,
          schedule,
        ]);
        expect(Number(sql.rows[0]?.fee)).toBeCloseTo(fomoFeeUsd(notional, schedule), 9);
      }
    }
  }, 120_000);

  it("lets the screener role run the entry quote step with only its shipped grants", async () => {
    const { db, login } = await setup("fomo_rel019_screen");
    await db.query("grant connect on database fomo_rel019_screen to fomo_screen");
    await db.query("grant usage on schema public to fomo_screen");
    for (const statement of roleStatements("fomo_screen")) await db.query(statement);
    await migrate(db);
    const screen = login(SCREEN);
    const mint = "R19ScreenMint1111111111111111111111111111111";
    const at = new Date(Date.now() - 175_000);
    await db.query(
      `insert into phasec_candidate (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1, $2, 'post_graduation', 'wallet', 'pass', 'r19', false, false, $1)`,
      [at, mint],
    );
    await db.query(
      "select qualify_run('r19-screen-run', 'solana', $1, $2, '2026-11-28.3', 'post_graduation')",
      [mint, at],
    );
    const now = new Date();
    const leg = (inAmount: string, outAmount: string) => ({
      inAmount,
      outAmount,
      requestAt: now,
      responseAt: now,
      expiresAt: null,
      providerId: null,
    });
    const provider = {
      quote: () => Promise.resolve(null),
      entry: () =>
        Promise.resolve({
          reference: leg("1000000000", "150000000"),
          order: leg("133200000", "7000000"),
          provider: "stub",
        }),
    };
    await expect(runEntryQuoteOnce(screen, provider, new Date())).resolves.toEqual({
      recorded: 1,
      refused: 0,
    });
    const recorded = await db.query<{ kind: string; recorded_by: string; in_amount: string }>(
      "select kind, recorded_by, in_amount from reference_quote order by kind",
    );
    expect(recorded.rows).toEqual([
      { kind: "order", recorded_by: SCREEN, in_amount: "133200000" },
      { kind: "reference", recorded_by: SCREEN, in_amount: "1000000000" },
    ]);
    // A fresh order is not re-requested while unused...
    await expect(runEntryQuoteOnce(screen, provider, new Date())).resolves.toEqual({
      recorded: 0,
      refused: 0,
    });
    // ...but once an authorization is bound to it, the next entry gets its own order.
    const order = await db.query<{ id: string }>(
      "select id from reference_quote where kind = 'order'",
    );
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('r19-other-domain', $1, 'entry', 5, now(), 'acct')`,
      [mint],
    );
    await db.query(
      `insert into risk_authorization (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at, created_at, order_quote_id)
       values ('r19-other-domain', 'r19-other-domain', 'h', 'acct', 'a', 133200000, 5000, now() + interval '1 minute', now(), $1)`,
      [order.rows[0]?.id],
    );
    await expect(runEntryQuoteOnce(screen, provider, new Date())).resolves.toEqual({
      recorded: 1,
      refused: 0,
    });
  }, 120_000);
});
