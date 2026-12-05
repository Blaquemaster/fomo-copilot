import { describe, expect, it } from "vitest";

import { comparisonOutcome, inFrozenComparison, primaryReport } from "../evaluation/primary.js";
import { issueAuthorization, MemoryAuthorizationStore, authorizeIntent } from "./authorizer.js";
import { competeAuthorization, nextAuthorization } from "./authorizationLifecycle.js";
import { entryClock, entryTiming, ENTRY_DUE_MS } from "./entryWindow.js";
import { fenceExit, EXIT_LEASE_MS, type ExitClaim } from "./exitLease.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel, hashMessage } from "./message.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";
import type { SwapTerms } from "./swapReview.js";

const t0 = new Date("2026-12-05T12:00:00.000Z");
const control = { mode: "open" as const, bankroll: 20, exitReserve: 5, maxFee: 1 };

function buyMessage(): Uint8Array {
  const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
  return buildDryRunSwap({
    wallet: accountFromLabel("wallet"),
    inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
    outputMint: accountFromLabel("mint"),
    inputTokenProgram: tokenProgram,
    outputTokenProgram: tokenProgram,
    inAmount: 1_000_000,
    quotedOut: 2_000_000,
    slippageBps: 50,
    side: "buy",
  });
}

function terms(feeLamports: number): SwapTerms {
  return {
    wallet: "wallet",
    txHash: hashMessage(new Uint8Array()),
    inputMint: "in",
    outputMint: "out",
    inAmount: 1,
    quotedOut: 1,
    slippageBps: 1,
    minOut: 1,
    source: "source",
    destination: "dest",
    feeLamports,
    programs: [],
    amms: [],
    altPins: [],
  };
}

describe("immutable entry deadline", () => {
  it("keeps T0, the due time, and the deadline fixed across passes and restarts", () => {
    const first = entryClock(t0);
    const again = entryClock(t0);
    expect(first.due.getTime() - first.t0.getTime()).toBe(180_000);
    expect(first.deadline.getTime() - first.due.getTime()).toBe(60_000);
    expect(again).toEqual(first);
  });

  it("is scheduled before it is due and open once the window starts", () => {
    const clock = entryClock(t0);
    expect(
      entryTiming({
        purpose: "entry",
        t0,
        now: new Date(clock.due.getTime() - 1),
        configured: true,
      }),
    ).toBe("scheduled");
    expect(entryTiming({ purpose: "entry", t0, now: clock.due, configured: true })).toBe("open");
  });

  it("reopens just inside the deadline and expires just outside it", () => {
    const deadline = entryClock(t0).deadline;
    expect(
      entryTiming({ purpose: "entry", t0, now: new Date(deadline.getTime()), configured: true }),
    ).toBe("open");
    expect(
      entryTiming({
        purpose: "entry",
        t0,
        now: new Date(deadline.getTime() + 1),
        configured: true,
      }),
    ).toBe("expired_unfilled");
  });

  it("fails closed when the window was never configured and does not expire an exit", () => {
    expect(entryTiming({ purpose: "entry", t0: null, now: t0, configured: false })).toBe(
      "window_missing",
    );
    expect(entryTiming({ purpose: "exit", t0: null, now: t0, configured: false })).toBe(
      "exit_exempt",
    );
  });

  it("does not treat an ambiguous submission past the deadline as unfilled", () => {
    const deadline = entryClock(t0).deadline;
    expect(
      entryTiming({
        purpose: "entry",
        t0,
        now: new Date(deadline.getTime() + 1),
        configured: true,
      }),
    ).toBe("expired_unfilled");
    expect(
      nextAuthorization({
        present: true,
        signature: null,
        submitted: true,
        signer: "unknown",
        consumed: false,
        invalidated: false,
        lastValidBlockHeight: 10,
        currentBlockHeight: null,
      }),
    ).toBe("reconcile");
  });
});

