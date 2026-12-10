import { readFileSync } from "node:fs";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { reserveOutcomeQuote } from "./quoteBudget.js";

const url = process.env["PHASEC_TEST_DATABASE_URL"];
const database = "fomo_outcome_budget_test";
const collector = "fomo_quote_budget_test";
const stranger = "fomo_quote_untrusted_test";

describe.skipIf(!url)("durable outcome quote allowance", () => {
  const admin = createPool(url ?? "");
  let db: pg.Pool;
  let screen: pg.Pool;
  let untrusted: pg.Pool;
  let screenUrl: string;

  beforeAll(async () => {
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.query(`create database ${database}`);
    for (const role of [collector, stranger]) {
      await admin.query(`create role ${role} login password 'quote_test_only' nosuperuser`);
    }
    const target = new URL(url ?? "");
    target.pathname = `/${database}`;
    db = createPool(target.toString());
    await migrate(db);
    await db.query(`grant connect on database ${database} to ${collector}, ${stranger}`);
    await db.query(`grant usage on schema public to ${collector}, ${stranger}`);
    const sql = readFileSync(
      new URL("../../../../infra/sql/fomo-product-roles.sql", import.meta.url),
      "utf8",
    );
    const grant = sql.match(
      /GRANT EXECUTE ON FUNCTION reserve_outcome_quote\(integer, integer\) TO fomo_screen;/,
    )?.[0];
    expect(grant).toBeDefined();
    await db.query((grant ?? "").replace("fomo_screen", collector));
    // Rerunning the complete migrator must preserve counters/grants and never add direct writes.
    await migrate(db);
    target.username = collector;
    target.password = "quote_test_only";
    screenUrl = target.toString();
    screen = createPool(screenUrl);
    target.username = stranger;
    untrusted = createPool(target.toString());
  }, 120_000);

  beforeEach(async () => {
    await db.query("truncate outcome_quote_request, outcome_quote_day restart identity");
  });

  afterAll(async () => {
    await screen?.end();
    await untrusted?.end();
    await db?.end();
    // Pool.end resolves before every backend has processed its close message.
    // Let normal DROP wait for those closes; FORCE can emit an unhandled FATAL
    // to a client that is still shutting down and hide a genuinely leaked client.
    const cleanup = await admin.connect();
    try {
      // DROP also waits for a disk checkpoint. Synthetic full-suite runs can exceed
      // the application's 10s statement limit here even with no leaked clients.
      await cleanup.query("set statement_timeout = '60s'");
      await cleanup.query(`drop database if exists ${database}`);
      await cleanup.query(`drop role if exists ${collector}, ${stranger}`);
    } finally {
      cleanup.release(true);
      await admin.end();
    }
  }, 120_000);

  it("serializes competing attempts, preserves them across restart and forbids a daily reset", async () => {
    const limits = { perMinute: 24, perDay: 3 };
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () => reserveOutcomeQuote(screen, limits)),
    );
    expect(attempts.filter((r) => r.allowed)).toHaveLength(3);
    expect(attempts.filter((r) => !r.allowed).every((r) => r.reason === "daily_limit")).toBe(true);
    await screen.end();
    screen = createPool(screenUrl);
    await migrate(db);
    expect(await reserveOutcomeQuote(screen, limits)).toMatchObject({
      allowed: false,
      reason: "daily_limit",
      used: 3,
      remaining: 0,
    });
    expect(await reserveOutcomeQuote(screen, { ...limits, perDay: 4 })).toMatchObject({
      allowed: false,
      reason: "configuration_changed",
      used: 3,
    });
    const totals = await db.query("select used, denied::int from outcome_quote_day");
    expect(totals.rows).toEqual([{ used: 3, denied: 11 }]);
    const requests = await db.query("select collector from outcome_quote_request");
    expect(requests.rows).toEqual(Array.from({ length: 3 }, () => ({ collector })));
  }, 120_000);

  it("uses a rolling minute including reservations from the preceding UTC day", async () => {
    // The owner seeds a preceding-day reservation; workers cannot supply a clock or mutate it.
    await db.query(`insert into outcome_quote_day(day,minute_limit,day_limit,used)
      values((clock_timestamp() at time zone 'UTC')::date-1,2,5,1);
      insert into outcome_quote_request(day,reserved_at,collector)
      values((clock_timestamp() at time zone 'UTC')::date-1,clock_timestamp(),'previous-day')`);
    const limits = { perMinute: 2, perDay: 5 };
    expect(await reserveOutcomeQuote(screen, limits)).toMatchObject({ allowed: true, used: 1 });
    const denied = await reserveOutcomeQuote(screen, limits);
    expect(denied).toMatchObject({ allowed: false, reason: "minute_limit", used: 1 });
    expect(denied.retryAt).toBeInstanceOf(Date);
    await db.query(
      "update outcome_quote_request set reserved_at=clock_timestamp()-interval '61 seconds'",
    );
    expect(await reserveOutcomeQuote(screen, limits)).toMatchObject({ allowed: true, used: 2 });
  });

  it("refuses invalid or disabled limits without reserving a request", async () => {
    for (const limits of [
      [25, 2000],
      [24, 2001],
      [-1, 2],
      [null, 2],
    ]) {
      await expect(
        screen.query("select * from reserve_outcome_quote($1,$2)", limits),
      ).rejects.toThrow(/ceilings/);
    }
    expect(await reserveOutcomeQuote(screen, { perMinute: 0, perDay: 0 })).toMatchObject({
      allowed: false,
      reason: "daily_limit",
      used: 0,
    });
    expect(
      (await db.query("select count(*)::int as n from outcome_quote_request")).rows[0]?.n,
    ).toBe(0);
  });

  it("does not grant callers direct writes or untrusted callers function execution", async () => {
    await expect(untrusted.query("select * from reserve_outcome_quote(24,2000)")).rejects.toThrow(
      /permission denied/,
    );
    for (const statement of [
      "insert into outcome_quote_day(day,minute_limit,day_limit) values(current_date,24,2000)",
      "update outcome_quote_day set used=0",
      "delete from outcome_quote_request",
      "truncate outcome_quote_request",
      "create temp table outcome_quote_day(day date)",
    ])
      await expect(screen.query(statement)).rejects.toThrow(/permission denied/);
    const security = await db.query(
      `select proconfig from pg_proc where oid='reserve_outcome_quote(integer,integer)'::regprocedure`,
    );
    expect(security.rows[0]?.proconfig).toEqual(["search_path=pg_catalog, public, pg_temp"]);
  });
});
