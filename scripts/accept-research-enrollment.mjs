// Exact packaged code + shipped roles + disposable PostgreSQL only. No external provider.
import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import { URL } from "node:url";
import {
  createPool,
  migrate,
  registerResearchRun,
  enrollResearchBatch,
} from "./packages/core/dist/index.js";

assert.equal(process.env.RUN_RESEARCH_ACCEPTANCE, "synthetic-only");
const base = new URL(process.env.DATABASE_URL);
assert.match(base.pathname, /^\/(fomo_admissions_ci|fomo_test)$/);
const owner = createPool(base.toString());
base.username = "fomo_screen";
base.password = "ci-screen-password1";
let screen = createPool(base.toString());
const worker = createPool(base.toString());
const started = new Date();
const config = {
  version: "research-enrollment-v1",
  mode: "shadow",
  sourceCommit: "a".repeat(40),
  cohortVersion: "synthetic-frozen-cohort",
  venue: "pump",
  seed: "research-acceptance",
  startsAt: new Date(started.getTime() - 3_600_000).toISOString(),
  endsAt: new Date(started.getTime() + 7 * 86_400_000).toISOString(),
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
    entryImpactPctAbove: 10,
    top10FailAbove: 50,
    top10Warn: 35,
    sniperWarn: 30,
    minLiquidityUsd: 15_000,
    minMakers1h: 50,
  },
};
function coin(mint, buyers, at, facts = {}) {
  return {
    mint,
    stage: "post_graduation",
    group: "caller-label-is-not-membership",
    verdict: "watch",
    reason: "synthetic research evidence",
    recordedOnly: true,
    duringPause: true,
    alertPriceUsd: null,
    outcomeDueAt: new Date(at.getTime() + 3_780_000),
    facts: {
      graduatedAt: new Date(at.getTime() - 5 * 60_000),
      poolType: "pump",
      walletListVersion: config.cohortVersion,
      walletCoverage: "complete",
      walletObservedAt: at,
      trackedBuyers: buyers,
      mintAuthorityActive: false,
      freezeAuthorityActive: false,
      transferFeeBps: 0,
      exitQuoteImpactPct: 1,
      entryQuoteImpactPct: 1,
      top10HoldersPct: 20,
      sniperBundlePct: null,
      liquidityUsd: 25_000,
      uniqueMakers1h: 100,
      creatorSells: 0,
      quoteError: false,
      tokenExtension: "clear",
      ...facts,
    },
  };
}
async function balances() {
  return (
    await owner.query(`select
    (select count(*)::int from phasec_candidate) as candidates,
    (select count(*)::int from phasec_execution) as plans,
    (select count(*)::int from phasec_observation) as observations,
    (select count(*)::int from frozen_enrollment) as execution_enrollments,
    (select count(*)::int from owner_position) as positions,
    (select count(*)::int from risk_authorization) as authorizations,
    (select count(*)::int from risk_reservation) as reservations,
    (select count(*)::int from cash_entry) as cash,
    (select count(*)::int from autobuy_intent) as intents`)
  ).rows[0];
}
async function enrollments(run) {
  return (
    await owner.query("select * from research_enrollment where run_id=$1 order by mint", [run])
  ).rows;
}
async function register(id, override = {}) {
  await registerResearchRun(owner, id, { ...config, ...override });
}
try {
  const untouched = await balances();
  await register("research-one");
  await register("research-one");
  await assert.rejects(register("research-one", { seed: "changed" }), /already frozen/);
  await assert.rejects(registerResearchRun(screen, "worker-config", config), /permission denied/);
  await assert.rejects(
    owner.query("update research_run set config='{}' where id='research-one'"),
    /immutable/,
  );
  const at = new Date();
  const rows = [
    coin("ResearchWallet", 1, at),
    coin("ResearchControl", 0, at),
    coin("ResearchBenchmark", 3, at, { mintAuthorityActive: true }),
  ];
  const result = await enrollResearchBatch(screen, "research-one", rows, at);
  assert.deepEqual(
    {
      status: result.status,
      wallets: result.wallets,
      controls: result.controls,
      benchmarks: result.benchmarks,
      unmatched: result.unmatched,
    },
    { status: "enrolled", wallets: 1, controls: 1, benchmarks: 1, unmatched: 0 },
  );
  const original = await enrollments("research-one");
  assert.deepEqual(
    original.map((r) => [r.mint, r.arm]),
    [
      ["ResearchBenchmark", "pre_screen"],
      ["ResearchControl", "screened_control"],
      ["ResearchWallet", "wallet"],
    ],
  );
  assert.equal(original[0].facts.researchDecision.screen, "fail");
  for (const row of original) {
    assert.ok(row.decided_at >= at);
    assert.equal(row.entry_due_at.getTime() - row.decided_at.getTime(), 180_000);
    assert.equal(row.latest_entry_at.getTime() - row.entry_due_at.getTime(), 60_000);
    assert.equal(row.exit_delay_seconds, 3600);
    assert.equal(row.allocated_usd, "20");
    assert.equal(row.during_pause, true, "portfolio pause must not erase an opportunity");
  }
  const pair = (
    await owner.query("select * from research_match where run_id='research-one' order by kind")
  ).rows;
  assert.equal(pair.length, 2);
  assert.ok(pair.every((p) => p.wallet_mint === "ResearchWallet" && p.tier === "exact"));
  await Promise.all([
    enrollResearchBatch(screen, "research-one", rows, at),
    enrollResearchBatch(worker, "research-one", [...rows].reverse(), at),
  ]);
  await screen.end();
  screen = createPool(base.toString());
  assert.deepEqual(await enrollResearchBatch(screen, "research-one", rows, at), result);
  assert.deepEqual(await enrollments("research-one"), original);
  assert.equal(
    (await owner.query("select count(*)::int n from research_batch where run_id='research-one'"))
      .rows[0].n,
    1,
  );
  const later = new Date();
  await enrollResearchBatch(screen, "research-one", [coin("ResearchControl", 4, later)], later);
  assert.deepEqual(
    await enrollments("research-one"),
    original,
    "a later wallet buyer cannot move a frozen control",
  );
  await register("research-two");
  const again = await enrollResearchBatch(screen, "research-two", rows, at);
  assert.equal(again.wallets, 1);
  assert.ok(Date.parse(again.decidedAt) >= Date.parse(result.decidedAt));
  assert.equal(
    (await enrollments("research-two")).length,
    3,
    "mint identity must be scoped to its run",
  );
  for (const table of ["research_run", "research_batch", "research_enrollment", "research_match"]) {
    await assert.rejects(screen.query(`delete from ${table}`), /permission denied/);
    await assert.rejects(screen.query(`truncate ${table} cascade`), /permission denied/);
  }
  await assert.rejects(
    screen.query("update research_enrollment set arm='wallet'"),
    /permission denied/,
  );
  await assert.rejects(
    screen.query(`insert into research_match(run_id,wallet_mint,kind,tier)
    values('research-one','ResearchControl','pre_screen','unmatched')`),
    /foreign key/,
  );
  await assert.rejects(
    owner.query("delete from research_match where run_id='research-one'"),
    /immutable/,
  );

  // Failure after every enrollment and one match: history and all new records roll back.
  await register("research-rollback");
  const failAt = new Date();
  const failRows = [
    coin("ResearchRollbackWallet", 1, failAt),
    coin("ResearchRollbackControl", 0, failAt),
  ];
  await owner.query(`create function reject_research_test() returns trigger language plpgsql as $$
    begin if new.run_id='research-rollback' and new.kind='pre_screen' then
      raise exception 'synthetic research failure'; end if; return new; end $$;
    create trigger reject_research_test before insert on research_match
      for each row execute function reject_research_test()`);
  await assert.rejects(
    enrollResearchBatch(screen, "research-rollback", failRows, failAt),
    /synthetic research failure/,
  );
  for (const table of ["research_batch", "research_enrollment", "research_match"]) {
    assert.equal(
      (await owner.query(`select count(*)::int n from ${table} where run_id='research-rollback'`))
        .rows[0].n,
      0,
    );
  }
  assert.equal(
    (
      await owner.query(
        "select count(*)::int n from phasec_screen_decision where mint like 'ResearchRollback%'",
      )
    ).rows[0].n,
    0,
  );
  await owner.query(
    "drop trigger reject_research_test on research_match; drop function reject_research_test()",
  );
  await enrollResearchBatch(screen, "research-rollback", failRows, failAt);

  // Distinct batches compete for the same control, with no reuse and no replacement later.
  await register("research-race");
  const raceAt = new Date();
  const shared = coin("ResearchSharedControl", 0, raceAt);
  const race = await Promise.all([
    enrollResearchBatch(
      screen,
      "research-race",
      [coin("ResearchRaceA", 1, raceAt), shared],
      raceAt,
    ),
    enrollResearchBatch(
      worker,
      "research-race",
      [coin("ResearchRaceB", 1, raceAt), shared],
      raceAt,
    ),
  ]);
  assert.equal(
    race.reduce((sum, r) => sum + r.controls, 0),
    1,
  );
  assert.equal(
    race.reduce((sum, r) => sum + r.unmatched, 0),
    1,
  );
  assert.equal((await enrollments("research-race")).length, 3);
  const racePairs = (
    await owner.query(
      "select * from research_match where run_id='research-race' and kind='screened_control'",
    )
  ).rows;
  assert.equal(racePairs.filter((r) => r.comparator_mint === "ResearchSharedControl").length, 1);
  assert.equal(
    racePairs.filter((r) => r.comparator_mint === null && r.tier === "unmatched").length,
    1,
  );

  await register("research-bands");
  const bandAt = new Date();
  await enrollResearchBatch(
    screen,
    "research-bands",
    [
      coin("ResearchBandWallet", 1, bandAt, {
        graduatedAt: new Date(bandAt.getTime() - 9 * 60_000),
      }),
      coin("ResearchAdjacentControl", 0, bandAt, {
        graduatedAt: new Date(bandAt.getTime() - 11 * 60_000),
      }),
      coin("ResearchDistantControl", 0, bandAt, {
        graduatedAt: new Date(bandAt.getTime() - 25 * 60_000),
      }),
    ],
    bandAt,
  );
  assert.deepEqual(
    (
      await owner.query(`select comparator_mint,tier,liquidity_gap from research_match
    where run_id='research-bands' and kind='screened_control'`)
    ).rows[0],
    { comparator_mint: "ResearchAdjacentControl", tier: "age_adjacent", liquidity_gap: 0 },
  );
  assert.equal(
    (await enrollments("research-bands")).length,
    2,
    "a two-band gap cannot fill the benchmark slot",
  );

  // Unknown counts, missing wallet coverage, stale coverage and unknown extensions cannot
  // silently become measured zero-buyer controls. They may remain in the pre-screen universe.
  await register("research-unknown");
  const unknownAt = new Date();
  const unknown = await enrollResearchBatch(
    screen,
    "research-unknown",
    [
      coin("ResearchKnownWallet", 1, unknownAt),
      coin("ResearchUnknownBuyer", null, unknownAt),
      coin("ResearchMissingCoverage", 0, unknownAt, { walletCoverage: undefined }),
      coin("ResearchStaleCoverage", 0, unknownAt, {
        walletObservedAt: new Date(unknownAt.getTime() - 61_000),
      }),
      coin("ResearchUnknownExtension", 0, unknownAt, { tokenExtension: undefined }),
      coin("ResearchOtherCohort", 0, unknownAt, { walletListVersion: "wrong-cohort" }),
      coin("ResearchOtherVenue", 0, unknownAt, { poolType: "other" }),
      coin("ResearchTooOld", 0, unknownAt, {
        graduatedAt: new Date(unknownAt.getTime() - 31 * 60_000),
      }),
    ],
    unknownAt,
  );
  assert.equal(unknown.wallets, 1);
  assert.equal(unknown.controls, 0);
  assert.equal(unknown.benchmarks, 1);
  assert.ok(
    (await enrollments("research-unknown")).every(
      (r) => !["ResearchOtherCohort", "ResearchOtherVenue", "ResearchTooOld"].includes(r.mint),
    ),
  );
  assert.equal(
    (
      await owner.query(
        "select count(*)::int n from phasec_screen_decision where mint like 'Research%' and body->>'reason'='synthetic research evidence'",
      )
    ).rows[0].n > 0,
    true,
  );
  await register("research-clocks");
  for (const [suffix, delta] of [
    ["Stale", -61_000],
    ["Future", 60_000],
  ]) {
    const observation = new Date(Date.now() + delta);
    const blocked = await enrollResearchBatch(
      screen,
      "research-clocks",
      [coin(`Research${suffix}`, 1, observation)],
      observation,
    );
    assert.equal(blocked.status, "stale_snapshot");
    assert.equal(blocked.wallets, 0);
  }
  await register("research-closed", {
    startsAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    endsAt: new Date(Date.now() - 86_400_000).toISOString(),
  });
  const closedAt = new Date();
  const closed = await enrollResearchBatch(
    screen,
    "research-closed",
    [coin("ResearchClosed", 1, closedAt)],
    closedAt,
  );
  assert.equal(closed.status, "outside_window");
  await assert.rejects(enrollResearchBatch(screen, "not-registered", rows, at), /not registered/);
  await assert.rejects(
    enrollResearchBatch(screen, "research-one", [rows[0], rows[0]], at),
    /invalid research snapshot/,
  );
  await migrate(owner);
  assert.deepEqual(
    await enrollments("research-one"),
    original,
    "upgrade reruns preserve the exact frozen records",
  );
  assert.deepEqual(await balances(), untouched, "research collection must not write trading state");
  console.log(
    JSON.stringify({
      researchEnrollment: "passed",
      matching: "same decision and venue, bounded bands",
      retry: "same identity and clocks",
      race: "one reserved control",
      missingWalletData: "not zero",
      rollback: "atomic",
      restart: "passed",
      tradingWrites: 0,
    }),
  );
} finally {
  await screen.end();
  await worker.end();
  await owner.end();
}