describe("authorization lifecycle", () => {
  it("records a durable refusal and then allows one recovered attempt", async () => {
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("intent-1", 1_000 - ENTRY_DUE_MS);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const request = {
      intentId: "intent-1",
      mint: "mint-a",
      purpose: "entry" as const,
      txMessage: buyMessage(),
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    };
    const issued = await authorizeIntent(store, request);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(
      await store.refuse({ intentId: "intent-1", txHash: issued.txHash, disposition: "refused" }),
    ).toBe(true);
    expect(
      nextAuthorization({
        present: true,
        signature: null,
        submitted: false,
        signer: "refused",
        consumed: false,
        invalidated: true,
        lastValidBlockHeight: null,
        currentBlockHeight: null,
      }),
    ).toBe("durable_refusal");
    const recovered = await authorizeIntent(store, { ...request, at: 2_000 });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(
      await store.refuse({
        intentId: "intent-1",
        txHash: recovered.txHash,
        disposition: "refused",
      }),
    ).toBe(true);
    expect(
      await store.noteSigner({
        intentId: "intent-1",
        signer: "signed",
        signature: "sig",
        lastValidBlockHeight: 20,
      }),
    ).toBe(false);
  });

  it("lets cancellation and consumption beat each other, and retries an unknown response in place", async () => {
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("intent-2", 1_000 - ENTRY_DUE_MS);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const issued = await authorizeIntent(store, {
      intentId: "intent-2",
      mint: "mint-a",
      purpose: "entry",
      txMessage: buyMessage(),
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    });
    if (!issued.ok) throw new Error("expected authorization");
    expect(
      await store.noteSigner({
        intentId: "intent-2",
        signer: "unknown",
        signature: null,
        lastValidBlockHeight: 40,
      }),
    ).toBe(true);
    expect(
      nextAuthorization({
        present: true,
        signature: null,
        submitted: false,
        signer: "unknown",
        consumed: false,
        invalidated: false,
        lastValidBlockHeight: 40,
        currentBlockHeight: 41,
      }),
    ).toBe("retry_same");
    expect(
      await authorizeIntent(store, {
        intentId: "intent-2",
        mint: "mint-a",
        purpose: "entry",
        txMessage: buyMessage(),
        wallet,
        at: 1_100,
        entryDeadline: 1_100 + 600_000,
        reservationUsd: 5,
      }),
    ).toEqual({ ok: false, reason: "single_intent" });
    const consumed = await store.consume("intent-2", issued.txHash, 1_000, 39);
    expect(consumed?.txHash).toBe(issued.txHash);
    expect(
      await store.refuse({ intentId: "intent-2", txHash: issued.txHash, disposition: "refused" }),
    ).toBe(false);
    expect(competeAuthorization({ consumed: true, invalidated: false, action: "cancel" }).won).toBe(
      false,
    );
    expect(competeAuthorization({ consumed: false, invalidated: false, action: "cancel" })).toEqual(
      {
        consumed: false,
        invalidated: true,
        won: true,
      },
    );
    expect(
      competeAuthorization({ consumed: false, invalidated: true, action: "consume" }).won,
    ).toBe(false);
  });

  it("reconciles a signature instead of replacing it, and expires on lastValidBlockHeight", async () => {
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("intent-3", 1_000 - ENTRY_DUE_MS);
    const wallet = encodeBase58(accountFromLabel("wallet"));
    const issued = await authorizeIntent(store, {
      intentId: "intent-3",
      mint: "mint-a",
      purpose: "entry",
      txMessage: buyMessage(),
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    });
    if (!issued.ok) throw new Error("expected authorization");
    expect(
      await store.noteSigner({
        intentId: "intent-3",
        signer: "signed",
        signature: "sig-3",
        lastValidBlockHeight: 80,
      }),
    ).toBe(true);
    expect(
      nextAuthorization({
        present: true,
        signature: "sig-3",
        submitted: false,
        signer: "signed",
        consumed: false,
        invalidated: false,
        lastValidBlockHeight: 80,
        currentBlockHeight: null,
      }),
    ).toBe("reconcile");
    expect(
      await authorizeIntent(store, {
        intentId: "intent-3",
        mint: "mint-a",
        purpose: "entry",
        txMessage: buyMessage(),
        wallet,
        at: 2_000,
        entryDeadline: 2_000 + 600_000,
        reservationUsd: 5,
      }),
    ).toEqual({ ok: false, reason: "single_intent" });
    expect((await store.consume("intent-3", issued.txHash, 9_000, null))?.txHash).toBe(
      issued.txHash,
    );

    const expiring = new MemoryAuthorizationStore(control);
    expiring.setEnrollment("intent-4", 1_000 - ENTRY_DUE_MS);
    const open = await authorizeIntent(expiring, {
      intentId: "intent-4",
      mint: "mint-a",
      purpose: "entry",
      txMessage: buyMessage(),
      wallet,
      at: 1_000,
      entryDeadline: 1_000 + 600_000,
      reservationUsd: 5,
    });
    if (!open.ok) throw new Error("expected authorization");
    await expiring.noteSigner({
      intentId: "intent-4",
      signer: "unknown",
      signature: null,
      lastValidBlockHeight: 15,
    });
    expect(await expiring.consume("intent-4", open.txHash, 1_000, 16)).toBeNull();
    expect(
      nextAuthorization({
        present: true,
        signature: null,
        submitted: false,
        signer: "none",
        consumed: false,
        invalidated: false,
        lastValidBlockHeight: 15,
        currentBlockHeight: 16,
      }),
    ).toBe("expired");
    expect((await expiring.consume("intent-4", open.txHash, 1_000, null))?.txHash).toBe(
      open.txHash,
    );
  });
});

