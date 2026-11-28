import process from "node:process";
import pg from "pg";

import { bookScaleHalf, scaleOutRoundTrip } from "/app/packages/core/dist/phasec/quote.js";
import { planExit } from "/app/packages/core/dist/phasec/exit.js";
import { screenCoin } from "/app/packages/core/dist/phasec/screen.js";
import { stageAdmission } from "/app/packages/core/dist/records/decisionFacts.js";
import { EXPERIMENT_PROTOCOL } from "/app/packages/core/dist/phasec/experimentProtocol.js";
import {
  deadCoinObservation,
  mihaoObservation,
  secondWaveSignal,
} from "/app/packages/core/dist/phasec/secondWave.js";
import { dashboardView } from "/app/packages/core/dist/dashboard/view.js";
import { formatCrashAlert } from "/app/packages/core/dist/telegram/crashAlert.js";

const fail = (message) => {
  process.stderr.write(`sequence stopped: ${message}\n`);
  process.exit(1);
};

const now = new Date("2026-11-28T00:30:00.000Z");
const opened = new Date("2026-11-28T00:00:00.000Z");
const rules = {
  failMintAuthority: true,
  failFreezeAuthority: true,
  transferFeeBpsAbove: 100,
  exitImpactPctAbove: 25,
  top10Warn: 30,
  sniperWarn: 20,
  minLiquidityUsd: 100,
  minMakers1h: 1,
};
const baseFacts = {
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  transferFeeBps: 0,
  exitQuoteImpactPct: 1,
  entryQuoteImpactPct: 1,
  top10HoldersPct: 10,
  sniperBundlePct: 1,
  liquidityUsd: 1000,
  uniqueMakers1h: 10,
  creatorSells: 0,
  quoteError: false,
  tokenExtension: "classic",
};
const screens = {
  pass: screenCoin(baseFacts, rules).verdict,
  fail: screenCoin({ ...baseFacts, mintAuthorityActive: true }, rules).verdict,
  watch: screenCoin({ ...baseFacts, top10HoldersPct: null }, rules).verdict,
};
if (screens.pass !== "pass" || screens.fail !== "fail" || screens.watch !== "watch") {
  fail(`screen verdicts ${JSON.stringify(screens)}`);
}

const stages = {
  trench: stageAdmission("trench", true),
  near: stageAdmission("near_graduation", true),
  post: stageAdmission("post_graduation", true),
  excluded: stageAdmission("excluded", true),
};
if (!stages.trench.open || !stages.near.open || !stages.post.open || stages.excluded.open) {
  fail(`stage processing ${JSON.stringify(stages)}`);
}

const entry = {
  ok: true,
  execPriceUsd: 1,
  midPriceUsd: 1,
  impactPct: 1,
  feeUsd: 0,
  sizeUsd: 10,
  liquidityUsd: 1000,
  inAmount: "1",
  outAmount: "10",
};
const trigger = { ...entry, execPriceUsd: 1.5, midPriceUsd: 1.5, outAmount: "6" };
const booking = bookScaleHalf(entry, trigger);
if (!booking || !(booking.proceedsUsd > 0)) fail("scale-out did not book the half");
const roundTrip = scaleOutRoundTrip(entry, { ...entry, execPriceUsd: 1.2 }, "solana_lowest_fee", {
  proceedsUsd: booking.proceedsUsd,
});
if (!Number.isFinite(roundTrip)) fail("scale-out round trip was not a number");

const stop = planExit({
  openedAt: opened,
  now,
  entryQuote: 1,
  latestQuote: 0.5,
  stopPct: 25,
  horizonMs: 60 * 60 * 1000,
  screenFailed: false,
});
const held = planExit({
  openedAt: opened,
  now,
  entryQuote: 1,
  latestQuote: 0.5,
  stopPct: Number.POSITIVE_INFINITY,
  horizonMs: 60 * 60 * 1000,
  screenFailed: false,
});
if (!stop.exit || stop.reason !== "stop" || held.exit) fail("stop behavior was not demonstrated");
if (EXPERIMENT_PROTOCOL.stops !== false || EXPERIMENT_PROTOCOL.takeProfit !== false) {
  fail("primary protocol applied a stop or take-profit");
}

const wave = secondWaveSignal(mihaoObservation(now), now);
const dead = secondWaveSignal(deadCoinObservation(now), now);
if (wave !== "breakout" || dead !== "dead") fail(`second wave ${wave} ${dead}`);

const view = dashboardView({
  token: "ci-dashboard-token",
  authorization: "Bearer ci-dashboard-token",
  now,
  observedAt: new Date(now.getTime() - 120_000),
  staleAfterMs: 60_000,
  services: [{ name: "ingestor", mode: "stopped" }],
  feeds: [{ name: "pump", gap: true }],
  decisions: [],
  positions: [],
  spend: null,
});
if (
  view.body.freshness !== "stale" ||
  JSON.stringify(view.body.feeds).includes('"gap":true') !== true
) {
  fail("monitoring did not report the stale feed gap");
}
if (view.body.services[0]?.mode !== "stopped")
  fail("monitoring did not report the stopped service");
const crash = formatCrashAlert({
  app: "screener",
  kind: "crash_test",
  error: new Error("intentional crash test"),
  now,
  host: "artifact",
});
if (!crash.includes("crash_test") || !crash.includes("intentional crash test")) {
  fail("crash report was not formed");
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const rows = [
  ["packaged:screen-pass", screens.pass],
  ["packaged:screen-fail", screens.fail],
  ["packaged:screen-watch", screens.watch],
  ["packaged:stage-trench", stages.trench.readiness],
  ["packaged:stage-near", stages.near.readiness],
  ["packaged:stage-post", stages.post.readiness],
  ["packaged:stage-excluded", stages.excluded.readiness],
  ["packaged:scale-out", `proceeds=${booking.proceedsUsd}`],
  ["packaged:stop", stop.reason],
  ["packaged:stop-held", "protocol_stops_false"],
  ["packaged:take-profit", "take_profit_false"],
  ["packaged:second-wave", wave],
  ["packaged:second-wave-dead", dead],
  ["packaged:monitor", `${view.body.freshness}:gap`],
  ["packaged:crash", "crash_test"],
];
for (const [runId, detail] of rows) {
  await pool.query(
    `insert into workflow_step (run_id, step, mint, state, detail, recorded_at)
     values ($1, 'decision', $1, 'ready', $2, $3)
     on conflict (run_id, step) do update set detail = excluded.detail`,
    [runId, detail, now],
  );
}
await pool.end();
process.stdout.write(
  `${JSON.stringify({
    screens,
    stages,
    scaleOutProceeds: booking.proceedsUsd,
    roundTrip,
    stop: stop.reason,
    protocolStops: EXPERIMENT_PROTOCOL.stops,
    protocolTakeProfit: EXPERIMENT_PROTOCOL.takeProfit,
    wave,
    dead,
    freshness: view.body.freshness,
  })}\n`,
);
