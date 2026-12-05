import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { runExecutorOnce, type ExecutorClients } from "../workflow/servicePass.js";
import { createPostgresAuthorizationStore, type DurableAuthorization } from "./authorizer.js";

// REL-014: legacy reservations keep gating exposure after the upgrade, and an open exposure
// cannot be re-purposed out of the gate.
const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const WALLET = "99Fj2XCzfnUfeVwUJsirvcuNpiMw7HKe54nu4zsPye9j";
const MINT = "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf";
const OTHER = "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1";

function grant(intentId: string, mint: string): DurableAuthorization {
  return {
    intentId,
    reservationId: intentId,
    txHash: `tx-${intentId}`,
    wallet: WALLET,
    assets: ["So11111111111111111111111111111111111111112", mint],
    maxSpend: 5,
    maxFees: 0.01,
    minOut: 1,
    outputMint: mint,
    destination: WALLET,
    altPins: [],
    programs: [],
    expiresAt: Date.now() + 30_000,
    entryDeadline: Date.now() + 200_000,
    signature: null,
  };
}

describe.skipIf(!databaseUrl)("rel014 exposure integrity", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];

  afterAll(async () => {
    for (const p of pools) await p.end();
    await admin.end();
  });

  async function fresh(name: string): Promise<pg.Pool> {
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    return db;
  }

  it("keeps a pre-upgrade uncertain entry reservation gating a new run of the same mint", async () => {
    const db = await fresh("fomo_rel014_legacy");
    // A reservation and consumed grant written before the exposure columns existed.
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('exec:candidate:1', $1, 'entry', 5, now(), '')`,
      [MINT],
    );
    await db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, min_out,
          output_mint, destination, alt_pins, programs, expires_at, created_at, consumed_at)
       values ('exec:candidate:1', 'exec:candidate:1', 'tx-1', $1, '', 5, 0.01, 1, $2, $1, '', '',
         now() + interval '30 seconds', now(), now())`,
      [WALLET, MINT],
    );
    await migrate(db);
    const accounts = await db.query<{ id: string; account: string }>(
      "select id, account from risk_reservation order by id",
    );
    expect(accounts.rows).toEqual([{ id: "exec:candidate:1", account: WALLET }]);
    const store = createPostgresAuthorizationStore(db);
    // Backfilled from its authorization.
    expect(
      await store.save({
        reservation: { id: "exec:candidate:3", mint: MINT, purpose: "entry", amount: 5 },
        authorization: grant("exec:candidate:3", MINT),
      }),
    ).toBe("exposure");
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('exec:candidate:2', $1, 'entry', 5, now(), '')`,
      [OTHER],
    );
    // An account that was never mapped still blocks the mint. It is not guessed.
    expect(
      await store.save({
        reservation: { id: "exec:candidate:4", mint: OTHER, purpose: "entry", amount: 5 },
        authorization: grant("exec:candidate:4", OTHER),
      }),
    ).toBe("exposure");
    const authorizations = await db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization",
    );
    expect(authorizations.rows[0]?.n).toBe("1");
  });

  it("stops the upgrade when a legacy reservation has no unambiguous owner", async () => {
    const db = await fresh("fomo_rel014_backfill_stop");
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('legacy-unmapped', $1, 'entry', 5, now(), '')`,
      [MINT],
    );
    await expect(migrate(db)).rejects.toThrow(
      /legacy-unmapped:no_authorization[\s\S]*run the migrator again/,
    );
    const still = await db.query<{ account: string }>(
      "select account from risk_reservation where id = 'legacy-unmapped'",
    );
    expect(still.rows[0]?.account).toBe("");
    const report = await db.query<{ reason: string }>(
      "select reason from risk_reservation_backfill_report where reservation_id = 'legacy-unmapped'",
    );
    expect(report.rows[0]?.reason).toBe("no_authorization");
    // Remediated by the operator: the next run succeeds and marks the report row resolved.
    await db.query("update risk_reservation set account = $1 where id = 'legacy-unmapped'", [
      WALLET,
    ]);
    await migrate(db);
    const resolved = await db.query<{ open: string; done: string }>(
      `select count(*) filter (where resolved_at is null)::text as open,
              count(*) filter (where resolved_at is not null)::text as done
       from risk_reservation_backfill_report`,
    );
    expect(resolved.rows[0]).toEqual({ open: "0", done: "1" });
  });

  it("allows only entry to simulated_holding as a reservation purpose change", async () => {
    const db = await fresh("fomo_rel014_purpose");
    await db.query(
      `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ('exec:candidate:1', $1, 'entry', 5, now(), $2)`,
      [MINT, WALLET],
    );
    await db.query(
      `insert into cash_entry
         (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
       values ('exec:candidate:1','exec:candidate:1','fill-1','fill',5,'quantity=simulated','simulated',now())`,
    );
    for (const purpose of ["exit", "reconciliation"]) {
      await expect(
        db.query("update risk_reservation set purpose = $1 where id = 'exec:candidate:1'", [
          purpose,
        ]),
      ).rejects.toThrow(/not allowed/);
    }
    // An unsigned entry stays an entry even with a fill row: the fill is executor-written.
    await expect(
      db.query(
        "update risk_reservation set purpose = 'simulated_holding' where id = 'exec:candidate:1'",
      ),
    ).rejects.toThrow(/signed entry/);
    await db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signer_status, signature)
       values ($1, $1, 'fixture-' || $1, 'fixture-wallet', '', 5, 0, now(), now(), 'signed', $2)`,
      ["exec:candidate:1", "fixture-sig"],
    );
    await db.query(
      "update risk_reservation set purpose = 'simulated_holding' where id = 'exec:candidate:1'",
    );
    await expect(
      db.query("update risk_reservation set purpose = 'entry' where id = 'exec:candidate:1'"),
    ).rejects.toThrow(/not allowed/);
    await db.query("update risk_reservation set amount = amount where id = 'exec:candidate:1'");
    const row = await db.query<{ purpose: string }>(
      "select purpose from risk_reservation where id = 'exec:candidate:1'",
    );
    expect(row.rows[0]?.purpose).toBe("simulated_holding");
  });

  it("records a later run's halt opportunity and enrollment for a mint seen in an earlier halt", async () => {
    const db = await fresh("fomo_rel014_halt");
    await db.query("update risk_control set mode = 'signing_halt' where id = 1");
    // Halt never reaches the signer or the authorizer.
    const clients = {
      signerWallet: WALLET,
      authorize: () => Promise.reject(new Error("no authorize during a halt")),
      sign: () => Promise.reject(new Error("no sign during a halt")),
      cancel: () => Promise.reject(new Error("no cancel during a halt")),
    } as unknown as ExecutorClients;
    const insert = async (at: Date): Promise<string> => {
      const row = await db.query<{ id: string }>(
        `insert into phasec_candidate
           (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
         values ($1, $2, 'post_graduation', 'wallet', 'pass', 'rel014', false, false, $1)
         returning id::text`,
        [at, MINT],
      );
      return `exec:candidate:${row.rows[0]?.id ?? ""}`;
    };
    const runA = await insert(new Date(Date.now() - 600_000));
    expect((await runExecutorOnce(db, { now: new Date(), clients })).state).toBe("signing_halt");
    const runB = "run-b-halt";
    await db.query(
      "select qualify_run($1, 'solana', $2, now(), '2026-11-28.3', 'post_graduation')",
      [runB, MINT],
    );
    expect((await runExecutorOnce(db, { now: new Date(), clients })).state).toBe("signing_halt");
    expect((await runExecutorOnce(db, { now: new Date(), clients })).state).toBe("idle");
    const enrolled = await db.query<{ id: string }>(
      "select id from frozen_enrollment where mint = $1 order by id",
      [MINT],
    );
    expect(enrolled.rows.map((row) => row.id)).toEqual([runA, runB].sort());
    const opportunities = await db.query<{ run_id: string }>(
      "select run_id from workflow_step where step = 'opportunity' order by run_id",
    );
    expect(opportunities.rows.map((row) => row.run_id)).toEqual(
      [`opportunity:${runA}`, `opportunity:${runB}`].sort(),
    );
  });
});
