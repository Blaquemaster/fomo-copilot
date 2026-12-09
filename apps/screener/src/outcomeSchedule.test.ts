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

  it("sends nothing when the durable allowance is denied or unavailable", async () => {
    const request = vi.fn<typeof fetch>();
    const reserve = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("budget database unavailable"));
    const fetchQuote = boundedQuoteFetch(new AbortController().signal, request, reserve);
    await expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow("budget refused");
    await expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow(
      "database unavailable",
    );
    expect(request).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it("reserves each transmission including a retry after a provider error", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockRejectedValueOnce(new Error("connection lost"));
    const reserve = vi.fn(async () => true);
    const fetchQuote = boundedQuoteFetch(new AbortController().signal, request, reserve);
    expect((await fetchQuote("https://api.jup.ag/swap/v1/quote")).status).toBe(429);
    await expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow("connection lost");
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not transmit if shutdown happens while reserving a request", async () => {
    const stop = new AbortController();
    const request = vi.fn<typeof fetch>();
    const reserve = vi.fn(async () => {
      stop.abort();
      return true;
    });
    const fetchQuote = boundedQuoteFetch(stop.signal, request, reserve);
    await expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow();
    await expect(fetchQuote("https://api.jup.ag/swap/v1/quote")).rejects.toThrow();
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });
});
