import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { spendableCash } from "../phasec/review3.js";
import {
  admitQualifiedCandidate,
  openEntryRun,
  recordFillInventory,
  reserveExitLeg,
  recordSimulatedOutcome,
  settleSimulatedExit,
  settleSimulatedOutcome,
  settleSimulatedFills,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import { accountFromLabel } from "./message.js";
import {
  authorizeIntent,
  createPostgresAuthorizationStore,
  startAuthorizer,
} from "./authorizer.js";
import { serviceExposureConfig } from "./exposure.js";
import { startIsolatedSigner } from "./signer.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const AUTH_ROLE = "fomo_auth_p37";
const EXEC_ROLE = "fomo_exec_p37";
const WSOL = "So11111111111111111111111111111111111111112";
const MINTS = [
  "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf",
  "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1",
  "GSpJ2VBBbQQTbaw7fp1uXdEKphxrGD98bYmP1ZYfuN69",
  encodeBase58(accountFromLabel("packet37-mint")),
];

function walletKey(): {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  wallet: string;
} {
  const pair = generateKeyPairSync("ed25519");
  const der = createPublicKey(pair.privateKey).export({ type: "spki", format: "der" });
  return {
    privateKey: pair.privateKey,
    wallet: encodeBase58(new Uint8Array(der.subarray(der.length - 32))),
  };
}

async function bindQuote(db: pg.Pool, intent: string): Promise<void> {
  const row = await db.query<{
    signature: string;
    wallet: string;
    mint: string;
    max_spend: number;
    amount: number;
  }>(
    `select a.signature, a.wallet, r.mint, a.max_spend::float as max_spend, c.amount::float as amount
     from risk_authorization a
     join risk_reservation r on r.id = a.intent_id
     join cash_entry c on c.intent_id = a.intent_id and c.kind = 'fill'
     where a.intent_id = $1`,
    [intent],
  );
  const got = row.rows[0];
  if (!got?.signature) throw new Error("quote binding requires the signed entry");
  await db.query(
    `insert into simulated_quote
       (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
        other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider, fee_amount)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9, now(), now(), 'fixture', 'fixture-v1', 'test', 0)`,
    [
      `quote:${intent}`,
      intent,
      got.signature,
      got.wallet,
      WSOL,
      got.mint,
      got.max_spend,
      got.amount,
      got.amount,
    ],
  );
  await db.query(
    `update cash_entry
        set note = note || ' provenance=quote',
            quote_observed_at = recorded_at,
            modeled_fill_at = recorded_at
      where intent_id = $1 and kind = 'fill'`,
    [intent],
  );
}

function buyMessage(wallet: string, mint: string): Uint8Array {
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  return buildDryRunSwap({
    wallet: decodeBase58(wallet),
    inputMint: decodeBase58(WSOL),
    outputMint: decodeBase58(mint),
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: 1_000_000,
    quotedOut: 1_000_000,
    slippageBps: 50,
    side: "buy",
  });
}

function sellMessage(wallet: string, mint: string, quantity: number): Uint8Array {
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  return buildDryRunSwap({
    wallet: decodeBase58(wallet),
    inputMint: decodeBase58(mint),
    outputMint: decodeBase58(WSOL),
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: quantity,
    quotedOut: quantity,
    slippageBps: 50,
    side: "sell",
  });
}

function roleStatements(role: "fomo_auth" | "fomo_exec"): string[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const file = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
  return file
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => new RegExp(`\\b(TO|FROM) ${role}$`).test(statement));
}

async function post(url: string, body: unknown): Promise<{ ok: boolean; reason?: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: "Bearer at", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json() as Promise<{ ok: boolean; reason?: string }>;
}

async function quoteExit(
  db: pg.Pool,
  exec: pg.Pool,
  input: {
    positionId: string;
    legId: string;
    mint: string;
    quantity: number;
    proceeds: number;
    fee: number;
    key: string;
  },
): Promise<string> {
  await db.query(
    `insert into exit_leg (id, position_id, mint, quantity, state)
     values ($1, $2, $3, $4, 'signed')
     on conflict (id) do nothing`,
    [input.legId, input.positionId, input.mint, input.quantity],
  );
  await db.query(
    `update risk_authorization a set
       bound_position = leg.position_id,
       bound_leg = leg.id,
       bound_quantity = a.max_spend,
       bound_mint = split_part(a.assets, ',', 1),
       bound_domain = r.execution_domain,
       bound_account = a.wallet
     from exit_leg leg
     join risk_reservation r on r.id = leg.position_id
     where a.intent_id = $1 and leg.id = a.intent_id and a.signature is not null
       and a.max_spend = leg.quantity
       and split_part(a.assets, ',', 1) = leg.mint
       and a.wallet = r.account`,
    [input.legId],
  );
  const now = new Date();
  const recorded = await recordSimulatedOutcome(db, {
    outcomeId: `outcome-${input.key}`,
    positionId: input.positionId,
    legId: input.legId,
    domain: "simulated:primary",
    chain: "solana",
    account:
      (
        await db.query<{ account: string }>("select account from risk_reservation where id = $1", [
          input.positionId,
        ])
      ).rows[0]?.account ?? "",
    quote: {
      quantity: input.quantity,
      proceeds: input.proceeds,
      fee: input.fee,
      observedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      route: "fixture",
      modelVersion: "sim-1",
    },
    now,
  });
  if (!("outcomeId" in recorded)) throw new Error(recorded.unresolved);
  expect(await settleSimulatedOutcome(exec, recorded.outcomeId)).toBe(true);
  return recorded.outcomeId;
}

