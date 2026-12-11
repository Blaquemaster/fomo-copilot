import {
  createPool,
  serviceEnabled,
  outcomeQuoteLimits,
  researchQuoteClient,
  lockResearchObserver,
  runResearchObservationOnce,
  waitResearch,
} from "@fomo/core";

if (!serviceEnabled(process.env["RESEARCH_OUTCOMES_ENABLED"])) process.exit(0);
for (const [name, value] of Object.entries(process.env)) {
  if (
    value &&
    (/^(SIGNER_|AUTHORIZER_|TELEGRAM_|POSTGRES_)/.test(name) ||
      name === "DATABASE_URL" ||
      /PRIVATE_KEY|SECRET_KEY|SIGNING_SEED/.test(name))
  )
    throw new Error(`research observer refuses ${name}`);
}
if (
  process.env["AUTOBUY_MODE"] === "live" ||
  process.env["AUTOBUY_LIVE_CONFIRMED"] === "yes" ||
  process.env["PAPER_ENABLED"] === "true"
)
  throw new Error("research observer is collection-only");
const url = process.env["RESEARCH_DATABASE_URL"];
if (!url) throw new Error("research observer requires its own database connection");
const test = process.env["RESEARCH_TEST_PROVIDER"];
if (test && !(test === "loopback" && process.env["NODE_ENV"] === "test"))
  throw new Error("research test provider refused");
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const provider = researchQuoteClient({
  baseUrl: process.env["RESEARCH_QUOTE_BASE"],
  allowLoopback: test === "loopback",
  apiKey: process.env["JUPITER_API_KEY"],
  signal: controller.signal,
});
const limits = outcomeQuoteLimits(process.env);
const pool = createPool(url, { connectionTimeoutMillis: 5000 });
pool.on("error", () => controller.abort());
const client = await pool.connect();
client.on("error", () => controller.abort());
try {
  await lockResearchObserver(client);
  process.stdout.write(
    "research observer started: shadow quotes only, primary returns unknown, submit=false\n",
  );
  while (!controller.signal.aborted) {
    const result = await runResearchObservationOnce({
      client,
      provider,
      limits,
      signal: controller.signal,
    });
    if (result.worked)
      process.stdout.write(
        `${JSON.stringify({ service: "research_observer", ...result, submit: false })}\n`,
      );
    await waitResearch(1000, controller.signal);
  }
} catch (error) {
  if (!controller.signal.aborted) throw error;
} finally {
  controller.abort();
  client.release(true);
  await pool.end();
}
