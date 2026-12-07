import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { type ExecutorClients } from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import {
  authorizeIntent,
  createPostgresAuthorizationStore,
  startAuthorizer,
} from "./authorizer.js";
import { jsonRpcFeeFunding } from "./feeFunding.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { startIsolatedSigner } from "./signer.js";
import { buildDryRunSwap } from "./swapReview.js";

// Packet 36: run-scoped queue bookkeeping, an atomic cross-run exposure gate, and the
// fee-funding check on the execution boundary. Live submission stays off.
const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const AUTH_ROLE = "fomo_auth_p36";
const EXEC_ROLE = "fomo_exec_p36";
const MINTS = [
  "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf",
  "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1",
  "GSpJ2VBBbQQTbaw7fp1uXdEKphxrGD98bYmP1ZYfuN69",
];
const WSOL = "So11111111111111111111111111111111111111112";

function walletKey(): {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  wallet: string;
} {
  const pair = generateKeyPairSync("ed25519");
  const der = createPublicKey(pair.privateKey).export({ type: "spki", format: "der" });
  return {
    privateKey: pair.privateKey,
    wallet: encodeBase58(new Uint8Array(der.subarray(der.length - 32))),
  };
}

async function post(url: string, token: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
}

function roleStatements(role: "fomo_auth" | "fomo_exec"): string[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const file = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
  return file
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => new RegExp(`\\b(TO|FROM) ${role}$`).test(statement));
}

function buyMessage(wallet: string, mint: string): Uint8Array {
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  return buildDryRunSwap({
    wallet: decodeBase58(wallet),
    inputMint: decodeBase58(WSOL),
    outputMint: decodeBase58(mint),
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: 1_000_000,
    quotedOut: 1_000_000,
    slippageBps: 50,
    side: "buy",
  });
}

