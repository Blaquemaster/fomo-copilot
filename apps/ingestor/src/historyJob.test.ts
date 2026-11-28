import type { IngestRepository } from "@fomo/core";
import { describe, expect, it, vi } from "vitest";

import { runHistoryMaintenance } from "./historyJob.js";
import { runSocialMaintenance } from "./socialJob.js";

describe("ingestor collectors", () => {
  it("the history loop writes minute rows until the process stops", async () => {
    const controller = new AbortController();
    const syncMarketMinutes = vi.fn(async () => {
      controller.abort();
      return { universe: 1 };
    });
    await runHistoryMaintenance({
      repo: { syncMarketMinutes } as unknown as IngestRepository,
      signal: controller.signal,
      sleep: async () => undefined,
    });
    expect(syncMarketMinutes).toHaveBeenCalledOnce();
  });

  it("the social loop writes observations until the process stops", async () => {
    const controller = new AbortController();
    const syncSocialObservations = vi.fn(async () => {
      controller.abort();
      return { mints: 0, chargedReads: 0 };
    });
    await runSocialMaintenance({
      repo: { syncSocialObservations } as unknown as IngestRepository,
      signal: controller.signal,
      sleep: async () => undefined,
    });
    expect(syncSocialObservations).toHaveBeenCalledOnce();
  });
});
