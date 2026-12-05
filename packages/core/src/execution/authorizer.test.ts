import { describe, expect, it } from "vitest";

import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { authorizeIntent, consumeAuthorization, MemoryAuthorizationStore } from "./authorizer.js";
import { ENTRY_DEADLINE_MS, ENTRY_DUE_MS } from "./entryWindow.js";
import { serviceExposureConfig } from "./exposure.js";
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
    store.setEnrollment("intent-1", 1_000 - ENTRY_DUE_MS);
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
    store.setEnrollment("intent-2", 1_000 - ENTRY_DUE_MS);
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
    store.setEnrollment("too-big", 1 - ENTRY_DUE_MS);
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

  it("derives the entry deadline from the frozen T0 and ignores a supplied deadline", async () => {
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("derived", 10_000 - ENTRY_DUE_MS);
    const txMessage = message();
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const issued = await authorizeIntent(store, {
      intentId: "derived",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: 10_000,
      entryDeadline: 1,
      reservationUsd: 5,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const consumed = await consumeAuthorization(store, {
      intentId: "derived",
      txHash: issued.txHash,
      at: 10_100,
    });
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) return;
    expect(consumed.authorization.entryDeadline).toBe(10_000 - ENTRY_DUE_MS + ENTRY_DEADLINE_MS);
    store.setEnrollment("late", 10_000 - ENTRY_DUE_MS);
    expect(
      await authorizeIntent(store, {
        intentId: "late",
        mint: "mint-a",
        purpose: "entry",
        txMessage,
        wallet,
        at: 10_000 + ENTRY_DEADLINE_MS + 1,
        entryDeadline: 10_000 + ENTRY_DEADLINE_MS + 60_000,
        reservationUsd: 5,
      }),
    ).toEqual({ ok: false, reason: "entry_deadline" });
    expect(
      await authorizeIntent(store, {
        intentId: "missing-enrollment",
        mint: "mint-a",
        purpose: "entry",
        txMessage,
        wallet,
        at: 10_000,
        entryDeadline: 10_000 + 600_000,
        reservationUsd: 5,
      }),
    ).toEqual({ ok: false, reason: "entry_deadline_missing" });
  });

  it("blocks a second entry for the same account and mint without blocking its own intent", async () => {
    const store = new MemoryAuthorizationStore(control);
    const txMessage = message();
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const open = (intentId: string) => {
      store.setEnrollment(intentId, 10_000 - ENTRY_DUE_MS);
      return authorizeIntent(store, {
        intentId,
        mint: "mint-a",
        purpose: "entry",
        txMessage,
        wallet,
        at: 10_000,
        entryDeadline: 1,
        reservationUsd: 5,
      });
    };
    expect((await open("run-a")).ok).toBe(true);
    expect(await open("run-a")).toEqual({ ok: false, reason: "single_intent" });
    expect(await open("run-b")).toEqual({ ok: false, reason: "exposure_open" });
    store.releaseReservation("run-a");
    expect((await open("run-d")).ok).toBe(true);
  });

  it("schedules an entry before T0+180s on its own clock and reserves nothing", async () => {
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("scheduled", 10_000);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const request = (at: number) =>
      authorizeIntent(store, {
        intentId: "scheduled",
        mint: "mint-a",
        purpose: "entry",
        txMessage: message(),
        wallet,
        at,
        entryDeadline: null,
        reservationUsd: 5,
      });
    expect(await request(10_000 + 20_000)).toEqual({ ok: false, reason: "entry_not_due" });
    expect(await request(10_000 + ENTRY_DUE_MS - 1)).toEqual({
      ok: false,
      reason: "entry_not_due",
    });
    expect(await store.reservedTotal()).toBe(0);
    expect((await request(10_000 + ENTRY_DUE_MS)).ok).toBe(true);
  });

  it("refuses to start when the signer and the named trading account disagree", () => {
    const previousSigner = process.env["SIGNER_PUBLIC_KEY"];
    const previousNamed = process.env["EXECUTION_ACCOUNT"];
    process.env["SIGNER_PUBLIC_KEY"] = "wallet-a";
    process.env["EXECUTION_ACCOUNT"] = "wallet-b";
    expect(() => serviceExposureConfig()).toThrow(/disagree/);
    if (previousSigner === undefined) delete process.env["SIGNER_PUBLIC_KEY"];
    else process.env["SIGNER_PUBLIC_KEY"] = previousSigner;
    if (previousNamed === undefined) delete process.env["EXECUTION_ACCOUNT"];
    else process.env["EXECUTION_ACCOUNT"] = previousNamed;
  });
});
