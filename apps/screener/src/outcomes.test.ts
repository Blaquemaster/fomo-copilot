import { describe, expect, it, vi } from "vitest";

import { priceDueObservations } from "./outcomes.js";

describe("observation response deadlines", () => {
  for (const role of ["entry", "exit"] as const) {
    it(`does not backdate a late ${role} response to the dispatch time`, async () => {
      const dueAt = new Date("2026-12-08T00:00:00Z");
      const grace = role === "entry" ? 60_000 : 180_000;
      let time = dueAt.getTime() + grace - 1;
      const observedAt = new Date(dueAt.getTime() + grace + 1);
      const saveObservation = vi.fn(async () => true);
      const report = await priceDueObservations({
        now: new Date(time),
        clock: () => new Date(time),
        solPriceUsd: 200,
        store: {
          observationBacklog: async () => ({ due: 1, pending: 1 }),
          dueObservations: async () => [
            { mint: "mint", label: role, role, dueAt, entryOutAmount: "100" },
          ],
          claimObservation: async () => "claim",
          saveObservation,
        },
        fetchImpl: async () => {
          time = observedAt.getTime();
          return Response.json({ inAmount: "100", outAmount: "1000", priceImpactPct: "0.01" });
        },
      });
      expect(report).toMatchObject({ priced: 0, missing: 0, late: 1 });
      expect(saveObservation).toHaveBeenCalledExactlyOnceWith({
        mint: "mint",
        label: role,
        claimToken: "claim",
        observedAt,
        late: true,
        priceUsd: null,
        status: "late",
        outAmount: null,
      });
    });
  }

  it("does not retry a failed database write as a second missing observation", async () => {
    const now = new Date();
    const saveObservation = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    await expect(
      priceDueObservations({
        now,
        solPriceUsd: 200,
        store: {
          observationBacklog: async () => ({ due: 1, pending: 1 }),
          dueObservations: async () => [
            { mint: "mint", label: "entry", role: "entry", dueAt: now, entryOutAmount: null },
          ],
          claimObservation: async () => "claim",
          saveObservation,
        },
        fetchImpl: async () => Response.json({ inAmount: "100", outAmount: "1000" }),
      }),
    ).rejects.toThrow("database unavailable");
    expect(saveObservation).toHaveBeenCalledTimes(1);
  });
});
