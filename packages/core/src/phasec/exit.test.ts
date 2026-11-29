import { describe, expect, it } from "vitest";

import { EXPERIMENT_PROTOCOL } from "./experimentProtocol.js";
import { planExit, planTakeProfit } from "./exit.js";

describe("take profit outside the primary protocol", () => {
  it("books a 50 percent gain without enabling the frozen protocol", () => {
    expect(EXPERIMENT_PROTOCOL.takeProfit).toBe(false);
    expect(EXPERIMENT_PROTOCOL.stops).toBe(false);
    const openedAt = new Date("2026-11-28T00:00:00.000Z");
    const now = new Date("2026-11-28T00:30:00.000Z");
    expect(
      planExit({
        openedAt,
        now,
        entryQuote: 1,
        latestQuote: 1.5,
        stopPct: 25,
        horizonMs: 60 * 60 * 1000,
        screenFailed: false,
      }),
    ).toEqual({ exit: false });
    expect(planTakeProfit({ entryQuote: 1, latestQuote: 1.5, takeProfitPct: 50 })).toEqual({
      exit: true,
      reason: "take_profit",
    });
    expect(planTakeProfit({ entryQuote: 1, latestQuote: 1.2, takeProfitPct: 50 })).toEqual({
      exit: false,
    });
  });
});