describe("exit claim lease", () => {
  const phases = ["authorize", "sign", "submit"] as const;

  it("lets B reclaim after A stalls, and a late A cannot sign, at each phase", () => {
    for (const phase of phases) {
      const held: ExitClaim = {
        workerId: "a",
        generation: 1,
        leasedUntil: 1_000 + EXIT_LEASE_MS,
        signature: null,
      };
      expect(
        fenceExit({ claim: held, workerId: "b", knownGeneration: null, now: 1_000, phase }),
      ).toMatchObject({ ok: false, reason: "other_worker", releaseInventory: false });
      const stalled: ExitClaim = { ...held, leasedUntil: 500 };
      const reclaimed = fenceExit({
        claim: stalled,
        workerId: "b",
        knownGeneration: null,
        now: 1_000,
        phase,
      });
      expect(reclaimed).toMatchObject({ ok: true, generation: 2 });
      const owned: ExitClaim = {
        workerId: "b",
        generation: 2,
        leasedUntil: 1_000 + EXIT_LEASE_MS,
        signature: null,
      };
      expect(
        fenceExit({ claim: owned, workerId: "a", knownGeneration: 1, now: 1_100, phase }),
      ).toMatchObject({ ok: false, reason: "other_worker", releaseInventory: false });
    }
  });

  it("reconciles a signed attempt before replacement and does not release its inventory", () => {
    const signed: ExitClaim = {
      workerId: "a",
      generation: 3,
      leasedUntil: 0,
      signature: "sig",
    };
    expect(
      fenceExit({
        claim: signed,
        workerId: "b",
        knownGeneration: null,
        now: 5_000,
        phase: "authorize",
      }),
    ).toEqual({ ok: false, reason: "reconcile_first", releaseInventory: false });
    expect(
      fenceExit({
        claim: { workerId: "a", generation: 4, leasedUntil: 9_000, signature: null },
        workerId: "a",
        knownGeneration: 3,
        now: 1_000,
        phase: "finalize",
      }),
    ).toMatchObject({ ok: false, reason: "lost_fence", releaseInventory: false });
  });
});

describe("exit fees and frozen membership", () => {
  it("does not block an exit on buy-spend limits and records a real fee shortfall", () => {
    const exit = issueAuthorization({ mode: "open", bankroll: 0, exitReserve: 0, maxFee: 5 }, 100, {
      intentId: "exit-1",
      mint: "mint-a",
      purpose: "exit",
      txMessage: new Uint8Array(),
      wallet: "wallet",
      at: 1,
      reservationUsd: 0,
      terms: terms(1),
    });
    expect(exit.ok).toBe(true);
    const short = issueAuthorization({ mode: "open", bankroll: 0, exitReserve: 0, maxFee: 5 }, 0, {
      intentId: "exit-2",
      mint: "mint-a",
      purpose: "exit",
      txMessage: new Uint8Array(),
      wallet: "wallet",
      at: 1,
      reservationUsd: 0,
      terms: terms(9),
    });
    expect(short).toEqual({ ok: false, reason: "fee_shortfall" });
    const entry = issueAuthorization(control, 20, {
      intentId: "entry-1",
      mint: "mint-a",
      purpose: "entry",
      txMessage: new Uint8Array(),
      wallet: "wallet",
      at: 1,
      entryDeadline: 1 + 600_000,
      reservationUsd: 5,
      terms: terms(1),
    });
    expect(entry).toEqual({ ok: false, reason: "reserved_for_exit" });
  });

  it("counts an enrolled unfilled pause as zero, a fee as a loss, and uncertainty as unresolved", () => {
    expect(comparisonOutcome({ executionState: "expired_unfilled", fee: null }).outcome).toBe(0);
    expect(comparisonOutcome({ executionState: "unfilled_paused", fee: null }).outcome).toBe(0);
    expect(comparisonOutcome({ executionState: "expired_unfilled", fee: 0.4 }).outcome).toBe(-0.4);
    expect(comparisonOutcome({ executionState: "unresolved", fee: null }).outcome).toBeNull();
    const report = primaryReport([
      comparisonOutcome({ executionState: "expired_unfilled", fee: null }),
      comparisonOutcome({ executionState: "unresolved", fee: null }),
    ]);
    expect(report.enrolled).toBe(2);
    expect(report.missing).toBe(1);
    expect(report.mean).toBeNull();
  });

  it("uses the frozen enrollment and arm, and ignores labels and a mismatched candidate", () => {
    const member = {
      stage: "post_graduation",
      listVersion: "v3",
      policyVersion: "2026-11-28.3",
      readiness: "ready",
      enrollmentId: "enroll-1",
      arm: "wallet",
      enrolled: true,
    };
    expect(inFrozenComparison({ ...member, candidateStage: null })).toBe(true);
    expect(inFrozenComparison({ ...member, candidateStage: "second_wave" })).toBe(false);
    expect(
      inFrozenComparison({ ...member, enrolled: false, candidateStage: "post_graduation" }),
    ).toBe(false);
    expect(
      inFrozenComparison({
        ...member,
        enrollmentId: null,
        readiness: "ready",
        candidateStage: "post_graduation",
      }),
    ).toBe(false);
  });
});
