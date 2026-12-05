import { describe, expect, it } from "vitest";

import { finalizedUnfilledState } from "../evaluation/primary.js";
import { executionBoundary, liveExecutionReady, readFeeFunding } from "./feeFunding.js";

describe("fee funding", () => {
  it("does not treat an unknown balance as ready, and keeps the fee cap separate", async () => {
    const unknown = await readFeeFunding(
      { getBalanceLamports: () => Promise.resolve(null) },
      "wallet",
      5_000,
    );
    expect(unknown).toEqual({ ready: false, reason: "unknown" });
    expect(liveExecutionReady({ feeCapOk: true, funding: unknown })).toBe(false);
    const thrown = await readFeeFunding(
      {
        getBalanceLamports: () => Promise.reject(new Error("rpc down")),
      },
      "wallet",
      5_000,
    );
    expect(thrown.ready).toBe(false);
    const short = await readFeeFunding(
      { getBalanceLamports: () => Promise.resolve(1_000) },
      "wallet",
      5_000,
    );
    expect(short).toEqual({ ready: false, reason: "shortfall" });
    const funded = await readFeeFunding(
      { getBalanceLamports: () => Promise.resolve(9_000) },
      "wallet",
      5_000,
    );
    expect(funded).toEqual({ ready: true, lamports: 9_000 });
    expect(liveExecutionReady({ feeCapOk: false, funding: funded })).toBe(false);
    expect(liveExecutionReady({ feeCapOk: true, funding: funded })).toBe(true);
    const held = executionBoundary({ feeCapOk: true, funding: funded, liveSubmission: false });
    expect(held.submit).toBe(false);
    expect(held.ready).toBe(true);
    const incomplete = executionBoundary({
      feeCapOk: true,
      funding: unknown,
      liveSubmission: false,
    });
    expect(incomplete).toEqual({ submit: false, ready: false, reason: "unknown" });
  });
});

describe("intention-to-treat finalization", () => {
  it("keeps a missing decision unresolved, finalizes established non-execution, and never zeroes an uncertain attempt", () => {
    expect(
      finalizedUnfilledState({
        executionState: null,
        windowClosed: false,
        nonExecutionEstablished: false,
        uncertain: false,
      }),
    ).toBeNull();
    expect(
      finalizedUnfilledState({
        executionState: null,
        windowClosed: true,
        nonExecutionEstablished: true,
        uncertain: false,
      }),
    ).toBe("expired_unfilled");
    expect(
      finalizedUnfilledState({
        executionState: "unfilled_paused",
        windowClosed: false,
        nonExecutionEstablished: false,
        uncertain: false,
      }),
    ).toBe("unfilled_paused");
    expect(
      finalizedUnfilledState({
        executionState: "signed",
        windowClosed: true,
        nonExecutionEstablished: false,
        uncertain: true,
      }),
    ).toBe("signing_unknown");
  });
});
