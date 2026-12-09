// Runs against the retained image, shipped roles and disposable data only.
import assert from "node:assert/strict";
import process from "node:process";
import { URL } from "node:url";
import {
  createPool,
  migrate,
  PhaseCRepository,
  runEntryQuoteOnce,
} from "./packages/core/dist/index.js";

assert.equal(process.env.RUN_ADMISSION_ACCEPTANCE, "synthetic-only");
const base = new URL(process.env.DATABASE_URL);
assert.match(base.pathname, /^\/(fomo_admissions_ci|fomo_test)$/);
const owner = createPool(base.toString());
base.username = "fomo_screen";
base.password = "ci-screen-password1";
let screen = createPool(base.toString());
const at = new Date();
const walletMint = "AdmissionWallet11111111111111111111111111";
const controlMint = "AdmissionControl1111111111111111111111111";
const watchMint = "AdmissionWatch111111111111111111111111111";
const entryAt = new Date(at.getTime() + 180_000);
function candidate(mint, group, recordedOnly, decisionAt = at) {
  const entryAt = new Date(decisionAt.getTime() + 180_000);
  return {
    mint,
    stage: "post_graduation",
    group,
    verdict: "pass",
    reason: "acceptance",
    recordedOnly,
    duringPause: false,
    alertPriceUsd: null,
    outcomeDueAt: new Date(entryAt.getTime() + 3_600_000),
    execution: {
      enrolledAt: decisionAt,
      entryAt,
      eventAt: decisionAt,
      venue: "pump",
      intendedSpendUsd: 20,
      route: "unknown",
      feeHighUsd: 1.9,
      feeLowUsd: 0.8,
      acquiredQtyHigh: null,
      acquiredQtyLow: null,
      entryQuoteUsd: null,
      decisionLatencyMs: 0,
      facts: { test: "atomic-admission", group },
    },
  };
}
const rows = [
  candidate(walletMint, "wallet", false),
  candidate(controlMint, "screened_control", true),
];
async function counts() {
  const result = await owner.query(
    `select
    (select count(*)::int from phasec_candidate where mint=any($1::text[])) as candidates,
    (select count(*)::int from phasec_screen_decision where mint=any($1::text[])) as decisions,
    (select count(*)::int from qualification where mint=any($1::text[])) as qualifications,
    (select count(*)::int from frozen_enrollment where mint=any($1::text[])) as enrollments,
    (select count(*)::int from phasec_execution where mint=any($1::text[])) as plans,
    (select count(*)::int from phasec_observation where mint=any($1::text[])) as observations`,
    [[walletMint, controlMint]],
  );
  return result.rows[0];
}
try {
  // Exercise the actual incremental upgrade before there can be duplicate diagnostic mints.
  // Only this disposable database's marker is removed to recreate a pre-039 legacy row.
  const legacyMint = "AdmissionLegacy1111111111111111111111111";
  const legacyAt = new Date(at.getTime() - 180_000);
  const legacy = (
    await owner.query(
      `insert into phasec_candidate
    (pass_at,mint,stage,group_name,verdict,reason,recorded_only,during_pause,outcome_due_at)
    values($1,$2,'post_graduation','watch','watch','legacy evidence',true,false,$1)
    returning id::text`,
      [legacyAt, legacyMint],
    )
  ).rows[0];
  // Old migrations backfilled qualifications even for WATCH rows. Retain that evidence but
  // never join it to a later selected candidate solely because the mint matches.
  await owner.query(
    `insert into qualification
    (run_id,chain,mint,qualified_at,candidate_id,policy_version,stage,list_version,origin)
    values($1,'solana',$2,$3,$4,'2026-11-28.3','post_graduation','v3','legacy_backfill')`,
    ["exec:candidate:" + legacy.id, legacyMint, legacyAt, legacy.id],
  );
  await owner.query("delete from schema_migrations where id='039_screen_decisions'");
  await migrate(owner);
  assert.deepEqual(
    (
      await owner.query("select verdict,reason,is_admission from phasec_candidate where id=$1", [
        legacy.id,
      ])
    ).rows[0],
    { verdict: "watch", reason: "legacy evidence", is_admission: false },
  );
  assert.equal(
    (
      await owner.query(
        "select body->>'reason' as reason from phasec_screen_decision where id=$1",
        ["legacy:" + legacy.id],
      )
    ).rows[0].reason,
    "legacy evidence",
  );
  await new PhaseCRepository(screen).insertCandidates([candidate(legacyMint, "wallet", false)], at);
  let prematureQuotes = 0;
  await runEntryQuoteOnce(
    screen,
    {
      entry: async () => {
        prematureQuotes++;
        return null;
      },
      quote: async () => null,
    },
    at,
  );
  assert.equal(prematureQuotes, 0, "old WATCH qualification must not start a later entry window");
  assert.equal(
    (
      await owner.query("select t0 from frozen_enrollment where mint=$1", [legacyMint])
    ).rows[0].t0.toISOString(),
    at.toISOString(),
  );
  // Fail only at the very last horizon in the second candidate's plan. No part
  // of either candidate, including trigger-created enrollment, may commit.
  await owner.query(`create function reject_admission_test() returns trigger language plpgsql as $$
    begin if new.mint='${controlMint}' and new.label='60m' then
      raise exception 'synthetic admission failure'; end if; return new; end $$;
    create trigger reject_admission_test before insert on phasec_observation
      for each row execute function reject_admission_test()`);
  let store = new PhaseCRepository(screen);
  await assert.rejects(store.insertCandidates(rows, at), /synthetic admission failure/);
  assert.deepEqual(await counts(), {
    candidates: 0,
    decisions: 0,
    qualifications: 0,
    enrollments: 0,
    plans: 0,
    observations: 0,
  });
  await owner.query(
    "drop trigger reject_admission_test on phasec_observation; drop function reject_admission_test()",
  );
  await store.insertCandidates(rows, at);
  const expected = {
    decisions: 2,
    candidates: 2,
    qualifications: 1,
    enrollments: 1,
    plans: 2,
    observations: 16,
  };
  assert.deepEqual(await counts(), expected);
  const clock = (
    await owner.query("select t0,entry_due,entry_deadline from frozen_enrollment where mint=$1", [
      walletMint,
    ])
  ).rows[0];
  assert.equal(clock.t0.toISOString(), at.toISOString());
  assert.equal(clock.entry_due.toISOString(), entryAt.toISOString());
  assert.equal(clock.entry_deadline.getTime(), entryAt.getTime() + 60_000);
  const diagnostics = await owner.query(
    "select mint, label, due_at from phasec_observation where mint=any($1::text[]) order by mint,label",
    [[walletMint, controlMint]],
  );
  assert.equal(diagnostics.rows.filter((r) => r.label === "60m").length, 2);
  assert.ok(
    diagnostics.rows
      .filter((r) => r.label === "60m")
      .every((r) => r.due_at.getTime() === entryAt.getTime() + 3_600_000),
  );
  await Promise.all([store.insertCandidates(rows, at), store.insertCandidates(rows, at)]);
  await screen.end();
  screen = createPool(base.toString());
  store = new PhaseCRepository(screen);
  await store.insertCandidates(rows, at);
  assert.deepEqual(await counts(), expected);
  // A WATCH is retained, but a later PASS gets its own qualification and quote clock.
  const watch = { ...candidate(watchMint, "watch", true), verdict: "watch", execution: undefined };
  await store.insertCandidates([watch], at);
  await store.insertCandidates([watch], at);
  const later = new Date(at.getTime() + 180_000);
  await store.insertCandidates([candidate(watchMint, "wallet", false, later)], later);
  const history = await owner.query(
    "select verdict, decided_at from phasec_screen_decision where mint=$1 order by decided_at",
    [watchMint],
  );
  assert.deepEqual(
    history.rows.map((r) => r.verdict),
    ["watch", "pass"],
  );
  assert.equal(
    (
      await owner.query("select count(*)::int as n from phasec_candidate where mint=$1", [
        watchMint,
      ])
    ).rows[0].n,
    2,
  );
  assert.equal(
    (
      await owner.query("select t0 from frozen_enrollment where mint=$1", [watchMint])
    ).rows[0].t0.toISOString(),
    later.toISOString(),
  );
  assert.equal(
    (
      await owner.query("select entry_at from phasec_execution where mint=$1", [watchMint])
    ).rows[0].entry_at.getTime(),
    later.getTime() + 180_000,
  );
  // The control subsequently gains a wallet buyer. History records it; membership never flips.
  await store.insertCandidates([candidate(controlMint, "wallet", false, later)], later);
  assert.equal(
    (
      await owner.query("select group_name from phasec_candidate where mint=$1 and is_admission", [
        controlMint,
      ])
    ).rows[0].group_name,
    "screened_control",
  );
  assert.equal(
    (
      await owner.query("select count(*)::int as n from frozen_enrollment where mint=$1", [
        controlMint,
      ])
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await owner.query("select entry_at from phasec_execution where mint=$1", [controlMint])
    ).rows[0].entry_at.toISOString(),
    entryAt.toISOString(),
  );
  // Two distinct qualifying decisions race. Exactly one owns admission; the loser remains
  // visible in the journal and cannot attach its clocks to the winner's observation plan.
  const raceMint = "AdmissionRace1111111111111111111111111111";
  const raceAt = new Date(at.getTime() + 1_000);
  await Promise.all([
    store.insertCandidates([candidate(raceMint, "wallet", false)], at),
    store.insertCandidates([candidate(raceMint, "wallet", false, raceAt)], raceAt),
  ]);
  const race = (
    await owner.query(
      `select c.pass_at,e.t0,x.entry_at,
    (select count(*)::int from phasec_screen_decision where mint=$1) as history
    from phasec_candidate c join frozen_enrollment e on e.id='exec:candidate:'||c.id::text
    join phasec_execution x on x.mint=c.mint where c.mint=$1 and c.is_admission`,
      [raceMint],
    )
  ).rows;
  assert.equal(race.length, 1);
  assert.equal(race[0].history, 2);
  assert.equal(race[0].t0.getTime(), race[0].pass_at.getTime());
  assert.equal(race[0].entry_at.getTime(), race[0].t0.getTime() + 180_000);
  // Migration reruns cannot recreate the old mint-only index over WATCH+PASS history.
  await migrate(owner);
  assert.equal(
    (
      await owner.query("select count(*)::int as n from phasec_screen_decision where mint=$1", [
        watchMint,
      ])
    ).rows[0].n,
    2,
  );
  assert.equal(
    (
      await owner.query(
        "select count(*)::int as n from phasec_candidate where mint=$1 and is_admission",
        [watchMint],
      )
    ).rows[0].n,
    1,
  );
  for (const sql of [
    "update phasec_screen_decision set verdict='pass'",
    "delete from phasec_screen_decision",
    "truncate phasec_screen_decision",
    "insert into cash_entry(run_id,intent_id,kind,amount,note,recorded_at) values('forged','forged','fill',1000,'synthetic',now())",
    "update risk_control set mode='open' where id=1",
    "insert into raw_events(signature,event_index,slot,program_id,event_kind,payload,byte_length) values('forged',0,1,'fake','fake','{}',2)",
  ])
    await assert.rejects(screen.query(sql), /permission denied/);
  process.stdout.write(
    "admission records acceptance passed: atomic batch rollback, trigger enrollment rollback, shipped role, retry, concurrent replay, restart, frozen clocks, WATCH-to-PASS, immutable decisions, frozen control, distinct-decision race, real upgrade, stale qualification rejected, migration rerun; submit=false\n",
  );
} finally {
  await screen.end();
  await owner.end();
}
