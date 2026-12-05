import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import {
  admitQualifiedCandidate,
  recordSimulatedOutcome,
  reserveExitLeg,
  runExecutorOnce,
  settleSimulatedOutcome,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { accountFromLabel } from "./message.js";
import { createPostgresAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { startIsolatedSigner } from "./signer.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const AUTH_ROLE = "fomo_auth_r16";
const EXEC_ROLE = "fomo_exec_r16";
const WSOL = "So11111111111111111111111111111111111111112";
const MINTS = [
  "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf",
  "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1",
  "GSpJ2VBBbQQTbaw7fp1uXdEKphxrGD98bYmP1ZYfuN69",
  encodeBase58(accountFromLabel("rel016-mint")),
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

describe.skipIf(!databaseUrl)(
  "rel016 entry schedule, trading account, exit legs and proceeds",
  () => {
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
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} login password 'password1';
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

    async function holding(
      db: pg.Pool,
      input: { id: string; mint: string; wallet: string; quantity: number; t0?: Date },
    ): Promise<void> {
      await db.query(
        `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
       values ($1, $2, 'simulated_holding', 5, now(), $3)`,
        [input.id, input.mint, input.wallet],
      );
      await db.query(
        `insert into owner_position (mint, reserved, observed_at, holding, quantity)
       values ($1, 0, now(), 'simulated', $2)`,
        [input.mint, input.quantity],
      );
      if (input.t0) {
        await db.query(
          `insert into frozen_enrollment
           (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
         values ($1, $2, 'wallet', 'post_graduation', $3, $3::timestamptz + interval '180 seconds',
                 $3::timestamptz + interval '240 seconds', 'v3', '2026-11-28.3', true)`,
          [input.id, input.mint, input.t0],
        );
      }
    }

    async function signedAuthorization(
      db: pg.Pool,
      input: { intentId: string; reservationId: string; wallet: string; signature: string },
    ): Promise<void> {
      await db.query(
        `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signature, signer_status)
       values ($1, $2, $3, $4, 'fixture', 0, 0.01, now() + interval '1 minute', now(), $5, 'signed')`,
        [
          input.intentId,
          input.reservationId,
          `hash-${input.intentId}`,
          input.wallet,
          input.signature,
        ],
      );
    }

    async function quote(
      db: pg.Pool,
      input: { id: string; position: string; leg: string; quantity: number; proceeds: number },
    ): Promise<{ outcomeId: string } | { unresolved: string }> {
      const now = new Date();
      return recordSimulatedOutcome(db, {
        outcomeId: input.id,
        positionId: input.position,
        legId: input.leg,
        domain: "simulated:primary",
        chain: "solana",
        account: "fixture",
        quote: {
          quantity: input.quantity,
          proceeds: input.proceeds,
          fee: 1,
          observedAt: now,
          expiresAt: new Date(now.getTime() + 60_000),
          route: "fixture",
          modelVersion: "sim-1",
        },
        now,
      });
    }

    it("refuses an entry before its due time and one for another trading account, writing nothing", async () => {
      const box = await fresh("fomo_r16_schedule");
      const { wallet } = walletKey();
      const other = walletKey().wallet;
      const mint = MINTS[0] ?? "";
      const authorizer = await startAuthorizer({
        token: "at",
        store: createPostgresAuthorizationStore(box.auth, { account: wallet }),
      });
      closers.push(() => authorizer.close());
      const qualify = (run: string, at: Date) =>
        box.db.query(
          "select qualify_run($1, 'solana', $2, $3, '2026-11-28.3', 'post_graduation')",
          [run, mint, at],
        );
      await qualify("run-early", new Date(Date.now() - 20_000));
      const early = await post(`${authorizer.url}/authorize`, {
        intentId: "run-early",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
        wallet,
        reservationUsd: 5,
      });
      expect(early).toMatchObject({ ok: false, reason: "entry_not_due" });
      await qualify("run-other", new Date(Date.now() - 190_000));
      const foreign = await post(`${authorizer.url}/authorize`, {
        intentId: "run-other",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(other, mint)).toString("base64"),
        wallet: other,
        reservationUsd: 5,
        configuredAccount: other,
      });
      expect(foreign).toMatchObject({ ok: false, reason: "account_mismatch" });
      expect((await box.db.query("select 1 from risk_reservation")).rowCount).toBe(0);
      expect((await box.db.query("select 1 from risk_authorization")).rowCount).toBe(0);
      const due = await post(`${authorizer.url}/authorize`, {
        intentId: "run-other",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
        wallet,
        reservationUsd: 5,
      });
      expect(due).toMatchObject({ ok: true });
    });

    it("settles each exit leg once, only from this position's signed exit, and keeps proceeds out of executor rows", async () => {
      const box = await fresh("fomo_r16_legs");
      const { wallet } = walletKey();
      const mint = MINTS[1] ?? "";
      await holding(box.db, { id: "pos-1", mint, wallet, quantity: 10 });
      await signedAuthorization(box.db, {
        intentId: "pos-1",
        reservationId: "pos-1",
        wallet,
        signature: "sig-entry",
      });
      // The entry's signed authorization cannot be borrowed as an exit leg.
      await expect(reserveExitLeg(box.exec, "pos-1", 10, "pos-1")).rejects.toThrow(/belong/);
      await expect(reserveExitLeg(box.exec, "pos-1", 10, "exit-leg:pos-1:")).rejects.toThrow(
        /belong/,
      );
      const leg = await reserveExitLeg(box.exec, "pos-1", 4);
      expect(leg).toBe("exit-leg:pos-1:1");
      await box.db.query(
        "insert into risk_reservation (id, mint, purpose, amount, created_at, account) values ($1, $2, 'exit', 0, now(), $3)",
        [leg, mint, wallet],
      );
      await signedAuthorization(box.db, {
        intentId: leg,
        reservationId: leg,
        wallet,
        signature: "sig-exit-1",
      });
      const first = await quote(box.db, {
        id: "o-1",
        position: "pos-1",
        leg,
        quantity: 4,
        proceeds: 8,
      });
      expect(first).toEqual({ outcomeId: "o-1" });
      expect(await settleSimulatedOutcome(box.exec, "o-1")).toBe(true);
      // A second quote delivered for the same leg is not a second sale.
      expect(
        await quote(box.db, { id: "o-2", position: "pos-1", leg, quantity: 4, proceeds: 8 }),
      ).toEqual({
        unresolved: "quantity",
      });
      expect(await settleSimulatedOutcome(box.exec, "o-2")).toBe(false);
      const position = await box.db.query<{ quantity: number }>(
        "select quantity::float as quantity from owner_position where mint = $1",
        [mint],
      );
      expect(position.rows[0]?.quantity).toBe(6);
      // A leg whose signed authorization is not an exit does not settle.
      const second = await reserveExitLeg(box.exec, "pos-1", 6);
      await signedAuthorization(box.db, {
        intentId: second,
        reservationId: "pos-1",
        wallet,
        signature: "sig-not-exit",
      });
      expect(
        await quote(box.db, {
          id: "o-3",
          position: "pos-1",
          leg: second,
          quantity: 6,
          proceeds: 50,
        }),
      ).toEqual({
        outcomeId: "o-3",
      });
      await expect(settleSimulatedOutcome(box.exec, "o-3")).rejects.toThrow(/signed exit leg/);
      const proceeds = await box.db.query<{ total: number }>(
        "select coalesce(sum(amount), 0)::float as total from cash_entry where kind = 'proceeds'",
      );
      expect(proceeds.rows[0]?.total).toBe(8);
      const insert = (kind: string, amount: number) =>
        box.exec.query(
          `insert into cash_entry (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
         values ('pos-1', 'pos-1', $1, $2, $3, 'executor row', 'simulated', now())`,
          [`row-${kind}-${amount}`, kind, amount],
        );
      await expect(insert("proceeds", 1_000_000)).rejects.toThrow(/settled quote outcome/);
      await expect(insert("fee", -5)).rejects.toThrow(/settled quote outcome/);
      await insert("fee", 1);
    });

    it("exits a simulated holding at the fixed horizon and does not let a signed leg hold up entries", async () => {
      const box = await fresh("fomo_r16_horizon");
      const { wallet, privateKey } = walletKey();
      const authorizer = await startAuthorizer({
        token: "at",
        store: createPostgresAuthorizationStore(box.auth),
        feeFunding: {
          getBalanceLamports: () => Promise.resolve(5_000_000),
          getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 8 }),
        },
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
            { ok: true; txHash: string } | { ok: false; reason: string },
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
      const held = MINTS[2] ?? "";
      const fresh2 = MINTS[3] ?? "";
      const legs = async () =>
        (
          await box.db.query<{ id: string }>("select id from exit_leg order by recorded_at")
        ).rows.map((row) => row.id);
      // Entered 10 minutes ago: not due to exit.
      await holding(box.db, {
        id: "pos-young",
        mint: held,
        wallet,
        quantity: 10,
        t0: new Date(Date.now() - 600_000),
      });
      await runExecutorOnce(box.exec, { now: new Date(), clients });
      expect(await legs()).toEqual([]);
      const later = new Date(Date.now() + 61 * 60_000);
      await runExecutorOnce(box.exec, { now: later, clients });
      expect(await legs()).toEqual(["exit-leg:pos-young:1"]);
      const signed = await box.db.query(
        "select 1 from risk_authorization where intent_id = 'exit-leg:pos-young:1' and signature is not null",
      );
      expect(signed.rowCount).toBe(1);
      // The signed leg waits for its quote. The next entry is worked on the next pass.
      await admitQualifiedCandidate(box.db, { mint: fresh2, at: new Date(Date.now() - 185_000) });
      const next = await runExecutorOnce(box.exec, { now: new Date(), clients });
      expect(next.mint).toBe(fresh2);
      expect(next.state).toBe("submission_boundary_held");
      expect(await legs()).toEqual(["exit-leg:pos-young:1"]);
    });
  },
);
