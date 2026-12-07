import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { PhaseCRepository } from "../db/phasec.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import {
  admitQualifiedCandidate,
  recordFillInventory,
  recordSimulatedOutcome,
  reserveExitLeg,
  runFillQuoteOnce,
  runExecutorOnce as runExecutorPass,
  runQuoteOnce,
  settleSimulatedFills,
  settleSimulatedOutcome,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import { jupiterQuoteProvider } from "../workflow/jupiterQuote.js";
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

function roleStatements(role: "fomo_auth" | "fomo_exec" | "fomo_screen"): string[] {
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

    async function holding(
      db: pg.Pool,
      input: {
        id: string;
        mint: string;
        wallet: string;
        quantity: number;
        t0?: Date;
        filledAt?: Date;
      },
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
      // A quote-backed fill: the signed entry, its recorded quote, and the fill that matches it.
      const filledAt = input.filledAt ?? new Date();
      await db.query(
        `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signature, signer_status, consumed_at)
       values ($1, $1, 'hash-' || $1, $2, 'fixture', 0, 0, $3, $3, 'fill-sig-' || $1, 'signed', $3)`,
        [input.id, input.wallet, filledAt],
      );
      await db.query(
        `insert into simulated_quote
         (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider)
       values ('quote:' || $1, $1, 'fill-sig-' || $1, $2, 'So11111111111111111111111111111111111111112',
               $3, 1, $4, $4, $5, $5, 'fixture', 'fixture-v1', 'test')`,
        [input.id, input.wallet, input.mint, input.quantity, filledAt],
      );
      await db.query(
        `insert into cash_entry
           (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at,
            quote_observed_at, modeled_fill_at)
         values ($1, $1, 'fill-' || $1, 'fill', $2, 'quantity=simulated provenance=quote',
                 'simulated', $3, $3, $3)`,
        [input.id, input.quantity, filledAt],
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
      await db.query(
        `update risk_authorization a set
           max_spend = leg.quantity,
           output_mint = 'So11111111111111111111111111111111111111112',
           assets = leg.mint || ',So11111111111111111111111111111111111111112',
           bound_position = leg.position_id,
           bound_leg = leg.id,
           bound_quantity = leg.quantity,
           bound_mint = leg.mint,
           bound_domain = r.execution_domain,
           bound_account = a.wallet
         from exit_leg leg
         join risk_reservation r on r.id = leg.position_id
         where a.intent_id = $1 and leg.id = a.intent_id and a.wallet = r.account`,
        [input.intentId],
      );
    }

    async function quote(
      db: pg.Pool,
      input: { id: string; position: string; leg: string; quantity: number; proceeds: number },
    ): Promise<{ outcomeId: string } | { unresolved: string }> {
      const now = new Date();
      const held = await db.query<{ account: string }>(
        "select account from risk_reservation where id = $1",
        [input.position],
      );
      return recordSimulatedOutcome(db, {
        outcomeId: input.id,
        positionId: input.position,
        legId: input.leg,
        domain: "simulated:primary",
        chain: "solana",
        account: held.rows[0]?.account ?? "",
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
      await recordTestEntryQuotes(box.db, { mints: [mint] });
      const early = await post(`${authorizer.url}/authorize`, {
        intentId: "run-early",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
        wallet,
        reservationUsd: 20,
      });
      expect(early).toMatchObject({ ok: false, reason: "entry_not_due" });
      await qualify("run-other", new Date(Date.now() - 190_000));
      await recordTestEntryQuotes(box.db, { mints: [mint] });
      const foreign = await post(`${authorizer.url}/authorize`, {
        intentId: "run-other",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(other, mint)).toString("base64"),
        wallet: other,
        reservationUsd: 20,
        configuredAccount: other,
      });
      expect(foreign).toMatchObject({ ok: false, reason: "account_mismatch" });
      expect((await box.db.query("select 1 from risk_reservation")).rowCount).toBe(0);
      expect((await box.db.query("select 1 from risk_authorization")).rowCount).toBe(0);
      await recordTestEntryQuotes(box.db, { mints: [mint] });
      const due = await post(`${authorizer.url}/authorize`, {
        intentId: "run-other",
        mint,
        purpose: "entry",
        txMessageBase64: Buffer.from(buyMessage(wallet, mint)).toString("base64"),
        wallet,
        reservationUsd: 20,
      });
      expect(due).toMatchObject({ ok: true });
    });

    it("settles each exit leg once, only from this position's signed exit, and keeps proceeds out of executor rows", async () => {
      const box = await fresh("fomo_r16_legs");
      const { wallet } = walletKey();
      const mint = MINTS[1] ?? "";
      // The holding helper records the entry's signed authorization (fill-sig-pos-1).
      await holding(box.db, { id: "pos-1", mint, wallet, quantity: 10 });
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
      await box.db.query(
        "update risk_authorization set max_spend = max_spend + 1 where intent_id = $1",
        [leg],
      );
      await expect(settleSimulatedOutcome(box.exec, "o-1")).rejects.toThrow(/signed exit leg/);
      await box.db.query(
        "update risk_authorization set max_spend = bound_quantity where intent_id = $1",
        [leg],
      );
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
      await expect(insert("proceeds", 1_000_000)).rejects.toThrow(
        /cash amounts are not chosen by the executor/,
      );
      await expect(insert("fee", -5)).rejects.toThrow(
        /cash amounts are not chosen by the executor/,
      );
      await expect(insert("fee", 1)).rejects.toThrow(/cash amounts are not chosen by the executor/);
    });

    it("does not let a run waiting for quotes hold up entries, and still expires it", async () => {
      const box = await fresh("fomo_r16_quote_wait");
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
      const waiting = encodeBase58(accountFromLabel("rel019-waiting-mint"));
      const quotedMint = encodeBase58(accountFromLabel("rel019-quoted-mint"));
      // The older run has no quotes (for example the quote service got no route for it).
      await admitQualifiedCandidate(box.db, { mint: waiting, at: new Date(Date.now() - 186_000) });
      await admitQualifiedCandidate(box.db, {
        mint: quotedMint,
        at: new Date(Date.now() - 183_000),
      });
      await recordTestEntryQuotes(box.exec, { mints: [quotedMint] });
      const first = await runExecutorPass(box.exec, { now: new Date(), clients });
      expect(first.mint).toBe(quotedMint);
      expect(first.state).toBe("submission_boundary_held");
      const second = await runExecutorPass(box.exec, { now: new Date(), clients });
      expect(second).toMatchObject({ mint: waiting, state: "order_quote_missing" });
      // Past its deadline the waiting run is finalized instead of reported as missing forever.
      const late = await runExecutorPass(box.exec, { now: new Date(Date.now() + 60_000), clients });
      expect(late).toMatchObject({ mint: waiting, state: "expired_unfilled" });
      const decision = await box.db.query<{ execution_state: string }>(
        "select d.execution_state from completion_decision d join qualification q on q.run_id = d.id where q.mint = $1",
        [waiting],
      );
      expect(decision.rows[0]?.execution_state).toBe("expired_unfilled");
      const idle = await runExecutorPass(box.exec, { now: new Date(Date.now() + 61_000), clients });
      expect(idle.mint).not.toBe(waiting);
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
      const filledAt = new Date(Date.now() - 600_000);
      await holding(box.db, {
        id: "pos-young",
        mint: held,
        wallet,
        quantity: 10,
        t0: filledAt,
        filledAt,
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
      const legState = await box.db.query<{ state: string }>(
        "select state from exit_leg where id = 'exit-leg:pos-young:1'",
      );
      expect(legState.rows[0]?.state).toBe("signed");
      // The signed leg waits for its quote. The next entry is worked on the next pass.
      await admitQualifiedCandidate(box.db, { mint: fresh2, at: new Date(Date.now() - 185_000) });
      const next = await runExecutorOnce(box.exec, { now: new Date(), clients });
      expect(next.mint).toBe(fresh2);
      expect(next.state).toBe("submission_boundary_held");
      expect(await legs()).toEqual(["exit-leg:pos-young:1"]);
      // A legacy executor-written fill whose note claims provenance=quote, with no recorded
      // quote: it starts no exit, the leg is refused, and the holding keeps its exposure.
      const legacyMint = MINTS[0] ?? "";
      await box.db.query(
        `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
         values ('pos-legacy', $1, 'simulated_holding', 5, now(), $2)`,
        [legacyMint, wallet],
      );
      await box.db.query(
        `insert into owner_position (mint, reserved, observed_at, holding, quantity)
         values ($1, 0, now(), 'simulated', 10)`,
        [legacyMint],
      );
      await box.db.query(
        `insert into cash_entry
           (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at,
            quote_observed_at, modeled_fill_at)
         values ('pos-legacy', 'pos-legacy', 'fill-legacy', 'fill', 10,
                 'quantity=simulated provenance=quote', 'simulated', $1, $1, $1)`,
        [new Date(Date.now() - 2 * 60 * 60_000)],
      );
      await runExecutorOnce(box.exec, { now: later, clients });
      expect((await legs()).filter((id) => id.includes("pos-legacy"))).toEqual([]);
      await expect(reserveExitLeg(box.exec, "pos-legacy", 10)).rejects.toThrow(
        /no quote-backed fill/,
      );
      const kept = await box.db.query(
        "select 1 from risk_reservation where id = 'pos-legacy' and purpose = 'simulated_holding'",
      );
      expect(kept.rowCount).toBe(1);
    });

    it("qualifies, reclaims, signs, quotes and settles through the services", async () => {
      const box = await fresh("fomo_r16_flow");
      const screenRole = "fomo_screen_r16";
      await admin.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = '${screenRole}') then
            create role ${screenRole} login password 'password1';
          end if;
        end $$
      `);
      await box.db.query(`grant connect on database fomo_r16_flow to ${screenRole}`);
      await box.db.query(`grant usage on schema public to ${screenRole}`);
      for (const statement of roleStatements("fomo_screen")) {
        await box.db.query(statement.replaceAll("fomo_screen", screenRole));
      }
      const screenUrl = new URL(databaseUrl ?? "");
      screenUrl.pathname = "/fomo_r16_flow";
      screenUrl.username = screenRole;
      screenUrl.password = "password1";
      const screen = createPool(screenUrl.toString());
      pools.push(screen);
      const { wallet, privateKey } = walletKey();
      const authorizer = await startAuthorizer({
        token: "at",
        store: createPostgresAuthorizationStore(box.auth),
        feeFunding: {
          getBalanceLamports: () => Promise.resolve(5_000_000),
          getBalance: () => Promise.resolve({ lamports: 5_000_000, slot: 2 }),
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
      const mint = encodeBase58(accountFromLabel("rel016-flow"));
      const opened = Date.now();
      const at = new Date(opened - 190_000);
      await new PhaseCRepository(screen).insertCandidates(
        [
          {
            mint,
            stage: "post_graduation",
            group: "wallet",
            verdict: "pass",
            reason: "admitted",
            recordedOnly: false,
            duringPause: false,
            alertPriceUsd: null,
            outcomeDueAt: at,
          },
        ],
        at,
      );
      const qualified = await box.db.query<{ id: string; t0: Date; origin: string }>(
        `select e.id, e.t0, q.origin
         from frozen_enrollment e
         join qualification q on q.run_id = e.id
         where e.mint = $1`,
        [mint],
      );
      expect(qualified.rowCount).toBe(1);
      expect(qualified.rows[0]?.origin).toBe("admission");
      const runId = qualified.rows[0]?.id ?? "";
      const t0 = qualified.rows[0]?.t0;
      await expect(
        box.exec.query(
          "select qualify_run('forged', 'solana', $1, now(), '2026-11-28.3', 'post_graduation')",
          [mint],
        ),
      ).rejects.toThrow(/permission denied/);
      const beforeDue = new Date(at.getTime() + 20_000);
      const otherRole = "fomo_exec_r16b";
      await admin.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = 'fomo_exec') then
            create role fomo_exec nologin;
          end if;
          if not exists (select 1 from pg_roles where rolname = '${otherRole}') then
            create role ${otherRole} login password 'other-password' in role fomo_exec;
          end if;
        end $$
      `);
      const otherUrl = new URL(databaseUrl ?? "");
      otherUrl.pathname = "/fomo_r16_flow";
      otherUrl.username = otherRole;
      otherUrl.password = "other-password";
      await box.db.query(`grant connect on database fomo_r16_flow to ${otherRole}`);
      await box.db.query(`grant usage on schema public to ${otherRole}`);
      for (const statement of roleStatements("fomo_exec")) {
        await box.db.query(statement.replaceAll("fomo_exec", otherRole));
      }
      const other = createPool(otherUrl.toString());
      pools.push(other);
      const scheduled = await runExecutorOnce(box.exec, { now: beforeDue, clients });
      expect(scheduled.state).toBe("scheduled");
      expect((await runExecutorOnce(other, { now: beforeDue, clients })).state).toBe("idle");
      await box.db.query(
        "update execution_claim set leased_until = now() - interval '1 second' where intent_id = $1",
        [runId],
      );
      const reclaimed = await runExecutorOnce(other, { now: beforeDue, clients });
      expect(reclaimed.state).toBe("scheduled");
      expect(reclaimed.mint).toBe(mint);
      expect((await runExecutorOnce(box.exec, { now: beforeDue, clients })).state).toBe("idle");
      const still = await box.db.query<{ t0: Date }>(
        "select t0 from frozen_enrollment where id = $1",
        [runId],
      );
      expect(still.rows[0]?.t0.toISOString()).toBe(t0?.toISOString());
      const parked = await box.db.query(
        "select 1 from execution_park where mint = $1 and resolved_at is null",
        [mint],
      );
      expect(parked.rowCount).toBe(0);
      const signed = await runExecutorOnce(other, { now: new Date(), clients });
      expect(signed.state).toBe("submission_boundary_held");
      expect(signed.submit).toBe(false);
      // The fill comes from the quote service. The executor cannot record one.
      await expect(
        recordFillInventory(box.exec, {
          mint,
          runId,
          chainEventId: "fill-flow",
          quantity: 10,
          kind: "simulated",
          now: new Date(),
        }),
      ).rejects.toThrow(/permission denied/);
      const quotes = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const amount = url.searchParams.get("amount") ?? "0";
        const inputMint = url.searchParams.get("inputMint") ?? "";
        const buy = inputMint === "So11111111111111111111111111111111111111112";
        const usd =
          buy &&
          url.searchParams.get("outputMint") === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        // 150 USD per SOL, USDC has 6 decimals: raw USDC = lamports * 0.15.
        const body = usd
          ? { inAmount: amount, outAmount: String(Math.floor(Number(amount) * 0.15)) }
          : buy
            ? {
                inAmount: amount,
                outAmount: "1200000",
                otherAmountThreshold: "995000",
                routePlan: [{ swapInfo: { feeAmount: "100" } }],
              }
            : {
                inAmount: amount,
                outAmount: "2500000000",
                otherAmountThreshold: "2400000000",
                routePlan: [],
              };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      });
      await new Promise<void>((resolve) => quotes.listen(0, "127.0.0.1", () => resolve()));
      const address = quotes.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const provider = jupiterQuoteProvider({ baseUrl: `http://127.0.0.1:${port}/quote` });
      expect(await runFillQuoteOnce(screen, provider, new Date())).toEqual({
        filled: 1,
        refused: 0,
      });
      const inventory = await box.db.query<{ quantity: number; out_amount: number; floor: number }>(
        `select p.quantity::float as quantity, q.out_amount::float as out_amount,
                q.other_amount_threshold::float as floor
         from owner_position p
         join simulated_quote q on q.intent_id = $1
         where p.mint = $2`,
        [runId, mint],
      );
      expect(inventory.rows[0]).toEqual({
        quantity: 1_200_000,
        out_amount: 1_200_000,
        floor: 995_000,
      });
      expect(await runFillQuoteOnce(screen, provider, new Date())).toEqual({
        filled: 0,
        refused: 0,
      });
      expect(await settleSimulatedFills(box.exec, new Date())).toBe(1);
      const earlyExit = await runExecutorOnce(box.exec, { now: new Date(), clients });
      expect(earlyExit.mint).not.toBe(mint);
      const fillAt = await box.db.query<{ at: Date }>(
        "select modeled_fill_at as at from cash_entry where chain_event_id = $1 and kind = 'fill'",
        [`simulated-fill:${runId}`],
      );
      const due = new Date((fillAt.rows[0]?.at.getTime() ?? 0) + 60 * 60_000 + 1_000);
      const exited = await runExecutorOnce(box.exec, { now: due, clients });
      expect(exited.submit).toBe(false);
      const leg = await box.db.query<{ id: string; state: string }>(
        "select id, state from exit_leg where position_id = $1",
        [runId],
      );
      expect(leg.rows[0]?.state).toBe("signed");
      const quoted = await runQuoteOnce(screen, provider, due, {
        domain: "simulated:primary",
        chain: "solana",
        account: wallet,
      });
      expect(quoted.created).toBe(1);
      const origin = await box.db.query<{ origin: string }>(
        "select origin from simulated_outcome where exit_leg_id = $1",
        [leg.rows[0]?.id],
      );
      expect(origin.rows[0]?.origin).toBe("quote");
      await expect(
        box.exec.query(
          "select create_simulated_outcome('x','y','z',1,'d','c','a',1,0,now(),now(),'r','m',now())",
        ),
      ).rejects.toThrow(/permission denied/);
      const outcomeId = `outcome:${leg.rows[0]?.id}`;
      // Two executor connections settle the same outcome at once: one books, both report settled.
      expect(
        await Promise.all([
          settleSimulatedOutcome(box.exec, outcomeId),
          settleSimulatedOutcome(box.exec, outcomeId),
        ]),
      ).toEqual([true, true]);
      const cash = await box.db.query<{ n: string }>(
        "select count(*)::text as n from cash_entry where kind = 'proceeds' and intent_id = $1",
        [runId],
      );
      expect(cash.rows[0]?.n).toBe("1");
      const booked = await box.db.query<{ amount: number }>(
        "select amount::float as amount from cash_entry where kind = 'proceeds' and intent_id = $1",
        [runId],
      );
      // 2.5 SOL of quoted output priced at 150 USD per SOL: proceeds are booked in USD.
      expect(booked.rows[0]?.amount).toBe(375);
      expect(booked.rows[0]?.amount).not.toBe(inventory.rows[0]?.quantity);
      expect(await settleSimulatedOutcome(box.exec, outcomeId)).toBe(true);
      const again = await box.db.query<{ n: string }>(
        "select count(*)::text as n from cash_entry where kind = 'proceeds' and intent_id = $1",
        [runId],
      );
      expect(again.rows[0]?.n).toBe(cash.rows[0]?.n);
      const conflict = await runQuoteOnce(screen, provider, due, {
        domain: "simulated:primary",
        chain: "solana",
        account: wallet,
      });
      expect(conflict.created).toBe(0);
      await new Promise<void>((resolve, reject) => {
        quotes.close((error) => (error ? reject(error) : resolve()));
      });
      await migrate(box.db);
      const openGrants = await box.db.query(
        `select p.proname
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.prosecdef
           and (
             not exists (
               select 1 from unnest(coalesce(p.proconfig, array[]::text[])) cfg
               where cfg = 'search_path=pg_catalog, public, pg_temp'
             )
             or exists (
               select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
               where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
             )
           )`,
      );
      expect(openGrants.rowCount).toBe(0);
    });

    it("treats a different exit quantity as a conflict and keeps partial sales on their own legs", async () => {
      const box = await fresh("fomo_r16_partial");
      const wallet = walletKey().wallet;
      await holding(box.db, { id: "pos-q", mint: MINTS[1] ?? "", wallet, quantity: 10 });
      const first = await reserveExitLeg(box.exec, "pos-q", 4, "exit-leg:pos-q:1");
      expect(first).toBe("exit-leg:pos-q:1");
      expect(await reserveExitLeg(box.exec, "pos-q", 4, "exit-leg:pos-q:1")).toBe(first);
      expect(await reserveExitLeg(box.exec, "pos-q", 6, "exit-leg:pos-q:9")).toBe("conflict");
      const open = await box.db.query<{ n: string; qty: number }>(
        `select count(*)::text as n, coalesce(sum(quantity), 0)::float as qty
         from exit_leg where position_id = 'pos-q' and state in ('reserved', 'signed')`,
      );
      expect(open.rows[0]?.n).toBe("1");
      expect(open.rows[0]?.qty).toBe(4);
    });
  },
);
