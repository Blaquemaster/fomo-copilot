import { describe, expect, it } from "vitest";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import {
  accountFromLabel,
  buildProbeMessage,
  buildTokenTransferMessage,
  decodeTransactionMessage,
  reviewDecodedMessage,
} from "./message.js";

describe("solana message decoder", () => {
  it("decodes a bounded token transfer and its fee", () => {
    const feePayer = accountFromLabel("wallet");
    const message = buildTokenTransferMessage({
      feePayer,
      source: accountFromLabel("source"),
      destination: accountFromLabel("destination"),
      amount: 5,
      computeUnitLimit: 200_000,
      computeUnitPrice: 1,
    });
    const decoded = decodeTransactionMessage(message);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.message.feePayer).toBe(encodeBase58(feePayer));
    expect(decoded.message.spend).toBe(5);
    expect(decoded.message.feeLamports).toBe(1);
    expect(decoded.message.instructions).toHaveLength(3);
  });

  it("rejects an instruction whose layout is not decoded", () => {
    const program = decodeBase58("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
    const decoded = decodeTransactionMessage(buildProbeMessage(program, Uint8Array.of(1, 2, 3)));
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.reason).toBe("unsupported_instruction");
  });

  it("rejects an address lookup because those accounts are not in the message", () => {
    const decoded = decodeTransactionMessage(Uint8Array.of(0x80, 1, 0, 0, 0));
    expect(decoded.ok).toBe(false);
  });

  it("rejects spend or fees above the authorization", () => {
    const feePayer = accountFromLabel("wallet");
    const decoded = decodeTransactionMessage(
      buildTokenTransferMessage({
        feePayer,
        source: accountFromLabel("source"),
        destination: accountFromLabel("destination"),
        amount: 5,
        computeUnitLimit: 200_000,
        computeUnitPrice: 1,
      }),
    );
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(
      reviewDecodedMessage({
        message: decoded.message,
        wallet: decoded.message.feePayer,
        assets: decoded.message.accountKeys,
        maxSpend: 4,
        maxFees: 1,
      }).ok,
    ).toBe(false);
    expect(
      reviewDecodedMessage({
        message: decoded.message,
        wallet: "other",
        assets: decoded.message.accountKeys,
        maxSpend: 5,
        maxFees: 1,
      }),
    ).toEqual({ ok: false, reason: "wallet_mismatch" });
  });

  it("round-trips the 32-byte zero public key", () => {
    expect(encodeBase58(new Uint8Array(32))).toBe("11111111111111111111111111111111");
  });
});
