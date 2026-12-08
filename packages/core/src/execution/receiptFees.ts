import { createHash, createPublicKey, verify } from "node:crypto";

import type pg from "pg";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { parseEnvelope } from "./envelope.js";
import { hashMessage } from "./message.js";

export interface ReceiptIdentity {
  intent_id: string;
  signature: string;
  wallet: string;
  tx_hash: string;
  claim_token: string;
}

export type ReceiptFeeResult =
  | {
      state: "confirmed" | "failed";
      feeLamports: string;
      slot: number;
      evidenceHash: string;
      payerDebitLamports: string | null;
    }
  | { state: "missing" | "provider_error" | "invalid"; reason: string };

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Reads native fees only. A balance, threshold or UI token amount is never a fill. */
export function parseReceiptFee(value: unknown, expected: ReceiptIdentity): ReceiptFeeResult {
  if (value === null) return { state: "missing", reason: "transaction_not_finalized" };
  const result = object(value);
  const meta = object(result?.["meta"]);
  const transaction = result?.["transaction"];
  const invalid = (reason: string): ReceiptFeeResult => ({ state: "invalid", reason });
  if (!result || !meta) return invalid("metadata_missing");
  if (!Number.isSafeInteger(result["slot"]) || Number(result["slot"]) < 0)
    return invalid("slot_invalid");
  if (!Number.isSafeInteger(meta["fee"]) || Number(meta["fee"]) < 0) return invalid("fee_unknown");
  if (
    !("err" in meta) ||
    (meta["err"] !== null && object(meta["err"]) === null && typeof meta["err"] !== "string")
  )
    return invalid("status_unknown");
  if (
    !Array.isArray(transaction) ||
    transaction[1] !== "base64" ||
    typeof transaction[0] !== "string"
  )
    return invalid("wire_transaction_missing");
  try {
    const encoded = transaction[0];
    const wire = Buffer.from(encoded, "base64");
    if (wire.toString("base64") !== encoded || wire.length > 1232) return invalid("wire_invalid");
    // Solana compact-u16 signature count. Refuse noncanonical/truncated counts.
    let count = 0;
    let offset = 0;
    for (; offset < 3; offset++) {
      const b = wire[offset];
      if (b === undefined || (offset === 2 && b > 3)) return invalid("signature_count");
      count |= (b & 0x7f) << (offset * 7);
      if (!(b & 0x80)) {
        offset++;
        break;
      }
    }
    if (count < 1 || count > 19 || offset !== 1) return invalid("signature_count");
    const messageOffset = offset + count * 64;
    if (messageOffset >= wire.length) return invalid("wire_truncated");
    const signature = wire.subarray(offset, offset + 64);
    const message = wire.subarray(messageOffset);
    const envelope = parseEnvelope(message);
    if (!envelope.ok || envelope.envelope.requiredSignatures !== count)
      return invalid("message_invalid");
    if (envelope.envelope.staticKeys[0] !== expected.wallet) return invalid("payer_mismatch");
    // The signer stores unpadded base64url; the RPC transaction id uses base58.
    if (signature.toString("base64url") !== expected.signature)
      return invalid("signature_mismatch");
    if (hashMessage(message) !== expected.tx_hash) return invalid("message_mismatch");
    const publicKey = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(decodeBase58(expected.wallet)),
      ]),
      type: "spki",
      format: "der",
    });
    if (!verify(null, message, publicKey, signature)) return invalid("signature_invalid");
    const pre: unknown = Array.isArray(meta["preBalances"]) ? meta["preBalances"][0] : undefined;
    const post: unknown = Array.isArray(meta["postBalances"]) ? meta["postBalances"][0] : undefined;
    const payerDebitLamports =
      typeof pre === "number" &&
      typeof post === "number" &&
      Number.isSafeInteger(pre) &&
      Number.isSafeInteger(post) &&
      pre >= 0 &&
      post >= 0
        ? (BigInt(pre) - BigInt(post)).toString()
        : null;
    return {
      state: meta["err"] === null ? "confirmed" : "failed",
      feeLamports: String(meta["fee"]),
      slot: Number(result["slot"]),
      evidenceHash: createHash("sha256").update(JSON.stringify(value)).digest("hex"),
      payerDebitLamports,
    };
  } catch {
    return invalid("receipt_invalid");
  }
}

