import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { readRiskMode } from "./ledger.js";
import { issueAuthorization } from "./authorizer.js";
import { inFrozenComparison } from "../evaluation/primary.js";
import { mihaoObservation, secondWaveSignal } from "../phasec/secondWave.js";
import { createPool, migrate } from "../index.js";
import {
  recordFillInventory,
  recoverDurable,
  resolvePark,
  runReconcileOnce,
  startupControlMode,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { runExecutorOnce } from "./entryQuotes.testSupport.js";
import { TEST_SIGNER_WALLET } from "./testWallet.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT } from "./pda.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const databaseName = "fomo_rel008_test";
const blockedMint = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const eligibleMint = "EGedTSu2zdFNT1k7phURksCpcwHNyxepLzSMYGApump";
const waveMint = "9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function clients(signCalls: string[]): ExecutorClients {
  return {
    signerWallet: TEST_SIGNER_WALLET,
    authorize: async (input) =>
      input.mint === TEST_SIGNER_WALLET
        ? { ok: false, reason: "refused_authorization" }
        : { ok: true, txHash: "hash-1" },
    sign: async (input) => {
      signCalls.push(input.intentId);
      if (input.intentId.startsWith("exit:")) {
        return { ok: false, signature: null, reason: "exit_blocked", submit: false };
      }
      return { ok: true, signature: "signed-not-submitted", reason: "signed", submit: false };
    },
  };
}

async function candidate(
  pool: pg.Pool,
  mint: string,
  at: Date,
  stage = "post_graduation",
): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `insert into phasec_candidate
      (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
     values ($1,$2,$3,'wallet','pass','synthetic',false,false,$1)
     returning id::text`,
    [new Date(at.getTime() - 190_000), mint, stage],
  );
  return inserted.rows[0]?.id ?? "";
}

