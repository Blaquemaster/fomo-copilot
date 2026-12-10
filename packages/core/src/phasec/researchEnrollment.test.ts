import { describe, expect, it } from "vitest";
import { researchRunSchema } from "./researchEnrollment.js";

const config = {
  version: "research-enrollment-v1",
  mode: "scored",
  sourceCommit: "a".repeat(40),
  cohortVersion: "frozen-cohort",
  venue: "pump",
  seed: "frozen-seed",
  startsAt: "2026-01-01T00:00:00.000Z",
  endsAt: "2026-03-02T00:00:00.000Z",
  stage: "post_graduation",
  allocatedUsd: 20,
  entryDelaySeconds: 180,
  entryLatenessSeconds: 60,
  exitDelaySeconds: 3600,
  feeModel: "jupiter_direct",
  screenRules: {
    failMintAuthority: true,
    failFreezeAuthority: true,
    transferFeeBpsAbove: 300,
    exitImpactPctAbove: 10,
    top10Warn: 35,
    sniperWarn: 30,
    minLiquidityUsd: 15_000,
    minMakers1h: 50,
  },
};
describe("frozen research enrollment configuration", () => {
  it("represents one 60-day comparison without enabling inference or execution", () => {
    expect(researchRunSchema.parse(config)).toEqual(config);
  });
  it("rejects accidental protocol changes and unknown fields", () => {
    for (const change of [
      { mode: "live" },
      { stage: "second_wave" },
      { allocatedUsd: 5 },
      { entryDelaySeconds: 90 },
      { entryLatenessSeconds: 180 },
      { exitDelaySeconds: 1800 },
      { feeModel: "fomo" },
      { scaleOut: true },
      { sourceCommit: "main" },
      { venue: "unknown" },
      { cohortVersion: "" },
      { seed: "" },
      { endsAt: "2026-03-03T00:00:00.000Z" },
      { endsAt: config.startsAt },
      { screenRules: { ...config.screenRules, exitImpactPctAbove: 101 } },
    ])
      expect(researchRunSchema.safeParse({ ...config, ...change }).success).toBe(false);
  });
  it("allows a shorter shadow endpoint without silently making it a scored window", () => {
    expect(
      researchRunSchema.safeParse({ ...config, mode: "shadow", endsAt: "2026-01-08T00:00:00.000Z" })
        .success,
    ).toBe(true);
    expect(
      researchRunSchema.safeParse({ ...config, endsAt: "2026-01-08T00:00:00.000Z" }).success,
    ).toBe(false);
  });
});
