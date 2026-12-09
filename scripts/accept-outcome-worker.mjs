// Executed inside the retained candidate with synthetic data and loopback providers only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import { URL } from "node:url";
import { createPool, USDC_MINT, TEST_SIGNER_WALLET } from "./packages/core/dist/index.js";
import { POLICY_VERSION } from "./packages/core/dist/phasec/policy.js";

assert.equal(process.env.RUN_OUTCOME_ACCEPTANCE, "synthetic-only");
const base = new URL(process.env.DATABASE_URL);
assert.match(base.pathname, /^\/(fomo_outcomes_ci|fomo_test)$/);
const admin = createPool(base.toString());
const login = (role, password) => {
  const next = new URL(base);
  next.username = role;
  next.password = password;
  return next.toString();
};
const mint = "9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK";
const screenUrl = login("fomo_screen", "ci-screen-password1");
const screen = createPool(screenUrl);
await admin.query("update risk_control set mode='open', bankroll=1000 where id=1");
await admin.query(
  `insert into raw_events(signature,event_index,slot,program_id,event_kind,mint,payload,byte_length)
 values('outcomes-ci',0,1,'prog','pump_create',$1,'{}',2)`,
  [mint],
);
async function enroll(mint) {
  const candidate = await screen.query(
    `insert into phasec_candidate
 (pass_at,mint,stage,group_name,verdict,reason,recorded_only,during_pause,outcome_due_at)
 values(now()-interval '190 seconds',$1,'post_graduation','wallet','pass','admitted',false,false,now()+interval '1 hour')
 returning id::text, pass_at`,
    [mint],
  );
  const id = `exec:candidate:${candidate.rows[0].id}`;
  await screen.query("select qualify_run($1,'solana',$2,$3,$4,'post_graduation')", [
    id,
    mint,
    candidate.rows[0].pass_at,
    POLICY_VERSION,
  ]);
  return id;
}

