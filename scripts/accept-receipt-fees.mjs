// Run by compose-gates inside the candidate image, using disposable CI data and loopback RPC.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import { URL } from "node:url";
import { createPool } from "./packages/core/dist/index.js";
import {
  authorizeIntent,
  createPostgresAuthorizationStore,
} from "./packages/core/dist/execution/authorizer.js";
import { hashMessage } from "./packages/core/dist/execution/message.js";
import {
  receiptFixture,
  receiptBuyMessage,
  RECEIPT_MINT,
} from "./packages/core/dist/execution/receiptFees.testSupport.js";
import { runFillQuoteOnce, runReconcileOnce } from "./packages/core/dist/workflow/servicePass.js";

assert.equal(process.env.RUN_RECEIPT_ACCEPTANCE, "synthetic-only");
const url = new URL(process.env.DATABASE_URL);
assert.match(url.pathname, /^\/(fomo_receipts_ci|fomo_test)$/);
const admin = createPool(url.toString());
const pools = [admin];
function login(name, password) {
  const next = new URL(url);
  next.username = name;
  next.password = password;
  const pool = createPool(next.toString());
  pools.push(pool);
  return pool;
}
const auth = login("fomo_auth", "ci-auth-password1");
const screen = login("fomo_screen", "ci-screen-password1");
const worker = login("fomo_exec_w1", "ci-worker1-password1");
const receipt = login("fomo_receipt", "ci-receipt-password1");
const replies = new Map();
let requests = 0;
const rpc = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const query = JSON.parse(body);
  assert.equal(query.method, "getTransaction");
  assert.equal(query.params[1].commitment, "finalized");
  requests++;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: replies.get(query.params[0]) ?? null }));
});
await new Promise((resolve) => rpc.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${rpc.address().port}`;
let child;
let exited;
function start() {
  child = spawn(process.execPath, ["apps/ingestor/dist/receiptLoop.js"], {
    env: {
      PATH: process.env.PATH,
      RECEIPTS_ENABLED: "true",
      RECEIPT_DATABASE_URL: receipt.options.connectionString,
      RECEIPT_RPC_URL: endpoint,
      RECEIPT_PROVIDER_ID: "ci-loopback",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  exited = once(child, "exit");
  child.stdout.resume();
  child.stderr.pipe(process.stderr);
}
async function stop() {
  if (!child) return;
  child.kill("SIGTERM");
  const [code] = await Promise.race([
    exited,
    delay(15000, undefined, { ref: false }).then(() => {
      throw new Error("receipt process did not stop");
    }),
  ]);
  assert.equal(code, 0);
  child = undefined;
}
async function waitFor(sql, expected) {
  for (let i = 0; i < 150; i++) {
    if ((await admin.query(sql)).rows[0]?.value === expected) return;
    await delay(100);
  }
  throw new Error(`receipt acceptance timed out: ${sql}`);
}
async function enroll(id) {
  await admin.query(
    `insert into frozen_enrollment
    (id,mint,arm,stage,t0,entry_due,entry_deadline,list_version,policy_version,enrolled)
    values($1,$2,'wallet','post_graduation',now()-interval '181 seconds',now()-interval '1 second',
      now()+interval '59 seconds','fixture','fixture',true)`,
    [id, RECEIPT_MINT],
  );
}
async function quote(out = 1000000) {
  const at = new Date();
  return (
    await screen.query(
      "select record_entry_quotes($1,$2,$3,$3,null,null,$4,$5,$3,$3,null,null,'fixture') as id",
      [RECEIPT_MINT, "200000000", at, "99900000", String(out)],
    )
  ).rows[0].id;
}
async function signed(id, fixture, domain) {
  await enroll(id);
  await quote();
  const store = createPostgresAuthorizationStore(auth, {
    account: fixture.wallet,
    executionDomain: domain,
  });
  assert.equal(
    (
      await authorizeIntent(store, {
        intentId: id,
        mint: RECEIPT_MINT,
        purpose: "entry",
        txMessage: fixture.message,
        wallet: fixture.wallet,
        at: Date.now(),
        reservationUsd: 20,
      })
    ).ok,
    true,
  );
  assert.ok(await store.consume(id, hashMessage(fixture.message), Date.now()));
  assert.equal(
    await store.recordSignature(id, hashMessage(fixture.message), fixture.signature),
    true,
  );
  return store;
}
async function submitted(id, fixture) {
  await admin.query(
    `insert into execution_checkpoint(intent_id,stage,worker_id,chain_event_id,outcome,recorded_at)
    values($1,'submitted','ci-fixture',$2,'ambiguous',now())`,
    [id, fixture.signature],
  );
}
async function due() {
  await admin.query("update receipt_fee_poll set next_poll_at=now()-interval '1 second'");
}
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}
try {
  assert.equal(
    (await admin.query("select count(*)::int as n from risk_authorization")).rows[0].n,
    0,
  );
  await admin.query(
    "update risk_control set mode='open',bankroll=1000,exit_reserve=5,max_fee=1000000000 where id=1",
  );
  const { encodeBase58 } = await import("./packages/core/dist/ingest/base58.js");
  const txid = (f) => encodeBase58(Buffer.from(f.signature, "base64url"));
  const good = receiptFixture();
  const paidFailure = receiptFixture();
  const goodStore = await signed("ci-receipt", good, "ci-receipt");
  await submitted("ci-receipt", good);
  const failedStore = await signed("ci-failed", paidFailure, "ci-failed");
  await submitted("ci-failed", paidFailure);
  replies.set(
    txid(paidFailure),
    paidFailure.result(5000, { InstructionError: [0, "InvalidArgument"] }),
  );
  start();
  await waitFor(
    "select last_state as value from receipt_fee_poll where intent_id='ci-receipt'",
    "missing",
  );
  await waitFor(
    "select outcome as value from execution_receipt where intent_id='ci-failed'",
    "failed",
  );
  near(await goodStore.reservedTotal(), 20);
  near(await failedStore.reservedTotal(), 0.001);
  replies.set(txid(good), { ...good.result(), meta: null });
  await due();
  await waitFor(
    "select last_state as value from receipt_fee_poll where intent_id='ci-receipt'",
    "invalid",
  );
  near(await goodStore.reservedTotal(), 20);
  replies.set(txid(good), good.result());
  await due();
  await waitFor(
    "select outcome as value from execution_receipt where intent_id='ci-receipt'",
    "confirmed",
  );
  near(await goodStore.reservedTotal(), 19.981);
  await stop();
  await due();
  const before = requests;
  start();
  for (let i = 0; requests < before + 2 && i < 150; i++) await delay(100);
  assert.ok(requests >= before + 2);
  await stop();
  assert.equal(
    (await admin.query("select count(*)::int as n from receipt_fee_revision")).rows[0].n,
    2,
  );
  replies.set(txid(good), good.result(7000));
  await due();
  start();
  await waitFor(
    "select fee::int as value from execution_receipt where intent_id='ci-receipt'",
    7000,
  );
  await stop();
  near(await goodStore.reservedTotal(), 19.9814);
  assert.equal(
    (await admin.query("select count(*)::int as n from cash_entry where kind='fill'")).rows[0].n,
    0,
  );
  assert.equal(
    (await admin.query("select count(*)::int as n from cash_entry where kind='fee'")).rows[0].n,
    2,
  );
  await assert.rejects(
    worker.query("select reconcile_entry_cash('ci-receipt')"),
    /permission denied/,
  );

  const modeled = receiptFixture();
  const modelStore = await signed("ci-model", modeled, "ci-model");
  const provider = {
    quote: async () => null,
    fill: async (input) => ({
      quantity: 1000000,
      proceeds: 0,
      fee: 0,
      networkFeeLamports: "5000",
      observedAt: input.now,
      expiresAt: new Date(input.now.getTime() + 60000),
      route: "fixture",
      modelVersion: "ci-v1",
      outAmount: 1000000,
      otherAmountThreshold: 990000,
      provider: "fixture",
    }),
  };
  assert.deepEqual(await runFillQuoteOnce(screen, provider, new Date()), { filled: 1, refused: 0 });
  near(await modelStore.reservedTotal(), 19.981);
  near(1000 - (await modelStore.reservedTotal()), 980.019);
  const settled = (
    await admin.query("select * from entry_cash_settlement where intent_id='ci-model'")
  ).rows[0];
  near(Number(settled.released_usd), 0.019);
  assert.equal(
    (await admin.query("select quantity from owner_position where mint=$1", [RECEIPT_MINT])).rows[0]
      .quantity,
    1000000,
  );
  const cashBefore = (
    await admin.query("select kind,amount from cash_entry where intent_id='ci-model' order by id")
  ).rows;
  await runReconcileOnce(worker, new Date());
  await screen.query("select record_modeled_entry_fee('ci-model',5000,'fixture')");
  await runFillQuoteOnce(screen, provider, new Date());
  assert.deepEqual(
    (await admin.query("select kind,amount from cash_entry where intent_id='ci-model' order by id"))
      .rows,
    cashBefore,
  );

  const racing = receiptFixture();
  await enroll("ci-race-a");
  await enroll("ci-race-b");
  assert.notEqual(await quote(1000000), await quote(2000000));
  const stores = [0, 1].map(() =>
    createPostgresAuthorizationStore(auth, { account: racing.wallet, executionDomain: "ci-race" }),
  );
  const bindings = [];
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  for (const store of stores) {
    const bound = store.boundEntry;
    store.boundEntry = async (input) => {
      const result = await bound(input);
      bindings.push(result);
      if (bindings.length === 2) release();
      await barrier;
      return result;
    };
  }
  const decisions = await Promise.all(
    stores.map((store, i) =>
      authorizeIntent(store, {
        intentId: i === 0 ? "ci-race-a" : "ci-race-b",
        mint: RECEIPT_MINT,
        purpose: "entry",
        txMessage: receiptBuyMessage(racing.wallet, i === 0 ? 1000000 : 2000000),
        wallet: racing.wallet,
        at: Date.now(),
        reservationUsd: 20,
      }),
    ),
  );
  assert.ok(bindings.every((b) => b.ok));
  assert.equal(new Set(bindings.map((b) => b.orderId)).size, 2);
  assert.equal(decisions.filter((d) => d.ok).length, 1);
  assert.deepEqual(
    decisions.find((d) => !d.ok),
    { ok: false, reason: "exposure_open" },
  );
  assert.equal(
    (
      await admin.query(
        "select count(*)::int as n from risk_reservation where execution_domain='ci-race'",
      )
    ).rows[0].n,
    1,
  );
  process.stdout.write(
    "receipt acceptance passed: process, missing/failed/confirmed fees, restart, correction, cap release, distinct-quote race; submit=false\n",
  );
} finally {
  await stop();
  rpc.closeAllConnections();
  await new Promise((resolve) => rpc.close(resolve));
  for (const pool of pools) await pool.end();
}