describe.skipIf(!databaseUrl)("REL-008 executor acceptance", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    await admin.end();
  });

  it("books fills only, parks blocked work, and fails closed from the production baseline", async () => {
    expect(readRiskMode(undefined)).toBe("signing_halt");
    expect(readRiskMode("nope")).toBe("signing_halt");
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
          quotedOut: 1,
          slippageBps: 50,
          minOut: 1,
          amms: [],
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

    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = $1 and pid <> pg_backend_pid()`,
      [databaseName],
    );
    await admin.query(`drop database if exists ${databaseName}`);
    await admin.query(`create database ${databaseName}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${databaseName}`;
    const pool = createPool(url.toString());
    pools.push(pool);

    const baseline = readFileSync(path.join(root, "infra/db/production-baseline.txt"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^\d{3}_/.test(line));
    expect(baseline.at(-1)).toBe("022_sniper_created_slot");
    await pool.query(
      "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())",
    );
    for (const id of [...baseline, "022_sniper_created_slot_backfill"]) {
      await pool.query("insert into schema_migrations (id) values ($1)", [id]);
    }
    await migrate(pool);
    await migrate(pool);
    const names = (
      await pool.query<{ id: string }>("select id from schema_migrations order by id")
    ).rows.map((row) => row.id);
    for (const id of baseline) expect(names).toContain(id);
    expect(names.filter((id) => id === "022_sniper_created_slot_backfill")).toEqual([
      "022_sniper_created_slot_backfill",
    ]);
    expect(names.filter((id) => id === "035_market_evidence")).toHaveLength(1);
    expect(names.filter((id) => id === "036_startup_halt")).toHaveLength(1);
    expect(names.at(-1)).toBe("041_research_observations");
    expect(
      (await pool.query<{ mode: string }>("select mode from risk_control where id = 1")).rows[0]
        ?.mode,
    ).toBe("signing_halt");
    expect(await startupControlMode(pool)).toBe("signing_halt");
    await pool.query("update risk_control set mode = 'open' where id = 1");
    await pool.query(
      `insert into autobuy_intent (kind, mint, arm, stage, size_usd, reason, simulated, created_at)
       select 'buy', 'legacy-mint', 'primary', 'post_graduation', 1, 'legacy-' || g, 'historical', now()
       from generate_series(1, 90) g`,
    );
    await migrate(pool);
    expect(
      (await pool.query<{ mode: string }>("select mode from risk_control where id = 1")).rows[0]
        ?.mode,
    ).toBe("signing_halt");
    expect(
      Number(
        (
          await pool.query<{ n: string }>(
            "select count(*)::text as n from autobuy_intent where reason like 'legacy-%'",
          )
        ).rows[0]?.n,
      ),
    ).toBe(90);
    await pool.query("update risk_control set mode = 'open' where id = 1");
    await pool.query(
      `insert into execution_receipt (chain_event_id, intent_id, outcome, confirmed_out, fee, recorded_at)
       values ('legacy-receipt', 'legacy-intent', 'confirmed', 1, 0, now())`,
    );
    await migrate(pool);
    expect(
      (await pool.query<{ mode: string }>("select mode from risk_control where id = 1")).rows[0]
        ?.mode,
    ).toBe("open");
    await pool.query("delete from execution_receipt where chain_event_id = 'legacy-receipt'");
    await migrate(pool);
    expect(
      (await pool.query<{ mode: string }>("select mode from risk_control where id = 1")).rows[0]
        ?.mode,
    ).toBe("signing_halt");

    const now = new Date("2026-11-29T17:00:00.000Z");
    const signCalls: string[] = [];
    const executor = clients(signCalls);
    await candidate(pool, TEST_SIGNER_WALLET, now);
    await pool.query("delete from risk_control");
    expect(await startupControlMode(pool)).toBe("signing_halt");
    const missing = await runExecutorOnce(pool, { now, clients: executor });
    expect(missing.state).toBe("signing_halt");
    expect(signCalls).toEqual([]);
    await pool.query(
      "insert into risk_control (id, mode, bankroll, exit_reserve, max_fee) values (1, 'not-a-mode', 20, 5, 1)",
    );
    const invalid = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 1000),
      clients: executor,
    });
    expect(invalid.state).toBe("idle");
    expect(signCalls).toEqual([]);

    const failing = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (sql: string, params?: unknown[]) => {
            if (sql.includes("from risk_control")) throw new Error("db read failed");
            return target.query(sql, params);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as pg.Pool;
    expect(await startupControlMode(failing)).toBe("signing_halt");
    const unread = await runExecutorOnce(failing, {
      now: new Date(now.getTime() + 2000),
      clients: executor,
    });
    expect(unread.state).toBe("idle");
    expect(signCalls).toEqual([]);

    await pool.query("update risk_control set mode = 'open' where id = 1");
    const refusedId = (
      await pool.query<{ id: string }>("select id::text from phasec_candidate where mint = $1", [
        TEST_SIGNER_WALLET,
      ])
    ).rows[0]?.id;
    await pool.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'entry',5,$3)",
      [`exec:candidate:${refusedId}`, TEST_SIGNER_WALLET, now],
    );
    const refused = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 3000),
      clients: executor,
    });
    expect(refused.mint).toBe(TEST_SIGNER_WALLET);
    expect(refused.state).toBe("refused_authorization");
    expect(await holdings(pool, TEST_SIGNER_WALLET)).toEqual([]);
    expect(await sells(pool, TEST_SIGNER_WALLET)).toBe(0);
    expect(await fills(pool)).toBe(0);
    expect(await reservations(pool, TEST_SIGNER_WALLET)).toBe(0);
    const refusedCheckpoint = await pool.query<{ stage: string; outcome: string }>(
      "select stage, outcome from execution_checkpoint where intent_id = $1 order by stage",
      [`exec:candidate:${refusedId}`],
    );
    expect(refusedCheckpoint.rows.some((row) => row.stage === "signed")).toBe(false);
    expect(refusedCheckpoint.rows).toContainEqual({ stage: "failed", outcome: "rejected" });
    await recoverDurable(pool, new Date(now.getTime() + 3500));
    expect(await reservations(pool, TEST_SIGNER_WALLET)).toBe(0);
    expect(await holdings(pool, TEST_SIGNER_WALLET)).toEqual([]);
    const refusedRecovery = await pool.query<{ detail: string }>(
      "select detail from workflow_step where run_id = $1 and step = 'recovery'",
      [`recovery:exec:candidate:${refusedId}`],
    );
    expect(refusedRecovery.rows[0]?.detail).toContain("release=true");
    expect(refusedRecovery.rows[0]?.detail).toContain("replace=false");
    expect(refusedRecovery.rows[0]?.detail).toContain("keepSignature=false");

    const failMint = TOKEN_PROGRAM_ID;
    const failId = await candidate(pool, failMint, new Date(now.getTime() + 4000));
    await pool.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'entry',5,$3)",
      [`exec:candidate:${failId}`, failMint, now],
    );
    const failed = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 4000),
      clients: {
        ...executor,
        sign: async (input) => {
          signCalls.push(input.intentId);
          return { ok: false, signature: null, reason: "sign_failed", submit: false };
        },
      },
    });
    expect(failed.mint).toBe(failMint);
    expect(failed.state).toBe("sign_failed");
    expect(await holdings(pool, failMint)).toEqual([]);
    expect(await sells(pool, failMint)).toBe(0);
    expect(await reservations(pool, failMint)).toBe(0);

    const pendingId = await candidate(pool, WSOL_MINT, new Date(now.getTime() + 5000));
    await pool.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'entry',5,$3)",
      [`exec:candidate:${pendingId}`, WSOL_MINT, now],
    );
    const pending = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 5000),
      clients: executor,
    });
    expect(pending.submit).toBe(false);
    expect(pending.state).toBe("signed");
    expect(await holdings(pool, WSOL_MINT)).toEqual([]);
    expect(await sells(pool, WSOL_MINT)).toBe(0);
    expect(await fills(pool)).toBe(0);
    expect(await reservations(pool, WSOL_MINT)).toBe(1);
    const checkpoint = await pool.query<{ outcome: string }>(
      "select outcome from execution_checkpoint where intent_id = $1 and stage = 'signed'",
      [`exec:candidate:${pendingId}`],
    );
    expect(checkpoint.rows[0]?.outcome).toBe("none");

    expect(
      await recordFillInventory(pool, {
        mint: WSOL_MINT,
        runId: "fill-run",
        chainEventId: "fill-sig",
        quantity: 4,
        kind: "confirmed",
        now,
      }),
    ).toBe("recorded");
    const restarted = createPool(url.toString());
    pools.push(restarted);
    expect(
      await recordFillInventory(restarted, {
        mint: WSOL_MINT,
        runId: "fill-run",
        chainEventId: "fill-sig",
        quantity: 9,
        kind: "confirmed",
        now,
      }),
    ).toBe("duplicate");
    expect(await position(pool, WSOL_MINT)).toEqual({ holding: "confirmed", quantity: "4" });
    expect(
      await recordFillInventory(pool, {
        mint: ASSOCIATED_TOKEN_PROGRAM_ID,
        runId: "sim-run",
        chainEventId: "sim-sig",
        quantity: 2,
        kind: "simulated",
        now,
      }),
    ).toBe("recorded");
    expect(await position(pool, ASSOCIATED_TOKEN_PROGRAM_ID)).toEqual({
      holding: "simulated",
      quantity: "2",
    });
    await recordFillInventory(pool, {
      mint: WSOL_MINT,
      runId: "sim-over-confirmed",
      chainEventId: "sim-over",
      quantity: 8,
      kind: "simulated",
      now,
    });
    expect(await position(pool, WSOL_MINT)).toEqual({ holding: "confirmed", quantity: "4" });
    await pool.query(
      `insert into autobuy_intent (kind, mint, arm, stage, size_usd, quote_price, reason, simulated, created_at)
       values ('sell', $1, 'primary', 'post_graduation', 5, null, 'booked-fill', 'confirmed', $2)`,
      [WSOL_MINT, now],
    );

    await pool.query(
      `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ($1, 0, $2, 'confirmed', 1)`,
      [blockedMint, now],
    );
    await pool.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'exit',0,$3)",
      [`exit:${blockedMint}`, blockedMint, now],
    );
    const callsBefore = signCalls.length;
    const blocked = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 6000),
      clients: executor,
    });
    expect(blocked.mint).toBe(blockedMint);
    expect(blocked.state).toBe("exit_blocked");
    expect(signCalls.length).toBe(callsBefore + 1);
    const park = await pool.query<{ reason: string; retry_when: string }>(
      "select reason, retry_when from execution_park where mint = $1",
      [blockedMint],
    );
    expect(park.rows[0]).toEqual({ reason: "exit_blocked", retry_when: "block_cleared" });
    expect(await sells(pool, blockedMint)).toBe(0);
    expect(await reservations(pool, blockedMint)).toBe(0);
    await resolvePark(pool, blockedMint, new Date(now.getTime() + 6500));
    const resolvedPark = await pool.query<{ reason: string; resolved: boolean }>(
      "select reason, resolved_at is not null as resolved from execution_park where mint = $1",
      [blockedMint],
    );
    expect(resolvedPark.rows[0]).toEqual({ reason: "exit_blocked", resolved: true });
    await pool.query("update execution_park set retry_at = $2 where mint = $1", [
      blockedMint,
      new Date(0),
    ]);
    expect(
      (
        await pool.query("select 1 from execution_park where mint = $1 and resolved_at is null", [
          blockedMint,
        ])
      ).rows,
    ).toEqual([]);
    await pool.query(
      `insert into autobuy_intent (kind, mint, arm, stage, size_usd, quote_price, reason, simulated, created_at)
       values ('sell', $1, 'primary', 'post_graduation', 5, null, 'park-resolved', 'confirmed', $2)`,
      [blockedMint, now],
    );
    await candidate(pool, eligibleMint, new Date(now.getTime() + 7000));
    const progressed = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 7000),
      clients: executor,
    });
    expect(progressed.mint).toBe(eligibleMint);
    expect(signCalls.filter((id) => id === `exit:${blockedMint}`)).toHaveLength(1);
    const exitMint = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    await pool.query(
      `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ($1, 0, $2, 'confirmed', 1)`,
      [exitMint, now],
    );
    const exitSigned = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 7500),
      clients: {
        ...executor,
        sign: async (input) => {
          signCalls.push(input.intentId);
          return { ok: true, signature: "exit-sig-kept", reason: "signed", submit: false };
        },
      },
    });
    expect(exitSigned.mint).toBe(exitMint);
    expect(exitSigned.submit).toBe(false);
    const exitCheckpoint = await pool.query<{ chain_event_id: string; outcome: string }>(
      "select chain_event_id, outcome from execution_checkpoint where intent_id = $1 and stage = 'signed'",
      [`exit:${exitMint}`],
    );
    expect(exitCheckpoint.rows[0]).toEqual({ chain_event_id: "exit-sig-kept", outcome: "none" });
    const exitCalls = signCalls.filter((id) => id === `exit:${exitMint}`).length;
    await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 7600),
      clients: executor,
    });
    expect(signCalls.filter((id) => id === `exit:${exitMint}`)).toHaveLength(exitCalls);
    await recoverDurable(pool, new Date(now.getTime() + 7700));
    const exitRecovery = await pool.query<{ detail: string }>(
      "select detail from workflow_step where run_id = $1 and step = 'recovery'",
      [`recovery:exit:${exitMint}`],
    );
    expect(exitRecovery.rows[0]?.detail).toContain("replace=false");
    expect(exitRecovery.rows[0]?.detail).toContain("keepSignature=true");

    const raceMint = "ComputeBudget111111111111111111111111111111";
    const raceId = await candidate(pool, raceMint, new Date(now.getTime() + 8000));
    await pool.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ($1,'reserved','worker-a','none',$2)`,
      [`exec:candidate:${raceId}`, now],
    );
    await pool.query(
      `insert into execution_claim (intent_id, worker_id, generation, leased_until)
       values ($1, 'worker-a', 1, now() + interval '120 seconds')`,
      [`exec:candidate:${raceId}`],
    );
    process.env["WORKER_ID"] = "worker-b";
    const other = await runExecutorOnce(pool, {
      now: new Date(now.getTime() + 9000),
      clients: executor,
    });
    delete process.env["WORKER_ID"];
    expect(other.state).toBe("idle");
    expect(await reservations(pool, WSOL_MINT)).toBe(1);
    await pool.query("update risk_control set mode = 'signing_halt' where id = 1");
    await recoverDurable(pool, new Date(now.getTime() + 9000));
    expect(await reservations(pool, WSOL_MINT)).toBe(1);
    const kept = await pool.query<{ detail: string }>(
      "select detail from workflow_step where run_id = $1 and step = 'recovery'",
      [`recovery:exec:candidate:${pendingId}`],
    );
    expect(kept.rows[0]?.detail).toContain("release=false");

    const waveNow = new Date("2026-11-19T16:30:00.000Z");
    expect(secondWaveSignal(mihaoObservation(waveNow), waveNow)).toBe("breakout");
    await pool.query("update risk_control set mode = 'open' where id = 1");
    await candidate(pool, waveMint, waveNow, "second_wave");
    const wave = await runExecutorOnce(pool, { now: waveNow, clients: executor });
    expect(wave.mint).toBe(waveMint);
    expect(wave.submit).toBe(false);
    const admitted = await pool.query<{ state: string }>(
      "select state from workflow_step where mint = $1 and step = 'admission'",
      [waveMint],
    );
    expect(admitted.rows[0]?.state).toBe("ready");
    const waveStage = await pool.query<{ detail: string }>(
      "select detail from workflow_step where mint = $1 and step = 'stage'",
      [waveMint],
    );
    expect(waveStage.rows[0]?.detail).toBe("second_wave");
    expect(
      inFrozenComparison({
        stage: "second_wave",
        listVersion: "v3",
        policyVersion: "2026-11-28.3",
        readiness: "ready",
        candidateStage: "post_graduation",
        enrollmentId: "wave",
        arm: "wallet",
        enrolled: true,
      }),
    ).toBe(false);
    expect(
      inFrozenComparison({
        stage: "post_graduation",
        listVersion: null,
        policyVersion: null,
        readiness: null,
        candidateStage: "post_graduation",
        enrollmentId: null,
        arm: null,
        enrolled: false,
      }),
    ).toBe(false);
    expect(
      await recordFillInventory(pool, {
        mint: waveMint,
        runId: "exec:candidate:wave",
        chainEventId: "wave-sig",
        quantity: 3,
        kind: "simulated",
        now: waveNow,
      }),
    ).toBe("recorded");
    const waveLeg = await pool.query<{ quantity_kind: string; amount: string }>(
      "select quantity_kind, amount::text from cash_entry where chain_event_id = 'wave-sig'",
    );
    expect(waveLeg.rows[0]).toEqual({ quantity_kind: "simulated", amount: "3" });
    expect(await position(pool, waveMint)).toEqual({ holding: "simulated", quantity: "3" });
    const accounted = await pool.query<{ detail: string }>(
      "select detail from workflow_step where run_id = 'exec:candidate:wave' and step = 'accounting'",
    );
    expect(accounted.rows[0]?.detail).toBe("second_wave");
    await pool.query(
      `insert into risk_reservation
         (id, mint, purpose, amount, created_at, account)
       values ('exec:candidate:wave',$1,'entry',5,$2,'wave-settled')`,
      [waveMint, waveNow],
    );
    // The settled one was signed; the signer records that through the authorizer.
    await pool.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signer_status, signature)
       values ($1, $1, 'fixture-' || $1, 'fixture-wallet', '', 5, 0, now(), now(), 'signed', $2)`,
      ["exec:candidate:wave", "wave-sig"],
    );
    await pool.query(
      `update cash_entry
         set note = note || ' provenance=quote',
             quote_observed_at = recorded_at,
             modeled_fill_at = recorded_at
       where intent_id = 'exec:candidate:wave' and kind = 'fill'`,
    );
    await pool.query(
      `insert into simulated_quote
         (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider)
       values ('quote:exec:candidate:wave', 'exec:candidate:wave', 'wave-sig', 'fixture-wallet',
               $1, $2, 5, 3, 3, $3, $3, 'fixture', 'fixture-v1', 'test')`,
      [WSOL_MINT, waveMint, waveNow],
    );
    await pool.query(
      `insert into risk_reservation
         (id, mint, purpose, amount, created_at, account)
       values ('uncertain-wave',$1,'entry',5,$2,'wave-uncertain')`,
      [waveMint, waveNow],
    );
    await pool.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
       values ('uncertain-wave','submitted','executor','ambiguous',$1)`,
      [waveNow],
    );
    await runReconcileOnce(pool, waveNow);
    expect(await reservations(pool, waveMint)).toBe(2);
    const settled = await pool.query(
      "select purpose, amount from risk_reservation where id = 'exec:candidate:wave'",
    );
    expect(settled.rows).toEqual([{ purpose: "simulated_holding", amount: 5 }]);
    const uncertain = await pool.query(
      "select 1 from risk_reservation where id = 'uncertain-wave'",
    );
    expect(uncertain.rows).toHaveLength(1);
    expect(await position(pool, waveMint)).toEqual({ holding: "simulated", quantity: "3" });
    expect(await sells(pool, waveMint)).toBe(0);
    expect(
      Number(
        (
          await pool.query<{ n: string }>(
            "select count(*)::text as n from autobuy_intent where reason like 'legacy-%'",
          )
        ).rows[0]?.n,
      ),
    ).toBe(90);
  });
});

async function holdings(pool: pg.Pool, mint: string): Promise<unknown[]> {
  return (await pool.query("select holding from owner_position where mint = $1", [mint])).rows;
}

async function sells(pool: pg.Pool, mint: string): Promise<number> {
  const rows = await pool.query("select 1 from autobuy_intent where mint = $1 and kind = 'sell'", [
    mint,
  ]);
  return rows.rowCount ?? 0;
}

async function fills(pool: pg.Pool): Promise<number> {
  const rows = await pool.query("select 1 from cash_entry where kind = 'fill'");
  return rows.rowCount ?? 0;
}

async function reservations(pool: pg.Pool, mint: string): Promise<number> {
  const rows = await pool.query("select 1 from risk_reservation where mint = $1", [mint]);
  return rows.rowCount ?? 0;
}

async function position(
  pool: pg.Pool,
  mint: string,
): Promise<{ holding: string; quantity: string } | undefined> {
  const rows = await pool.query<{ holding: string; quantity: string }>(
    "select holding, quantity::text from owner_position where mint = $1",
    [mint],
  );
  return rows.rows[0];
}
