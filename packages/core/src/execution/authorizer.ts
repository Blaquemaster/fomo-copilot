import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";

import type pg from "pg";

import type { RiskMode } from "./ledger.js";
import {
  decodeTransactionMessage,
  hashMessage,
  reviewDecodedMessage,
  type DecodedMessage,
} from "./message.js";

const AUTHORIZATION_TTL_MS = 30_000;

export interface DurableAuthorization {
  intentId: string;
  reservationId: string;
  txHash: string;
  wallet: string;
  assets: readonly string[];
  maxSpend: number;
  maxFees: number;
  expiresAt: number;
}

export interface RiskControl {
  mode: RiskMode;
  bankroll: number;
  exitReserve: number;
  maxFee: number;
}

export interface AuthorizationStore {
  control(): Promise<RiskControl | null>;
  reservedTotal(): Promise<number>;
  save(input: {
    reservation: {
      id: string;
      mint: string;
      purpose: "entry" | "exit" | "reconciliation";
      amount: number;
    };
    authorization: DurableAuthorization;
  }): Promise<"created" | "exists">;
  consume(intentId: string, txHash: string, at: number): Promise<DurableAuthorization | null>;
}

export function issueAuthorization(
  control: RiskControl,
  reserved: number,
  input: {
    intentId: string;
    mint: string;
    purpose: "entry" | "exit" | "reconciliation";
    txMessage: Uint8Array;
    wallet: string;
    at: number;
  },
):
  | {
      ok: true;
      authorization: DurableAuthorization;
      reservationAmount: number;
    }
  | { ok: false; reason: string } {
  if (control.mode === "signing_halt") return { ok: false, reason: "signing_halt" };
  if (
    input.purpose === "entry" &&
    (control.mode === "entries_paused" || control.mode === "exits_only")
  ) {
    return { ok: false, reason: control.mode };
  }
  if (
    control.mode === "exits_only" &&
    input.purpose !== "exit" &&
    input.purpose !== "reconciliation"
  ) {
    return { ok: false, reason: "exits_only" };
  }
  const decoded = decodeTransactionMessage(input.txMessage);
  if (!decoded.ok) return decoded;
  const assets = assetsFromMessage(decoded.message);
  const authorization: DurableAuthorization = {
    intentId: input.intentId,
    reservationId: input.intentId,
    txHash: hashMessage(input.txMessage),
    wallet: input.wallet,
    assets,
    maxSpend: decoded.message.spend,
    maxFees: decoded.message.feeLamports,
    expiresAt: input.at + AUTHORIZATION_TTL_MS,
  };
  const review = reviewDecodedMessage({
    message: decoded.message,
    wallet: authorization.wallet,
    assets: authorization.assets,
    maxSpend: authorization.maxSpend,
    maxFees: authorization.maxFees,
  });
  if (!review.ok) return review;
  if (authorization.maxFees > control.maxFee) return { ok: false, reason: "above_max_fees" };
  const protectedCash = input.purpose === "entry" ? control.exitReserve : 0;
  if (reserved + authorization.maxSpend + protectedCash > control.bankroll) {
    return { ok: false, reason: "reserved_for_exit" };
  }
  return { ok: true, authorization, reservationAmount: authorization.maxSpend };
}

export async function authorizeIntent(
  store: AuthorizationStore,
  input: {
    intentId: string;
    mint: string;
    purpose: "entry" | "exit" | "reconciliation";
    txMessage: Uint8Array;
    wallet: string;
    at: number;
  },
): Promise<{ ok: true; txHash: string; expiresAt: number } | { ok: false; reason: string }> {
  const control = await store.control();
  if (!control) return { ok: false, reason: "control_missing" };
  const issued = issueAuthorization(control, await store.reservedTotal(), input);
  if (!issued.ok) return issued;
  const saved = await store.save({
    reservation: {
      id: input.intentId,
      mint: input.mint,
      purpose: input.purpose,
      amount: issued.reservationAmount,
    },
    authorization: issued.authorization,
  });
  if (saved === "exists") return { ok: false, reason: "single_intent" };
  return {
    ok: true,
    txHash: issued.authorization.txHash,
    expiresAt: issued.authorization.expiresAt,
  };
}

export async function consumeAuthorization(
  store: AuthorizationStore,
  input: { intentId: string; txHash: string; at: number },
): Promise<{ ok: true; authorization: DurableAuthorization } | { ok: false; reason: string }> {
  const row = await store.consume(input.intentId, input.txHash, input.at);
  if (!row) return { ok: false, reason: "authorization_not_usable" };
  return { ok: true, authorization: row };
}

export class MemoryAuthorizationStore implements AuthorizationStore {
  private controlRow: RiskControl | null;
  private reserved = 0;
  private rows = new Map<string, DurableAuthorization & { consumed: boolean }>();

  constructor(control: RiskControl | null) {
    this.controlRow = control;
  }

  setControl(control: RiskControl | null): void {
    this.controlRow = control;
  }

  control(): Promise<RiskControl | null> {
    return Promise.resolve(this.controlRow);
  }

  reservedTotal(): Promise<number> {
    return Promise.resolve(this.reserved);
  }

  save(input: {
    reservation: { amount: number };
    authorization: DurableAuthorization;
  }): Promise<"created" | "exists"> {
    if (this.rows.has(input.authorization.intentId)) return Promise.resolve("exists");
    this.rows.set(input.authorization.intentId, { ...input.authorization, consumed: false });
    this.reserved += input.reservation.amount;
    return Promise.resolve("created");
  }

