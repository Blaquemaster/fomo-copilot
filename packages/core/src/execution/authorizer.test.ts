import { describe, expect, it } from "vitest";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { authorizeIntent, consumeAuthorization, MemoryAuthorizationStore } from "./authorizer.js";
import { accountFromLabel, hashMessage } from "./message.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";

const control = { mode: "open" as const, bankroll: 20, exitReserve: 5, maxFee: 1 };
const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);

function message(wallet = accountFromLabel("wallet"), side: "buy" | "sell" = "buy"): Uint8Array {
  const inputMint =
    side === "buy"
      ? decodeBase58("So11111111111111111111111111111111111111112")
      : accountFromLabel("mint");
  const outputMint =
    side === "buy"
      ? accountFromLabel("mint")
      : decodeBase58("So11111111111111111111111111111111111111112");
  return buildDryRunSwap({
    wallet,
    inputMint,
    outputMint,
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: 1_000_000,
    quotedOut: 2_000_000,
    slippageBps: 50,
    side,
  });
}

describe("risk authorizer", () => {
  it("issues one durable authorization and consumes it once", async () => {
    const store = new MemoryAuthorizationStore(control);
    const txMessage = message();
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const issued = await authorizeIntent(store, {
      intentId: "intent-1",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    });
    expect(issued.ok).toBe(true);
    expect(
      await authorizeIntent(store, {
        intentId: "intent-1",
        mint: "mint-a",
        purpose: "entry",
        txMessage,
        wallet,
        at: 1_000,
        entryDeadline: 1_000 + 600_000,
        reservationUsd: 5,
      }),
    ).toEqual({ ok: false, reason: "single_intent" });
    if (!issued.ok) return;
    const consumed = await consumeAuthorization(store, {
      intentId: "intent-1",
      txHash: issued.txHash,
      at: 1_100,
    });
    expect(consumed.ok).toBe(true);
    expect(
      await consumeAuthorization(store, { intentId: "intent-1", txHash: issued.txHash, at: 1_200 }),
    ).toEqual({ ok: false, reason: "authorization_not_usable" });
    expect(issued.txHash).toBe(hashMessage(txMessage));
  });

  it("does not consume a different message hash", async () => {
    const store = new MemoryAuthorizationStore(control);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const issued = await authorizeIntent(store, {
      intentId: "intent-2",
      mint: "mint-a",
      purpose: "entry",
      txMessage: message(),
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    });
    expect(issued.ok).toBe(true);
    expect(
      await consumeAuthorization(store, {
        intentId: "intent-2",
        txHash: "f".repeat(64),
        at: 1_100,
      }),
    ).toEqual({ ok: false, reason: "authorization_not_usable" });
  });

  it("keeps entry pause, exits-only, and signing halt apart", async () => {
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const paused = new MemoryAuthorizationStore({ ...control, mode: "entries_paused" });
    expect(
      (
        await authorizeIntent(paused, {
          intentId: "buy",
          mint: "mint-a",
          purpose: "entry",
          txMessage: message(),
          wallet,
          at: 1,
          entryDeadline: 1 + 600_000,
          reservationUsd: 5,
        })
      ).ok,
    ).toBe(false);
    const halted = new MemoryAuthorizationStore({ ...control, mode: "signing_halt" });
    const halt = await authorizeIntent(halted, {
      intentId: "sell",
      mint: "mint-a",
      purpose: "exit",
      txMessage: message(accountFromLabel("wallet"), "sell"),
      wallet,
      at: 1,
      reservationUsd: 0,
    });
    expect(halt).toEqual({ ok: false, reason: "signing_halt" });
  });

  it("refuses an entry that would spend the exit reserve", async () => {
    const store = new MemoryAuthorizationStore({ ...control, bankroll: 9, exitReserve: 5 });
    const result = await authorizeIntent(store, {
      intentId: "too-big",
      mint: "mint-a",
      purpose: "entry",
      txMessage: message(),
      wallet: encodeBase58(accountFromLabel("wallet")),
      at: 1,
      entryDeadline: 1 + 600_000,
      reservationUsd: 5,
    });
    expect(result).toEqual({ ok: false, reason: "reserved_for_exit" });
  });
});
