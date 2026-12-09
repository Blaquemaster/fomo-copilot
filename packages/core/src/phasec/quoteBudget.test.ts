import { describe, expect, it } from "vitest";

import { outcomeQuoteLimits } from "./quoteBudget.js";

describe("outcome collection limits", () => {
  it("allows lower limits and zero, without expanding the internal ceilings", () => {
    expect(outcomeQuoteLimits({})).toEqual({ perMinute: 24, perDay: 2_000 });
    expect(
      outcomeQuoteLimits({ OUTCOMES_QUOTES_PER_MINUTE: "2", OUTCOMES_QUOTES_PER_DAY: "3" }),
    ).toEqual({ perMinute: 2, perDay: 3 });
    expect(
      outcomeQuoteLimits({ OUTCOMES_QUOTES_PER_MINUTE: "0", OUTCOMES_QUOTES_PER_DAY: "0" }),
    ).toEqual({ perMinute: 0, perDay: 0 });
    for (const invalid of ["-1", "1.5", "", "true", " 2", "01", "Infinity"]) {
      expect(() => outcomeQuoteLimits({ OUTCOMES_QUOTES_PER_DAY: invalid })).toThrow();
    }
    expect(() => outcomeQuoteLimits({ OUTCOMES_QUOTES_PER_MINUTE: "25" })).toThrow();
    expect(() => outcomeQuoteLimits({ OUTCOMES_QUOTES_PER_DAY: "2001" })).toThrow();
  });
});
