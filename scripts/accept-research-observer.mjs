// Real entrypoint, shipped restricted role, synthetic data and a loopback counting provider.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import { URL } from "node:url";
import {
  createPool,
  registerResearchRun,
  SOL_MINT,
  USDC_MINT,
} from "./packages/core/dist/index.js";

assert.equal(process.env.RUN_RESEARCH_OBSERVER_ACCEPTANCE, "synthetic-only");
const base = new URL(process.env.DATABASE_URL);
assert.match(base.pathname, /^\/(fomo_research_ci|fomo_test)$/);
const owner = createPool(base.toString());
const observerUrl = new URL(base);
observerUrl.username = "fomo_research_observer";
observerUrl.password = "ci-research-password1";
const observer = createPool(observerUrl.toString());
const config = {
  version: "research-enrollment-v1",
  mode: "shadow",
  sourceCommit: "b".repeat(40),
  cohortVersion: "synthetic",
  venue: "pump",
  seed: "research-observer-acceptance",
  startsAt: new Date(Date.now() - 86_400_000).toISOString(),
  endsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  stage: "post_graduation",
  allocatedUsd: 20,
  entryDelaySeconds: 180,
  entryLatenessSeconds: 60,
  exitDelaySeconds: 3600,
  feeModel: "jupiter_direct",
  screenRules: {
    failMintAuthority: true,
    failFreezeAuthority: true,
    transferFeeBpsAbove: 300,
    exitImpactPctAbove: 10,
    top10Warn: 35,
    sniperWarn: 30,
    minLiquidityUsd: 15000,
    minMakers1h: 50,
  },
};
await registerResearchRun(owner, "observer-acceptance", config);
async function seed(mint, arm = "wallet", age = 185) {
  // Synthetic input clock only. The worker has no clock override or owner credential.
  await owner.query(
    `insert into phasec_screen_decision(id,mint,stage,decided_at,verdict,group_name,body,source)
    values($1,$2,'post_graduation',clock_timestamp()-$3*interval '1 second','pass','wallet','{}','screen')`,
    [mint, mint, age],
  );
  await owner.query(
    `insert into research_batch(run_id,id,observed_at,decided_at,result)
    select 'observer-acceptance',$1,decided_at,decided_at,'{}' from phasec_screen_decision where id=$1`,
    [mint],
  );
  await owner.query(
    `insert into research_enrollment(run_id,mint,batch_id,decision_id,arm,decided_at,
    entry_due_at,latest_entry_at,allocated_usd,exit_delay_seconds,during_pause,facts)
    select run_id,$1,id,$1,$2,decided_at,decided_at+interval '180 seconds',
      decided_at+interval '240 seconds',20,3600,false,'{}' from research_batch where id=$1`,
    [mint, arm],
  );
}
const calls = [];
let failNext = false;
const server = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(req.method, "GET");
    assert.equal(url.pathname, "/swap/v2/order");
    assert.equal(url.searchParams.has("taker"), false);
    assert.equal(url.searchParams.has("payer"), false);
    calls.push({
      at: Date.now(),
      input: url.searchParams.get("inputMint"),
      output: url.searchParams.get("outputMint"),
    });
    if (failNext) {
      failNext = false;
      res.statusCode = 404;
      res.end('{"error":"synthetic provider error"}');
      return;
    }
    const input = url.searchParams.get("inputMint"),
      output = url.searchParams.get("outputMint"),
      amount = url.searchParams.get("amount");
    const out =
      output === USDC_MINT
        ? String((BigInt(amount) * 200n) / 1000n)
        : output === SOL_MINT
          ? "100000000"
          : "1000000";
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        inputMint: input,
        outputMint: output,
        inAmount: amount,
        outAmount: out,
        otherAmountThreshold: out,
        swapMode: "ExactIn",
        slippageBps: Number(url.searchParams.get("slippageBps")),
        router: "metis",
        transaction: null,
        feeBps: 50,
        feeMint: input,
        platformFee: { amount: "1", feeBps: 50, feeMint: input },
      }),
    );
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const settings = {
  RESEARCH_OUTCOMES_ENABLED: "true",
  RESEARCH_DATABASE_URL: observerUrl.toString(),
  RESEARCH_QUOTE_BASE: `http://127.0.0.1:${server.address().port}/swap/v2/order`,
  RESEARCH_TEST_PROVIDER: "loopback",
  NODE_ENV: "test",
  AUTOBUY_MODE: "dry_run",
  OUTCOMES_QUOTES_PER_MINUTE: "24",
  OUTCOMES_QUOTES_PER_DAY: "40",
};
const children = [];
function launch(env = settings) {
  const child = spawn(process.execPath, ["apps/screener/dist/researchObserver.js"], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { child, exit: once(child, "exit"), log: "", stopped: false };
  children.push(state);
  child.stdout.on("data", (v) => {
    state.log += v;
  });
  child.stderr.on("data", (v) => {
    state.log += v;
  });
  return state;
}
async function until(check, label, limit = 40_000) {
  for (let elapsed = 0; elapsed < limit; elapsed += 100) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`${label}: ${children.map((c) => c.log.slice(-2000)).join("\n")}`);
}
async function stop(state, expected = 0) {
  if (state.stopped) return;
  state.stopped = true;
  if (state.child.exitCode === null) state.child.kill("SIGTERM");
  const [code] = await Promise.race([
    state.exit,
    delay(12_000, undefined, { ref: false }).then(() => {
      throw new Error("observer shutdown timeout");
    }),
  ]);
  assert.equal(code, expected, state.log);
}
const entryCount = async () =>
  Number(
    (
      await owner.query(
        "select count(*) n from research_observation where label='entry' and state='quoted'",
      )
    ).rows[0].n,
  );