describe.skipIf(!databaseUrl)("packet 37 execution lifecycle", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];
  const databases: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const close of closers) await close();
    for (const name of databases) {
      const url = new URL(databaseUrl ?? "");
      url.pathname = `/${name}`;
      const db = createPool(url.toString());
      await db.query(`drop owned by ${AUTH_ROLE}, ${EXEC_ROLE}`).catch(() => undefined);
      await db.end();
    }
    for (const p of pools) await p.end();
    await admin.query(`drop role if exists ${AUTH_ROLE}`).catch(() => undefined);
    await admin.query(`drop role if exists ${EXEC_ROLE}`).catch(() => undefined);
    await admin.end();
  });

  async function fresh(name: string): Promise<{ db: pg.Pool; exec: pg.Pool; auth: pg.Pool }> {
    for (const role of [AUTH_ROLE, EXEC_ROLE]) {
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
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    databases.push(name);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    await db.query(
      "update risk_control set mode = 'open', bankroll = 1000, exit_reserve = 5, max_fee = 1000000000 where id = 1",
    );
    await db.query(`grant connect on database ${name} to ${AUTH_ROLE}, ${EXEC_ROLE}`);
    await db.query(`grant usage on schema public to ${AUTH_ROLE}, ${EXEC_ROLE}`);
    for (const role of ["fomo_auth", "fomo_exec"] as const) {
      const renamed = role === "fomo_auth" ? AUTH_ROLE : EXEC_ROLE;
      for (const statement of roleStatements(role)) {
        await db.query(statement.replaceAll(role, renamed));
      }
    }
    const authUrl = new URL(url.toString());
    authUrl.username = AUTH_ROLE;
    authUrl.password = "password1";
    const execUrl = new URL(url.toString());
    execUrl.username = EXEC_ROLE;
    execUrl.password = "password1";
    const auth = createPool(authUrl.toString());
    const exec = createPool(execUrl.toString());
    pools.push(auth, exec);
    return { db, exec, auth };
  }

  async function spendable(db: pg.Pool, intentId?: string): Promise<number> {
    const params = intentId ? [intentId] : [];
    const andIntent = intentId ? "and intent_id = $1" : "";
    const reservations = await db.query<{ id: string; purpose: string; amount: number }>(
      `select id, purpose, amount::float as amount from risk_reservation ${intentId ? "where id = $1" : ""}`,
      params,
    );
    const costs = await db.query<{ intentId: string; amount: number }>(
      `select intent_id as "intentId", amount::float as amount from cash_entry where kind = 'cost' ${andIntent}`,
      params,
    );
    const proceeds = await db.query<{ intentId: string; amount: number }>(
      `select intent_id as "intentId", amount::float as amount from cash_entry where kind = 'proceeds' ${andIntent}`,
      params,
    );
    const fees = await db.query<{ intentId: string; amount: number }>(
      `select intent_id as "intentId", amount::float as amount from cash_entry where kind = 'fee' ${andIntent}`,
      params,
    );
    return spendableCash({
      bankroll: 1000,
      reservations: reservations.rows,
      costs: costs.rows,
      proceeds: proceeds.rows,
      fees: fees.rows,
    });
  }

  it("runs admission, funding, settlement, and a later enrollment under the shipped roles", async () => {
    const box = await fresh("fomo_p37_life");
    const { wallet, privateKey } = walletKey();
    const funded = {
      getBalanceLamports: () => Promise.resolve(5_000_000),
      getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 9 }),
    };
    const unknown = {
      getBalanceLamports: () => Promise.resolve(null),
      getBalance: () => Promise.resolve(null),
    };
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: funded,
    });
    closers.push(() => authorizer.close());
    const lifeSigner = await startIsolatedSigner({
      token: "st",
      authorizerUrl: authorizer.url,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
    });
    closers.push(() => lifeSigner.close());
    const signWith = async (intentId: string, message: Uint8Array): Promise<string> => {
      const response = await fetch(`${lifeSigner.url}/sign`, {
        method: "POST",
        headers: { authorization: "Bearer st", "content-type": "application/json" },
        body: JSON.stringify({
          intentId,
          txMessageBase64: Buffer.from(message).toString("base64"),
        }),
      });
      const body = (await response.json()) as { signature: string | null };
      expect(body.signature).toBeTruthy();
      return body.signature ?? "";
    };
    // The settlement event is the signature of the authorized exit, recorded by the authorizer.
    const exitSigned = async (mint: string, quantity: number): Promise<string> => {
      const intentId = `exit:${mint}`;
      const message = sellMessage(wallet, mint, quantity);
      const issued = await post(`${authorizer.url}/authorize`, {
        intentId,
        mint,
        purpose: "exit",
        txMessageBase64: Buffer.from(message).toString("base64"),
        wallet,
        reservationUsd: 0,
      });
      expect(issued.ok).toBe(true);
      return signWith(intentId, message);
    };
    const authorizerStore = createPostgresAuthorizationStore(box.auth);
    // The authorizer's own view: bankroll less what it counts as committed.
    const authorizerSpendable = async (): Promise<number> =>
      1000 - (await authorizerStore.reservedTotal());
    const previous = process.env["EXECUTION_DOMAIN"];
    process.env["EXECUTION_DOMAIN"] = "simulated:alpha";
    const configured = serviceExposureConfig();
    delete process.env["EXECUTION_DOMAIN"];
    if (previous !== undefined) process.env["EXECUTION_DOMAIN"] = previous;
    expect(configured.executionDomain).toBe("simulated:alpha");

    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const denied = await post(`${authorizer.url}/authorize`, {
      intentId: "no-funds",
      mint: MINTS[0],
      purpose: "entry",
      txMessageBase64: Buffer.from(buyMessage(wallet, MINTS[0] ?? "")).toString("base64"),
      wallet,
      reservationUsd: 20,
      ready: true,
      executionDomain: "escape",
    });
    // This authorizer is funded, so the ready flag is irrelevant and the domain stays the server's.
    // Admitted 185 s ago, so the entry is inside its window (due at T0+180s).
    await admitQualifiedCandidate(box.db, {
      mint: MINTS[0] ?? "",
      at: new Date(Date.now() - 185_000),
    });
    const opened = await openEntryRun(box.exec, MINTS[0] ?? "");
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const issued = await post(`${authorizer.url}/authorize`, {
      intentId: opened.runId,
      mint: MINTS[0],
      purpose: "entry",
      txMessageBase64: Buffer.from(buyMessage(wallet, MINTS[0] ?? "")).toString("base64"),
      wallet,
      reservationUsd: 20,
      ready: true,
      executionDomain: "escape",
    });
    expect(denied).toEqual({ ok: false, reason: "entry_deadline_missing" });
    expect(issued.ok).toBe(true);
    await signWith(opened.runId, buyMessage(wallet, MINTS[0] ?? ""));
    const domain = await box.db.query<{ execution_domain: string; slot: string | null }>(
      "select execution_domain, fee_slot::text as slot from risk_reservation r join risk_authorization a on a.intent_id = r.id where r.id = $1",
      [opened.runId],
    );
    expect(domain.rows[0]?.execution_domain).toBe("simulated:primary");
    expect(domain.rows[0]?.slot).toBe("9");
    await expect(
      box.exec.query(
        `insert into frozen_enrollment
           (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
         values ($1,$2,'wallet','post_graduation', now() + interval '10 days', now(), now(), 'v3', '2026-11-28.3', true)`,
        [`${opened.runId}:forged`, MINTS[0]],
      ),
    ).rejects.toThrow(/permission denied/);
    const clocks = await box.db.query<{ id: string; t0: Date }>(
      "select id, t0 from frozen_enrollment where mint = $1 order by id",
      [MINTS[0]],
    );
    expect(clocks.rows).toHaveLength(1);
    expect(clocks.rows[0]?.t0.getTime()).toBe(opened.t0.getTime());

    // The fill stands in for the quote service (owner fixture). The executor cannot record one.
    await recordFillInventory(box.db, {
      mint: MINTS[0] ?? "",
      runId: opened.runId,
      chainEventId: "fill-open",
      quantity: 10,
      kind: "simulated",
      now: new Date(),
    });
    await bindQuote(box.db, opened.runId);
    expect(await settleSimulatedFills(box.exec, new Date())).toBe(1);
    expect(await spendable(box.db, opened.runId)).toBe(980);
    expect(await authorizerSpendable()).toBe(980);
    await box.db.query(
      `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
       values ($1,'execution',$2,'requested','close_requested',now())
       on conflict (run_id, step) do nothing`,
      [`close:${opened.runId}`, MINTS[0]],
    );
    expect(await spendable(box.db, opened.runId)).toBe(980);
    const stillHeld = await box.db.query(
      "select 1 from risk_reservation where id = $1 and purpose = 'simulated_holding'",
      [opened.runId],
    );
    expect(stillHeld.rowCount).toBe(1);

    const book = async (mint: string, event: string) => {
      const at = new Date(Date.now() - 185_000);
      await admitQualifiedCandidate(box.db, { mint, at });
      const run = await openEntryRun(box.exec, mint);
      await recordTestEntryQuotes(box.db, { mints: [mint] });
      const result = await post(`${authorizer.url}/authorize`, {
        intentId: run.runId,
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
        wallet,
        reservationUsd: 20,
        ready: true,
      });
      expect(result.ok).toBe(true);
      await signWith(run.runId, buyMessage(wallet, mint));
      // The fill stands in for the quote service (owner fixture). The executor cannot record one.
      await recordFillInventory(box.db, {
        mint,
        runId: run.runId,
        chainEventId: `fill-${event}`,
        quantity: 10,
        kind: "simulated",
        now: at,
      });
      await bindQuote(box.db, run.runId);
      expect(await settleSimulatedFills(box.exec, at)).toBe(1);
      expect(await spendable(box.db, run.runId)).toBe(980);
      return run.runId;
    };

    const fullLoss = await book(MINTS[1] ?? "", "loss");
    await expect(
      settleSimulatedExit(box.exec, {
        intentId: fullLoss,
        eventId: "exit-loss",
        proceeds: 1_000_000,
        fee: 0,
        quantity: 10,
      }),
    ).rejects.toThrow(/forged proceeds/);
    await exitSigned(MINTS[1] ?? "", 10);
    const lossOutcome = await quoteExit(box.db, box.exec, {
      positionId: fullLoss,
      legId: `exit:${MINTS[1]}`,
      mint: MINTS[1] ?? "",
      quantity: 10,
      proceeds: 15,
      fee: 3,
      key: "loss",
    });
    expect(lossOutcome).toBeTruthy();
    expect(await spendable(box.db, fullLoss)).toBe(992);
    // 980 for the still-open first holding, less the $8 loss: the authorizer counts it.
    expect(await authorizerSpendable()).toBe(972);
    const again = createPool(
      (() => {
        const url = new URL(databaseUrl ?? "");
        url.pathname = "/fomo_p37_life";
        url.username = EXEC_ROLE;
        url.password = "password1";
        return url.toString();
      })(),
    );
    pools.push(again);
    expect(await settleSimulatedOutcome(again, "outcome-loss")).toBe(true);
    expect(await spendable(box.db, fullLoss)).toBe(992);
    expect(await authorizerSpendable()).toBe(972);
    const proceeds = await box.db.query(
      "select 1 from cash_entry where chain_event_id = 'outcome-loss' and kind = 'proceeds'",
    );
    expect(proceeds.rowCount).toBe(1);

    const fullGain = await book(MINTS[2] ?? "", "gain");
    await exitSigned(MINTS[2] ?? "", 10);
    await quoteExit(box.db, box.exec, {
      positionId: fullGain,
      legId: `exit:${MINTS[2]}`,
      mint: MINTS[2] ?? "",
      quantity: 10,
      proceeds: 30,
      fee: 2,
      key: "gain",
    });
    expect(await spendable(box.db, fullGain)).toBe(1008);
    expect(await authorizerSpendable()).toBe(980);

    const partial = await book(MINTS[3] ?? "", "part");
    await exitSigned(MINTS[3] ?? "", 4);
    await quoteExit(box.db, box.exec, {
      positionId: partial,
      legId: `exit:${MINTS[3]}`,
      mint: MINTS[3] ?? "",
      quantity: 4,
      proceeds: 8,
      fee: 2,
      key: "part",
    });
    expect(await spendable(box.db, partial)).toBe(986);
    // Two open $20 holdings, the realized -$8 and +$8, and the partial's +$6.
    expect(await authorizerSpendable()).toBe(966);
    const qty = await box.db.query<{ quantity: number }>(
      "select quantity::float as quantity from owner_position where mint = $1",
      [MINTS[3]],
    );
    expect(qty.rows[0]?.quantity).toBe(6);
    const kept = await box.db.query(
      "select 1 from risk_reservation where id = $1 and purpose = 'simulated_holding'",
      [partial],
    );
    expect(kept.rowCount).toBe(1);

    await expect(
      box.exec.query("delete from risk_reservation where id = $1", [partial]),
    ).rejects.toThrow(/permission denied/);
    const audits = await box.db.query<{ n: string }>(
      "select count(*)::text as n from risk_reservation_audit where reservation_id = $1",
      [fullLoss],
    );
    expect(Number(audits.rows[0]?.n)).toBeGreaterThan(0);

    const beforeLater = await box.db.query<{ n: string }>(
      "select count(*)::text as n from frozen_enrollment where mint = $1",
      [MINTS[0]],
    );
    const later = await openEntryRun(box.exec, MINTS[0] ?? "");
    const candidates = await box.db.query<{ n: string }>(
      "select count(*)::text as n from phasec_candidate where mint = $1",
      [MINTS[0]],
    );
    const afterLater = await box.db.query<{ n: string }>(
      "select count(*)::text as n from frozen_enrollment where mint = $1",
      [MINTS[0]],
    );
    expect(candidates.rows[0]?.n).toBe("1");
    // The executor cannot add another enrollment row. The original qualification time stays.
    expect(later.runId).toBe(opened.runId);
    expect(afterLater.rows[0]?.n).toBe(beforeLater.rows[0]?.n);
    expect(later.t0.getTime()).toBe(opened.t0.getTime());

    const staleAt = new Date(Date.now() - 300_000);
    await admitQualifiedCandidate(box.db, { mint: MINTS[1] ?? "", at: staleAt });
    // MINTS[1] was already admitted, so its qualification stays at the first pass.
    const freshMint = encodeBase58(accountFromLabel("packet37-stale"));
    await admitQualifiedCandidate(box.db, { mint: freshMint, at: staleAt });
    const staleRun = await openEntryRun(box.exec, freshMint);
    expect(staleRun.t0.getTime()).toBe(staleAt.getTime());
    await recordTestEntryQuotes(box.db, { mints: [freshMint] });
    const revived = await authorizeIntent(createPostgresAuthorizationStore(box.auth), {
      intentId: staleRun.runId,
      mint: freshMint,
      purpose: "entry",
      txMessage: buyMessage(wallet, freshMint),
      wallet,
      at: Date.now(),
      reservationUsd: 20,
      entryDeadline: Date.now() + 600_000,
    });
    expect(revived).toEqual({ ok: false, reason: "entry_deadline" });

    const blind = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: unknown,
    });
    closers.push(() => blind.close());
    await recordTestEntryQuotes(box.db, { mints: [freshMint] });
    const blocked = await post(`${blind.url}/authorize`, {
      intentId: "blind-entry",
      mint: freshMint,
      purpose: "entry",
      txMessageBase64: Buffer.from(buyMessage(wallet, freshMint)).toString("base64"),
      wallet,
      reservationUsd: 20,
      ready: true,
    });
    expect(blocked).toEqual({ ok: false, reason: "fee_funding_unknown" });
    const blindRow = await box.db.query(
      "select 1 from risk_authorization where intent_id = 'blind-entry'",
    );
    expect(blindRow.rowCount).toBe(0);

    const queued = await fresh("fomo_p37_uncertain");
    const signer = walletKey();
    const gate = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(queued.auth),
      feeFunding: funded,
    });
    closers.push(() => gate.close());
    const firstMint = encodeBase58(accountFromLabel("packet37-uncertain"));
    const otherMint = encodeBase58(accountFromLabel("packet37-other"));
    const openedAt = new Date(Date.now() - 190_000);
    await admitQualifiedCandidate(queued.db, { mint: firstMint, at: openedAt });
    await admitQualifiedCandidate(queued.db, {
      mint: otherMint,
      at: new Date(openedAt.getTime() + 1_000),
    });
    let txHash = "";
    let firstIntent = "";
    let consumed = false;
    const clients: ExecutorClients = {
      signerWallet: signer.wallet,
      authorize: async (input) => {
        if (!firstIntent) firstIntent = input.intentId;
        const result = (await post(`${gate.url}/authorize`, {
          ...input,
          ready: true,
          executionDomain: "escape",
        })) as { ok: true; txHash: string } | { ok: false; reason: string };
        if (result.ok) txHash = result.txHash;
        return result;
      },
      sign: async (input) => {
        if (input.intentId !== firstIntent) {
          await post(`${gate.url}/consume`, { intentId: input.intentId, txHash });
          await post(`${gate.url}/signature`, {
            intentId: input.intentId,
            txHash,
            signature: "other-sig",
          });
          return {
            ok: true,
            signature: "other-sig",
            reason: "submission_boundary_held",
            submit: false,
          };
        }
        if (!consumed) {
          await post(`${gate.url}/consume`, { intentId: input.intentId, txHash });
          consumed = true;
          throw new Error("signer crashed");
        }
        return { ok: false, signature: null, reason: "signing_unknown", submit: false };
      },
      cancel: async (intentId) =>
        (await post(`${gate.url}/cancel`, { intentId })) as { ok: boolean },
    };
    const crashed = await runExecutorOnce(queued.exec, { now: new Date(), clients });
    expect(crashed.state).toBe("signer_unknown");
    const held = await runExecutorOnce(queued.exec, { now: new Date(), clients });
    expect(held.state).toBe("signing_unknown");
    const competing = await runExecutorOnce(queued.exec, { now: new Date(), clients });
    expect(competing.mint).toBe(otherMint);
    expect(competing.submit).toBe(false);
    const auths = await queued.db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization where intent_id like 'exec:candidate:%'",
    );
    expect(Number(auths.rows[0]?.n)).toBe(2);
    const firstReservation = await queued.db.query(
      "select 1 from risk_reservation where purpose = 'entry'",
    );
    expect((firstReservation.rowCount ?? 0) >= 1).toBe(true);
  });

  it("fails closed when the executor and authorizer domains differ, and exits a simulated holding twice", async () => {
    const box = await fresh("fomo_p37_domain_exit");
    const { wallet, privateKey } = walletKey();
    const funded = {
      getBalanceLamports: () => Promise.resolve(5_000_000),
      getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 4 }),
    };
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: funded,
    });
    const signer = await startIsolatedSigner({
      token: "st",
      authorizerUrl: authorizer.url,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
    });
    closers.push(async () => {
      await signer.close();
      await authorizer.close();
    });
    const clients: ExecutorClients = {
      signerWallet: wallet,
      authorize: async (input) =>
        (await post(`${authorizer.url}/authorize`, input)) as
          | { ok: true; txHash: string; executionDomain?: string }
          | { ok: false; reason: string; executionDomain?: string },
      sign: async (input) => {
        const response = await fetch(`${signer.url}/sign`, {
          method: "POST",
          headers: { authorization: "Bearer st", "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        return response.json() as Promise<{
          ok: boolean;
          signature: string | null;
          reason: string;
          submit: false;
        }>;
      },
      cancel: async (intentId) =>
        (await post(`${authorizer.url}/cancel`, { intentId })) as { ok: boolean },
    };
    const mint = MINTS[0] ?? "";
    await box.db.query(
      `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ($1, 0, now(), 'simulated', 10)`,
      [mint],
    );
    await box.db.query(
      `insert into risk_reservation
         (id, mint, purpose, amount, created_at, execution_domain, cluster, account)
       values ('hold-1', $1, 'simulated_holding', 20, now(), 'simulated:primary', 'solana', $2)`,
      [mint, wallet],
    );
    await box.db.query(
      `insert into cash_entry
         (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at,
          quote_observed_at, modeled_fill_at)
       values ('hold-1', 'hold-1', 'fill-hold', 'fill', 10, 'quantity=simulated provenance=quote',
               'simulated', now(), now(), now())`,
    );
    // The fill is quote-backed: a signed entry and a recorded quote that matches it.
    await box.db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signature, signer_status, consumed_at)
       values ('hold-1', 'hold-1', 'hash-hold-1', $1, 'fixture', 0, 0, now(), now(),
               'fill-sig-hold-1', 'signed', now())`,
      [wallet],
    );
    await box.db.query(
      `insert into simulated_quote
         (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider)
       values ('quote:hold-1', 'hold-1', 'fill-sig-hold-1', $1, $2, $3, 1, 10, 10, now(), now(),
               'fixture', 'fixture-v1', 'test')`,
      [wallet, WSOL, mint],
    );
    // Exits follow the fixed 60-minute horizon from the persisted fill.
    const exitAt = (): Date => new Date(Date.now() + 61 * 60_000);
    const early = await runExecutorOnce(box.exec, { now: new Date(), clients });
    expect(early.state).toBe("idle");
    const mismatch = await runExecutorOnce(box.exec, {
      now: exitAt(),
      clients,
      executionDomain: "simulated:alpha",
    });
    expect(mismatch.state).toBe("domain_mismatch");
    expect(mismatch.submit).toBe(false);
    const none = await box.db.query("select 1 from risk_authorization where intent_id <> 'hold-1'");
    expect(none.rowCount).toBe(0);
    const noLeg = await box.db.query("select 1 from exit_leg");
    expect(noLeg.rowCount).toBe(0);

    await reserveExitLeg(box.exec, "hold-1", 4, "exit-leg:hold-1:1");
    const first = await runExecutorOnce(box.exec, { now: exitAt(), clients });
    expect(first.mint).toBe(mint);
    expect(first.submit).toBe(false);
    const firstSig = await box.db.query<{ signature: string; intent_id: string }>(
      "select intent_id, signature from risk_authorization where signature is not null and intent_id <> 'hold-1'",
    );
    expect(firstSig.rows[0]?.intent_id).toBe("exit-leg:hold-1:1");
    await quoteExit(box.db, box.exec, {
      positionId: "hold-1",
      legId: "exit-leg:hold-1:1",
      mint,
      quantity: 4,
      proceeds: 4,
      fee: 1,
      key: "sim-4",
    });
    await reserveExitLeg(box.exec, "hold-1", 3, "exit-leg:hold-1:2");
    const second = await runExecutorOnce(box.exec, { now: exitAt(), clients });
    expect(second.mint).toBe(mint);
    expect(second.submit).toBe(false);
    const sigs = await box.db.query<{ intent_id: string }>(
      "select intent_id from risk_authorization where signature is not null and intent_id <> 'hold-1' order by intent_id",
    );
    expect(sigs.rows.map((row) => row.intent_id)).toEqual([
      "exit-leg:hold-1:1",
      "exit-leg:hold-1:2",
    ]);
    await quoteExit(box.db, box.exec, {
      positionId: "hold-1",
      legId: "exit-leg:hold-1:2",
      mint,
      quantity: 3,
      proceeds: 3,
      fee: 1,
      key: "sim-3",
    });
    const left = await box.db.query<{ quantity: number }>(
      "select quantity::float as quantity from owner_position where mint = $1",
      [mint],
    );
    expect(left.rows[0]?.quantity).toBe(3);
    const holding = await box.db.query(
      "select 1 from risk_reservation where id = 'hold-1' and purpose = 'simulated_holding'",
    );
    expect(holding.rowCount).toBe(1);
  });

  it("gives run B its own window and settles quote-backed exits once", async () => {
    const box = await fresh("fomo_p37_run_b");
    const { wallet, privateKey } = walletKey();
    const funded = {
      getBalanceLamports: () => Promise.resolve(5_000_000),
      getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 8 }),
    };
    // The authorizer's own clock decides when run B is due. The test moves it with the executor's.
    let authNow: number | null = null;
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: funded,
      now: () => authNow ?? Date.now(),
    });
    const signer = await startIsolatedSigner({
      token: "st",
      authorizerUrl: authorizer.url,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      now: () => authNow ?? Date.now(),
    });
    closers.push(async () => {
      await signer.close();
      await authorizer.close();
    });
    const clients: ExecutorClients = {
      signerWallet: wallet,
      authorize: async (input) =>
        (await post(`${authorizer.url}/authorize`, input)) as
          | { ok: true; txHash: string; executionDomain?: string }
          | { ok: false; reason: string; executionDomain?: string },
      sign: async (input) => {
        const response = await fetch(`${signer.url}/sign`, {
          method: "POST",
          headers: { authorization: "Bearer st", "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        return response.json() as Promise<{
          ok: boolean;
          signature: string | null;
          reason: string;
          submit: false;
        }>;
      },
      cancel: async (intentId) =>
        (await post(`${authorizer.url}/cancel`, { intentId })) as { ok: boolean },
    };
    const mint = encodeBase58(accountFromLabel("packet38-run-b"));
    const message = Buffer.from(buyMessage(wallet, mint)).toString("base64");
    for (const [reason, extra] of [
      ["domain_mismatch", { configuredDomain: "simulated:alpha" }],
      ["cluster_mismatch", { configuredCluster: "devnet" }],
      ["account_mismatch", { configuredAccount: "not-the-wallet" }],
    ] as const) {
      const refused = await post(`${authorizer.url}/authorize`, {
        intentId: `mismatch-${reason}`,
        mint,
        purpose: "entry",
        txMessageBase64: message,
        wallet,
        reservationUsd: 20,
        ...extra,
      });
      expect(refused).toMatchObject({ ok: false, reason });
    }
    expect((await box.db.query("select 1 from risk_reservation")).rowCount).toBe(0);
    expect((await box.db.query("select 1 from risk_authorization")).rowCount).toBe(0);
    await expect(
      box.exec.query(
        "select qualify_run('forged-run', 'solana', $1, now(), '2026-11-28.3', 'post_graduation')",
        [mint],
      ),
    ).rejects.toThrow(/permission denied/);

    const started = new Date();
    await admitQualifiedCandidate(box.db, {
      mint,
      at: new Date(started.getTime() - 600_000),
    });
    const ended = await runExecutorOnce(box.exec, { now: started, clients });
    expect(ended.state).toBe("expired_unfilled");
    const runB = "run-b";
    const t0B = new Date(started.getTime() - 20_000);
    await box.db.query(
      "select qualify_run($1, 'solana', $2, $3, '2026-11-28.3', 'post_graduation')",
      [runB, mint, t0B],
    );
    const early = await runExecutorOnce(box.exec, { now: started, clients });
    expect(early.state).toBe("scheduled");
    expect(early.submit).toBe(false);
    expect(
      (await box.db.query("select 1 from risk_authorization where intent_id = $1", [runB]))
        .rowCount,
    ).toBe(0);
    // Before its due time the authorizer itself refuses run B, whatever the executor says.
    await recordTestEntryQuotes(box.db, { mints: [mint] });
    const direct = await post(`${authorizer.url}/authorize`, {
      intentId: runB,
      mint,
      purpose: "entry",
      txMessageBase64: message,
      wallet,
      reservationUsd: 20,
    });
    expect(direct).toMatchObject({ ok: false, reason: "entry_not_due" });
    authNow = t0B.getTime() + 190_000;
    const entered = await runExecutorOnce(box.exec, {
      now: new Date(t0B.getTime() + 190_000),
      clients,
    });
    authNow = null;
    expect(entered.state).toBe("submission_boundary_held");
    expect(entered.submit).toBe(false);
    const enrolled = await box.db.query<{ t0: Date }>(
      "select t0 from frozen_enrollment where id = $1",
      [runB],
    );
    expect(enrolled.rows[0]?.t0.toISOString()).toBe(t0B.toISOString());
    expect(
      (await box.db.query("select 1 from phasec_candidate where mint = $1", [mint])).rowCount,
    ).toBe(1);
    // The fill stands in for the quote service (owner fixture). The executor cannot record one.
    await recordFillInventory(box.db, {
      mint,
      runId: runB,
      chainEventId: "fill-b",
      quantity: 10,
      kind: "simulated",
      now: started,
    });
    await bindQuote(box.db, runB);
    expect(await settleSimulatedFills(box.exec, started)).toBe(1);
    expect(await spendable(box.db, runB)).toBe(980);
    expect(await createPostgresAuthorizationStore(box.auth).reservedTotal()).toBe(20);

    const stale = await recordSimulatedOutcome(box.db, {
      outcomeId: "outcome-stale",
      positionId: runB,
      legId: "missing-leg",
      domain: "simulated:primary",
      chain: "solana",
      account: wallet,
      quote: {
        quantity: 10,
        proceeds: 99,
        fee: 1,
        observedAt: started,
        expiresAt: new Date(started.getTime() - 1_000),
        route: "fixture",
        modelVersion: "sim-1",
      },
      now: started,
    });
    expect(stale).toEqual({ unresolved: "stale" });
    expect(await spendable(box.db, runB)).toBe(980);

    const firstLeg = await reserveExitLeg(box.exec, runB, 4, "exit-leg:run-b:1");
    const retriedLeg = await reserveExitLeg(box.exec, runB, 4, "exit-leg:run-b:1");
    expect(retriedLeg).toBe(firstLeg);
    const exitDue = new Date(t0B.getTime() + 180_000 + 61 * 60_000);
    const signedPartial = await runExecutorOnce(box.exec, { now: exitDue, clients });
    expect(signedPartial.submit).toBe(false);
    await expect(
      settleSimulatedExit(box.exec, {
        intentId: runB,
        eventId: "forged",
        proceeds: 1_000_000,
        fee: 0,
        quantity: 4,
      }),
    ).rejects.toThrow(/forged proceeds/);
    expect(await spendable(box.db, runB)).toBe(980);
    await quoteExit(box.db, box.exec, {
      positionId: runB,
      legId: firstLeg,
      mint,
      quantity: 4,
      proceeds: 8,
      fee: 2,
      key: "run-b-partial",
    });
    expect(await spendable(box.db, runB)).toBe(986);
    expect(await createPostgresAuthorizationStore(box.auth).reservedTotal()).toBe(14);
    expect(await settleSimulatedOutcome(box.exec, "outcome-run-b-partial")).toBe(true);

    const rest = await reserveExitLeg(box.exec, runB, 6, "exit-leg:run-b:2");
    expect(await reserveExitLeg(box.exec, runB, 6, "exit-leg:run-b:9")).toBe(rest);
    const signedRest = await runExecutorOnce(box.exec, { now: exitDue, clients });
    expect(signedRest.submit).toBe(false);
    await quoteExit(box.db, box.exec, {
      positionId: runB,
      legId: rest,
      mint,
      quantity: 6,
      proceeds: 12,
      fee: 1,
      key: "run-b-rest",
    });
    expect(await spendable(box.db, runB)).toBe(997);
    expect(await createPostgresAuthorizationStore(box.auth).reservedTotal()).toBe(3);
    expect(await settleSimulatedOutcome(box.exec, "outcome-run-b-rest")).toBe(true);
    const restarted = createPool(
      (() => {
        const url = new URL(databaseUrl ?? "");
        url.pathname = "/fomo_p37_run_b";
        url.username = EXEC_ROLE;
        url.password = "password1";
        return url.toString();
      })(),
    );
    pools.push(restarted);
    expect(await settleSimulatedOutcome(restarted, "outcome-run-b-rest")).toBe(true);
    expect(await spendable(box.db, runB)).toBe(997);
    expect(await createPostgresAuthorizationStore(box.auth).reservedTotal()).toBe(3);
    const qty = await box.db.query<{ quantity: number }>(
      "select quantity::float as quantity from owner_position where mint = $1",
      [mint],
    );
    expect(qty.rows[0]?.quantity).toBe(0);
  });
});
