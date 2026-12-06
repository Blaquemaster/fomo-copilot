import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { encodeBase58 } from "../ingest/base58.js";
import {
  recordFillInventory,
  renewHeldExitLease,
  settleSimulatedFills,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { recordTestEntryQuotes, runExecutorOnce } from "./entryQuotes.testSupport.js";
import { createPostgresAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { startIsolatedSigner } from "./signer.js";

// Packet-36 acceptance findings: the signer's own clock enforces the bound entry deadline, a
// consumed grant without a durable signature is never finalized or released by the deadline,
// it does not block later entries, and an expired exit lease cannot be revived.
const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const MINTS = [
  "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf",
  "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1",
  "GSpJ2VBBbQQTbaw7fp1uXdEKphxrGD98bYmP1ZYfuN69",
];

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

type SignBody = { ok: boolean; signature: string | null; reason: string; submit: false };

describe.skipIf(!databaseUrl)("REL-013 acceptance corrections (packet 36)", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];
  const closers: Array<() => Promise<void>> = [];
  // Wall time unless a test pins it. Authorizer and signer read it; request bodies cannot.
  const clock: { at: number | null } = { at: null };
  const serviceNow = (): number => clock.at ?? Date.now();

  afterAll(async () => {
    for (const close of closers) await close();
    for (const p of pools) await p.end();
    await admin.end();
  });

  async function fresh(name: string): Promise<pg.Pool> {
    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`,
      [name],
    );
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
    const url = new URL(databaseUrl ?? "");
    url.pathname = `/${name}`;
    const db = createPool(url.toString());
    pools.push(db);
    await migrate(db);
    await db.query(
      "update risk_control set mode = 'open', bankroll = 1000, max_fee = 1 where id = 1",
    );
    return db;
  }

  async function stack(
    db: pg.Pool,
    fault?: (path: string) => boolean,
  ): Promise<{ wallet: string; signerUrl: string; authorizerUrl: string }> {
    const { privateKey, wallet } = walletKey();
    const authorizer = await startAuthorizer({
      token: "at",
      store: createPostgresAuthorizationStore(db),
      now: serviceNow,
    });
    // A proxy between signer and authorizer that can fail one route (persistence crash).
    const proxy = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void (async () => {
          if (fault?.(request.url ?? "")) {
            response.writeHead(500, { "content-type": "application/json" });
            response.end("{}");
            return;
          }
          const upstream = await fetch(`${authorizer.url}${request.url ?? "/"}`, {
            method: "POST",
            headers: {
              authorization: request.headers.authorization ?? "",
              "content-type": "application/json",
            },
            body: Buffer.concat(chunks).toString("utf8"),
          });
          response.writeHead(upstream.status, { "content-type": "application/json" });
          response.end(await upstream.text());
        })();
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const address = proxy.address();
    const proxyUrl = `http://127.0.0.1:${address && typeof address === "object" ? address.port : 0}`;
    const signer = await startIsolatedSigner({
      token: "st",
      authorizerUrl: proxyUrl,
      authorizerToken: "at",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      now: serviceNow,
    });
    closers.push(async () => {
      await signer.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await authorizer.close();
    });
    return { wallet, signerUrl: signer.url, authorizerUrl: authorizer.url };
  }

  function clients(
    s: { wallet: string; signerUrl: string; authorizerUrl: string },
    options: {
      onAuthorized?: (txHash: string) => void;
      beforeSign?: (input: { intentId: string; txMessageBase64: string }) => Promise<void>;
      throwBeforeSign?: boolean;
      seen?: SignBody[];
    } = {},
  ): ExecutorClients {
    return {
      signerWallet: s.wallet,
      authorize: async (input) => {
        const result = (await post(`${s.authorizerUrl}/authorize`, "at", input)) as
          { ok: true; txHash: string } | { ok: false; reason: string };
        if (result.ok) options.onAuthorized?.(result.txHash);
        return result;
      },
      sign: async (input) => {
        await options.beforeSign?.(input);
        if (options.throwBeforeSign) throw new Error("signer crashed");
        const body = (await post(`${s.signerUrl}/sign`, "st", input)) as SignBody;
        options.seen?.push(body);
        return body;
      },
      cancel: async (intentId) =>
        (await post(`${s.authorizerUrl}/cancel`, "at", { intentId })) as { ok: boolean },
    };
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

  async function entryRecord(db: pg.Pool, runId: string) {
    const grant = await db.query<{ consumed: boolean; signature: string | null; invalid: boolean }>(
      `select consumed_at is not null as consumed, signature, invalidated_at is not null as invalid
       from risk_authorization where intent_id = $1`,
      [runId],
    );
    const reservation = await db.query("select 1 from risk_reservation where id = $1", [runId]);
    const decision = await db.query<{ execution_state: string | null }>(
      "select execution_state from completion_decision where id = $1",
      [runId],
    );
    const step = await db.query<{ state: string; detail: string }>(
      "select state, detail from workflow_step where run_id = $1 and step = 'execution'",
      [runId],
    );
    const signed = await db.query(
      "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
      [runId],
    );
    return {
      grant: grant.rows[0] ?? null,
      reserved: (reservation.rowCount ?? 0) > 0,
      decision: decision.rows[0]?.execution_state ?? null,
      step: step.rows[0] ? `${step.rows[0].state}:${step.rows[0].detail}` : null,
      signed: (signed.rowCount ?? 0) > 0,
    };
  }

  it("enforces the bound deadline on the signer's and authorizer's clocks, not the request's", async () => {
    const db = await fresh("fomo_rel013_deadline");
    const s = await stack(db);
    const t0 = new Date("2026-12-05T14:00:00.000Z");
    const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
    const run = await candidate(db, MINTS[0] ?? "", t0);
    let captured: { intentId: string; txMessageBase64: string } | null = null;
    clock.at = at(236).getTime();
    await runExecutorOnce(db, {
      now: at(236),
      clients: clients(s, {
        throwBeforeSign: true,
        beforeSign: (input) => {
          captured = input;
          return Promise.resolve();
        },
      }),
    });
    expect(captured).not.toBeNull();
    // The request reaches the signer after the deadline but claims an earlier time.
    clock.at = at(241).getTime();
    const late = (await post(`${s.signerUrl}/sign`, "st", {
      ...(captured as unknown as { intentId: string; txMessageBase64: string }),
      now: at(236).getTime(),
    })) as SignBody;
    expect(late.signature).toBeNull();
    expect(late.reason).toBe("entry_deadline");
    let record = await entryRecord(db, run);
    expect(record.grant?.consumed).toBe(false);
    expect(record.reserved).toBe(true);
    // The expiry pass cancels the never-consumed grant before it releases anything.
    const expired = await runExecutorOnce(db, { now: at(250), clients: clients(s) });
    expect(expired.state).toBe("expired_unfilled");
    record = await entryRecord(db, run);
    expect(record.grant?.invalid).toBe(true);
    expect(record.reserved).toBe(false);
    expect(record.signed).toBe(false);

    // An entry grant without a bound deadline is never issued.
    await recordTestEntryQuotes(db, { mints: [MINTS[0] ?? ""] });
    const missing = (await post(`${s.authorizerUrl}/authorize`, "at", {
      intentId: "no-deadline",
      mint: MINTS[0],
      purpose: "entry",
      txMessageBase64: (captured as unknown as { txMessageBase64: string }).txMessageBase64,
      wallet: s.wallet,
    })) as { ok: boolean; reason?: string };
    expect(missing).toEqual({ ok: false, reason: "entry_deadline_missing" });
    clock.at = null;
  });

  it("keeps a consumed grant without a durable signature uncertain past the deadline, and does not block the queue", async () => {
    const db = await fresh("fomo_rel013_uncertain");
    const s = await stack(db);
    const t0 = new Date("2026-12-05T14:00:00.000Z");
    const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
    const run = await candidate(db, MINTS[0] ?? "", t0);
    const next = await candidate(db, MINTS[1] ?? "", at(1));
    let txHash = "";
    clock.at = at(190).getTime();
    // Deterministic crash after consumption and before signing.
    const crashed = await runExecutorOnce(db, {
      now: at(190),
      clients: clients(s, {
        onAuthorized: (hash) => (txHash = hash),
        throwBeforeSign: true,
        beforeSign: async (input) => {
          await post(`${s.authorizerUrl}/consume`, "at", { intentId: input.intentId, txHash });
        },
      }),
    });
    expect(crashed.state).toBe("signer_unknown");
    clock.at = at(200).getTime();
    const retried = await runExecutorOnce(db, { now: at(200), clients: clients(s) });
    expect(retried.state).toBe("signing_unknown");
    let record = await entryRecord(db, run);
    expect(record.step).toBe("held:signing_unknown");
    expect(record.decision).toBe("signing_unknown");
    expect(record.reserved).toBe(true);
    // The next entry is not blocked behind the uncertain one.
    const following = await runExecutorOnce(db, { now: at(201), clients: clients(s) });
    expect(following.mint).toBe(MINTS[1]);
    expect((await entryRecord(db, next)).signed).toBe(true);
    // Restart after the deadline: replay-only never creates a first signature, and the
    // reservation is not released.
    clock.at = at(300).getTime();
    await runExecutorOnce(db, { now: at(300), clients: clients(s) });
    record = await entryRecord(db, run);
    expect(record.grant?.signature).toBeNull();
    expect(record.signed).toBe(false);
    expect(record.reserved).toBe(true);
    expect(record.decision).toBe("signing_unknown");
    clock.at = null;
  });

  it("keeps the uncertainty and the reservation when the signature cannot be persisted", async () => {
    const db = await fresh("fomo_rel013_persist");
    let failPersist = true;
    const s = await stack(db, (path) => failPersist && path === "/signature");
    const t0 = new Date("2026-12-05T14:00:00.000Z");
    const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
    const run = await candidate(db, MINTS[2] ?? "", t0);
    const seen: SignBody[] = [];
    clock.at = at(190).getTime();
    const first = await runExecutorOnce(db, { now: at(190), clients: clients(s, { seen }) });
    expect(first.state).toBe("signing_unknown");
    expect(seen.every((body) => body.signature === null)).toBe(true);
    failPersist = false;
    clock.at = at(300).getTime();
    await runExecutorOnce(db, { now: at(300), clients: clients(s) });
    const record = await entryRecord(db, run);
    expect(record.grant?.consumed).toBe(true);
    expect(record.grant?.signature).toBeNull();
    expect(record.reserved).toBe(true);
    expect(record.decision).toBe("signing_unknown");
    clock.at = null;
  });

  it("renews a live exit lease on every tick and never revives an expired one", async () => {
    const db = await fresh("fomo_rel013_lease");
    const s = await stack(db);
    const mint = MINTS[0] ?? "";
    await recordFillInventory(db, {
      mint,
      runId: `held-${mint}`,
      chainEventId: `held-sig-${mint}`,
      quantity: 10,
      kind: "confirmed",
      now: new Date(),
    });
    const exitRun = `exit:${mint}`;
    await db.query(
      `insert into execution_claim (intent_id, worker_id, generation, leased_until)
       values ($1, 'worker-a', 1, now() + interval '95 seconds')`,
      [exitRun],
    );
    // Less than 30s elapsed is still renewed: a timer tick a few ms early must not skip.
    expect(
      await renewHeldExitLease(db, { intentId: exitRun, workerId: "worker-a", generation: 1 }),
    ).toBe(true);
    const renewed = await db.query<{ left: number }>(
      "select extract(epoch from leased_until - now())::float as left from execution_claim where intent_id = $1",
      [exitRun],
    );
    expect(renewed.rows[0]?.left ?? 0).toBeGreaterThan(115);
    // The lease lapses while the worker is stalled before signing, with no successor yet.
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    await db.query("delete from execution_claim where intent_id = $1", [exitRun]);
    process.env["WORKER_ID"] = "worker-a";
    const base = clients(s);
    const running = runExecutorOnce(db, {
      now: new Date(),
      clients: {
        ...base,
        authorize: async (input) => {
          await stalled;
          return base.authorize(input);
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await db.query(
      "update execution_claim set leased_until = now() - interval '1 second' where intent_id = $1",
      [exitRun],
    );
    expect(
      await renewHeldExitLease(db, { intentId: exitRun, workerId: "worker-a", generation: 1 }),
    ).toBe(false);
    release();
    const resumed = await running;
    delete process.env["WORKER_ID"];
    expect(resumed.state).toBe("lost_fence");
    const signed = await db.query(
      "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
      [exitRun],
    );
    expect(signed.rowCount).toBe(0);
  });

  it("lets the product executor role settle a simulated fill with the shipped grants", async () => {
    const db = await fresh("fomo_rel013_roles");
    const role = "fomo_exec_rel013";
    await db.query(`drop owned by ${role}`).catch(() => undefined);
    await admin.query(`drop role if exists ${role}`).catch(() => undefined);
    await admin.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'fomo_exec') then
          create role fomo_exec nologin;
        end if;
      end $$
    `);
    await admin.query(`create role ${role} login password 'password1' in role fomo_exec`);
    await db.query(`grant usage on schema public to ${role}`);
    // Apply exactly the fomo_exec statements from the shipped role file, renamed.
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const file = readFileSync(path.join(root, "infra/sql/fomo-product-roles.sql"), "utf8");
    const statements = file
      .replace(/^--.*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => /\b(TO|FROM) fomo_exec$/.test(statement));
    expect(statements.length).toBeGreaterThan(5);
    for (const statement of statements) {
      await db.query(statement.replace(/\bfomo_exec\b/g, role));
    }
    const url = new URL(databaseUrl ?? "");
    url.pathname = "/fomo_rel013_roles";
    url.username = role;
    url.password = "password1";
    const exec = createPool(url.toString());
    pools.push(exec);
    const id = "exec:candidate:role-settle";
    await db.query(
      "insert into risk_reservation (id, mint, purpose, amount, created_at) values ($1,$2,'entry',5,now())",
      [id, MINTS[0]],
    );
    await db.query(
      `insert into risk_authorization
         (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at,
          created_at, signer_status, signature)
       values ($1, $1, 'fixture-' || $1, 'fixture-wallet', '', 5, 0, now(), now(), 'signed', $2)`,
      [id, "sim-sig-role"],
    );
    await db.query(
      `insert into cash_entry
         (run_id, intent_id, chain_event_id, kind, amount, note, quantity_kind, recorded_at,
          quote_observed_at, modeled_fill_at)
       values ($1,$1,'sim-fill-role','fill',11500,'quantity=simulated provenance=quote','simulated',
               now(), now(), now())`,
      [id],
    );
    await db.query(
      `insert into simulated_quote
         (id, intent_id, signature, account, input_mint, output_mint, in_amount, out_amount,
          other_amount_threshold, quote_observed_at, modeled_fill_at, route, model, provider)
       values ($1, $1, 'sim-sig-role', 'fixture-wallet', $2, $3, 5, 11500, 11500, now(), now(),
               'fixture', 'fixture-v1', 'test')`,
      [id, "So11111111111111111111111111111111111111112", MINTS[0]],
    );
    expect(await settleSimulatedFills(exec, new Date())).toBe(1);
    const reservation = await db.query<{ purpose: string; amount: number }>(
      "select purpose, amount::float as amount from risk_reservation where id = $1",
      [id],
    );
    expect(reservation.rows[0]).toEqual({ purpose: "simulated_holding", amount: 5 });
    // The column grant does not let the executor change an amount or create a reservation.
    await expect(
      exec.query("update risk_reservation set amount = 0 where id = $1", [id]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      exec.query(
        "insert into risk_reservation (id, mint, purpose, amount, created_at) values ('x','y','entry',1,now())",
      ),
    ).rejects.toThrow(/permission denied/);
    await exec.end();
    pools.splice(pools.indexOf(exec), 1);
    await db.query(`drop owned by ${role}`);
    await admin.query(`drop role ${role}`);
  });
});