  consume(intentId: string, txHash: string, at: number): Promise<DurableAuthorization | null> {
    const row = this.rows.get(intentId);
    if (!row || row.consumed || row.txHash !== txHash || at > row.expiresAt)
      return Promise.resolve(null);
    row.consumed = true;
    return Promise.resolve({ ...row });
  }
}

export function createPostgresAuthorizationStore(pool: pg.Pool): AuthorizationStore {
  return {
    async control() {
      const result = await pool.query<{
        mode: string;
        bankroll: number;
        exit_reserve: number;
        max_fee: number;
      }>("select mode, bankroll, exit_reserve, max_fee from risk_control where id = 1");
      const row = result.rows[0];
      if (!row) return null;
      if (
        row.mode !== "open" &&
        row.mode !== "entries_paused" &&
        row.mode !== "exits_only" &&
        row.mode !== "signing_halt"
      ) {
        return null;
      }
      return {
        mode: row.mode,
        bankroll: Number(row.bankroll),
        exitReserve: Number(row.exit_reserve),
        maxFee: Number(row.max_fee),
      };
    },
    async reservedTotal() {
      const result = await pool.query<{ total: string }>(
        "select coalesce(sum(amount), 0)::text as total from risk_reservation",
      );
      return Number(result.rows[0]?.total ?? "0");
    },
    async save(input) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(
          `insert into risk_reservation (id, mint, purpose, amount, created_at)
           values ($1,$2,$3,$4,now())`,
          [
            input.reservation.id,
            input.reservation.mint,
            input.reservation.purpose,
            input.reservation.amount,
          ],
        );
        await client.query(
          `insert into risk_authorization
            (intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at, created_at)
           values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8 / 1000.0),now())`,
          [
            input.authorization.intentId,
            input.authorization.reservationId,
            input.authorization.txHash,
            input.authorization.wallet,
            input.authorization.assets.join(","),
            input.authorization.maxSpend,
            input.authorization.maxFees,
            input.authorization.expiresAt,
          ],
        );
        await client.query("commit");
        return "created";
      } catch (error) {
        await client.query("rollback");
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "23505"
        ) {
          return "exists";
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async consume(intentId, txHash, at) {
      const result = await pool.query<{
        intent_id: string;
        reservation_id: string;
        tx_hash: string;
        wallet: string;
        assets: string;
        max_spend: number;
        max_fees: number;
        expires_at: Date;
      }>(
        `update risk_authorization
         set consumed_at = now()
         where intent_id = $1 and tx_hash = $2 and consumed_at is null and expires_at > to_timestamp($3 / 1000.0)
         returning intent_id, reservation_id, tx_hash, wallet, assets, max_spend, max_fees, expires_at`,
        [intentId, txHash, at],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        intentId: row.intent_id,
        reservationId: row.reservation_id,
        txHash: row.tx_hash,
        wallet: row.wallet,
        assets: row.assets.length === 0 ? [] : row.assets.split(","),
        maxSpend: Number(row.max_spend),
        maxFees: Number(row.max_fees),
        expiresAt: row.expires_at.getTime(),
      };
    },
  };
}

export async function startAuthorizer(input: {
  port?: number;
  token: string;
  store: AuthorizationStore;
  now?: () => number;
}): Promise<{ url: string; close: () => Promise<void> }> {
  if (!input.token) throw new Error("authorizer token is required");
  const now = input.now ?? Date.now;
  const server = createServer(async (request, response) => {
    try {
      await handleAuthorizer(request, response, input.token, input.store, now);
    } catch {
      json(response, 500, { ok: false, reason: "unavailable" });
    }
  });
  await listenLocal(server, input.port ?? 0);
  return bound(server);
}

async function handleAuthorizer(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  store: AuthorizationStore,
  now: () => number,
): Promise<void> {
  if (!authorized(request, token)) {
    json(response, 401, { ok: false, reason: "unauthorized" });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method !== "POST" || (url.pathname !== "/authorize" && url.pathname !== "/consume")) {
    json(response, 404, { ok: false, reason: "not_found" });
    return;
  }
  const body = await readBody(request);
  if (body === null) {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  let parsed: {
    intentId?: string;
    mint?: string;
    purpose?: "entry" | "exit" | "reconciliation";
    txMessageBase64?: string;
    wallet?: string;
    txHash?: string;
  };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  if (url.pathname === "/consume") {
    if (!parsed.intentId || !parsed.txHash) {
      json(response, 400, { ok: false, reason: "body" });
      return;
    }
    json(
      response,
      200,
      await consumeAuthorization(store, {
        intentId: parsed.intentId,
        txHash: parsed.txHash,
        at: now(),
      }),
    );
    return;
  }
  if (
    !parsed.intentId ||
    !parsed.mint ||
    !parsed.purpose ||
    !parsed.txMessageBase64 ||
    !parsed.wallet
  ) {
    json(response, 400, { ok: false, reason: "body" });
    return;
  }
  const txMessage = Buffer.from(parsed.txMessageBase64, "base64");
  json(
    response,
    200,
    await authorizeIntent(store, {
      intentId: parsed.intentId,
      mint: parsed.mint,
      purpose: parsed.purpose,
      txMessage,
      wallet: parsed.wallet,
      at: now(),
    }),
  );
}

function assetsFromMessage(message: DecodedMessage): string[] {
  return message.accountKeys.filter(
    (account) =>
      account !== message.feePayer &&
      account !== "ComputeBudget111111111111111111111111111111" &&
      account !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" &&
      account !== "11111111111111111111111111111111" &&
      account !== "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  );
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65_536) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function listenLocal(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

function bound(server: ReturnType<typeof createServer>): {
  url: string;
  close: () => Promise<void>;
} {
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