let quoteCalls = 0;
const provider = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { context: { slot: 1 }, value: 1000000000 },
        }),
      );
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    assert.equal(url.pathname, "/quote");
    quoteCalls++;
    // Even an unsuccessful transmission consumes a unit; the next pass retries.
    if (quoteCalls === 1) {
      res.statusCode = 429;
      res.end(JSON.stringify({ error: "synthetic rate limit" }));
      return;
    }
    const amount = url.searchParams.get("amount");
    const outputMint = url.searchParams.get("outputMint");
    const outAmount =
      outputMint === USDC_MINT ? String((BigInt(amount) * 200n) / 1000n) : "1000000";
    res.end(
      JSON.stringify({
        inputMint: url.searchParams.get("inputMint"),
        outputMint,
        inAmount: amount,
        outAmount,
        otherAmountThreshold: outAmount,
        priceImpactPct: "0",
        contextSlot: 1,
      }),
    );
  });
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${provider.address().port}`;
const children = [];
function launch(file, args, env) {
  const child = spawn(process.execPath, [file, ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { child, exited: once(child, "exit"), log: "", stopped: false };
  children.push(state);
  child.stdout.on("data", (b) => (state.log += b));
  child.stderr.on("data", (b) => (state.log += b));
  return state;
}
async function waitFor(check, detail) {
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`${detail}: ${children.map((c) => c.log.slice(-1800)).join("\n")}`);
}
async function stop(state, expected = 0) {
  if (state.stopped) return;
  state.stopped = true;
  if (state.child.exitCode === null) state.child.kill("SIGTERM");
  const [code] = await Promise.race([
    state.exited,
    delay(12000, undefined, { ref: false }).then(() => {
      throw new Error("shutdown timed out");
    }),
  ]);
  assert.equal(code, expected, state.log.slice(-1600));
}
const outcomeEnv = {
  OUTCOMES_ENABLED: "true",
  OUTCOMES_DATABASE_URL: screenUrl,
  JUPITER_QUOTE_BASE: `${endpoint}/quote`,
  AUTOBUY_MODE: "dry_run",
  OUTCOMES_QUOTES_PER_MINUTE: "24",
  OUTCOMES_QUOTES_PER_DAY: "4",
};
try {
  for (const flag of [undefined, "", "false", "TRUE"]) {
    const disabled = launch("apps/screener/dist/outcomeWorker.js", [], {
      ...(flag === undefined ? {} : { OUTCOMES_ENABLED: flag }),
      // Even a bad shared environment must remain inert when the service is off.
      DATABASE_URL: "not-a-database",
      TELEGRAM_BOT_TOKEN: "unused-ci-token",
    });
    await disabled.exited;
    await stop(disabled);
    assert.equal(disabled.log, "");
  }
  const privileged = launch("apps/screener/dist/outcomeWorker.js", [], {
    ...outcomeEnv,
    OUTCOMES_DATABASE_URL: base.toString(),
  });
  await privileged.exited;
  assert.match(privileged.log, /outcomes refused: database role/);
  await stop(privileged, 1);
  assert.equal(quoteCalls, 0);
  const outcomes = launch("apps/screener/dist/outcomeWorker.js", [], outcomeEnv);
  await waitFor(() => outcomes.log.includes("outcomes started"), "outcome startup");
  // Cover both the execution cadence and a second horizon tick with no due work.
  await delay(21_000);
  assert.equal(quoteCalls, 0, "idle worker must not poll the quote provider");
  assert.equal(
    (await admin.query("select count(*)::int as n from outcome_quote_request")).rows[0].n,
    0,
  );
  const id = await enroll(mint);
  const auth = launch("apps/ingestor/dist/authorizer.js", [], {
    DATABASE_URL: login("fomo_auth", "ci-auth-password1"),
    AUTHORIZER_TOKEN: "ci-authorizer-token",
    SIGNER_PUBLIC_KEY: TEST_SIGNER_WALLET,
    SOLANA_RPC_URL: endpoint,
  });
  const signer = launch("apps/ingestor/dist/signer.js", [], {
    SIGNER_MODE: "test",
    SIGNER_TOKEN: "ci-signer-token",
    AUTHORIZER_URL: "http://127.0.0.1:8791",
    AUTHORIZER_TOKEN: "ci-authorizer-token",
    AUTOBUY_MODE: "dry_run",
  });
  await waitFor(
    () => auth.log.includes("authorizer listening") && signer.log.includes("signer listening"),
    "signing boundaries",
  );
  launch("apps/ingestor/dist/serviceLoop.js", ["executor"], {
    DATABASE_URL: login("fomo_exec_w1", "ci-worker1-password1"),
    AUTHORIZER_URL: "http://127.0.0.1:8791",
    AUTHORIZER_TOKEN: "ci-authorizer-token",
    SIGNER_URL: "http://127.0.0.1:8790",
    SIGNER_TOKEN: "ci-signer-token",
    SIGNER_PUBLIC_KEY: TEST_SIGNER_WALLET,
    SOLANA_RPC_URL: endpoint,
    AUTOBUY_MODE: "dry_run",
  });
  const competing = launch("apps/screener/dist/outcomeWorker.js", [], outcomeEnv);
  await competing.exited;
  assert.match(competing.log, /outcome worker already running/);
  await stop(competing, 1);
  await waitFor(
    async () =>
      (await admin.query("select count(*)::int as n from simulated_quote where intent_id=$1", [id]))
        .rows[0].n === 1,
    "quote-backed fill without a screener pass",
  );
  const filled = await admin.query(
    `select q.quote_observed_at <= e.entry_deadline as timely,
    q.out_amount::text, q.in_amount::text, a.signature is not null as signed
    from simulated_quote q join frozen_enrollment e on e.id=q.intent_id
    join risk_authorization a on a.intent_id=q.intent_id where q.intent_id=$1`,
    [id],
  );
  assert.deepEqual(filled.rows[0], {
    timely: true,
    out_amount: "1000000",
    in_amount: "99900000",
    signed: true,
  });
  assert.equal(quoteCalls, 4, "one 429, reference, order, then fill");
  assert.deepEqual((await admin.query("select used, day_limit from outcome_quote_day")).rows, [
    { used: 4, day_limit: 4 },
  ]);
  assert.equal(
    (await admin.query("select count(*)::int as n from outcome_quote_request")).rows[0].n,
    4,
  );
  await stop(outcomes);
  const restarted = launch("apps/screener/dist/outcomeWorker.js", [], outcomeEnv);
  await waitFor(() => restarted.log.includes("outcomes started"), "outcome restart");
  await delay(750);
  assert.equal(
    (await admin.query("select count(*)::int as n from simulated_quote where intent_id=$1", [id]))
      .rows[0].n,
    1,
  );
  assert.equal(
    (
      await admin.query(
        "select count(*)::int as n from cash_entry where intent_id=$1 and kind='fill'",
        [id],
      )
    ).rows[0].n,
    1,
  );
  assert.equal(
    (
      await admin.query(
        "select count(*)::int as n from execution_checkpoint where stage in ('submitted','confirmed')",
      )
    ).rows[0].n,
    0,
  );
  const blockedId = await enroll("7YttLkHDo8aHKY7eFtHKVH2kSK7bB7m7QkZBxeUQNPLa");
  await waitFor(
    () => restarted.log.includes('"reason":"daily_limit"'),
    "restart keeps exhausted budget",
  );
  assert.equal(quoteCalls, 4, "exhaustion must not make another provider call");
  assert.equal(
    (
      await admin.query("select count(*)::int as n from simulated_quote where intent_id=$1", [
        blockedId,
      ])
    ).rows[0].n,
    0,
  );
  // A database permission error is indistinguishable from unavailable accounting:
  // the actual worker must fail closed before making the request.
  await admin.query(
    "revoke execute on function reserve_outcome_quote(integer,integer) from fomo_screen",
  );
  await waitFor(
    () => restarted.log.includes("quote budget unavailable; no request sent"),
    "budget database error",
  );
  assert.equal(quoteCalls, 4);
  assert.equal(
    (await admin.query("select count(*)::int as n from outcome_quote_request")).rows[0].n,
    4,
  );
  assert.ok(!children.some((c) => c.log.includes("MaxListenersExceededWarning")));
  process.stdout.write(
    "outcome worker acceptance passed: idle=0, charged429=1, requests=4/4, exhausted restart and budget errors=0 sends; timely fill, leader exclusion, one fill; submit=false\n",
  );
} finally {
  for (const child of children.reverse()) if (!child.stopped) await stop(child);
  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  await screen.end();
  await admin.end();
}
