import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { recordTestEntryQuotes } from "./entryQuotes.testSupport.js";
import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import {
  admitQualifiedCandidate,
  fixtureExitQuoteProvider,
  openEntryRun,
  recordFillInventory,
  runFillQuoteOnce,
  settleSimulatedExit,
  settleSimulatedFills,
} from "../workflow/servicePass.js";
import { accountFromLabel } from "./message.js";
import { createPostgresAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { startIsolatedSigner } from "./signer.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const AUTH_ROLE = "fomo_auth_r15";
const EXEC_ROLE = "fomo_exec_r15";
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

describe.skipIf(!databaseUrl)("rel015 settlement evidence and fee commitments", () => {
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

  it("keeps an unsigned entry's exposure even with executor-written fill, inventory and settlement", async () => {
    const box = await fresh("fomo_r15_forge");
    const { wallet } = walletKey();
    const funded = {
      getBalanceLamports: () => Promise.resolve(5_000_000),
      getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 3 }),
    };
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: funded,
    });
    closers.push(() => authorizer.close());
    const mint = MINTS[0] ?? "";
    await admitQualifiedCandidate(box.db, { mint, at: new Date(Date.now() - 185_000) });
    const run = await openEntryRun(box.exec, mint);
    await recordTestEntryQuotes(box.db, { mints: [mint] });
    const issued = (await post(`${authorizer.url}/authorize`, {
      intentId: run.runId,
      mint,
      purpose: "entry",
      txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
      wallet,
      reservationUsd: 20,
    })) as { ok: boolean; txHash?: string };
    expect(issued.ok).toBe(true);
    // Consumed and never signed: the outcome is uncertain.
    expect(
      (await post(`${authorizer.url}/consume`, { intentId: run.runId, txHash: issued.txHash })).ok,
    ).toBe(true);
    // The executor can no longer write a fill, inventory or a purpose change at all.
    await expect(
      box.exec.query(
        `insert into cash_entry (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
         values ($1,$1,'forged-fill','fill',0,'quantity=10','simulated',now())`,
        [run.runId],
      ),
    ).rejects.toThrow(/not chosen by the executor/);
    await expect(
      recordFillInventory(box.exec, {
        mint,
        runId: run.runId,
        chainEventId: "forged-inventory",
        quantity: 10,
        kind: "simulated",
        now: new Date(),
      }),
    ).rejects.toThrow(/permission denied/);
    await expect(
      box.exec.query("update owner_position set quantity = 10 where mint = $1", [mint]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      box.exec.query("update risk_reservation set purpose = 'simulated_holding' where id = $1", [
        run.runId,
      ]),
    ).rejects.toThrow(/permission denied/);
    // The quote service does not fill an entry that was never signed.
    expect(await runFillQuoteOnce(box.db, fixtureExitQuoteProvider(), new Date())).toEqual({
      filled: 0,
      refused: 0,
    });
    expect(await settleSimulatedFills(box.exec, new Date())).toBe(0);
    await expect(
      settleSimulatedExit(box.exec, {
        intentId: run.runId,
        eventId: "forged-exit",
        proceeds: 1_000_000,
        fee: 0,
        quantity: 10,
      }),
    ).rejects.toThrow(/forged proceeds/);
    const kept = await box.db.query<{ purpose: string }>(
      "select purpose from risk_reservation where id = $1",
      [run.runId],
    );
    expect(kept.rows).toEqual([{ purpose: "entry" }]);
    expect(await createPostgresAuthorizationStore(box.auth).reservedTotal()).toBe(20);
  });

  it("asks for one fee commitment at signing and drops it once the entry is a simulated holding", async () => {
    const box = await fresh("fomo_r15_fee");
    const { wallet, privateKey } = walletKey();
    let lamports = 7_500;
    const reader = {
      getBalanceLamports: () => Promise.resolve(lamports),
      getBalance: () => Promise.resolve({ lamports, slot: 4 }),
    };
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(box.auth),
      feeFunding: reader,
    });
    closers.push(() => authorizer.close());
    const signer = await startIsolatedSigner({
      token: "st",
      authorizerUrl: authorizer.url,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
    });
    closers.push(() => signer.close());
    const open = async (mint: string): Promise<{ runId: string; ok: boolean; signed: boolean }> => {
      await admitQualifiedCandidate(box.db, { mint, at: new Date(Date.now() - 185_000) });
      const run = await openEntryRun(box.exec, mint);
      const message = Buffer.from(buyMessage(wallet, mint)).toString("base64");
      await recordTestEntryQuotes(box.db, { mints: [mint] });
      const issued = await post(`${authorizer.url}/authorize`, {
        intentId: run.runId,
        mint,
        purpose: "entry",
        txMessageBase64: message,
        wallet,
        reservationUsd: 20,
      });
      if (!issued.ok) return { runId: run.runId, ok: false, signed: false };
      const response = await fetch(`${signer.url}/sign`, {
        method: "POST",
        headers: { authorization: "Bearer st", "content-type": "application/json" },
        body: JSON.stringify({ intentId: run.runId, txMessageBase64: message }),
      });
      const body = (await response.json()) as { signature: string | null };
      return { runId: run.runId, ok: true, signed: Boolean(body.signature) };
    };
    // 7,500 lamports cover one 5,000-lamport commitment: authorized and signed.
    const first = await open(MINTS[0] ?? "");
    expect(first).toMatchObject({ ok: true, signed: true });
    // The first grant still holds its commitment, so a second does not fit.
    const second = await open(MINTS[1] ?? "");
    expect(second.ok).toBe(false);
    // Once the first is a simulated holding, its fee is no longer outstanding.
    // The quote service records the fill of the signed entry from a fresh fixture quote.
    expect(await runFillQuoteOnce(box.db, fixtureExitQuoteProvider(), new Date())).toEqual({
      filled: 1,
      refused: 0,
    });
    expect(await settleSimulatedFills(box.exec, new Date())).toBe(1);
    const third = await open(MINTS[2] ?? "");
    expect(third).toMatchObject({ ok: true, signed: true });
    lamports = 4_999;
    const short = await open(MINTS[3] ?? "");
    expect(short.ok).toBe(false);
  });
});
