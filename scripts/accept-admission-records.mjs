// Runs against the retained image, shipped roles and disposable data only.
import assert from "node:assert/strict";
import process from "node:process";
import { URL } from "node:url";
import { createPool, PhaseCRepository } from "./packages/core/dist/index.js";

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
function candidate(mint, group, recordedOnly) {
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
      enrolledAt: at,
      entryAt,
      eventAt: at,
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
    (select count(*)::int from qualification where mint=any($1::text[])) as qualifications,
    (select count(*)::int from frozen_enrollment where mint=any($1::text[])) as enrollments,
    (select count(*)::int from phasec_execution where mint=any($1::text[])) as plans,
    (select count(*)::int from phasec_observation where mint=any($1::text[])) as observations`,
    [[walletMint, controlMint]],
  );
  return result.rows[0];
}
try {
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
    qualifications: 0,
    enrollments: 0,
    plans: 0,
    observations: 0,
  });
  await owner.query(
    "drop trigger reject_admission_test on phasec_observation; drop function reject_admission_test()",
  );
  await store.insertCandidates(rows, at);
  const expected = { candidates: 2, qualifications: 1, enrollments: 1, plans: 2, observations: 16 };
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
    "select mint, label, due_at from phasec_observation order by mint,label",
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
  // Replaying a mint with another arm/time cannot add a mismatched observation plan.
  const watch = { ...candidate(watchMint, "watch", true), verdict: "watch", execution: undefined };
  await store.insertCandidates([watch], at);
  await store.insertCandidates(
    [candidate(watchMint, "wallet", false)],
    new Date(at.getTime() + 180_000),
  );
  assert.equal(
    (
      await owner.query("select count(*)::int as n from phasec_execution where mint=$1", [
        watchMint,
      ])
    ).rows[0].n,
    0,
  );
  assert.equal(
    (
      await owner.query("select count(*)::int as n from frozen_enrollment where mint=$1", [
        watchMint,
      ])
    ).rows[0].n,
    0,
  );
  assert.equal(
    (await owner.query("select verdict from phasec_candidate where mint=$1", [watchMint])).rows[0]
      .verdict,
    "watch",
  );
  for (const sql of [
    "insert into cash_entry(run_id,intent_id,kind,amount,note,recorded_at) values('forged','forged','fill',1000,'synthetic',now())",
    "update risk_control set mode='open' where id=1",
    "insert into raw_events(signature,event_index,slot,program_id,event_kind,payload,byte_length) values('forged',0,1,'fake','fake','{}',2)",
  ])
    await assert.rejects(screen.query(sql), /permission denied/);
  process.stdout.write(
    "admission records acceptance passed: atomic batch rollback, trigger enrollment rollback, shipped role, retry, concurrent replay, restart, frozen clocks, no conflicting plan; submit=false\n",
  );
} finally {
  await screen.end();
  await owner.end();
}