export interface ReceiptFeeRpc {
  /** Nonsecret identifier; URLs and credentials must not enter evidence records. */
  provider: string;
  getTransaction(identity: ReceiptIdentity): Promise<ReceiptFeeResult>;
}

export function jsonRpcReceiptFees(input: {
  endpoint: string;
  provider: string;
  fetch?: typeof fetch;
}): ReceiptFeeRpc {
  const endpoint = new URL(input.endpoint);
  if (!["https:", "http:"].includes(endpoint.protocol)) throw new Error("receipt RPC protocol");
  if (
    endpoint.protocol === "http:" &&
    !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)
  )
    throw new Error("receipt RPC requires TLS outside loopback");
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(input.provider)) throw new Error("receipt provider id");
  const request = input.fetch ?? fetch;
  return {
    provider: input.provider,
    async getTransaction(identity) {
      try {
        const response = await request(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getTransaction",
            params: [
              encodeBase58(Buffer.from(identity.signature, "base64url")),
              { encoding: "base64", commitment: "finalized", maxSupportedTransactionVersion: 0 },
            ],
          }),
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        });
        if (!response.ok) return { state: "provider_error", reason: "http_error" };
        if (!response.body) return { state: "provider_error", reason: "body_missing" };
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > 2_000_000) {
              await reader.cancel();
              return { state: "invalid", reason: "response_too_large" };
            }
            chunks.push(part.value);
          }
        } finally {
          reader.releaseLock();
        }
        const text = Buffer.concat(chunks).toString("utf8");
        const body = object(JSON.parse(text));
        if (
          !body ||
          body["jsonrpc"] !== "2.0" ||
          body["id"] !== 1 ||
          body["error"] ||
          !("result" in body)
        )
          return { state: "provider_error", reason: "rpc_error" };
        return parseReceiptFee(body["result"], identity);
      } catch {
        return { state: "provider_error", reason: "request_failed" };
      }
    },
  };
}

/** Only the receipt process login can call this; executor logins cannot submit fee facts. */
export async function runReceiptFeesOnce(
  pool: pg.Pool,
  rpc: ReceiptFeeRpc,
  limit = 10,
): Promise<{ observed: number; unknown: number }> {
  const identity = await pool.query<{ login: string; superuser: boolean }>(
    "select session_user as login, rolsuper as superuser from pg_roles where rolname = session_user",
  );
  if (identity.rows[0]?.login !== "fomo_receipt" || identity.rows[0]?.superuser)
    throw new Error("receipt collector requires non-superuser fomo_receipt");
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("receipt batch limit");
  const claims = await pool.query<ReceiptIdentity>("select * from claim_receipt_fees($1)", [limit]);
  let observed = 0;
  let unknown = 0;
  for (const claim of claims.rows) {
    const result = await rpc
      .getTransaction(claim)
      .catch((): ReceiptFeeResult => ({ state: "provider_error", reason: "request_failed" }));
    const known = "feeLamports" in result;
    const saved = await pool.query<{ saved: boolean }>(
      "select record_receipt_fee($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as saved",
      [
        claim.intent_id,
        claim.claim_token,
        claim.signature,
        claim.tx_hash,
        claim.wallet,
        result.state,
        known ? result.feeLamports : null,
        known ? result.slot : null,
        rpc.provider,
        known ? result.evidenceHash : result.reason,
        known ? result.payerDebitLamports : null,
      ],
    );
    if (saved.rows[0]?.saved && known) observed++;
    else unknown++;
  }
  return { observed, unknown };
}
