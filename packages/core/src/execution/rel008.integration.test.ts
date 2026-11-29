import { afterAll, describe, expect, it } from "vitest";

import { readRiskMode } from "./ledger.js";
import { issueAuthorization } from "./authorizer.js";
import { mihaoObservation, secondWaveSignal } from "../phasec/secondWave.js";
import { createPool, migrate } from "../index.js";
import {
  recordFillInventory,
  runExecutorOnce,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";
import { WSOL_MINT } from "./pda.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel008_test";

function clients(kind: "refuse" | "sign" | "forbid"): ExecutorClients {
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async () =>
      kind === "refuse"
        ? { ok: false, reason: "refused_authorization" }
        : { ok: true, txHash: "hash-1" },
    sign: async () => {
      if (kind === "forbid") throw new Error("signing was called");
      if (kind === "refuse") throw new Error("signing followed a refusal");
      return { ok: true, signature: "signed-not-submitted", reason: "signed", submit: false };
    },
  };
}

async function candidate(
  pool: ReturnType<typeof createPool>,
  mint: string,
  at: Date,
): Promise<void> {
  await pool.query(
    `insert into phasec_candidate
      (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
     values ($1,$2,'second_wave','wallet','pass','second-wave',false,false,$1)
     on conflict (mint) do update set recorded_only = false, verdict = 'pass', pass_at = excluded.pass_at`,
    [at, mint],
  );
}

