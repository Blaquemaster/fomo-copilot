import {
  assertCredentialBoundary,
  assertServiceDatabaseRole,
  createPool,
  jsonRpcFeeFunding,
  serviceExposureConfig,
  runCreatorOnce,
  runEvaluationOnce,
  recoverDurable,
  startupControlMode,
  runExecutorOnce,
  runHistoryOnce,
  runReconcileOnce,
  runSocialOnce,
  runWalletOnce,
  TEST_SIGNER_WALLET,
  type ExecutorClients,
  type SignResult,
} from "@fomo/core";

const INTERVAL_MS: Record<string, number> = {
  executor: 250,
  reconcile: 5_000,
  history: 60_000,
  social: 15 * 60_000,
  creator: 60_000,
  wallet: 60_000,
  evaluate: 60_000,
};

const kind = process.argv[2] ?? "";
const interval = INTERVAL_MS[kind];
if (interval === undefined) {
  process.stderr.write(`service refused: unknown kind ${kind}\n`);
  process.exit(1);
}

const databaseUrl = process.env["DATABASE_URL"];
if (kind === "executor") assertCredentialBoundary("executor", process.env);
if (!databaseUrl) {
  process.stderr.write("DATABASE_URL is required\n");
  process.exit(1);
}

const clients = executorClients();
if (kind === "executor" && clients === null) {
  process.stderr.write("executor refused: SIGNER_URL and AUTHORIZER_URL are required\n");
  process.exit(1);
}

// The execution boundary reads fee funding before it authorizes. Unset is an unknown balance,
// which is not ready, so the executor does not authorize.
const feeRpcUrl = process.env["SOLANA_RPC_URL"];
const feeFunding =
  kind === "executor"
    ? feeRpcUrl
      ? jsonRpcFeeFunding({ endpoint: feeRpcUrl })
      : { getBalanceLamports: () => Promise.resolve(null) }
    : undefined;

const pool = createPool(databaseUrl);
if (kind === "executor") await assertServiceDatabaseRole(pool, "executor");
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

let backoff = 1_000;
let lastBeat = 0;
let lastPassStarted = 0;
let notify: (() => void) | null = null;
let pendingWake = false;
pool.on("error", () => {
  pendingWake = true;
  notify?.();
});
const listener = kind === "executor" ? await pool.connect() : null;
let listenerReleased = false;
function releaseListener(error?: Error): void {
  if (listener && !listenerReleased) {
    listenerReleased = true;
    listener.release(error);
  }
}
if (listener) {
  await listener.query("listen fomo_admission");
  await listener.query("listen fomo_intent");
  listener.on("notification", () => {
    pendingWake = true;
    notify?.();
  });
  listener.on("error", (error: Error) => {
    pendingWake = true;
    notify?.();
    releaseListener(error);
  });
}
if (kind === "executor") {
  const mode = await startupControlMode(pool);
  process.stdout.write(
    `${JSON.stringify({ service: "executor", state: "startup", mode, submit: false })}\n`,
  );
}
try {
  while (!abort.signal.aborted) {
    try {
      if (kind === "executor") {
        // Our own durable writes can notify this listener. Coalesce those wakeups without
        // turning a missing quote or held entry into an unbounded database/logging loop.
        await sleep(Math.max(0, lastPassStarted + interval - Date.now()), abort.signal);
        await waitForWake(abort.signal, interval);
        if (abort.signal.aborted) break;
        lastPassStarted = Date.now();
      }
      if (kind === "executor") await recoverDurable(pool, new Date());
      const report =
        kind === "executor"
          ? await runExecutorOnce(pool, {
              now: new Date(),
              clients,
              feeFunding,
              executionDomain: serviceExposureConfig().executionDomain,
              cluster: serviceExposureConfig().cluster,
            })
          : kind === "reconcile"
            ? await runReconcileOnce(pool, new Date())
            : kind === "history"
              ? await runHistoryOnce(pool, new Date())
              : kind === "social"
                ? await runSocialOnce(pool, new Date())
                : kind === "creator"
                  ? await runCreatorOnce(pool, new Date())
                  : kind === "wallet"
                    ? await runWalletOnce(pool, new Date())
                    : await runEvaluationOnce(pool);
      const state = "state" in report ? report.state : "report";
      if (state !== "idle") {
        process.stdout.write(`${JSON.stringify({ ...report, submit: false })}\n`);
      }
      if (Date.now() - lastBeat > 5_000 && kind !== "evaluate") {
        await pool.query(
          `insert into owner_service (name, mode, observed_at) values ($1,'dry_run',$2)
           on conflict (name) do update set mode = excluded.mode, observed_at = excluded.observed_at`,
          [kind, new Date()],
        );
        lastBeat = Date.now();
      }
      backoff = 1_000;
      const wait = kind === "executor" ? 0 : interval;
      await sleep(wait, abort.signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : "service failed";
      process.stderr.write(`${kind} ${message}\n`);
      await sleep(backoff, abort.signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
} finally {
  releaseListener();
  await pool.end();
}

function waitForWake(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (signal.aborted || pendingWake) {
    pendingWake = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      pendingWake = false;
      if (notify === done) notify = null;
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    notify = done;
    signal.addEventListener("abort", done, { once: true });
  });
}

function executorClients(): ExecutorClients | null {
  const signerUrl = process.env["SIGNER_URL"];
  const authorizerUrl = process.env["AUTHORIZER_URL"];
  const signerToken = process.env["SIGNER_TOKEN"];
  const authorizerToken = process.env["AUTHORIZER_TOKEN"];
  const signerWallet = process.env["SIGNER_PUBLIC_KEY"];
  if (!signerUrl || !authorizerUrl || !signerToken || !authorizerToken || !signerWallet)
    return null;
  if (signerWallet !== TEST_SIGNER_WALLET) return null;
  return {
    signerWallet,
    authorize: async (input) => {
      const response = await fetch(`${authorizerUrl}/authorize`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authorizerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
      return (await response.json()) as
        { ok: true; txHash: string } | { ok: false; reason: string };
    },
    sign: async (input) => {
      const response = await fetch(`${signerUrl}/sign`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${signerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      });
      // Anything but a definitive answer leaves the signing outcome unknown; the executor keeps
      // the reservation and retries the same request instead of treating it as a refusal.
      if (!response.ok) throw new Error(`signer status ${response.status}`);
      return (await response.json()) as SignResult;
    },
    cancel: async (intentId) => {
      const response = await fetch(`${authorizerUrl}/cancel`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${authorizerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ intentId }),
      });
      if (!response.ok) throw new Error(`authorizer status ${response.status}`);
      return (await response.json()) as { ok: boolean };
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms === 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