describe.skipIf(!databaseUrl)("packet 36 exposure gate and fee boundary", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];
  const databases: string[] = [];
  const closers: Array<() => Promise<void>> = [];
  const clock: { at: number | null } = { at: null };
  const serviceNow = (): number => clock.at ?? Date.now();

  afterAll(async () => {
    for (const close of closers) await close();
    for (const name of databases) {
      const url = new URL(databaseUrl ?? "");
      url.pathname = `/${name}`;
      const db = createPool(url.toString());
      await db.query(`drop owned by ${AUTH_ROLE}, ${EXEC_ROLE}`).catch(() => undefined);
      await db.end();
    }
    for (const p of pools) await p.end();
    await admin.query(`drop role if exists ${AUTH_ROLE}`).catch(() => undefined);
    await admin.query(`drop role if exists ${EXEC_ROLE}`).catch(() => undefined);
    await admin.end();
  });

  async function ensureRoles(): Promise<void> {
    for (const role of [AUTH_ROLE, EXEC_ROLE]) {
      await admin.query(`
        do $$ begin
          if not exists (select 1 from pg_roles where rolname = 'fomo_exec') then
            create role fomo_exec nologin;
          end if;
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} login password 'password1'${role.startsWith("fomo_exec") ? " in role fomo_exec" : ""};
          end if;
        end $$
      `);
    }
  }

  async function fresh(name: string): Promise<{
    db: pg.Pool;
    exec: pg.Pool;
    auth: pg.Pool;
  }> {
    await ensureRoles();
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    databases.push(name);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    await db.query(
      "update risk_control set mode = 'open', bankroll = 1000, max_fee = 1 where id = 1",
    );
    await db.query(`grant connect on database ${name} to ${AUTH_ROLE}, ${EXEC_ROLE}`);
    await db.query(`grant usage on schema public to ${AUTH_ROLE}, ${EXEC_ROLE}`);
    for (const role of ["fomo_auth", "fomo_exec"] as const) {
      const renamed = role === "fomo_auth" ? AUTH_ROLE : EXEC_ROLE;
      for (const statement of roleStatements(role)) {
        await db.query(statement.replaceAll(role, renamed));
      }
    }
    const authUrl = new URL(url.toString());
    authUrl.username = AUTH_ROLE;
    authUrl.password = "password1";
    const execUrl = new URL(url.toString());
    execUrl.username = EXEC_ROLE;
    execUrl.password = "password1";
    const auth = createPool(authUrl.toString());
    const exec = createPool(execUrl.toString());
    pools.push(auth, exec);
    return { db, exec, auth };
  }

  async function candidate(db: pg.Pool, mint: string, at: Date): Promise<string> {
    const inserted = await db.query<{ id: string }>(
      `insert into phasec_candidate
        (pass_at, mint, stage, group_name, verdict, reason, recorded_only, during_pause, outcome_due_at)
       values ($1,$2,'post_graduation','wallet','pass','synthetic',false,false,$1)
       returning id::text`,
      [at, mint],
    );
    return `exec:candidate:${inserted.rows[0]?.id ?? ""}`;
  }

  async function enroll(db: pg.Pool, id: string, mint: string, t0: Date): Promise<void> {
    await db.query(
      `insert into frozen_enrollment
         (id, mint, arm, stage, t0, entry_due, entry_deadline, list_version, policy_version, enrolled)
       values ($1,$2,'wallet','post_graduation',$3,$3,to_timestamp(0),'v3','2026-11-28.3',true)`,
      [id, mint, t0],
    );
  }

  async function stack(auth: pg.Pool): Promise<{
    wallet: string;
    signerUrl: string;
    authorizerUrl: string;
    store: ReturnType<typeof createPostgresAuthorizationStore>;
  }> {
    const { privateKey, wallet } = walletKey();
    const store = createPostgresAuthorizationStore(auth);
    const authorizer = await startAuthorizer({ token: "at", store, now: serviceNow });
    const signer = await startIsolatedSigner({
      token: "st",
      authorizerUrl: authorizer.url,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      now: serviceNow,
    });
    closers.push(async () => {
      await signer.close();
      await authorizer.close();
    });
    return { wallet, signerUrl: signer.url, authorizerUrl: authorizer.url, store };
  }

  function clients(
    s: { wallet: string; signerUrl: string; authorizerUrl: string },
    fault?: "consume" | "throw",
  ): ExecutorClients {
    let txHash = "";
    return {
      signerWallet: s.wallet,
      authorize: async (input) => {
        const result = (await post(`${s.authorizerUrl}/authorize`, "at", input)) as
          { ok: true; txHash: string } | { ok: false; reason: string };
        if (result.ok) txHash = result.txHash;
        return result;
      },
      sign: async (input) => {
        if (fault === "consume") {
          await post(`${s.authorizerUrl}/consume`, "at", { intentId: input.intentId, txHash });
          throw new Error("signer crashed");
        }
        if (fault === "throw") throw new Error("signer crashed");
        return post(`${s.signerUrl}/sign`, "st", input) as Promise<{
          ok: boolean;
          signature: string | null;
          reason: string;
          submit: false;
        }>;
      },
      cancel: async (intentId) =>
        (await post(`${s.authorizerUrl}/cancel`, "at", { intentId })) as { ok: boolean },
    };
  }

  async function uncertain(
    name: string,
    mint: string,
  ): Promise<{
    db: pg.Pool;
    exec: pg.Pool;
    auth: pg.Pool;
    stack: Awaited<ReturnType<typeof stack>>;
    run: string;
    t0: Date;
    at: (sec: number) => Date;
  }> {
    const box = await fresh(name);
    const s = await stack(box.auth);
    const t0 = new Date("2026-12-05T16:00:00.000Z");
    const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
    const run = await candidate(box.db, mint, t0);
    clock.at = at(190).getTime();
    const crashed = await runExecutorOnce(box.exec, {
      now: at(190),
      clients: clients(s, "consume"),
    });
    expect(crashed.state).toBe("signer_unknown");
    clock.at = at(200).getTime();
    const held = await runExecutorOnce(box.exec, { now: at(200), clients: clients(s) });
    expect(held.state).toBe("signing_unknown");
    return { ...box, stack: s, run, t0, at };
  }

  it("blocks a second buy of an uncertain mint and account, with no second authorization", async () => {
    const box = await uncertain("fomo_p36_block", MINTS[0] ?? "");
    await box.db.query("delete from phasec_candidate where mint = $1", [MINTS[0]]);
    await candidate(box.db, MINTS[0] ?? "", box.at(21));
    clock.at = box.at(22).getTime();
    const blocked = await runExecutorOnce(box.exec, {
      now: box.at(22),
      clients: clients(box.stack),
    });
    expect(blocked.state).toBe("idle");
    const before = await box.db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization",
    );
    await enroll(box.db, "run-b", MINTS[0] ?? "", box.t0);
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const second = await authorizeIntent(box.stack.store, {
      intentId: "run-b",
      mint: MINTS[0] ?? "",
      purpose: "entry",
      txMessage: buyMessage(box.stack.wallet, MINTS[0] ?? ""),
      wallet: box.stack.wallet,
      at: box.at(195).getTime(),
      entryDeadline: box.at(195).getTime() + 600_000,
      reservationUsd: 20,
    });
    expect(second).toEqual({ ok: false, reason: "exposure_open" });
    const after = await box.db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization",
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(after.rows[0]?.n).toBe("1");
    clock.at = null;
  });

  it("admits a fresh run after a definitively unfilled entry", async () => {
    const box = await fresh("fomo_p36_unfilled");
    const s = await stack(box.auth);
    const t0 = new Date("2026-12-05T16:00:00.000Z");
    const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
    await candidate(box.db, MINTS[0] ?? "", t0);
    clock.at = at(190).getTime();
    const opened = await runExecutorOnce(box.exec, {
      now: at(190),
      clients: clients(s, "throw"),
    });
    expect(opened.state).toBe("signer_unknown");
    expect(opened.submit).toBe(false);
    clock.at = at(250).getTime();
    const expired = await runExecutorOnce(box.exec, { now: at(250), clients: clients(s) });
    expect(expired.state).toBe("expired_unfilled");
    const gone = await box.db.query("select 1 from risk_reservation where purpose = 'entry'");
    expect(gone.rowCount).toBe(0);
    const decision = await box.db.query<{ execution_state: string }>(
      "select execution_state from completion_decision",
    );
    expect(decision.rows.some((row) => row.execution_state === "expired_unfilled")).toBe(true);
    const freshRun = "run-b-after-unfilled";
    await box.db.query(
      "select qualify_run($1, 'solana', $2, $3, '2026-11-28.3', 'post_graduation')",
      [freshRun, MINTS[0], at(250)],
    );
    clock.at = at(260).getTime();
    const waiting = await runExecutorOnce(box.exec, { now: at(260), clients: clients(s) });
    expect(waiting.state).toBe("scheduled");
    expect(waiting.submit).toBe(false);
    clock.at = at(440).getTime();
    const next = await runExecutorOnce(box.exec, { now: at(440), clients: clients(s) });
    expect(next.mint).toBe(MINTS[0]);
    expect(next.submit).toBe(false);
    const grant = await box.db.query("select 1 from risk_authorization where intent_id = $1", [
      freshRun,
    ]);
    expect(grant.rowCount).toBe(1);
    const enrolled = await box.db.query<{ t0: Date }>(
      "select t0 from frozen_enrollment where id = $1",
      [freshRun],
    );
    expect(enrolled.rows[0]?.t0.toISOString()).toBe(at(250).toISOString());
    const original = await box.db.query("select 1 from phasec_candidate where mint = $1", [
      MINTS[0],
    ]);
    expect(original.rowCount).toBe(1);
    clock.at = null;
  });

  it("keeps moving another mint while the first reservation still reduces cash", async () => {
    const box = await uncertain("fomo_p36_other", MINTS[0] ?? "");
    await candidate(box.db, MINTS[1] ?? "", box.at(21));
    clock.at = box.at(211).getTime();
    const next = await runExecutorOnce(box.exec, { now: box.at(211), clients: clients(box.stack) });
    expect(next.mint).toBe(MINTS[1]);
    expect(next.submit).toBe(false);
    const reserved = await box.db.query<{ total: string; n: string }>(
      `select coalesce(sum(amount), 0)::text as total, count(*)::text as n
       from risk_reservation where purpose = 'entry'`,
    );
    expect(reserved.rows[0]?.n).toBe("2");
    expect(Number(reserved.rows[0]?.total)).toBe(40);
    const first = await box.db.query(
      "select 1 from risk_reservation where id = $1 and purpose = 'entry'",
      [box.run],
    );
    expect(first.rowCount).toBe(1);
    clock.at = null;
  });

  it("does not let independent simulated portfolios block each other", async () => {
    const box = await fresh("fomo_p36_portfolios");
    const s = await stack(box.auth);
    const t0 = new Date(Date.now() - 185_000);
    await enroll(box.db, "paper-a", MINTS[0] ?? "", t0);
    await enroll(box.db, "paper-b", MINTS[0] ?? "", t0);
    const alpha = createPostgresAuthorizationStore(box.auth, {
      executionDomain: "simulated:alpha",
    });
    const beta = createPostgresAuthorizationStore(box.auth, { executionDomain: "simulated:beta" });
    const request = {
      mint: MINTS[0] ?? "",
      purpose: "entry" as const,
      txMessage: buyMessage(s.wallet, MINTS[0] ?? ""),
      wallet: s.wallet,
      at: Date.now(),
      entryDeadline: 1,
      reservationUsd: 20,
    };
    // Each portfolio's authorization is backed by its own recorded order quote.
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const first = await authorizeIntent(alpha, { ...request, intentId: "paper-a" });
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const second = await authorizeIntent(beta, { ...request, intentId: "paper-b" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    await enroll(box.db, "paper-a2", MINTS[0] ?? "", t0);
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const again = await authorizeIntent(alpha, { ...request, intentId: "paper-a2" });
    expect(again).toEqual({ ok: false, reason: "exposure_open" });
    const domains = await box.db.query<{ execution_domain: string }>(
      "select execution_domain from risk_reservation order by execution_domain",
    );
    expect(domains.rows.map((row) => row.execution_domain)).toEqual([
      "simulated:alpha",
      "simulated:beta",
    ]);
  });

  it("lets two racing workers across runs create only one entry attempt", async () => {
    const box = await fresh("fomo_p36_race");
    const s = await stack(box.auth);
    const t0 = new Date(Date.now() - 185_000);
    await enroll(box.db, "race-a", MINTS[0] ?? "", t0);
    await enroll(box.db, "race-b", MINTS[0] ?? "", t0);
    const request = {
      mint: MINTS[0] ?? "",
      purpose: "entry" as const,
      txMessage: buyMessage(s.wallet, MINTS[0] ?? ""),
      wallet: s.wallet,
      at: Date.now(),
      entryDeadline: t0.getTime() + 600_000,
      reservationUsd: 20,
    };
    const other = createPostgresAuthorizationStore(box.auth);
    // One order quote per racer, so the loser is refused by the exposure gate, not by quote reuse.
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const [left, right] = await Promise.all([
      authorizeIntent(s.store, { ...request, intentId: "race-a" }),
      authorizeIntent(other, { ...request, intentId: "race-b" }),
    ]);
    const oks = [left, right].filter((result) => result.ok);
    const blocked = [left, right].filter((result) => !result.ok);
    expect(oks).toHaveLength(1);
    expect(blocked).toEqual([{ ok: false, reason: "exposure_open" }]);
    const grants = await box.db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization",
    );
    expect(grants.rows[0]?.n).toBe("1");
    // The signer records its signature through the authorizer; stand in for that here.
    await box.db.query(
      `update risk_authorization set signer_status = 'signed', signature = intent_id || ':sig'
       where intent_id in (select id from risk_reservation where purpose = 'entry')`,
    );
    await box.db.query(
      `insert into cash_entry
         (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at)
       select id, id, id || ':fill', 'fill', amount, 'quantity=simulated', 'simulated', now()
       from risk_reservation where purpose = 'entry'`,
    );
    await box.db.query(
      "update risk_reservation set purpose = 'simulated_holding' where purpose = 'entry'",
    );
    await enroll(box.db, "race-c", MINTS[0] ?? "", t0);
    await recordTestEntryQuotes(box.db, { mints: [MINTS[0] ?? ""] });
    const heldOpen = await authorizeIntent(s.store, { ...request, intentId: "race-c" });
    expect(heldOpen).toEqual({ ok: false, reason: "exposure_open" });
    expect(
      (await box.db.query<{ n: string }>("select count(*)::text as n from risk_authorization"))
        .rows[0]?.n,
    ).toBe("1");
  });

  it("preserves uncertainty, reservations, and enrollment across a restart", async () => {
    const box = await uncertain("fomo_p36_restart", MINTS[2] ?? "");
    const before = await box.db.query<{ auths: string; reserved: string; enrolled: string }>(
      `select
         (select count(*) from risk_authorization)::text as auths,
         (select count(*) from risk_reservation)::text as reserved,
         (select count(*) from frozen_enrollment)::text as enrolled`,
    );
    const restarted = createPool(
      (() => {
        const url = new URL(databaseUrl ?? "");
        url.pathname = "/fomo_p36_restart";
        url.username = EXEC_ROLE;
        url.password = "password1";
        return url.toString();
      })(),
    );
    pools.push(restarted);
    clock.at = box.at(30).getTime();
    const again = await runExecutorOnce(restarted, {
      now: box.at(30),
      clients: clients(box.stack),
    });
    expect(again.state).toBe("idle");
    const after = await box.db.query<{ auths: string; reserved: string; enrolled: string }>(
      `select
         (select count(*) from risk_authorization)::text as auths,
         (select count(*) from risk_reservation)::text as reserved,
         (select count(*) from frozen_enrollment)::text as enrolled`,
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    const state = await box.db.query<{ execution_state: string }>(
      "select execution_state from completion_decision where id = $1",
      [box.run],
    );
    expect(state.rows[0]?.execution_state).toBe("signing_unknown");
    clock.at = null;
  });

  it("gives the authorizer only T0 and stops the executor changing frozen timing or policy", async () => {
    const box = await fresh("fomo_p36_roles");
    const t0 = new Date();
    await enroll(box.db, "role-row", MINTS[0] ?? "", t0);
    const read = await box.auth.query<{ t0: Date }>(
      "select t0 from frozen_enrollment where id = 'role-row'",
    );
    expect(read.rows[0]?.t0).toBeInstanceOf(Date);
    await expect(
      box.auth.query("select policy_version from frozen_enrollment where id = 'role-row'"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      box.exec.query("update frozen_enrollment set t0 = now() where id = 'role-row'"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      box.exec.query("update frozen_enrollment set enrolled = false where id = 'role-row'"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      box.exec.query("update frozen_enrollment set policy_version = 'moved' where id = 'role-row'"),
    ).rejects.toThrow(/permission denied/);
    await box.db.query(
      `insert into completion_decision
         (id, mint, event_ids, list_version, readiness, recorded_at, execution_state)
       values ('role-row',$1,'e:0','v3','ready',now(),'unresolved')`,
      [MINTS[0]],
    );
    await box.exec.query(
      "update completion_decision set execution_state = 'expired_unfilled' where id = 'role-row'",
    );
    const outcome = await box.db.query<{ execution_state: string }>(
      "select execution_state from completion_decision where id = 'role-row'",
    );
    expect(outcome.rows[0]?.execution_state).toBe("expired_unfilled");
  });

  it("checks fee funding on the execution boundary and still does not submit", async () => {
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seen.push(body);
        const funded = !(request.url ?? "").includes("short");
        response.writeHead(funded ? 200 : 500, { "content-type": "application/json" });
        response.end(
          funded
            ? JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: { context: { slot: 1 }, value: 100_000 },
              })
            : "{}",
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : 0;
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const box = await fresh("fomo_p36_fees");
    const s = await stack(box.auth);
    const t0 = new Date(Date.now() - 190_000);
    await candidate(box.db, MINTS[0] ?? "", t0);
    const funded = await runExecutorOnce(box.exec, {
      now: new Date(t0.getTime() + 190_000),
      clients: clients(s),
      feeFunding: jsonRpcFeeFunding({ endpoint: `http://127.0.0.1:${port}/funded` }),
    });
    expect(funded.submit).toBe(false);
    expect(funded.mint).toBe(MINTS[0]);
    expect(seen.some((body) => body.includes("getBalance") && body.includes(s.wallet))).toBe(true);
    const ready = await box.db.query<{ state: string; detail: string }>(
      "select state, detail from workflow_step where step = 'fee_funding'",
    );
    expect(ready.rows[0]).toEqual({ state: "ready", detail: "live_execution=disabled" });
    const submitted = await box.db.query(
      "select 1 from execution_checkpoint where stage = 'submitted'",
    );
    expect(submitted.rowCount).toBe(0);

    await candidate(box.db, MINTS[1] ?? "", new Date(t0.getTime() + 20_000));
    seen.length = 0;
    const unknown = await runExecutorOnce(box.exec, {
      now: new Date(t0.getTime() + 210_000),
      clients: clients(s),
      feeFunding: jsonRpcFeeFunding({ endpoint: `http://127.0.0.1:${port}/short` }),
    });
    expect(unknown.submit).toBe(false);
    expect(unknown.state).toBe("fee_funding_unknown");
    expect(unknown.mint).toBe(MINTS[1]);
    const auths = await box.db.query<{ n: string }>(
      "select count(*)::text as n from risk_authorization",
    );
    expect(auths.rows[0]?.n).toBe("1");
    const steps = await box.db.query<{ state: string }>(
      "select state from workflow_step where step = 'fee_funding' order by recorded_at",
    );
    expect(steps.rows.map((row) => row.state)).toEqual(["ready", "unknown"]);
  });
});
