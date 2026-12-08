import { afterEach, describe, expect, it, vi } from "vitest";

import { boundedQuoteFetch, runOutcomeSchedule } from "./outcomeSchedule.js";

afterEach(() => vi.useRealTimers());

describe("independent outcome schedules", () => {
  it("keeps observing signed entries while a horizon batch is blocked", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let completeHorizon!: () => void;
    const horizon = new Promise<void>((resolve) => {
      completeHorizon = resolve;
    });
    const execution = vi.fn(async () => {});
    const horizons = vi.fn(() => horizon);
    const failed = vi.fn();
    const running = runOutcomeSchedule({ signal: stop.signal, execution, horizons, failed });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(execution).toHaveBeenCalledTimes(4);
    expect(horizons).toHaveBeenCalledTimes(1);
    stop.abort();
    completeHorizon();
    await running;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(execution).toHaveBeenCalledTimes(4);
    expect(failed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers from a failed quote pass without overlapping it or stopping horizons", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const execution = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const horizons = vi.fn(async () => {});
    const failed = vi.fn();
    const running = runOutcomeSchedule({ signal: stop.signal, execution, horizons, failed });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(execution).toHaveBeenCalledTimes(5);
    expect(horizons).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledExactlyOnceWith("execution");
    stop.abort();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hung request and propagates shutdown without following redirects", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const request = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          expect(init?.redirect).toBe("error");
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const fetchQuote = boundedQuoteFetch(stop.signal, request);
    const first = expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow("aborted");
    stop.abort();
    await first;
    expect(request).toHaveBeenCalledTimes(1);
  });
});
