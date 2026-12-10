import type pg from "pg";
import { z } from "zod";

import { recordScreenDecision } from "../db/screenDecisions.js";
import { drawKey, matchBenchmark, matchContemporaneous, type MatchCoin } from "./review3.js";
import { screenCoin, type ScreenFacts } from "./screen.js";
import type { CandidateLogRow } from "./outcomes.js";

const finitePercent = z.number().finite().min(0).max(100);
const rulesSchema = z.strictObject({
  failMintAuthority: z.boolean(),
  failFreezeAuthority: z.boolean(),
  transferFeeBpsAbove: z.number().int().min(0).max(10_000),
  exitImpactPctAbove: finitePercent,
  top10FailAbove: finitePercent.optional(),
  sniperFailAbove: finitePercent.optional(),
  trenchMinTrackedBuyers: z.number().int().nonnegative().optional(),
  walletMaxMintsPerDay: z.number().int().positive().optional(),
  walletBuyFreshMinutes: z.number().positive().optional(),
  top10Warn: finitePercent,
  sniperWarn: finitePercent,
  minLiquidityUsd: z.number().nonnegative(),
  minMakers1h: z.number().int().nonnegative(),
  entryImpactPctAbove: finitePercent.optional(),
});

export const researchRunSchema = z
  .strictObject({
    version: z.literal("research-enrollment-v1"),
    mode: z.enum(["shadow", "scored"]),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
    cohortVersion: z.string().min(1).max(128),
    venue: z
      .string()
      .min(1)
      .max(64)
      .refine((value) => value !== "unknown"),
    seed: z.string().min(1).max(128),
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime(),
    stage: z.literal("post_graduation"),
    allocatedUsd: z.literal(20),
    entryDelaySeconds: z.literal(180),
    entryLatenessSeconds: z.literal(60),
    exitDelaySeconds: z.literal(3600),
    feeModel: z.literal("jupiter_direct"),
    screenRules: rulesSchema,
  })
  .superRefine((value, ctx) => {
    const span = Date.parse(value.endsAt) - Date.parse(value.startsAt);
    if (!(span > 0) || (value.mode === "scored" && span !== 60 * 86_400_000)) {
      ctx.addIssue({
        code: "custom",
        message: "run endpoint must be frozen; scored runs last 60 days",
      });
    }
  });

export type ResearchRunConfig = z.infer<typeof researchRunSchema>;

/** Owner-only registration. A worker's role has no write privilege on research_run. */
export async function registerResearchRun(
  pool: pg.Pool,
  id: string,
  input: ResearchRunConfig,
): Promise<void> {
  if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) throw new Error("research run id is invalid");
  const config = researchRunSchema.parse(input);
  await pool.query(
    `insert into research_run(id,config,config_hash)
    values($1,$2::jsonb,encode(sha256(convert_to($2::jsonb::text,'UTF8')),'hex'))
    on conflict(id) do nothing`,
    [id, JSON.stringify(config)],
  );
  const existing = await pool.query<{ same: boolean }>(
    "select config=$2::jsonb as same from research_run where id=$1",
    [id, JSON.stringify(config)],
  );
  if (existing.rows[0]?.same !== true)
    throw new Error("research run is already frozen with another configuration");
}

const factsSchema = z.object({
  mintAuthorityActive: z.boolean().nullable().default(null),
  freezeAuthorityActive: z.boolean().nullable().default(null),
  transferFeeBps: z.number().finite().nonnegative().nullable().default(null),
  exitQuoteImpactPct: finitePercent.nullable().default(null),
  entryQuoteImpactPct: finitePercent.nullable().default(null),
  top10HoldersPct: finitePercent.nullable().default(null),
  sniperBundlePct: finitePercent.nullable().default(null),
  liquidityUsd: z.number().finite().nonnegative().nullable().default(null),
  uniqueMakers1h: z.number().int().nonnegative().nullable().default(null),
  creatorSells: z.number().int().nonnegative(),
  quoteError: z.boolean(),
  tokenExtension: z.enum(["classic", "clear", "dangerous", "unknown"]).nullable().default(null),
});

interface Eligible {
  row: CandidateLogRow;
  decisionId: string;
  stratum: MatchCoin;
  buyers: number | null;
  screen: "pass" | "fail" | "watch";
}

