import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { fixtureExitQuoteProvider, runFillQuoteOnce } from "../workflow/servicePass.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const EXEC_ROLE = "fomo_exec_r17";
const SCREEN_ROLE = "fomo_screen_r17";

function roleStatements(role: "fomo_exec" | "fomo_screen"): string[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const file = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
  return file
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => new RegExp(`\\b(TO|FROM) ${role}$`).test(statement));
}

describe.skipIf(!databaseUrl)("rel017 executor forgeries and the quote-backed fill", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];
  const databases: string[] = [];

  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const name of databases) {
      const url = new URL(databaseUrl ?? "");
      url.pathname = `/${name}`;
      const db = createPool(url.toString());
      await db.query(`drop owned by ${EXEC_ROLE}, ${SCREEN_ROLE}`).catch(() => undefined);
      await db.end();
    }
    await admin.query(`drop role if exists ${EXEC_ROLE}`).catch(() => undefined);
    await admin.query(`drop role if exists ${SCREEN_ROLE}`).catch(() => undefined);
    await admin.end();
  });

  async function fresh(name: string): Promise<{ db: pg.Pool; exec: pg.Pool; screen: pg.Pool }> {
    for (const role of [EXEC_ROLE, SCREEN_ROLE]) {
      await admin.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} login password 'password1';
          end if;
        end $$
      `);
    }
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    databases.push(name);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    await db.query(`grant connect on database ${name} to ${EXEC_ROLE}, ${SCREEN_ROLE}`);
    await db.query(`grant usage on schema public to ${EXEC_ROLE}, ${SCREEN_ROLE}`);
    for (const [role, renamed] of [
      ["fomo_exec", EXEC_ROLE],
      ["fomo_screen", SCREEN_ROLE],
    ] as const) {
      for (const statement of roleStatements(role)) {
        await db.query(statement.replaceAll(role, renamed));
      }
    }
    const login = (role: string): pg.Pool => {
      const u = new URL(url.toString());
      u.username = role;
      u.password = "password1";
      const pool = createPool(u.toString());
      pools.push(pool);
      return pool;
    };
    return { db, exec: login(EXEC_ROLE), screen: login(SCREEN_ROLE) };
  }

  async function entry(
    db: pg.Pool,
    input: { id: string; mint: string; signed: boolean; minOut: number },
  ): Promise<void> {
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ($1, $2, 'entry', 5, now(), 'acct')`,
      [input.id, input.mint],
    );
    await db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, min_out,
          output_mint, destination, alt_pins, programs, expires_at, created_at, signer_status,
          signature, consumed_at)
       values ($1, $1, $2, 'acct', '[]', 5, 0.01, $3, $4, 'd', '[]', '[]',
               now() + interval '1 hour', now(), $5, $6, now())`,
      [
        input.id,
        `hash-${input.id}`,
        input.minOut,
        input.mint,
        input.signed ? "signed" : "pending",
        input.signed ? `sig-${input.id}` : null,
      ],
    );
  }

  it("gives no role temporary tables and pins every function's search path with pg_temp last", async () => {
    const box = await fresh("fomo_r17_shadow");
    await expect(box.exec.query("create temp table simulated_outcome (id text)")).rejects.toThrow(
      /permission denied/,
    );
    await expect(box.screen.query("create temp table cash_entry (id text)")).rejects.toThrow(
      /permission denied/,
    );
    const loose = async (): Promise<string[]> =>
      (
        await box.db.query<{ name: string }>(
          `select p.oid::regprocedure::text as name
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
           join pg_language l on l.oid = p.prolang
           where n.nspname = 'public' and p.prokind = 'f' and l.lanname in ('plpgsql', 'sql')
             and not exists (
               select 1 from unnest(coalesce(p.proconfig, array[]::text[])) cfg
               where cfg = 'search_path=pg_catalog, public, pg_temp'
             )`,
        )
      ).rows.map((row) => row.name);
    expect(await loose()).toEqual([]);
    // An upgrade (a second migrator run) keeps it.
    await migrate(box.db);
    expect(await loose()).toEqual([]);
  });

  it("refuses executor-chosen quantities, holdings, cash rows, checkpoint outcomes and purposes", async () => {
    const box = await fresh("fomo_r17_forge");
    await box.db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('pos-h', 'HoldMint', 'simulated_holding', 5, now(), 'acct')`,
    );
    await box.db.query(
      `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ('HoldMint', 0, now(), 'simulated', 10)`,
    );
    await box.db.query(
      `insert into cash_entry (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
       values ('pos-h', 'pos-h', 'fill-h', 'fill', 10, 'quantity=simulated', 'simulated', now())`,
    );
    await entry(box.db, { id: "ent-u", mint: "UncMint", signed: true, minOut: 1 });
    await box.db.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ('ent-u', 'ambiguous', 'w1', 'ambiguous', now())`,
    );
    const denied = /permission denied|not chosen by the executor|not edited by the executor/;
    for (const sql of [
      "update owner_position set quantity = 1000000 where mint = 'HoldMint'",
      "update owner_position set holding = 'confirmed' where mint = 'HoldMint'",
      `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ('FreeMint', 0, now(), 'simulated', 500)`,
      `insert into cash_entry (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
       values ('pos-h', 'pos-h', 'fill-x', 'fill', 777, 'quantity=simulated', 'simulated', now())`,
      `insert into cash_entry (run_id, intent_id, kind, amount, note, recorded_at)
       values ('pos-h', 'pos-h', 'attempt', 5, 'x', now())`,
      "update cash_entry set recorded_at = now() - interval '3 hours' where intent_id = 'pos-h'",
      "update execution_checkpoint set stage = 'filled' where intent_id = 'ent-u'",
      "update execution_checkpoint set outcome = 'filled' where intent_id = 'ent-u'",
      "select record_fill_marker('ent-u', 'fill-u', 999, 'simulated', 'UncMint')",
      "select record_fill_marker('pos-h', 'chain-ev', 42, 'confirmed', 'OtherMint')",
      "select record_simulated_fill('ent-u', 999, now(), 'r', 'm')",
      "update risk_reservation set purpose = 'simulated_holding' where id = 'ent-u'",
    ]) {
      await expect(box.exec.query(sql), sql).rejects.toThrow(denied);
    }
    // What the executor still does: its zero-amount attempt marker, checkpoint ownership and
    // the admitted reservation on a position row.
    await box.exec.query(
      `insert into cash_entry (run_id, intent_id, kind, amount, note, recorded_at)
       values ('pos-h', 'pos-h', 'attempt', 0, 'held', now())`,
    );
    await box.exec.query(
      "update execution_checkpoint set worker_id = 'w2' where intent_id = 'ent-u'",
    );
    await box.exec.query(
      "insert into owner_position (mint, reserved, observed_at) values ('NewMint', 5, now())",
    );
    expect(await box.exec.query("select book_simulated_holding('ent-u') as ok")).toMatchObject({
      rows: [{ ok: false }],
    });
    const state = await box.db.query<{ mint: string; holding: string; quantity: number }>(
      "select mint, holding, quantity::float as quantity from owner_position order by mint",
    );
    expect(state.rows).toEqual([
      { mint: "HoldMint", holding: "simulated", quantity: 10 },
      { mint: "NewMint", holding: "none", quantity: 0 },
    ]);
    const fills = await box.db.query<{ n: string }>(
      "select count(*)::text as n from cash_entry where kind = 'fill'",
    );
    expect(fills.rows[0]?.n).toBe("1");
  });

  it("records a fill only from a fresh quote that meets the signed minimum of a signed, certain entry", async () => {
    const box = await fresh("fomo_r17_fill");
    await entry(box.db, { id: "ent-a", mint: "MintA", signed: true, minOut: 100 });
    await entry(box.db, { id: "ent-b", mint: "MintB", signed: false, minOut: 100 });
    await entry(box.db, { id: "ent-c", mint: "MintC", signed: true, minOut: 100 });
    await box.db.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ('ent-c', 'submitted', 'w1', null, now())`,
    );
    const fill = async (intent: string, quantity: number, observed: string): Promise<string> =>
      (
        await box.screen.query<{ state: string }>(
          `select record_simulated_fill($1, $2, ${observed}, 'fixture', 'fixture-v1') as state`,
          [intent, quantity],
        )
      ).rows[0]?.state ?? "";
    expect(await fill("ent-a", 50, "now()")).toBe("below_signed_minimum");
    expect(await fill("ent-a", 120, "now() - interval '5 minutes'")).toBe("stale_quote");
    expect(await fill("ent-a", 120, "now() + interval '5 minutes'")).toBe("stale_quote");
    expect(await fill("ent-b", 120, "now()")).toBe("not_signed");
    expect(await fill("ent-c", 120, "now()")).toBe("uncertain");
    expect(await fill("missing", 120, "now()")).toBe("not_an_open_entry");
    expect(await fill("ent-a", 120, "now()")).toBe("recorded");
    expect(await fill("ent-a", 130, "now()")).toBe("duplicate");
    const recorded = await box.db.query<{ amount: number; fresh: boolean; quantity: number }>(
      `select c.amount::float as amount, abs(extract(epoch from now() - c.recorded_at)) < 30 as fresh,
              p.quantity::float as quantity
       from cash_entry c join owner_position p on p.mint = 'MintA'
       where c.intent_id = 'ent-a' and c.kind = 'fill'`,
    );
    expect(recorded.rows).toEqual([{ amount: 120, fresh: true, quantity: 120 }]);
    // The service path: only the signed, certain entry without a fill gets one.
    await box.db.query("delete from cash_entry where intent_id = 'ent-a'");
    await box.db.query("delete from owner_position where mint = 'MintA'");
    expect(await runFillQuoteOnce(box.screen, fixtureExitQuoteProvider(), new Date())).toEqual({
      filled: 1,
      refused: 0,
    });
    expect(await runFillQuoteOnce(box.screen, fixtureExitQuoteProvider(), new Date())).toEqual({
      filled: 0,
      refused: 0,
    });
    const quantity = await box.db.query<{ quantity: number }>(
      "select quantity::float as quantity from owner_position where mint = 'MintA'",
    );
    expect(quantity.rows[0]?.quantity).toBe(100);
  });
});
