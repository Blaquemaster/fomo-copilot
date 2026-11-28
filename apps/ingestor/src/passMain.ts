import {
  createPool,
  dashboardView,
  readOwnerSnapshot,
  runCreatorOnce,
  runEvaluationOnce,
  runExecutorOnce,
  runHistoryOnce,
  runReconcileOnce,
  runSocialOnce,
  runWalletOnce,
  signTestRequest,
  type SignRequest,
  type SignResult,
} from "@fomo/core";

const kind = process.argv[2];

async function sign(request: SignRequest): Promise<SignResult> {
  const url = process.env["SIGNER_URL"];
  if (!url) return signTestRequest(request);
  const response = await fetch(`${url}/sign`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return (await response.json()) as SignResult;
}

const databaseUrl = process.env["DATABASE_URL"];
if (!databaseUrl) {
  process.stderr.write("DATABASE_URL is required\n");
  process.exit(1);
}
const pool = createPool(databaseUrl);
try {
  const now = new Date();
  const report =
    kind === "executor"
      ? await runExecutorOnce(pool, { now, sign })
      : kind === "reconcile"
        ? await runReconcileOnce(pool, now)
        : kind === "history"
          ? await runHistoryOnce(pool, now)
          : kind === "social"
            ? await runSocialOnce(pool, now)
            : kind === "creator"
              ? await runCreatorOnce(pool, now)
              : kind === "wallet"
                ? await runWalletOnce(pool, now)
                : kind === "evaluate"
                  ? await runEvaluationOnce(pool)
                  : kind === "dashboard"
                    ? dashboardView(
                        (
                          await readOwnerSnapshot(pool, {
                            token: "held",
                            authorization: "Bearer held",
                            now,
                            staleAfterMs: 60_000,
                            releaseSha: process.env["DASHBOARD_RELEASE_SHA"] ?? null,
                          })
                        ).request,
                      ).body
                    : { service: kind ?? "unknown", state: "refused", submit: false as const };
  process.stdout.write(`${JSON.stringify({ ...report, submit: false })}\n`);
} finally {
  await pool.end();
}
