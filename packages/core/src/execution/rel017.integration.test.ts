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
const WSOL = "So11111111111111111111111111111111111111112";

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
          if not exists (select 1 from pg_roles where rolname = 'fomo_exec') then
            create role fomo_exec nologin;
          end if;
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} login password 'password1'${role.startsWith("fomo_exec") ? " in role fomo_exec" : ""};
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
       values ($1, $1, $2, 'acct', $7, 5, 0.01, $3, $4, 'd', '[]', '[]',
               now() + interval '1 hour', now(), $5, $6, now())`,
      [
        input.id,
        `hash-${input.id}`,
        input.minOut,
        input.mint,
        input.signed ? "signed" : "pending",
        input.signed ? `sig-${input.id}` : null,
        `${WSOL},${input.mint}`,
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
    await expect(box.exec.query("create table public.forged_exec (id text)")).rejects.toThrow(
      /permission denied/,
    );
    await expect(box.screen.query("create table public.forged_screen (id text)")).rejects.toThrow(
      /permission denied/,
    );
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
      "select record_simulated_fill('ent-u', 999, 999, 5, now(), 'r', 'm', 'p', 0, 'acct', 'in', 'out')",
      "update risk_reservation set purpose = 'simulated_holding' where id = 'ent-u'",
    ]) {
      await expect(box.exec.query(sql), sql).rejects.toThrow(denied);
    }
    await expect(box.exec.query("select record_legacy_fee('ent-u', 5)")).rejects.toThrow(
      /does not exist/,
    );
    expect(await box.exec.query("select record_legacy_fee('ent-u') as ok")).toMatchObject({
      rows: [{ ok: true }],
    });
    // What the executor still does: its zero-amount attempt marker, checkpoint ownership and
    // the admitted reservation on a position row.
    await box.exec.query(
      `insert into cash_entry (run_id, intent_id, kind, amount, note, recorded_at)
       values ('pos-h', 'pos-h', 'attempt', 0, 'held', now())`,
    );
    await expect(
      box.exec.query("update execution_checkpoint set worker_id = 'w2' where intent_id = 'ent-u'"),
    ).rejects.toThrow(/permission denied/);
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
    // A new checkpoint row, or an upsert, cannot assert a filled or submitted outcome.
    await expect(
      box.exec.query(
        `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
         values ('ent-u', 'submitted', 'w2', 'none', now())`,
      ),
    ).rejects.toThrow(/permission denied|cannot assert an outcome/);
    await expect(
      box.exec.query(
        `insert into execution_checkpoint (intent_id, stage, worker_id, chain_event_id, outcome, recorded_at)
         values ('ent-u', 'signed', 'w2', 'not-the-signature', 'none', now())
         on conflict (intent_id, stage) do update set outcome = 'filled', worker_id = excluded.worker_id`,
      ),
    ).rejects.toThrow(/stored signature|cannot assert an outcome|permission denied/);
    await box.db.query(
      `insert into execution_claim (intent_id, worker_id, leased_until, signature)
       values ('ent-u', 'holder', now() + interval '1 hour', null)`,
    );
    await expect(
      box.exec.query(
        "update execution_checkpoint set worker_id = 'thief' where intent_id = 'ent-u'",
      ),
    ).rejects.toThrow(/permission denied|live lease/);
    const before = await box.db.query<{ at: Date }>(
      "select recorded_at as at from cash_entry where intent_id = 'pos-h' and kind = 'fill'",
    );
    await expect(
      box.exec.query(
        "update execution_checkpoint set recorded_at = now() - interval '3 hours' where intent_id = 'ent-u'",
      ),
    ).rejects.toThrow(/permission denied/);
    const after = await box.db.query<{ at: Date }>(
      "select recorded_at as at from cash_entry where intent_id = 'pos-h' and kind = 'fill'",
    );
    expect(after.rows[0]?.at.toISOString()).toBe(before.rows[0]?.at.toISOString());
    // An executor-written fill with no quote stays an exposure: no holding, no proceeds.
    await box.db.query(
      "select record_fill_marker('legacy', 'fill-legacy', 10, 'simulated', 'LegMint')",
    );
    await box.db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('legacy', 'LegMint', 'entry', 5, now(), 'acct')`,
    );
    await box.db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, min_out,
          output_mint, destination, alt_pins, programs, expires_at, created_at, signer_status, signature, consumed_at)
       values ('legacy', 'legacy', 'h', 'acct', '[]', 5, 0, 1, 'LegMint', 'd', '[]', '[]',
               now() + interval '1 hour', now(), 'signed', 'sig-legacy', now())`,
    );
    expect(await box.exec.query("select book_simulated_holding('legacy') as ok")).toMatchObject({
      rows: [{ ok: false }],
    });
    const purpose = await box.db.query<{ purpose: string }>(
      "select purpose from risk_reservation where id = 'legacy'",
    );
    expect(purpose.rows[0]?.purpose).toBe("entry");
    const proceeds = await box.db.query<{ n: string }>(
      "select count(*)::text as n from cash_entry where intent_id = 'legacy' and kind = 'proceeds'",
    );
    expect(proceeds.rows[0]?.n).toBe("0");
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
    const fill = async (
      intent: string,
      outAmount: number,
      threshold: number,
      observed: string,
    ): Promise<string> => {
      const mint =
        (
          await box.db.query<{ mint: string }>("select mint from risk_reservation where id = $1", [
            intent,
          ])
        ).rows[0]?.mint ?? "missing";
      return (
        (
          await box.screen.query<{ state: string }>(
            `select record_simulated_fill($1, $2, $3, 5, ${observed}, 'jupiter', 'jupiter-quote-v1', 'test', 0, 'acct', $4, $5) as state`,
            [intent, outAmount, threshold, WSOL, mint],
          )
        ).rows[0]?.state ?? ""
      );
    };
    expect(await fill("ent-a", 80, 50, "now()")).toBe("below_signed_minimum");
    expect(await fill("ent-a", 130, 120, "now() - interval '5 minutes'")).toBe("stale_quote");
    expect(await fill("ent-a", 130, 120, "now() + interval '5 minutes'")).toBe("stale_quote");
    // A stalled worker cannot back-date a quote it fetched later by more than 15 seconds.
    expect(await fill("ent-a", 130, 120, "now() - interval '30 seconds'")).toBe("stale_quote");
    expect(await fill("ent-b", 130, 120, "now()")).toBe("not_signed");
    expect(await fill("ent-c", 130, 120, "now()")).toBe("uncertain");
    expect(await fill("missing", 130, 120, "now()")).toBe("not_an_open_entry");
    expect(await fill("ent-a", 100, 120, "now()")).toBe("quote_inconsistent");
    expect(await fill("ent-a", 130, 120, "now()")).toBe("recorded");
    expect(await fill("ent-a", 140, 130, "now()")).toBe("duplicate");
    await entry(box.db, { id: "ent-late", mint: "MintLate", signed: true, minOut: 100 });
    await box.db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ('ent-late', 'MintLate', 'wallet', 'post_graduation',
               now() - interval '10 minutes', now() - interval '7 minutes',
               now() - interval '6 minutes', 'v3', '2026-11-28.3', true)`,
    );
    expect(await fill("ent-late", 130, 120, "now()")).toBe("late_quote");
    await entry(box.db, { id: "ent-grace", mint: "MintGrace", signed: true, minOut: 1 });
    await box.db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ('ent-grace', 'MintGrace', 'wallet', 'post_graduation',
               clock_timestamp() - interval '4 minutes',
               clock_timestamp() - interval '1 minute',
               clock_timestamp() - interval '1 second', 'v3', '2026-11-28.3', true)`,
    );
    expect(await fill("ent-grace", 10, 2, "clock_timestamp() - interval '2 seconds'")).toBe(
      "late_quote",
    );
    const kept = await box.db.query<{ modeled: Date }>(
      `select modeled_fill_at as modeled from cash_entry where intent_id = 'ent-a' and kind = 'fill'`,
    );
    await box.db.query("select book_simulated_holding('ent-a')");
    const afterBook = await box.db.query<{ modeled: Date }>(
      `select modeled_fill_at as modeled from cash_entry where intent_id = 'ent-a' and kind = 'fill'`,
    );
    expect(afterBook.rows[0]?.modeled.toISOString()).toBe(kept.rows[0]?.modeled.toISOString());
    expect(
      (await box.db.query("select 1 from cash_entry where intent_id = 'ent-late'")).rowCount,
    ).toBe(0);
    await box.db.query(
      "update risk_authorization set signature = null where intent_id in ('ent-late', 'ent-grace')",
    );
    const recorded = await box.db.query<{ amount: number; fresh: boolean; quantity: number }>(
      `select c.amount::float as amount, abs(extract(epoch from now() - c.recorded_at)) < 30 as fresh,
              p.quantity::float as quantity
       from cash_entry c join owner_position p on p.mint = 'MintA'
       where c.intent_id = 'ent-a' and c.kind = 'fill'`,
    );
    // Declared primary fill: the quoted outAmount. The floor stays on the quote row.
    expect(recorded.rows).toEqual([{ amount: 130, fresh: true, quantity: 130 }]);
    const quote = await box.db.query<{
      out_amount: number;
      floor: number;
      modeled: Date;
      persisted: Date;
    }>(
      `select q.out_amount::float as out_amount, q.other_amount_threshold::float as floor,
              c.modeled_fill_at as modeled, c.recorded_at as persisted
       from simulated_quote q
       join cash_entry c on c.intent_id = q.intent_id and c.kind = 'fill'
       where q.intent_id = 'ent-a'`,
    );
    expect(quote.rows[0]?.out_amount).toBe(130);
    expect(quote.rows[0]?.floor).toBe(120);
    expect(quote.rows[0]?.modeled).toBeInstanceOf(Date);
    expect(quote.rows[0]?.persisted).toBeInstanceOf(Date);
    // The service path: only the signed, certain entry without a fill gets one.
    await entry(box.db, { id: "ent-d", mint: "MintD", signed: true, minOut: 100 });
    await box.db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ('ent-d', 'MintD', 'wallet', 'post_graduation',
               clock_timestamp() - interval '190 seconds',
               clock_timestamp() - interval '10 seconds',
               clock_timestamp() + interval '50 seconds', 'v3', '2026-11-28.3', true)`,
    );
    // Expired and unqualified entries must not keep consuming provider requests.
    await entry(box.db, { id: "ent-no-enrollment", mint: "MintUnknown", signed: true, minOut: 1 });
    await box.db.query(
      "update risk_authorization set signature = 'sig-expired' where intent_id = 'ent-late'",
    );
    const fixture = fixtureExitQuoteProvider();
    const requests: string[] = [];
    const provider = {
      ...fixture,
      async fill(input: Parameters<NonNullable<typeof fixture.fill>>[0]) {
        requests.push(input.intentId);
        return fixture.fill!(input);
      },
    };
    expect(await runFillQuoteOnce(box.screen, provider, new Date())).toEqual({
      filled: 1,
      refused: 0,
    });
    expect(await runFillQuoteOnce(box.screen, provider, new Date())).toEqual({
      filled: 0,
      refused: 0,
    });
    expect(requests).toEqual(["ent-d"]);
    const quantity = await box.db.query<{ quantity: number; out_amount: number }>(
      `select p.quantity::float as quantity, q.out_amount::float as out_amount
       from owner_position p
       join simulated_quote q on q.intent_id = 'ent-d'
       where p.mint = 'MintD'`,
    );
    expect(quantity.rows[0]?.quantity).toBe(100);
    expect(quantity.rows[0]?.out_amount).toBe(100);
  });
});
