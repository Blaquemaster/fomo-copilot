import { createPool, jsonRpcReceiptFees, runReceiptFeesOnce } from "@fomo/core";

// Read-only RPC collection. This process has no executor/authorizer/signer credentials.
if (process.env["RECEIPTS_ENABLED"] !== "true") process.exit(0);
const databaseUrl = process.env["RECEIPT_DATABASE_URL"];
const endpoint = process.env["RECEIPT_RPC_URL"];
const provider = process.env["RECEIPT_PROVIDER_ID"];
if (!databaseUrl || !endpoint || !provider)
  throw new Error("receipt collector configuration missing");
for (const name of ["SIGNER_SEED", "SIGNER_TOKEN", "AUTHORIZER_TOKEN", "DATABASE_URL"]) {
  if (process.env[name]) throw new Error("receipt collector has unrelated credentials");
}
const pool = createPool(databaseUrl);
const rpc = jsonRpcReceiptFees({ endpoint, provider });
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
try {
  while (!stop.signal.aborted) {
    try {
      const result = await runReceiptFeesOnce(pool, rpc);
      process.stdout.write(`${JSON.stringify({ service: "receipt", ...result, submit: false })}\n`);
    } catch {
      // No URL, DB credentials, raw receipt or secret-bearing exception text in logs.
      process.stderr.write("receipt collector refused or unavailable\n");
    }
    await new Promise<void>((resolve) => {
      if (stop.signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, 5_000);
      stop.signal.addEventListener("abort", done, { once: true });
    });
  }
} finally {
  await pool.end();
}