try {
  for (const flag of [undefined, "false", "TRUE"]) {
    const disabled = launch({
      RESEARCH_OUTCOMES_ENABLED: flag,
      DATABASE_URL: "unused",
      SIGNER_TOKEN: "unused",
    });
    await disabled.exit;
    await stop(disabled);
    assert.equal(disabled.log, "");
  }
  for (const extra of [
    { RESEARCH_DATABASE_URL: base.toString() },
    { SIGNER_TOKEN: "test-only-secret" },
    { PAPER_ENABLED: "true" },
  ]) {
    const refused = launch({ ...settings, ...extra });
    await refused.exit;
    await stop(refused, 1);
  }
  assert.equal(calls.length, 0);
  let active = launch();
  await until(() => active.log.includes("research observer started"), "startup");
  await delay(2100);
  assert.equal(calls.length, 0, "idle observer sends no requests");
  const competitor = launch();
  await competitor.exit;
  await stop(competitor, 1);
  assert.match(competitor.log, /already running/);
  await seed("ResearchObservedWallet");
  await seed("ResearchObservedControl", "screened_control");
  await seed("ResearchObservedBenchmark", "pre_screen");
  failNext = true;
  await until(async () => (await entryCount()) === 3, "three-arm entries");
  await stop(active);
  assert.equal(calls.length, 10);
  for (let i = 1; i < calls.length; i++)
    assert.ok(calls[i].at - calls[i - 1].at >= 2300, "provider calls are paced");
  assert.equal(Number((await owner.query("select used from outcome_quote_day")).rows[0].used), 10);
  assert.equal(
    Number(
      (
        await owner.query(
          "select count(*) n from research_quote_response where http_status=404 and status='http_error' and quote is null",
        )
      ).rows[0].n,
    ),
    1,
  );
  const entries = (
    await owner.query("select * from research_observation where label='entry' order by mint")
  ).rows;
  assert.equal(entries.length, 3);
  assert.ok(
    entries.every(
      (e) =>
        e.primary_net_return === null &&
        !e.primary_eligible &&
        e.evidence.externalFees === "unknown",
    ),
  );
  assert.ok(
    entries.every((e) => e.evidence.quantity === "1000000" && e.evidence.inLamports === "99900000"),
  );
  const horizon = (
    await owner.query(`select h.label,extract(epoch from h.due_at-e.observed_at)::int delta
    from research_observation h join research_observation e on e.run_id=h.run_id and e.mint=h.mint and e.label='entry'
    where h.label<>'entry' order by h.mint,h.due_at`)
  ).rows;
  assert.equal(horizon.length, 12);
  assert.deepEqual(
    horizon.slice(0, 4).map((r) => r.delta),
    [900, 1800, 2700, 3600],
  );
  active = launch();
  await until(() => active.log.includes("research observer started"), "restart");
  await delay(2100);
  assert.equal(calls.length, 10, "restart does not replay completed observations");
  await stop(active);

  // Explicit historical synthetic observation. Runtime keeps the actual DB clock.
  // The owner disables the immutable guard only for this fixture transaction.
  await seed("ResearchHistorical", "wallet", 3785);
  await owner.query("begin");
  try {
    await owner.query(
      "alter table research_observation disable trigger research_observation_guard",
    );
    await owner.query(`insert into research_observation(run_id,mint,label,due_at,latest_at,state,observed_at,evidence)
      select run_id,mint,'entry',entry_due_at,latest_entry_at,'quoted',entry_due_at,'{"quantity":"1000000","externalFees":"unknown","fixture":"historical"}'
      from research_enrollment where mint='ResearchHistorical'`);
    await owner.query("alter table research_observation enable trigger research_observation_guard");
    await owner.query(`insert into research_observation(run_id,mint,label,due_at,latest_at)
      select run_id,mint,n::text||'m',observed_at+n*interval '1 minute',observed_at+n*interval '1 minute'+interval '3 minutes'
      from research_observation cross join unnest(array[15,30,45,60]) n where mint='ResearchHistorical' and label='entry'`);
    await owner.query("commit");
  } catch (error) {
    await owner.query("rollback");
    throw error;
  }
  active = launch();
  await until(
    async () =>
      (
        await owner.query(
          "select state from research_observation where mint='ResearchHistorical' and label='60m'",
        )
      ).rows[0]?.state === "quoted",
    "historical 60m observation",
  );
  await stop(active);
  const historical = (
    await owner.query(
      "select label,state,evidence,primary_net_return from research_observation where mint='ResearchHistorical' order by due_at",
    )
  ).rows;
  assert.deepEqual(
    historical.map((r) => r.state),
    ["quoted", "unresolved", "unresolved", "unresolved", "quoted"],
  );
  assert.equal(historical[4].evidence.grossUsdcAtoms, "20000000");
  assert.equal(historical[4].primary_net_return, null);
  assert.equal(calls.length, 12);
  for (const sql of [
    "delete from research_quote_attempt",
    "update research_quote_response set quote='{}'",
    "update research_observation set primary_net_return=1",
    "update research_observation set observed_at=now()",
    "insert into risk_authorization(intent_id) values('forged')",
    "update risk_control set mode='open'",
    "delete from research_enrollment",
  ])
    await assert.rejects(observer.query(sql), /permission denied/);
  await assert.rejects(
    owner.query("update research_observation set evidence='{}' where label='entry'"),
    /final/,
  );
  await seed("ResearchExpired", "wallet", 245);
  await observer.query(`insert into research_observation(run_id,mint,label,due_at,latest_at)
    select run_id,mint,'entry',entry_due_at,latest_entry_at from research_enrollment where mint='ResearchExpired'`);
  await assert.rejects(
    observer.query("update research_observation set state='quoted' where mint='ResearchExpired'"),
    /outside observation window/,
  );
  await seed("ResearchDatabaseFailure");
  await owner.query(
    "revoke execute on function reserve_outcome_quote(integer,integer) from fomo_research_observer",
  );
  const calledBeforeFailure = calls.length;
  const noBudgetAccess = launch();
  await noBudgetAccess.exit;
  await stop(noBudgetAccess, 1);
  assert.match(noBudgetAccess.log, /permission denied for function reserve_outcome_quote/);
  assert.equal(calls.length, calledBeforeFailure, "budget DB failure sends nothing");
  assert.equal(
    Number(
      (
        await owner.query(
          "select count(*) n from research_quote_attempt where mint='ResearchDatabaseFailure'",
        )
      ).rows[0].n,
    ),
    0,
  );
  await owner.query(
    "grant execute on function reserve_outcome_quote(integer,integer) to fomo_research_observer",
  );
  const calledBeforeCap = calls.length;
  await owner.query("update outcome_quote_day set used=40");
  await seed("ResearchBudget");
  active = launch();
  await until(
    async () =>
      (
        await owner.query(
          "select evidence from research_observation where mint='ResearchBudget' and label='entry'",
        )
      ).rows[0]?.evidence?.lastFailure === "budget:daily_limit",
    "durable budget denial",
  );
  await stop(active);
  assert.equal(calls.length, calledBeforeCap);
  active = launch();
  await until(() => active.log.includes("research observer started"), "budget restart");
  await delay(2100);
  await stop(active);
  assert.equal(calls.length, calledBeforeCap);
  const unchanged = await owner.query(`select (select count(*)::int from owner_position) positions,
    (select count(*)::int from risk_authorization) authorizations,(select count(*)::int from risk_reservation) reservations,
    (select count(*)::int from cash_entry) cash,(select count(*)::int from phasec_position) paper,(select count(*)::int from phasec_alert) alerts`);
  assert.deepEqual(unchanged.rows[0], {
    positions: 0,
    authorizations: 0,
    reservations: 0,
    cash: 0,
    paper: 0,
    alerts: 0,
  });
  process.stdout.write(
    "research observer acceptance passed: real entrypoint, restricted role, three arms, paced and charged retries, immutable attempts, restart, historical horizon, deadline refusal, unknown fees, durable budget, zero sends on budget DB failure, no trading writes\n",
  );
} finally {
  for (const child of children) if (!child.stopped) await stop(child);
  await new Promise((resolve) => server.close(resolve));
  await observer.end();
  await owner.end();
}
