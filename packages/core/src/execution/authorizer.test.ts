import { describe, expect, it } from "vitest";

import { encodeBase58 } from "../ingest/base58.js";
import { authorizeIntent, consumeAuthorization, MemoryAuthorizationStore } from "./authorizer.js";
import { accountFromLabel, buildTokenTransferMessage, hashMessage } from "./message.js";

const control = { mode: "open" as const, bankroll: 20, exitReserve: 5, maxFee: 1 };

function message(wallet = accountFromLabel("wallet")): Uint8Array {
  return buildTokenTransferMessage({
    feePayer: wallet,
    source: accountFromLabel("source"),
    destination: accountFromLabel("destination"),
    amount: 5,
    computeUnitLimit: 200_000,
    computeUnitPrice: 1,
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
        })
      ).ok,
    ).toBe(false);
    const halted = new MemoryAuthorizationStore({ ...control, mode: "signing_halt" });
    const halt = await authorizeIntent(halted, {
      intentId: "sell",
      mint: "mint-a",
      purpose: "exit",
      txMessage: message(),
      wallet,
      at: 1,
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
    });
    expect(result).toEqual({ ok: false, reason: "reserved_for_exit" });
  });
});
