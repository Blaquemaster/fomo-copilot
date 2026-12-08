import { sign } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import {
  runFillQuoteOnce,
  runReconcileOnce,
  type ExitQuoteProvider,
} from "../workflow/servicePass.js";
import {
  authorizeIntent,
  createPostgresAuthorizationStore,
  type EntryQuoteBinding,
} from "./authorizer.js";
import { hashMessage } from "./message.js";
import { jsonRpcReceiptFees, parseReceiptFee, runReceiptFeesOnce } from "./receiptFees.js";
import {
  RECEIPT_MINT,
  RECEIPT_SOL,
  receiptBuyMessage,
  receiptFixture,
} from "./receiptFees.testSupport.js";

const url = process.env["PHASEC_TEST_DATABASE_URL"];
const EXEC = "fomo_exec_receipt_test";
const AUTH = "fomo_auth_receipt_test";
const SCREEN = "fomo_screen_receipt_test";
const rolesSql = readFileSync(
  fileURLToPath(new URL("../../../../infra/sql/fomo-product-roles.sql", import.meta.url)),
  "utf8",
);

describe.skipIf(!url)(
  "trusted receipt fees, released fee cap and independent-quote exposure race",
  () => {
    const admin = createPool(url ?? "");
    const pools: pg.Pool[] = [];
    const names: string[] = [];
    afterAll(async () => {
      for (const p of pools) await p.end();
      const cleanup = await admin.connect();
      try {
        // Dropping these disposable databases can wait for a checkpoint on a slow CI disk.
        await cleanup.query("set statement_timeout='90s'");
        for (const name of names) await cleanup.query(`drop database ${name} with (force)`);
        for (const role of [EXEC, AUTH, SCREEN, "fomo_receipt"])
          await cleanup.query(`drop role if exists ${role}`);
      } finally {
        cleanup.release();
      }
      await admin.end();
    }, 120_000);

    async function setup() {
      for (const role of ["fomo_exec", EXEC, AUTH, SCREEN, "fomo_receipt"]) {
        await admin.query(`do $$ begin if not exists(select 1 from pg_roles where rolname='${role}') then
        create role ${role} ${role === "fomo_exec" ? "nologin" : `login password '${role === "fomo_receipt" ? "receipt_test_only" : "local_test_only"}'`}
          ${role === EXEC ? "in role fomo_exec" : ""}; end if; end $$`);
      }
      const name = `fomo_codex_receipts_${names.length + 1}`;
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.query(`create database ${name}`);
      names.push(name);
      const target = new URL(url ?? "");
      target.pathname = `/${name}`;
      const db = createPool(target.toString());
      pools.push(db);
      await migrate(db);
      await db.query(
        "update risk_control set mode='open', bankroll=1000, exit_reserve=5, max_fee=1000000000 where id=1",
      );
      for (const [source, login] of [
        ["fomo_exec", "fomo_exec"],
        ["fomo_auth", AUTH],
        ["fomo_screen", SCREEN],
        ["fomo_receipt", "fomo_receipt"],
      ]) {
        await db.query(`grant connect on database ${name} to ${login}`);
        await db.query(`grant usage on schema public to ${login}`);
        for (const statement of rolesSql
          .replace(/^--.*$/gm, "")
          .split(";")
          .map((s) => s.trim())) {
          if (
            new RegExp(`\\b(TO|FROM) ${source}$`).test(statement) &&
            !statement.startsWith("GRANT CONNECT")
          ) {
            await db.query(statement.replace(new RegExp(`${source}$`), login ?? ""));
          }
        }
      }
      const login = (role: string) => {
        const u = new URL(target);
        u.username = role;
        u.password = role === "fomo_receipt" ? "receipt_test_only" : "local_test_only";
        const p = createPool(u.toString());
        pools.push(p);
        return p;
      };
      return {
        db,
        exec: login(EXEC),
        auth: login(AUTH),
        screen: login(SCREEN),
        receipt: login("fomo_receipt"),
        login,
      };
    }

    async function enroll(db: pg.Pool, intent: string) {
      await db.query(
        `insert into frozen_enrollment
      (id,mint,arm,stage,t0,entry_due,entry_deadline,list_version,policy_version,enrolled)
      values($1,$2,'wallet','post_graduation',now()-interval '181 seconds',now()-interval '1 second',
      now()+interval '59 seconds','fixture','fixture',true)`,
        [intent, RECEIPT_MINT],
      );
    }
    async function quotes(screen: pg.Pool, out = 1_000_000) {
      const at = new Date();
      const result = await screen.query<{ id: string }>(
        "select record_entry_quotes($1,$2,$3,$3,null,null,$4,$5,$3,$3,null,null,'fixture') as id",
        [RECEIPT_MINT, "200000000", at, "99900000", String(out)],
      );
      return result.rows[0]?.id;
    }
    async function authorize(
      box: Awaited<ReturnType<typeof setup>>,
      intent: string,
      fixture: ReturnType<typeof receiptFixture>,
    ) {
      await enroll(box.db, intent);
      await quotes(box.screen);
      const store = createPostgresAuthorizationStore(box.auth, { account: fixture.wallet });
      expect(
        await authorizeIntent(store, {
          intentId: intent,
          mint: RECEIPT_MINT,
          purpose: "entry",
          txMessage: fixture.message,
          wallet: fixture.wallet,
          at: Date.now(),
          reservationUsd: 20,
        }),
      ).toMatchObject({ ok: true });
      expect(await store.consume(intent, hashMessage(fixture.message), Date.now())).not.toBeNull();
      expect(
        await store.recordSignature(intent, hashMessage(fixture.message), fixture.signature),
      ).toBe(true);
      return store;
    }

    it("collects through a real loopback RPC as its own role; unknown fees retain cash and corrections never replay fills", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      const store = await authorize(box, "receipt-entry", fixture);
      await store.recordFeeObservation!({
        intentId: "receipt-entry",
        slot: 1,
        observedAt: Date.now(),
        commitLamports: 5000,
      });
      expect(await store.outstandingFeeLamports!(fixture.wallet, "")).toBe(5000);
      await box.db.query(
        `insert into execution_checkpoint(intent_id,stage,worker_id,chain_event_id,outcome,recorded_at)
      values('receipt-entry','submitted','fixture',$1,'ambiguous',now())`,
        [fixture.signature],
      );
      let response: unknown = null;
      let requests = 0;
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          method: string;
          params: unknown[];
        };
        expect(body.method).toBe("getTransaction");
        expect(body.params[1]).toMatchObject({ commitment: "finalized" });
        requests++;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: response }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture address");
      const rpc = jsonRpcReceiptFees({
        endpoint: `http://127.0.0.1:${address.port}`,
        provider: "loopback-fixture",
      });
      const due = () =>
        box.db.query("update receipt_fee_poll set next_poll_at=now()-interval '1 second'");
      try {
        await expect(runReceiptFeesOnce(box.exec, rpc)).rejects.toThrow(/fomo_receipt/);
        expect(requests).toBe(0);
        const wrongCredential = new URL(box.exec.options.connectionString ?? "");
        wrongCredential.username = "fomo_receipt";
        const wrong = createPool(wrongCredential.toString());
        try {
          await expect(wrong.query("select 1")).rejects.toThrow(/password authentication failed/);
        } finally {
          await wrong.end();
        }
        expect(await runReceiptFeesOnce(box.receipt, rpc)).toEqual({ observed: 0, unknown: 1 });
        expect(await store.reservedTotal()).toBe(20);
        expect((await box.db.query("select * from execution_receipt")).rowCount).toBe(0);
        response = { ...fixture.result(), meta: null };
        await due();
        expect(await runReceiptFeesOnce(box.receipt, rpc)).toEqual({ observed: 0, unknown: 1 });
        expect(await store.outstandingFeeLamports!(fixture.wallet, "")).toBe(5000);
        expect((await box.db.query("select * from execution_receipt")).rowCount).toBe(0);
        response = fixture.result();
        await due();
        expect(await runReceiptFeesOnce(box.receipt, rpc)).toEqual({ observed: 1, unknown: 0 });
        expect(await store.reservedTotal()).toBeCloseTo(19.981, 10);
        expect(await store.outstandingFeeLamports!(fixture.wallet, "")).toBe(0);
        const settlement = (await box.db.query("select * from entry_cash_settlement")).rows[0];
        expect(Number(settlement?.principal_usd)).toBeCloseTo(19.98, 10);
        expect(Number(settlement?.fee_usd)).toBeCloseTo(0.001, 10);
        expect(Number(settlement?.released_usd)).toBeCloseTo(0.019, 10);
        expect((await box.db.query("select * from cash_entry where kind='fill'")).rowCount).toBe(0);
        // A duplicate across a new connection changes no ledger count or revision.
        await due();
        await runReceiptFeesOnce(box.login("fomo_receipt"), rpc);
        expect((await box.db.query("select * from receipt_fee_revision")).rowCount).toBe(1);
        response = fixture.result(7000);
        await due();
        await runReceiptFeesOnce(box.receipt, rpc);
        expect(await store.reservedTotal()).toBeCloseTo(19.9814, 10);
        // Replaying evidence from before the correction cannot restore the superseded fee.
        response = fixture.result();
        await due();
        await runReceiptFeesOnce(box.receipt, rpc);
        expect(
          (
            await box.db.query(
              "select raw_amount::text as amount from fee_component where booked and authoritative",
            )
          ).rows,
        ).toEqual([{ amount: "7000" }]);
        response = fixture.result(7000);
        expect((await box.db.query("select * from receipt_fee_revision")).rowCount).toBe(2);
        await box.exec.query("select apply_execution_receipt($1)", [fixture.signature]);
        await box.exec.query("select apply_execution_receipt($1)", [fixture.signature]);
        expect(
          (
            await box.db.query(
              "select kind,count(*)::int as n from cash_entry group by kind order by kind",
            )
          ).rows,
        ).toEqual([
          { kind: "cost", n: 1 },
          { kind: "fee", n: 1 },
        ]);
        expect(
          (
            await box.db.query(
              "select raw_amount::text as amount from fee_component where booked and authoritative",
            )
          ).rows,
        ).toEqual([{ amount: "7000" }]);
        await expect(
          box.exec.query(
            "select record_receipt_fee('receipt-entry',null,null,null,null,'confirmed',0,1,'forged','x')",
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          box.exec.query("update entry_cash_settlement set released_usd=20"),
        ).rejects.toThrow(/permission denied/);
        await expect(
          box.receipt.query(
            "insert into execution_receipt values ('forged','forged','confirmed',1,0,now())",
          ),
        ).rejects.toThrow(/permission denied/);
        // An expired collector cannot overwrite the later observation.
        await due();
        const claim = (await box.receipt.query("select * from claim_receipt_fees(1)")).rows[0];
        await box.db.query("update receipt_fee_poll set leased_until=now()-interval '1 second'");
        expect(
          (
            await box.receipt.query(
              "select record_receipt_fee($1,$2,$3,$4,$5,'confirmed',0,1234,'fixture',$6) as saved",
              [
                claim.intent_id,
                claim.claim_token,
                claim.signature,
                claim.tx_hash,
                claim.wallet,
                "a".repeat(64),
              ],
            )
          ).rows[0]?.saved,
        ).toBe(false);
        expect(await store.reservedTotal()).toBeCloseTo(19.9814, 10);
        // Exercise the actual packaged process, not only its imported pass function.
        await due();
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(
              new URL("../../../../apps/ingestor/dist/receiptLoop.js", import.meta.url),
            ),
          ],
          {
            env: {
              PATH: process.env["PATH"],
              RECEIPTS_ENABLED: "true",
              RECEIPT_DATABASE_URL: box.receipt.options.connectionString,
              RECEIPT_RPC_URL: `http://127.0.0.1:${address.port}`,
              RECEIPT_PROVIDER_ID: "loopback-fixture",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const exited = once(child, "exit");
        let errors = "";
        child.stderr.on("data", (chunk) => {
          errors += String(chunk);
        });
        try {
          const output = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`receipt process timed out: ${errors}`)),
              10_000,
            );
            child.stdout.once("data", (chunk) => {
              clearTimeout(timer);
              resolve(String(chunk));
            });
            child.once("error", (error) => {
              clearTimeout(timer);
              reject(error);
            });
          });
          expect(JSON.parse(output)).toMatchObject({
            service: "receipt",
            observed: 1,
            submit: false,
          });
        } finally {
          child.kill("SIGTERM");
          await exited;
        }
        expect(errors).toBe("");
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    }, 120_000);

    it("refuses an executor-selected allocation that does not cover the frozen signed notional", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      await enroll(box.db, "allocation-check");
      await quotes(box.screen);
      const store = createPostgresAuthorizationStore(box.auth, { account: fixture.wallet });
      for (const allocation of [0, 5, 19.98, 25, Number.NaN]) {
        expect(
          await authorizeIntent(store, {
            intentId: "allocation-check",
            mint: RECEIPT_MINT,
            purpose: "entry",
            txMessage: fixture.message,
            wallet: fixture.wallet,
            at: Date.now(),
            reservationUsd: allocation,
          }),
        ).toEqual({ ok: false, reason: "allocation_mismatch" });
      }
      expect((await box.db.query("select * from risk_reservation")).rowCount).toBe(0);
      expect((await box.db.query("select * from risk_authorization")).rowCount).toBe(0);
    }, 120_000);

    it("keeps cash unresolved when payer movements are missing or include other costs", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      const store = await authorize(box, "unclassified-entry", fixture);
      await box.db.query(
        `insert into execution_checkpoint(intent_id,stage,worker_id,chain_event_id,outcome,recorded_at)
        values('unclassified-entry','submitted','fixture',$1,'ambiguous',now())`,
        [fixture.signature],
      );
      await runReceiptFeesOnce(box.receipt, {
        provider: "fixture",
        getTransaction: async (identity) =>
          parseReceiptFee({ ...fixture.result(), meta: { fee: 5000, err: null } }, identity),
      });
      expect(await store.reservedTotal()).toBe(20);
      expect((await box.db.query("select * from entry_cash_settlement")).rowCount).toBe(0);
      await box.db.query("update receipt_fee_poll set next_poll_at=now()-interval '1 second'");
      const extraCost = fixture.result();
      extraCost.meta.postBalances = [897_995_000];
      await runReceiptFeesOnce(box.receipt, {
        provider: "fixture",
        getTransaction: async (identity) => parseReceiptFee(extraCost, identity),
      });
      expect(await store.reservedTotal()).toBeCloseTo(20.401, 10);
      expect((await store.control())?.mode).toBe("signing_halt");
      expect((await box.db.query("select * from entry_cash_settlement")).rowCount).toBe(0);
      expect(
        (
          await box.db.query(
            "select raw_amount::text as amount from fee_component where booked and authoritative",
          )
        ).rows,
      ).toEqual([{ amount: "5000" }]);
    }, 120_000);

    it("books a failed transaction fee without fabricating a fill or spending its swap principal", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      const store = await authorize(box, "failed-entry", fixture);
      await box.db.query(
        `insert into execution_checkpoint(intent_id,stage,worker_id,chain_event_id,outcome,recorded_at)
        values('failed-entry','submitted','fixture',$1,'ambiguous',now())`,
        [fixture.signature],
      );
      expect(
        await runReceiptFeesOnce(box.receipt, {
          provider: "fixture",
          getTransaction: async (identity) =>
            parseReceiptFee(
              fixture.result(5000, { InstructionError: [0, "InvalidArgument"] }),
              identity,
            ),
        }),
      ).toEqual({ observed: 1, unknown: 0 });
      expect(await store.reservedTotal()).toBeCloseTo(0.001, 10);
      const recorded = (
        await box.db.query(
          "select principal_usd::text as principal,fee_usd::text as fee from entry_cash_settlement",
        )
      ).rows[0];
      expect(Number(recorded?.principal)).toBe(0);
      expect(Number(recorded?.fee)).toBeCloseTo(0.001, 10);
      expect((await box.db.query("select * from cash_entry where kind='fill'")).rowCount).toBe(0);
      expect((await box.db.query("select * from owner_position")).rowCount).toBe(0);
      // This fee collector never releases mint exposure or asserts liquidation completion.
      expect((await box.db.query("select purpose from risk_reservation")).rows).toEqual([
        { purpose: "entry" },
      ]);
    }, 120_000);

    it("releases exactly .019 through the quote/fill/reconcile services, keeps inventory separate, and survives duplicates and migration", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      const store = await authorize(box, "modeled-entry", fixture);
      const provider: ExitQuoteProvider = {
        quote: async () => null,
        fill: async (input) => ({
          quantity: 1_000_000,
          proceeds: 0,
          fee: 0,
          networkFeeLamports: "5000",
          observedAt: input.now,
          expiresAt: new Date(input.now.getTime() + 60_000),
          route: "fixture",
          modelVersion: "fixture-v1",
          outAmount: 1_000_000,
          otherAmountThreshold: 990_000,
          inAmount: input.inAmount,
          inputMint: RECEIPT_SOL,
          outputMint: RECEIPT_MINT,
          account: fixture.wallet,
          provider: "fixture",
        }),
      };
      expect(await runFillQuoteOnce(box.screen, provider, new Date())).toEqual({
        filled: 1,
        refused: 0,
      });
      expect(await store.reservedTotal()).toBeCloseTo(19.981, 10);
      expect(1000 - (await store.reservedTotal())).toBeCloseTo(980.019, 10);
      expect((await box.db.query("select holding,quantity from owner_position")).rows).toEqual([
        { holding: "simulated", quantity: 1_000_000 },
      ]);
      expect((await box.db.query("select * from execution_receipt")).rowCount).toBe(0);
      expect(
        (await box.db.query("select * from fee_component where booked and authoritative")).rowCount,
      ).toBe(0);
      expect(
        (
          await box.db.query(
            "select profile from fee_component where profile like 'fomo_%' and booked",
          )
        ).rowCount,
      ).toBe(0);
      const before = (await box.db.query("select kind,amount from cash_entry order by id")).rows;
      await runReconcileOnce(box.exec, new Date());
      await box.screen.query("select record_modeled_entry_fee('modeled-entry',5000,'fixture')");
      await migrate(box.db);
      await runFillQuoteOnce(box.login(SCREEN), provider, new Date());
      await runReconcileOnce(box.exec, new Date());
      expect((await box.db.query("select kind,amount from cash_entry order by id")).rows).toEqual(
        before,
      );
      expect(await store.reservedTotal()).toBeCloseTo(19.981, 10);
      await expect(
        box.exec.query("select record_modeled_entry_fee('modeled-entry',0,'fixture')"),
      ).rejects.toThrow(/permission denied/);
      await expect(box.exec.query("select reconcile_entry_cash('modeled-entry')")).rejects.toThrow(
        /permission denied/,
      );
    }, 120_000);

    it("quarantines old native receipt fees on upgrade and never values lamports as dollars", async () => {
      const box = await setup();
      await box.db
        .query(`insert into execution_receipt(chain_event_id,intent_id,outcome,confirmed_out,fee,recorded_at)
        values('old-receipt','old-intent','confirmed',null,5000,now());
        insert into cash_entry(run_id,intent_id,chain_event_id,kind,amount,note,quantity_kind,recorded_at)
        values('old-intent','old-intent','old-receipt','fee',5000,'quantity=confirmed','confirmed',now())`);
      await migrate(box.db);
      await migrate(box.db);
      expect(
        (
          await box.db.query(
            "select kind,amount,valuation_asset from cash_entry where intent_id='old-intent'",
          )
        ).rows,
      ).toEqual([{ kind: "native_fee", amount: 5000, valuation_asset: "SOL-lamports" }]);
      await box.exec.query("select apply_execution_receipt('old-receipt')");
      expect(
        (await box.db.query("select * from cash_entry where intent_id='old-intent' and kind='fee'"))
          .rowCount,
      ).toBe(0);
    }, 120_000);

    it("leaves an unknown modeled fee reserved and rolls back a malformed estimate with its fill", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      await authorize(box, "bad-modeled", fixture);
      const provider: ExitQuoteProvider = {
        quote: async () => null,
        fill: async (input) => ({
          quantity: 1_000_000,
          proceeds: 0,
          fee: 0,
          networkFeeLamports: "not-a-number",
          observedAt: input.now,
          expiresAt: new Date(input.now.getTime() + 60_000),
          route: "fixture",
          modelVersion: "fixture-v1",
          outAmount: 1_000_000,
          otherAmountThreshold: 990_000,
          provider: "fixture",
        }),
      };
      await expect(runFillQuoteOnce(box.screen, provider, new Date())).resolves.toEqual({
        filled: 0,
        refused: 1,
      });
      expect((await box.db.query("select * from cash_entry where kind='fill'")).rowCount).toBe(0);
      provider.fill = async (input) => ({
        quantity: 1_000_000,
        proceeds: 0,
        fee: 0,
        observedAt: input.now,
        expiresAt: new Date(input.now.getTime() + 60_000),
        route: "fixture",
        modelVersion: "fixture-v1",
        outAmount: 1_000_000,
        otherAmountThreshold: 990_000,
        provider: "fixture",
      });
      await runFillQuoteOnce(box.screen, provider, new Date());
      expect(
        Number(
          (await box.db.query("select amount from risk_reservation where id='bad-modeled'")).rows[0]
            ?.amount,
        ),
      ).toBe(20);
      expect((await box.db.query("select * from entry_cash_settlement")).rowCount).toBe(0);
    }, 120_000);

    it("allows only one cross-run entry even when both authorizers already bound different valid quotes", async () => {
      const box = await setup();
      const fixture = receiptFixture();
      await enroll(box.db, "race-a");
      await enroll(box.db, "race-b");
      const first = await quotes(box.screen, 1_000_000);
      const second = await quotes(box.screen, 2_000_000);
      expect(first).not.toBe(second);
      const stores = [
        createPostgresAuthorizationStore(box.auth, { account: fixture.wallet }),
        createPostgresAuthorizationStore(box.login(AUTH), { account: fixture.wallet }),
      ];
      const bindings: EntryQuoteBinding[] = [];
      let release: () => void = () => {};
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      for (const store of stores) {
        const bound = store.boundEntry!;
        store.boundEntry = async (input) => {
          const result = await bound(input);
          bindings.push(result);
          if (bindings.length === 2) release();
          await barrier;
          return result;
        };
      }
      const results = await Promise.all(
        stores.map((store, i) =>
          authorizeIntent(store, {
            intentId: i === 0 ? "race-a" : "race-b",
            mint: RECEIPT_MINT,
            purpose: "entry",
            txMessage: receiptBuyMessage(fixture.wallet, i === 0 ? 1_000_000 : 2_000_000),
            wallet: fixture.wallet,
            at: Date.now(),
            reservationUsd: 20,
          }),
        ),
      );
      expect(bindings.every((b) => b.ok)).toBe(true);
      expect(new Set(bindings.flatMap((b) => (b.ok ? [b.orderId] : []))).size).toBe(2);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: "exposure_open" });
      expect((await box.db.query("select * from risk_authorization")).rowCount).toBe(1);
      expect((await box.db.query("select * from risk_reservation")).rowCount).toBe(1);
      // The winning authorization signs exactly the bound input, not a synthetic fixed amount.
      const winner = (await box.db.query("select intent_id,max_spend from risk_authorization"))
        .rows[0];
      expect(Number(winner?.max_spend)).toBe(99_900_000);
      const signed = sign(
        null,
        receiptBuyMessage(fixture.wallet, winner?.intent_id === "race-a" ? 1_000_000 : 2_000_000),
        fixture.privateKey,
      );
      expect(signed.length).toBe(64);
    }, 120_000);
  },
);
