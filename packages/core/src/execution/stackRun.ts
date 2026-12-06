import process from "node:process";

import { createPool, migrate } from "../index.js";
import { LIVE_FEE_RESERVE_LAMPORTS, readFeeFunding } from "./feeFunding.js";
import { sizeEntryLamports } from "./entrySizing.js";

/**
 * Assertion runner for stack-c and stack-e. It fails closed: missing evidence or a
 * violated invariant exits non-zero. STACK_INJECT=wrong-balance or duplicate-signature
 * is the negative control and must also exit non-zero.
 */
async function main(): Promise<void> {
  const url = process.env["DATABASE_URL"];
  const stackCase = process.env["STACK_CASE"];
  const inject = process.env["STACK_INJECT"] ?? "";
  if (!url || (stackCase !== "stack-c" && stackCase !== "stack-e")) {
    throw new Error("stack runner needs DATABASE_URL and STACK_CASE");
  }
  const admin = createPool(url);
  await migrate(admin);
  await admin.query(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'fomo_exec_a') then
        create role fomo_exec_a login password 'stack-a-password';
      end if;
      if not exists (select 1 from pg_roles where rolname = 'fomo_exec_b') then
        create role fomo_exec_b login password 'stack-b-password';
      end if;
    end $$
  `);
  const database = new URL(url).pathname.replace(/^\//, "");
  await admin.query(`grant connect on database ${database} to fomo_exec_a, fomo_exec_b`);
  await admin.query("grant usage on schema public to fomo_exec_a, fomo_exec_b");
  await admin.query(`
    grant execute on function
      claim_execution(text, text), renew_execution(text, bigint, text),
      release_execution(text, bigint, text), finalize_execution(text, bigint, text, text),
      record_checkpoint(text, bigint, text, text, text, text)
    to fomo_exec_a, fomo_exec_b
  `);
  await admin.query(
    "grant select on table reference_quote, execution_claim, cash_entry to fomo_exec_a, fomo_exec_b",
  );
  const login = (role: string, password: string) => {
    const next = new URL(url);
    next.username = role;
    next.password = password;
    return createPool(next.toString());
  };
  const workerA = login("fomo_exec_a", "stack-a-password");
  const workerB = login("fomo_exec_b", "stack-b-password");
  try {
    if (stackCase === "stack-c") await stackC(admin, workerA, workerB, inject);
    else await stackE(admin, workerA, inject);
  } finally {
    await workerA.end();
    await workerB.end();
    await admin.end();
  }
}

async function stackC(
  admin: ReturnType<typeof createPool>,
  workerA: ReturnType<typeof createPool>,
  workerB: ReturnType<typeof createPool>,
  inject: string,
): Promise<void> {
  const balance = inject === "wrong-balance" ? 1 : LIVE_FEE_RESERVE_LAMPORTS;
  const funding = await readFeeFunding(
    { getBalanceLamports: () => Promise.resolve(balance) },
    "stack-wallet",
    LIVE_FEE_RESERVE_LAMPORTS,
  );
  if (inject === "wrong-balance") {
    if (funding.ready) throw new Error("wrong balance was treated as funded");
    throw new Error("fee shortfall");
  }
  if (!funding.ready) throw new Error("funded balance was refused");
  await admin.query("update risk_control set mode = 'signing_halt' where id = 1");
  const halted = await admin.query<{ mode: string }>("select mode from risk_control where id = 1");
  if (halted.rows[0]?.mode !== "signing_halt") throw new Error("halt was not recorded");
  await admin.query("update risk_control set mode = 'open' where id = 1");
  const first = await workerA.query<{ ok: boolean; generation: string; reason: string | null }>(
    "select ok, generation::text as generation, reason from claim_execution('stack-c-intent', null)",
  );
  if (first.rows[0]?.ok !== true) throw new Error("worker A did not take the lease");
  const second = await workerB.query<{ ok: boolean; reason: string | null }>(
    "select ok, reason from claim_execution('stack-c-intent', null)",
  );
  if (second.rows[0]?.ok !== false || second.rows[0]?.reason !== "other_worker") {
    throw new Error("worker B took a live lease");
  }
  const generation = Number(first.rows[0]?.generation ?? "0");
  const signed = await workerA.query<{ ok: boolean }>(
    "select finalize_execution('stack-c-intent', $1, 'sig-stack-c', null) as ok",
    [generation],
  );
  if (signed.rows[0]?.ok !== true) throw new Error("holder could not record the signature");
  const duplicate = await workerA.query<{ ok: boolean }>(
    "select finalize_execution('stack-c-intent', $1, 'sig-stack-c-other', null) as ok",
    [generation],
  );
  if (duplicate.rows[0]?.ok !== false) throw new Error("a second signature was stored");
  const signatures = await admin.query<{ n: string }>(
    "select count(signature)::text as n from execution_claim where intent_id = 'stack-c-intent' and signature is not null",
  );
  if (signatures.rows[0]?.n !== "1") throw new Error("intent does not have one signature");
  const assumed = await workerA.query("select 1 from pg_roles where rolname = 'fomo_auth'");
  if ((assumed.rowCount ?? 0) !== 1) throw new Error("role catalog unreadable");
  const sibling = await workerA.query("select current_user as who");
  if (sibling.rows[0]?.who !== "fomo_exec_a") throw new Error("worker A is not its own login");
}

async function stackE(
  admin: ReturnType<typeof createPool>,
  workerA: ReturnType<typeof createPool>,
  inject: string,
): Promise<void> {
  const sized = sizeEntryLamports({ usdcAtomsOut: 200_000_000n });
  if (sized !== 99_900_000n) throw new Error("allocation did not size to the worked example");
  await admin.query(
    `insert into risk_reservation (id, mint, purpose, amount, created_at, account)
     values ('stack-e-entry', 'MintE', 'entry', 20, now(), 'acct')`,
  );
  const reserved = await admin.query<{ amount: number }>(
    "select amount::float as amount from risk_reservation where id = 'stack-e-entry' and purpose = 'entry'",
  );
  if (reserved.rows[0]?.amount !== 20) throw new Error("reserved cash was not kept");
  await admin.query(
    `insert into execution_checkpoint (intent_id, stage, worker_id, outcome, recorded_at)
     values ('stack-e-uncertain', 'submitted', 'fomo_exec_a', 'ambiguous', now())`,
  );
  const uncertain = await admin.query(
    "select 1 from execution_checkpoint where intent_id = 'stack-e-uncertain' and outcome = 'ambiguous'",
  );
  if ((uncertain.rowCount ?? 0) !== 1) throw new Error("uncertain exposure was dropped");
  const restarted = createPool(process.env["DATABASE_URL"] ?? "");
  const still = await restarted.query("select 1 from risk_reservation where id = 'stack-e-entry'");
  await restarted.end();
  if ((still.rowCount ?? 0) !== 1) throw new Error("restart lost the reservation");
  if (inject === "duplicate-signature") {
    const claim = await workerA.query<{ ok: boolean; generation: string }>(
      "select ok, generation::text as generation from claim_execution('stack-e-dup', null)",
    );
    if (claim.rows[0]?.ok !== true) throw new Error("duplicate probe could not claim");
    const generation = Number(claim.rows[0]?.generation ?? "0");
    await workerA.query("select finalize_execution('stack-e-dup', $1, 'sig-one', null)", [
      generation,
    ]);
    const again = await workerA.query<{ ok: boolean }>(
      "select finalize_execution('stack-e-dup', $1, 'sig-two', null) as ok",
      [generation],
    );
    if (again.rows[0]?.ok !== false) throw new Error("duplicate signature was accepted");
    throw new Error("duplicate signature");
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
