import { createPublicKey, generateKeyPairSync } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";
import type pg from "pg";

import { createPool, migrate } from "../index.js";
import { encodeBase58 } from "../ingest/base58.js";
import {
  recordFillInventory,
  runEvaluationOnce,
  type ExecutorClients,
} from "../workflow/servicePass.js";
import { runExecutorOnce } from "./entryQuotes.testSupport.js";
import { createPostgresAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { startIsolatedSigner } from "./signer.js";

const databaseUrl = process.env["PHASEC_TEST_DATABASE_URL"];
const MINTS = [
  "F5qb4aVp8uf3bqXdnqduMou1cpwSoHZPoWyUf1kHHpGf",
  "4wxEz6jyNFrzMa5P6UaNLsX8ew6bHyEowHW6SvcK6HZ1",
  "GSpJ2VBBbQQTbaw7fp1uXdEKphxrGD98bYmP1ZYfuN69",
  "6ZVFYAuNoY2KKyNE3EBj65jTwVGTHqDqTvCx6VhaCQrm",
];
// The executor remembers finished mints per process, so each case uses its own mints.
const LOST = [
  "EXaEg8ANt3hfeu2dPsCwdmY5cqFgtf5Wb5aUqFXKx4eX",
  "2K3EuKbAvwc9WYSVnSQDc59gwgTfmFNbpoQLJCcFrZXu",
  "9oJeQZrqUSYtZV1FfJo4MzrJZmEBN1tf7cApk5DGfnHM",
  "Gqy69XwcKstusWT7ayr2FegvWrjGUAZrkMQsPh8JwhnA",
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

async function asWorker<T>(worker: string, run: () => Promise<T>): Promise<T> {
  process.env["WORKER_ID"] = worker;
  try {
    return await run();
  } finally {
    delete process.env["WORKER_ID"];
  }
}

type Stack = {
  wallet: string;
  signerUrl: string;
  wrongSignerUrl: string;
  authorizerUrl: string;
  close: () => Promise<void>;
};

/** Authorizer and signer clock for tests that run on simulated time. Null is wall time. */
const simClock: { at: number | null } = { at: null };
const serviceNow = (): number => simClock.at ?? Date.now();

async function stack(db: pg.Pool): Promise<Stack> {
  const { privateKey, wallet } = walletKey();
  const resolver = { load: () => Promise.resolve(null) };
  const authorizer = await startAuthorizer({
    token: "at",
    store: createPostgresAuthorizationStore(db),
    now: serviceNow,
  });
  const signer = await startIsolatedSigner({
    token: "st",
    authorizerUrl: authorizer.url,
    authorizerToken: "at",
    privateKey,
    signerWallet: wallet,
    resolver,
    now: serviceNow,
  });
  const wrong = await startIsolatedSigner({
    token: "st",
    authorizerUrl: authorizer.url,
    authorizerToken: "at",
    privateKey,
    signerWallet: walletKey().wallet,
    resolver,
  });
  return {
    wallet,
    signerUrl: signer.url,
    wrongSignerUrl: wrong.url,
    authorizerUrl: authorizer.url,
    close: async () => {
      await signer.close();
      await wrong.close();
      await authorizer.close();
    },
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

function clients(
  s: Stack,
  options: {
    signerUrl?: string;
    drop?: boolean;
    capture?: (input: { intentId: string; txMessageBase64: string }) => void;
    signGate?: Promise<void>;
    seen?: string[];
  } = {},
): ExecutorClients {
  return {
    signerWallet: s.wallet,
    authorize: async (input) =>
      (await post(`${s.authorizerUrl}/authorize`, "at", input)) as
        { ok: true; txHash: string } | { ok: false; reason: string },
    sign: async (input) => {
      if (options.capture) {
        options.capture(input);
        throw new Error("request lost before the signer");
      }
      const body = (await post(`${options.signerUrl ?? s.signerUrl}/sign`, "st", input)) as {
        ok: boolean;
        signature: string | null;
        reason: string;
        submit: false;
      };
      if (body.signature) options.seen?.push(body.signature);
      if (options.signGate) await options.signGate;
      if (options.drop) throw new Error("signer response lost");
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

async function hold(db: pg.Pool, mint: string): Promise<void> {
  await recordFillInventory(db, {
    mint,
    runId: `held-${mint}`,
    chainEventId: `held-sig-${mint}`,
    quantity: 10,
    kind: "confirmed",
    now: new Date(),
  });
}

describe.skipIf(!databaseUrl)("REL-012 corrections (packet 35)", () => {
  const admin = createPool(databaseUrl ?? "");
  const pools: pg.Pool[] = [];

  afterAll(async () => {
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

  it("does not let a paused entry hold the head of the queue, and expires each at its own deadline", async () => {
    const db = await fresh("fomo_rel012_pause");
    const s = await stack(db);
    try {
      const t0 = new Date("2026-12-05T14:00:00.000Z");
      const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
      const first = await candidate(db, MINTS[0] ?? "", t0);
      const second = await candidate(db, MINTS[1] ?? "", at(5));
      await db.query("update risk_control set mode = 'exits_only' where id = 1");
      const passes = [];
      for (let i = 0; i < 4; i += 1) {
        passes.push((await runExecutorOnce(db, { now: at(10 + i), clients: clients(s) })).mint);
      }
      expect(passes).toEqual([MINTS[0], MINTS[1], null, null]);
      const states = await db.query<{ id: string; execution_state: string }>(
        "select id, execution_state from completion_decision where id = any($1) order by id",
        [[first, second]],
      );
      expect(states.rows.map((r) => r.execution_state)).toEqual([
        "unfilled_paused",
        "unfilled_paused",
      ]);
      // unfilled_paused stays terminal inside the deadline and after it, including a reopen.
      await db.query("update risk_control set mode = 'open' where id = 1");
      expect((await runExecutorOnce(db, { now: at(30), clients: clients(s) })).mint).toBeNull();
      expect((await runExecutorOnce(db, { now: at(241), clients: clients(s) })).mint).toBeNull();
      expect((await runExecutorOnce(db, { now: at(246), clients: clients(s) })).mint).toBeNull();
      const stayed = await db.query<{ execution_state: string }>(
        "select execution_state from completion_decision where id = any($1) order by id",
        [[first, second]],
      );
      expect(stayed.rows.map((r) => r.execution_state)).toEqual([
        "unfilled_paused",
        "unfilled_paused",
      ]);
      const auths = await db.query("select 1 from risk_authorization");
      expect(auths.rowCount).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("scores intention to treat from the frozen enrollment, once per enrollment", async () => {
    const db = await fresh("fomo_rel012_itt");
    const s = await stack(db);
    try {
      const t0 = new Date("2026-12-05T14:00:00.000Z");
      const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
      await candidate(db, MINTS[0] ?? "", t0);
      simClock.at = at(185).getTime();
      await runExecutorOnce(db, { now: at(185), clients: clients(s) });
      expect((await runEvaluationOnce(db)).enrolled).toBe(1);
      // Enrolled during a signing halt with no executor decision yet: still a member.
      await db.query("update risk_control set mode = 'signing_halt' where id = 1");
      await candidate(db, MINTS[1] ?? "", at(1));
      simClock.at = at(6).getTime();
      await runExecutorOnce(db, { now: at(6), clients: clients(s) });
      expect((await runEvaluationOnce(db)).enrolled).toBe(2);
      // A second decision pointing at an existing enrollment does not double-count it.
      await db.query(
        `insert into completion_decision
           (id, mint, event_ids, list_version, readiness, recorded_at, stage, enrollment_id, arm, execution_state, policy_version)
         select 'dup-' || id, mint, '', 'v3', 'ready', now(), 'post_graduation', id, 'wallet', 'unresolved', '2026-11-28.3'
         from frozen_enrollment limit 1`,
      );
      expect((await runEvaluationOnce(db)).enrolled).toBe(2);
      // An enrollment that was not enrolled never counts.
      await db.query("update frozen_enrollment set enrolled = false where mint = $1", [MINTS[1]]);
      expect((await runEvaluationOnce(db)).enrolled).toBe(1);
    } finally {
      simClock.at = null;
      await s.close();
    }
  });

  it("recovers from a definitive signer refusal under the same intent", async () => {
    const db = await fresh("fomo_rel012_refusal");
    const s = await stack(db);
    try {
      const mint = MINTS[0] ?? "";
      await hold(db, mint);
      const refused = await asWorker("worker-a", () =>
        runExecutorOnce(db, {
          now: new Date(),
          clients: clients(s, { signerUrl: s.wrongSignerUrl }),
        }),
      );
      expect(refused.state).toBe("wallet_mismatch");
      const durable = await db.query<{ signer_status: string; invalidated: boolean }>(
        "select signer_status, invalidated_at is not null as invalidated from risk_authorization where intent_id = $1",
        [`exit:${mint}`],
      );
      expect(durable.rows).toEqual([{ signer_status: "refused", invalidated: true }]);
      await db.query("update execution_park set retry_at = now() - interval '1 second'");
      const recovered = await asWorker("worker-a", () =>
        runExecutorOnce(db, { now: new Date(), clients: clients(s) }),
      );
      expect(recovered.state).toBe("submission_boundary_held");
      const signed = await db.query(
        "select 1 from execution_checkpoint where intent_id = $1 and stage = 'signed'",
        [`exit:${mint}`],
      );
      expect(signed.rowCount).toBe(1);
    } finally {
      await s.close();
    }
  });

  it("replays a lost signing response, and lets a deadline cancellation race consumption", async () => {
    const db = await fresh("fomo_rel012_lost");
    const s = await stack(db);
    try {
      const t0 = new Date(Date.now() - 191_000);
      const at = (sec: number): Date => new Date(t0.getTime() + sec * 1000);
      // Lost response inside the window: the retry records the same signature, keeps the reservation.
      const run = await candidate(db, LOST[0] ?? "", t0);
      const seen: string[] = [];
      expect(
        (await runExecutorOnce(db, { now: at(190), clients: clients(s, { drop: true, seen }) }))
          .state,
      ).toBe("signer_unknown");
      expect((await db.query("select 1 from risk_reservation where id = $1", [run])).rowCount).toBe(
        1,
      );
      expect((await runExecutorOnce(db, { now: at(200), clients: clients(s) })).state).toBe(
        "submission_boundary_held",
      );
      const recorded = await db.query<{ chain_event_id: string }>(
        "select chain_event_id from execution_checkpoint where intent_id = $1 and stage = 'signed'",
        [run],
      );
      expect(recorded.rows.map((r) => r.chain_event_id)).toEqual(seen);

      // Cancellation wins: the request never reached the signer; at the deadline nothing signed.
      let stale: { intentId: string; txMessageBase64: string } | undefined;
      const cancelled = await candidate(db, LOST[1] ?? "", t0);
      await runExecutorOnce(db, {
        now: at(191),
        clients: clients(s, { capture: (input) => (stale = input) }),
      });
      expect((await runExecutorOnce(db, { now: at(250), clients: clients(s) })).state).toBe(
        "expired_unfilled",
      );
      const late = (await post(`${s.signerUrl}/sign`, "st", stale)) as {
        ok: boolean;
        reason: string;
      };
      expect(late).toMatchObject({ ok: false, reason: "authorization_not_usable" });
      expect(
        (await db.query("select 1 from risk_reservation where id = $1", [cancelled])).rowCount,
      ).toBe(0);

      // Consumption wins: the stale request signs first; the deadline pass reconciles it.
      let stale2: { intentId: string; txMessageBase64: string } | undefined;
      const consumed = await candidate(db, LOST[2] ?? "", t0);
      await runExecutorOnce(db, {
        now: at(192),
        clients: clients(s, { capture: (input) => (stale2 = input) }),
      });
      const won = (await post(`${s.signerUrl}/sign`, "st", stale2)) as {
        ok: boolean;
        signature: string;
      };
      expect(won.ok).toBe(true);
      expect((await runExecutorOnce(db, { now: at(251), clients: clients(s) })).state).toBe(
        "reconcile",
      );
      const kept = await db.query<{ chain_event_id: string }>(
        "select chain_event_id from execution_checkpoint where intent_id = $1 and stage = 'signed'",
        [consumed],
      );
      expect(kept.rows.map((r) => r.chain_event_id)).toEqual([won.signature]);
      expect(
        (await db.query("select 1 from risk_reservation where id = $1", [consumed])).rowCount,
      ).toBe(1);
      // The reconciled entry no longer heads the queue.
      await candidate(db, LOST[3] ?? "", at(1));
      expect((await runExecutorOnce(db, { now: at(13), clients: clients(s) })).mint).toBe(LOST[3]);
    } finally {
      await s.close();
    }
  });

  it("fences a late worker after its exit lease was reclaimed during signing", async () => {
    const db = await fresh("fomo_rel012_lease");
    const s = await stack(db);
    try {
      const mint = MINTS[0] ?? "";
      const other = MINTS[1] ?? "";
      await hold(db, mint);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const seen: string[] = [];
      process.env["WORKER_ID"] = "worker-a";
      const late = runExecutorOnce(db, {
        now: new Date(),
        clients: clients(s, { signGate: gate, seen }),
      });
      delete process.env["WORKER_ID"];
      for (let i = 0; i < 50 && seen.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await hold(db, other);
      await db.query(
        "update execution_claim set leased_until = now() - interval '1 second' where intent_id = $1",
        [`exit:${mint}`],
      );
      const b = await asWorker("worker-b", () =>
        runExecutorOnce(db, { now: new Date(), clients: clients(s) }),
      );
      expect(b.state).toBe("submission_boundary_held");
      release();
      expect((await late).state).toBe("lost_fence");
      const signed = await db.query<{ worker_id: string; chain_event_id: string }>(
        "select worker_id, chain_event_id from execution_checkpoint where intent_id = $1 and stage = 'signed'",
        [`exit:${mint}`],
      );
      expect(signed.rows).toEqual([{ worker_id: "worker-b", chain_event_id: seen[0] }]);
      // The other position still progresses.
      const c = await asWorker("worker-b", () =>
        runExecutorOnce(db, { now: new Date(), clients: clients(s) }),
      );
      expect(c.mint).toBe(other);
    } finally {
      await s.close();
    }
  });
});
