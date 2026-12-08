import { randomUUID } from "node:crypto";
import process from "node:process";

import { assertServiceDatabaseRole, createPool, migrate } from "../index.js";
import { LIVE_FEE_RESERVE_LAMPORTS, readFeeFunding } from "./feeFunding.js";
import { sizeEntryLamports } from "./entrySizing.js";

type Pool = ReturnType<typeof createPool>;

/**
 * Assertion runner for stack-c and stack-e. It runs as the shipped executor worker logins
 * (fomo_exec_w1, fomo_exec_w2 from infra/sql/fomo-product-roles.sql) and creates no roles.
 * Every check reads evidence back; nothing is asserted from a value the runner just chose.
 * STACK_INJECT=wrong-balance or duplicate-signature tampers with the evidence, and the same
 * checks must then fail. Each run uses fresh intent ids, so it can be repeated.
 */
async function main(): Promise<void> {
  const url = process.env["DATABASE_URL"];
  const worker1Password = process.env["STACK_WORKER1_PASSWORD"];
  const worker2Password = process.env["STACK_WORKER2_PASSWORD"];
  const stackCase = process.env["STACK_CASE"];
  const inject = process.env["STACK_INJECT"] ?? "";
  if (
    !url ||
    !worker1Password ||
    !worker2Password ||
    worker1Password === worker2Password ||
    (stackCase !== "stack-c" && stackCase !== "stack-e")
  ) {
    throw new Error(
      "stack runner needs DATABASE_URL, distinct STACK_WORKER1_PASSWORD and STACK_WORKER2_PASSWORD, and STACK_CASE",
    );
  }
  if (inject !== "" && inject !== "wrong-balance" && inject !== "duplicate-signature") {
    throw new Error(`unknown STACK_INJECT ${inject}`);
  }
  const admin = createPool(url);
  await migrate(admin);
  const logins = await admin.query<{ rolname: string }>(
    `select u.rolname from pg_roles u
     join pg_auth_members m on m.member = u.oid
     join pg_roles g on g.oid = m.roleid and g.rolname = 'fomo_exec'
     where u.rolname in ('fomo_exec_w1', 'fomo_exec_w2') and u.rolcanlogin`,
  );
  if ((logins.rowCount ?? 0) !== 2) throw new Error("shipped worker logins are missing");
  const login = (role: string, password: string) => {
    const next = new URL(url);
    next.username = role;
    next.password = password;
    return createPool(next.toString());
  };
  // Role grants alone do not isolate workers if their login passwords are interchangeable.
  for (const role of [
    "fomo_exec_w2",
    "fomo_auth",
    "fomo_screen",
    "fomo_report",
    "fomo_ingest",
    "fomo_receipt",
  ]) {
    const impersonation = login(role, worker1Password);
    try {
      let denied = false;
      try {
        await impersonation.query("select session_user");
      } catch (error) {
        denied =
          typeof error === "object" && error !== null && "code" in error && error.code === "28P01";
      }
      if (!denied) throw new Error(`worker credential can authenticate as ${role}`);
    } finally {
      await impersonation.end();
    }
  }
  const w1 = login("fomo_exec_w1", worker1Password);
  const w2 = login("fomo_exec_w2", worker2Password);
  const run = randomUUID().slice(0, 8);
  try {
    await assertServiceDatabaseRole(w1, "executor");
    await assertServiceDatabaseRole(w2, "executor");
    let privilegedRefused = false;
    try {
      await assertServiceDatabaseRole(admin, "executor");
    } catch (error) {
      privilegedRefused =
        error instanceof Error && error.message === "executor refused: database role";
    }
    if (!privilegedRefused) throw new Error("executor startup accepted an admin login");
    if (stackCase === "stack-c") await stackC(admin, w1, w2, inject, run);
    else await stackE(admin, w1, inject, run);
  } finally {
    await w1.end();
    await w2.end();
    await admin.end();
  }
  process.stdout.write(`${stackCase} passed (run ${run})\n`);
}

async function refused(pool: Pool, sql: string, params: unknown[] = []): Promise<boolean> {
  try {
    await pool.query(sql, params);
    return false;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error
      ? ["42501", "42704", "22023"].includes(String(error.code))
      : false;
  }
}

async function oneSignature(admin: Pool, intent: string): Promise<void> {
  const signatures = await admin.query<{ n: string }>(
    `select count(distinct s)::text as n from (
       select signature as s from execution_claim where intent_id = $1 and signature is not null
       union all
       select chain_event_id from execution_checkpoint
       where intent_id = $1 and stage in ('signed', 'submitted') and chain_event_id is not null
     ) x`,
    [intent],
  );
  if (signatures.rows[0]?.n !== "1") {
    throw new Error(`intent has ${signatures.rows[0]?.n ?? "?"} signatures`);
  }
}

