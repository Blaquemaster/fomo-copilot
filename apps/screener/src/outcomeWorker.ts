import {
  assertCredentialBoundary,
  assertServiceDatabaseRole,
  createPool,
  PhaseCRepository,
  quoteProviderFromEnv,
  serviceEnabled,
  outcomeQuoteLimits,
  reserveOutcomeQuote,
} from "@fomo/core";
import type { PoolClient } from "pg";

import { fetchSolPriceUsd } from "./jupiter.js";
import { priceDueCandidates, priceDueObservations } from "./outcomes.js";
import { boundedQuoteFetch, runOutcomeSchedule } from "./outcomeSchedule.js";

// Explicitly enabled, collection only. No shared environment, migrations, signer or alerts.
if (!serviceEnabled(process.env["OUTCOMES_ENABLED"])) process.exit(0);
assertCredentialBoundary("outcomes", process.env);
const databaseUrl = process.env["OUTCOMES_DATABASE_URL"];
if (!databaseUrl || process.env["DATABASE_URL"])
  throw new Error("outcomes requires its own database connection");
if (process.env["AUTOBUY_MODE"] === "live" || process.env["AUTOBUY_LIVE_CONFIRMED"] === "yes")
  throw new Error("outcomes refuses live execution configuration");

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
const pool = createPool(databaseUrl);
pool.on("error", () => stop.abort());
const quoteLimits = outcomeQuoteLimits(process.env);
let budgetState = "";
const fetchImpl = boundedQuoteFetch(stop.signal, fetch, async () => {
  try {
    const budget = await reserveOutcomeQuote(pool, quoteLimits);
    const state = budget.reason ?? "available";
    if (state !== budgetState) {
      budgetState = state;
      process.stdout.write(`${JSON.stringify({ service: "outcomes", budget, submit: false })}\n`);
    }
    return budget.allowed;
  } catch {
    if (budgetState !== "unavailable") {
      budgetState = "unavailable";
      process.stderr.write("outcomes quote budget unavailable; no request sent\n");
    }
    return false;
  }
});
const apiKey = process.env["JUPITER_API_KEY"] ?? null;
const baseUrl = process.env["JUPITER_QUOTE_BASE"];
const provider = quoteProviderFromEnv(process.env, { fetchImpl, baseUrl, apiKey });
const store = new PhaseCRepository(pool, provider);
let connection: PoolClient | undefined;
let released = false;
try {
  await assertServiceDatabaseRole(pool, "outcomes");
  connection = await pool.connect();
  connection.on("error", (error: Error) => {
    stop.abort();
    if (!released) {
      released = true;
      connection?.release(error);
    }
  });
  // Keep one owner across both schedules. Losing the DB session stops requests; a new
  // process can acquire the lock after a crash, without a wall-clock lease to steal.
  const lock = await connection.query<{ acquired: boolean }>(
    "select pg_catalog.pg_try_advisory_lock(19375, 1) as acquired",
  );
  if (!lock.rows[0]?.acquired) throw new Error("outcome worker already running");
  process.stdout.write("outcomes started: independent execution and horizon schedules\n");
  await runOutcomeSchedule({
    signal: stop.signal,
    execution: async () => {
      await store.recordQuotedExits(new Date());
    },
    horizons: async () => {
      const at = new Date();
      const pending = await store.observationBacklog(at);
      if (pending.due === 0 && (await store.dueCandidates(at, 1)).length === 0) return;
      const sol = await fetchSolPriceUsd({ apiKey, fetchImpl, baseUrl });
      if (stop.signal.aborted) return;
      const horizons = await priceDueObservations({
        now: new Date(),
        store,
        solPriceUsd: sol.price,
        apiKey,
        fetchImpl,
        baseUrl,
      });
      if (stop.signal.aborted) return;
      const legacy = await priceDueCandidates({
        now: new Date(),
        store,
        solPriceUsd: sol.price,
        apiKey,
        fetchImpl,
        baseUrl,
      });
      process.stdout.write(
        `${JSON.stringify({ service: "outcomes", horizons, legacy, submit: false })}\n`,
      );
    },
    failed: (job) => process.stderr.write(`outcomes ${job} unavailable\n`),
  });
} finally {
  stop.abort();
  if (connection && !released) {
    // Destroy this dedicated session: PostgreSQL releases its advisory lock as well.
    released = true;
    connection.release(true);
  }
  await pool.end();
}