export interface ResearchBatchResult {
  id: string;
  decidedAt: string;
  status: "enrolled" | "outside_window" | "stale_snapshot";
  wallets: number;
  controls: number;
  benchmarks: number;
  unmatched: number;
}

/**
 * Serializes selection within a run. Retry identity uses the input snapshot; the first DB
 * decision clock is frozen and is not replaced on retry. A different run is a different cohort.
 * Nothing here writes a position, authorization, fill, cash row or trade notification.
 */
export async function enrollResearchBatch(
  pool: pg.Pool,
  runId: string,
  rows: readonly CandidateLogRow[],
  observedAt: Date,
): Promise<ResearchBatchResult> {
  if (
    !Number.isFinite(observedAt.getTime()) ||
    rows.length > 1000 ||
    rows.some((row) => !row.mint || row.mint.length > 128) ||
    new Set(rows.map((row) => row.mint)).size !== rows.length
  )
    throw new Error("invalid research snapshot");
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 19376))", [runId]);
    const registered = await client.query<{ config: unknown }>(
      "select config from research_run where id=$1",
      [runId],
    );
    if (!registered.rows[0]) throw new Error("research run is not registered");
    const config = researchRunSchema.parse(registered.rows[0].config);
    const decisions = [];
    for (const row of [...rows].sort((a, b) => (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0))) {
      decisions.push({ row, id: await recordScreenDecision(client, row, observedAt) });
    }
    const identity = await client.query<{ id: string }>(
      "select encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') as id",
      [
        JSON.stringify({
          observedAt: observedAt.toISOString(),
          decisions: decisions.map((row) => row.id),
        }),
      ],
    );
    const id = identity.rows[0]?.id;
    if (!id) throw new Error("research batch identity missing");
    const prior = await client.query<{ result: ResearchBatchResult }>(
      "select result from research_batch where run_id=$1 and id=$2",
      [runId, id],
    );
    if (prior.rows[0]) {
      await client.query("commit");
      return prior.rows[0].result;
    }
    const clock = await client.query<{ at: Date }>("select clock_timestamp() as at");
    const at = clock.rows[0]?.at;
    if (!at) throw new Error("research decision clock missing");
    const age = at.getTime() - observedAt.getTime();
    const status =
      at.getTime() < Date.parse(config.startsAt) || at.getTime() >= Date.parse(config.endsAt)
        ? "outside_window"
        : age < 0 || age > 60_000
          ? "stale_snapshot"
          : "enrolled";
    const usedRows = await client.query<{ mint: string }>(
      "select mint from research_enrollment where run_id=$1",
      [runId],
    );
    const used = new Set(usedRows.rows.map((row) => row.mint));
    const eligible: Eligible[] = [];
    if (status === "enrolled")
      for (const decision of decisions) {
        const { row } = decision;
        const facts = row.facts ?? {};
        const graduation = facts["graduatedAt"];
        const graduationMs =
          graduation instanceof Date
            ? graduation.getTime()
            : typeof graduation === "string"
              ? Date.parse(graduation)
              : Number.NaN;
        const minutes = (at.getTime() - graduationMs) / 60_000;
        const venue = facts["poolType"];
        const liquidity = facts["liquidityUsd"];
        if (
          used.has(row.mint) ||
          row.stage !== "post_graduation" ||
          facts["walletListVersion"] !== config.cohortVersion ||
          venue !== config.venue ||
          !Number.isFinite(minutes) ||
          minutes < 0 ||
          minutes > 30 ||
          typeof liquidity !== "number" ||
          !Number.isFinite(liquidity) ||
          liquidity < 0
        )
          continue;
        const parsed = factsSchema.safeParse(facts);
        const screen = parsed.success
          ? screenCoin(parsed.data as ScreenFacts, config.screenRules).verdict
          : "watch";
        const buyers = facts["trackedBuyers"];
        const walletObserved = facts["walletObservedAt"];
        const walletAt =
          walletObserved instanceof Date
            ? walletObserved.getTime()
            : typeof walletObserved === "string"
              ? Date.parse(walletObserved)
              : Number.NaN;
        const walletFresh =
          facts["walletCoverage"] === "complete" &&
          walletAt <= at.getTime() &&
          walletAt >= at.getTime() - 60_000;
        eligible.push({
          row,
          decisionId: decision.id,
          screen,
          // No observed buyers is not the same as an unobserved wallet feed.
          buyers:
            walletFresh && typeof buyers === "number" && Number.isInteger(buyers) && buyers >= 0
              ? buyers
              : null,
          stratum: {
            mint: row.mint,
            venue: config.venue,
            liquidityUsd: liquidity,
            minutesSinceGraduation: minutes,
            hourUtc: at.getUTCHours(),
            decisionAt: at.toISOString(),
          },
        });
      }
    const wallets = eligible
      .filter((row) => row.screen === "pass" && row.buyers !== null && row.buyers > 0)
      .sort(
        (a, b) =>
          drawKey(a.row.mint, at.toISOString(), config.seed) -
          drawKey(b.row.mint, at.toISOString(), config.seed),
      );
    const controls = eligible.filter((row) => row.screen === "pass" && row.buyers === 0);
    const matched = matchContemporaneous({
      wallets: wallets.map((row) => row.stratum),
      screened: controls.map((row) => row.stratum),
      allowlist: [config.venue],
      seed: config.seed,
      reserved: used,
    });
    const reserved = new Set([
      ...used,
      ...wallets.map((row) => row.row.mint),
      ...matched.pairs.map((row) => row.control),
    ]);
    const benchmark = matchBenchmark({
      wallets: wallets.map((row) => row.stratum),
      universe: eligible.map((row) => row.stratum),
      enrolled: reserved,
      allowlist: [config.venue],
      seed: config.seed,
    });
    const result: ResearchBatchResult = {
      id,
      decidedAt: at.toISOString(),
      status,
      wallets: wallets.length,
      controls: matched.pairs.length,
      benchmarks: benchmark.pairs.length,
      unmatched: matched.unmatched.length,
    };
    await client.query(
      "insert into research_batch(run_id,id,observed_at,decided_at,result) values($1,$2,$3,$4,$5)",
      [runId, id, observedAt, at, JSON.stringify(result)],
    );
    const arms = new Map<string, string>(wallets.map((row) => [row.row.mint, "wallet"]));
    for (const pair of matched.pairs) arms.set(pair.control, "screened_control");
    for (const pair of benchmark.pairs) arms.set(pair.benchmark, "pre_screen");
    for (const [mint, arm] of arms) {
      const source = eligible.find((row) => row.row.mint === mint);
      if (!source) throw new Error("research decision missing");
      await client.query(
        `insert into research_enrollment
        (run_id,mint,batch_id,decision_id,arm,decided_at,entry_due_at,latest_entry_at,allocated_usd,exit_delay_seconds,during_pause,facts)
        values($1,$2,$3,$4,$5,$6,$6::timestamptz+interval '180 seconds',$6::timestamptz+interval '240 seconds',20,3600,$7,$8)`,
        [
          runId,
          mint,
          id,
          source.decisionId,
          arm,
          at,
          source.row.duringPause,
          JSON.stringify({
            ...source.row.facts,
            researchDecision: {
              screen: source.screen,
              trackedBuyers: source.buyers,
              minutesSinceGraduation: source.stratum.minutesSinceGraduation,
            },
          }),
        ],
      );
    }
    for (const wallet of wallets) {
      for (const kind of ["screened_control", "pre_screen"] as const) {
        const pair =
          kind === "screened_control"
            ? matched.pairs.find((row) => row.wallet === wallet.row.mint)
            : benchmark.pairs.find((row) => row.wallet === wallet.row.mint);
        const comparator = pair ? ("control" in pair ? pair.control : pair.benchmark) : null;
        const comparatorLiquidity = eligible.find((row) => row.row.mint === comparator)?.stratum
          .liquidityUsd;
        const liquidityGap =
          comparatorLiquidity == null || wallet.stratum.liquidityUsd === null
            ? null
            : Math.abs(wallet.stratum.liquidityUsd - comparatorLiquidity);
        await client.query(
          `insert into research_match(run_id,wallet_mint,kind,comparator_mint,tier,liquidity_gap,reason)
          values($1,$2,$3,$4,$5,$6,$7)`,
          [
            runId,
            wallet.row.mint,
            kind,
            comparator,
            pair?.tier ?? "unmatched",
            liquidityGap,
            pair ? null : "stratum_empty",
          ],
        );
      }
    }
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