async function stackC(admin: Pool, w1: Pool, w2: Pool, inject: string, run: string): Promise<void> {
  const intent = `stack-c-${run}`;
  // Fee funding: the funded balance is read through the same boundary the executor uses.
  const balance =
    inject === "wrong-balance" ? LIVE_FEE_RESERVE_LAMPORTS - 1 : LIVE_FEE_RESERVE_LAMPORTS;
  const funding = await readFeeFunding(
    { getBalanceLamports: () => Promise.resolve(balance) },
    "stack-wallet",
    LIVE_FEE_RESERVE_LAMPORTS,
  );
  if (!funding.ready) throw new Error("fee funding is short of the live reserve");
  // Identity: each worker is its own login and cannot become a sibling, the group or another role.
  const who = await w1.query<{ s: string; c: string }>(
    "select session_user as s, current_user as c",
  );
  if (who.rows[0]?.s !== "fomo_exec_w1" || who.rows[0]?.c !== "fomo_exec_w1") {
    throw new Error("worker 1 is not its own login");
  }
  for (const role of ["fomo_exec_w2", "fomo_exec", "fomo_auth", "fomo_screen"]) {
    if (!(await refused(w1, `set role ${role}`))) throw new Error(`worker 1 assumed ${role}`);
  }
  // No direct lease or checkpoint writes.
  if (
    !(await refused(
      w1,
      "insert into execution_claim (intent_id, worker_id, generation, leased_until) values ($1, 'x', 9, now())",
      [intent],
    ))
  ) {
    throw new Error("worker wrote a claim directly");
  }
  if (
    !(await refused(
      w1,
      "insert into execution_checkpoint (intent_id, stage, worker_id, recorded_at) values ($1, 'signed', 'x', now())",
      [intent],
    ))
  ) {
    throw new Error("worker wrote a checkpoint directly");
  }
  if (
    !(await refused(w1, "update execution_checkpoint set worker_id = 'x' where intent_id = $1", [
      intent,
    ]))
  ) {
    throw new Error("worker rewrote a checkpoint owner");
  }
  // T0 is frozen before any worker touches the run.
  await admin.query(
    `insert into frozen_enrollment (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
     values ($1, 'MintC', 'primary', 'post_graduation', now() - interval '200 seconds',
             now() - interval '20 seconds', now() + interval '40 seconds', 'v', 'v', true)`,
    [intent],
  );
  const t0 = await admin.query<{ t0: Date }>("select t0 from frozen_enrollment where id = $1", [
    intent,
  ]);
  const first = await w1.query<{ ok: boolean; generation: string }>(
    "select ok, generation::text as generation from claim_execution($1, null)",
    [intent],
  );
  if (first.rows[0]?.ok !== true) throw new Error("worker 1 did not take the lease");
  const second = await w2.query<{ ok: boolean; reason: string | null }>(
    "select ok, reason from claim_execution($1, null)",
    [intent],
  );
  if (second.rows[0]?.ok !== false || second.rows[0]?.reason !== "other_worker") {
    throw new Error("worker 2 took a live lease");
  }
  if (!(await refused(w2, "select * from claim_execution($1, 'fomo_exec_w1')", [intent]))) {
    throw new Error("a spoofed worker id was accepted");
  }
  // The lease lapses (worker 1 stalled). Worker 2 replaces it; worker 1's generation is dead.
  await admin.query(
    "update execution_claim set leased_until = now() - interval '1 second' where intent_id = $1",
    [intent],
  );
  const replaced = await w2.query<{ ok: boolean; generation: string }>(
    "select ok, generation::text as generation from claim_execution($1, null)",
    [intent],
  );
  if (replaced.rows[0]?.ok !== true || replaced.rows[0]?.generation !== "2") {
    throw new Error("replacement worker did not take the lapsed lease");
  }
  const stale = await w1.query<{ ok: boolean }>(
    "select finalize_execution($1, $2, 'sig-stale', null) as ok",
    [intent, Number(first.rows[0]?.generation ?? "0")],
  );
  if (stale.rows[0]?.ok !== false) throw new Error("an expired generation recorded a signature");
  const kept = await admin.query<{ t0: Date }>("select t0 from frozen_enrollment where id = $1", [
    intent,
  ]);
  if (kept.rows[0]?.t0.getTime() !== t0.rows[0]?.t0.getTime()) {
    throw new Error("replacement changed T0");
  }
  if (!(await refused(w2, "update frozen_enrollment set t0 = now() where id = $1", [intent]))) {
    throw new Error("worker could move T0");
  }
  const signed = await w2.query<{ ok: boolean }>(
    `select finalize_execution($1, 2, 'sig-${run}', null) as ok`,
    [intent],
  );
  if (signed.rows[0]?.ok !== true) throw new Error("holder could not record the signature");
  const again = await w2.query<{ ok: boolean }>(
    `select finalize_execution($1, 2, 'sig-${run}-other', null) as ok`,
    [intent],
  );
  if (again.rows[0]?.ok !== false) throw new Error("a second signature was stored");
  if (inject === "duplicate-signature") {
    await admin.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, chain_event_id, outcome, recorded_at)
       values ($1, 'submitted', 'fomo_exec_w2', 'sig-tampered', 'none', now())`,
      [intent],
    );
  }
  await oneSignature(admin, intent);
}

async function stackE(admin: Pool, w1: Pool, inject: string, run: string): Promise<void> {
  const intent = `stack-e-${run}`;
  const sized = sizeEntryLamports({ usdcAtomsOut: 200_000_000n });
  if (sized !== 99_900_000n) throw new Error("allocation did not size to the worked example");
  await admin.query(
    `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
     values ($1, $2, 'entry', 20, now(), 'acct')`,
    [intent, `MintE${run}`],
  );
  await admin.query("select reserve_entry_fees($1, 5000, 0.95, 0.4)", [intent]);
  // The receipt is the only source of a booked network fee. Applying it twice books once.
  await admin.query(
    `insert into execution_receipt (chain_event_id, intent_id, outcome, confirmed_out, fee, recorded_at)
     values ($1, $2, 'confirmed', 1234, 5000, now())`,
    [`receipt-${run}`, intent],
  );
  for (let i = 0; i < 2; i += 1) {
    const applied = await w1.query<{ ok: boolean }>("select apply_execution_receipt($1) as ok", [
      `receipt-${run}`,
    ]);
    if (applied.rows[0]?.ok !== true) throw new Error("receipt was not applied");
  }
  if (inject === "wrong-balance") {
    await admin.query(
      `insert into cash_entry (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
       values ($1, $1, $2, 'fee', 7000, 'quantity=confirmed', 'confirmed', now())`,
      [intent, `tamper-${run}`],
    );
  }
  if (inject === "duplicate-signature") {
    await admin.query(
      `insert into execution_claim (intent_id, worker_id, generation, leased_until, signature)
       values ($1, 'fomo_exec_w1', 1, now(), 'sig-e-one')`,
      [intent],
    );
    await admin.query(
      `insert into execution_checkpoint (intent_id, stage, worker_id, chain_event_id, outcome, recorded_at)
       values ($1, 'signed', 'fomo_exec_w1', 'sig-e-two', 'none', now())`,
      [intent],
    );
  }
  const restarted = createPool(process.env["DATABASE_URL"] ?? "");
  try {
    const reserved = await restarted.query<{ amount: number }>(
      "select amount::float as amount from risk_reservation where id = $1 and purpose = 'entry'",
      [intent],
    );
    if (reserved.rows[0]?.amount !== 20) throw new Error("restart lost the reserved cash");
    const fees = await restarted.query<{
      reserved: string | null;
      booked: string | null;
      booked_rows: string;
      fomo_cash: string;
      ledger_fee: string | null;
      ledger_rows: string;
    }>(
      `select
         (select raw_amount::text from fee_component where id = 'fee:' || $1 || ':network' and not booked) as reserved,
         (select raw_amount::text from fee_component where id = 'fee:' || $1 || ':network:booked' and booked and asset = 'SOL') as booked,
         (select count(*)::text from fee_component where intent_id = $1 and booked) as booked_rows,
         (select count(*)::text from cash_entry where intent_id = $1 and note like '%fomo%') as fomo_cash,
         (select sum(amount)::text from cash_entry where intent_id = $1 and kind = 'fee') as ledger_fee,
         (select count(*)::text from cash_entry where intent_id = $1 and kind = 'fee') as ledger_rows`,
      [intent],
    );
    const f = fees.rows[0];
    if (f?.reserved !== "5000") throw new Error("fee reservation was changed by booking");
    if (f.booked !== "5000" || f.booked_rows !== "1")
      throw new Error("receipt fee not booked once");
    if (f.fomo_cash !== "0") throw new Error("a FOMO counterfactual touched cash");
    // This legacy receipt has no bound sizing reference. Its 5,000 native lamports
    // belong only in fee_component; a USD cash row would fabricate a valuation.
    // The receipt acceptance runner separately proves the valued $19.981/$0.019 path.
    if (f.ledger_rows !== "0" || f.ledger_fee !== null) {
      throw new Error(`unvalued native fee entered the cash ledger: ${f.ledger_fee}`);
    }
  } finally {
    await restarted.end();
  }
  await admin.query(
    `insert into execution_claim (intent_id, worker_id, generation, leased_until, signature)
     values ($1, 'fomo_exec_w1', 1, now(), 'sig-e-one') on conflict (intent_id) do nothing`,
    [intent],
  );
  await oneSignature(admin, intent);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