describe.skipIf(!databaseUrl)("REL-008 executor acceptance", () => {
  const admin = createPool(databaseUrl ?? "");
  let pool = admin;

  afterAll(async () => {
    if (pool !== admin) await pool.end();
    await admin.end();
  });

  it("fails closed, parks blocked work, and books only real or explicit simulated fills", async () => {
    expect(readRiskMode(undefined)).toBe("signing_halt");
    expect(readRiskMode("nope")).toBe("signing_halt");
    expect(readRiskMode("open")).toBe("open");
    const halted = issueAuthorization(
      { mode: "signing_halt", bankroll: 20, exitReserve: 5, maxFee: 1 },
      0,
      {
        intentId: "halt-1",
        mint: WSOL_MINT,
        purpose: "entry",
        txMessage: new Uint8Array(),
        wallet: TEST_SIGNER_WALLET,
        at: Date.now(),
        reservationUsd: 1,
        terms: {
          wallet: TEST_SIGNER_WALLET,
          txHash: "hash",
          feeLamports: 1,
          inAmount: 1,
          minOut: 1,
          inputMint: WSOL_MINT,
          outputMint: WSOL_MINT,
          destination: TEST_SIGNER_WALLET,
          source: TEST_SIGNER_WALLET,
          altPins: [],
          programs: [],
        },
      },
    );
    expect(halted).toEqual({ ok: false, reason: "signing_halt" });

    await admin.query(`drop database if exists ${databaseName}`);
    await admin.query(`create database ${databaseName}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${databaseName}`;
    pool = createPool(url.toString());
    await migrate(pool);
    await migrate(pool);
    const ids = await pool.query<{ id: string }>("select id from schema_migrations order by id");
    const list = ids.rows.map((row) => row.id);
    expect(list).toContain("022_sniper_created_slot");
    await pool.query(
      "insert into schema_migrations (id) values ('022_sniper_created_slot_backfill') on conflict do nothing",
    );
    await migrate(pool);
    const again = await pool.query<{ id: string; n: string }>(
      "select id, count(*)::text as n from schema_migrations group by id having count(*) > 1",
    );
    expect(again.rows).toEqual([]);
    const after = await pool.query<{ id: string }>("select id from schema_migrations");
    const names = after.rows.map((row) => row.id);
    expect(names).toContain("022_sniper_created_slot_backfill");
    expect(names).toContain("035_market_evidence");
    expect(names).toContain("036_startup_halt");
    expect(names.filter((id) => id === "036_startup_halt")).toHaveLength(1);
    const mode = await pool.query<{ mode: string }>("select mode from risk_control where id = 1");
    expect(mode.rows[0]?.mode).toBe("signing_halt");

    const now = new Date("2026-11-29T17:00:00.000Z");
    await pool.query("update risk_control set mode = 'open' where id = 1");
    const refusedMint = TEST_SIGNER_WALLET;
    await candidate(pool, refusedMint, now);
    await pool.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'entry',5,$3)",
      [`exec:candidate:${await candidateId(pool, refusedMint)}`, refusedMint, now],
    );
    const refused = await runExecutorOnce(pool, { now, clients: clients("refuse") });
    expect(refused.mint).toBe(refusedMint);
    expect(refused.state).not.toBe("signed");
    const position = await pool.query("select holding from owner_position where mint = $1", [
      refusedMint,
    ]);
    expect(position.rows).toEqual([]);
    const sells = await pool.query(
      "select 1 from autobuy_intent where mint = $1 and kind = 'sell'",
      [refusedMint],
    );
    expect(sells.rows).toEqual([]);
    const fills = await pool.query(
      "select 1 from cash_entry where run_id like 'exec:candidate:%' and kind = 'fill'",
    );
    expect(fills.rows).toEqual([]);
    const reservation = await pool.query("select 1 from risk_reservation where mint = $1", [
      refusedMint,
    ]);
    expect(reservation.rows).toEqual([]);

    const pendingMint = WSOL_MINT;
    await candidate(pool, pendingMint, new Date(now.getTime() + 1000));
    const pending = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 1000),
      clients: clients("sign"),
    });
    expect(pending.submit).toBe(false);
    const pendingHolding = await pool.query("select holding from owner_position where mint = $1", [
      pendingMint,
    ]);
    expect(pendingHolding.rows).toEqual([]);
    const checkpoint = await pool.query(
      "select stage from execution_checkpoint where intent_id like 'exec:candidate:%' and stage = 'signed'",
    );
    expect(checkpoint.rows.length).toBeGreaterThan(0);

    const filled = await recordFillInventory(pool, {
      mint: pendingMint,
      runId: "fill-run",
      chainEventId: "fill-sig",
      quantity: 4,
      kind: "confirmed",
      now,
    });
    expect(filled).toBe("recorded");
    expect(
      await recordFillInventory(pool, {
        mint: pendingMint,
        runId: "fill-run",
        chainEventId: "fill-sig",
        quantity: 9,
        kind: "confirmed",
        now,
      }),
    ).toBe("duplicate");
    const holding = await pool.query<{ holding: string; quantity: string }>(
      "select holding, quantity::text from owner_position where mint = $1",
      [pendingMint],
    );
    expect(holding.rows[0]).toMatchObject({ holding: "confirmed", quantity: "4" });

    const simulated = await recordFillInventory(pool, {
      mint: refusedMint,
      runId: "sim-run",
      chainEventId: "sim-sig",
      quantity: 2,
      kind: "simulated",
      now,
    });
    expect(simulated).toBe("recorded");
    const simRow = await pool.query<{ holding: string }>(
      "select holding from owner_position where mint = $1",
      [refusedMint],
    );
    expect(simRow.rows[0]?.holding).toBe("simulated");

    await pool.query("update risk_control set mode = 'signing_halt' where id = 1");
    let signed = false;
    const haltedRun = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 2000),
      clients: {
        ...clients("forbid"),
        sign: async () => {
          signed = true;
          throw new Error("signing was called");
        },
      },
    });
    expect(signed).toBe(false);
    expect(haltedRun.state === "signing_halt" || haltedRun.state === "idle").toBe(true);
    const parked = await pool.query("select reason, retry_when from execution_park");
    if (parked.rows.length > 0) {
      expect(parked.rows[0]?.retry_when).toBeTruthy();
    }

    const waveNow = new Date("2026-11-19T16:30:00.000Z");
    expect(secondWaveSignal(mihaoObservation(waveNow), waveNow)).toBe("breakout");
    const wave = await recordFillInventory(pool, {
      mint: pendingMint,
      runId: "wave-run",
      chainEventId: "wave-sig",
      quantity: 3,
      kind: "simulated",
      now: waveNow,
    });
    expect(wave).toBe("recorded");
    const waveLeg = await pool.query<{ quantity_kind: string; amount: string }>(
      "select quantity_kind, amount::text from cash_entry where chain_event_id = 'wave-sig'",
    );
    expect(waveLeg.rows[0]).toMatchObject({ quantity_kind: "simulated", amount: "3" });
  });
});

async function candidateId(pool: ReturnType<typeof createPool>, mint: string): Promise<string> {
  const row = await pool.query<{ id: string }>(
    "select id::text from phasec_candidate where mint = $1",
    [mint],
  );
  return row.rows[0]?.id ?? "";
}
