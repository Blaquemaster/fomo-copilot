import { createServer } from "node:http";

import { afterAll, describe, expect, it } from "vitest";

import { SOL_MINT, USDC_MINT } from "../phasec/quote.js";
import { jupiterQuoteProvider, quoteProviderFromEnv } from "./jupiterQuote.js";
import type { EntryFillRequest, ExitQuoteRequest } from "./servicePass.js";

const fillRequest = (now: Date): EntryFillRequest => ({
  mint: "Mint",
  intentId: "intent",
  minOut: 100,
  inAmount: 1_000_000,
  account: "acct",
  inputMint: SOL_MINT,
  outputMint: "Mint",
  now,
});

describe("jupiter quote adapter", () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterAll(async () => {
    for (const server of servers) await server.close();
  });

  function listen(
    handler: (url: URL) => Record<string, unknown> | null,
  ): Promise<{ baseUrl: string }> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = handler(url);
      if (!body) {
        res.statusCode = 500;
        res.end("down");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    });
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        servers.push({
          close: () =>
            new Promise((done, reject) => {
              server.close((error) => (error ? reject(error) : done()));
            }),
        });
        resolve({ baseUrl: `http://127.0.0.1:${port}/quote` });
      });
    });
  }

  it("refuses a fixture provider for paper, live, and an unmarked run", () => {
    expect(() =>
      quoteProviderFromEnv({
        QUOTE_SOURCE: "fixture",
        FOMO_TEST_QUOTES: "1",
        PAPER_ENABLED: "true",
      }),
    ).toThrow(/refused for paper and live/);
    expect(() => quoteProviderFromEnv({ QUOTE_SOURCE: "fixture", AUTOBUY_MODE: "live" })).toThrow(
      /refused for paper and live/,
    );
    expect(() =>
      quoteProviderFromEnv({ QUOTE_SOURCE: "fixture", AUTOBUY_LIVE_CONFIRMED: "yes" }),
    ).toThrow(/refused for paper and live/);
    expect(() => quoteProviderFromEnv({ QUOTE_SOURCE: "fixture" })).toThrow(/explicit test run/);
    expect(() => quoteProviderFromEnv({ FOMO_TEST_QUOTES: "1" })).toThrow(/explicit test run/);
  });

  it("uses the fixture only when the test run asks for it", async () => {
    let called = false;
    const provider = quoteProviderFromEnv(
      { QUOTE_SOURCE: "fixture", FOMO_TEST_QUOTES: "1" },
      {
        fetchImpl: () => {
          called = true;
          return Promise.reject(new Error("fixture must not fetch"));
        },
      },
    );
    const now = new Date();
    const quote = await provider.fill?.(fillRequest(now));
    expect(called).toBe(false);
    expect(quote?.otherAmountThreshold).toBe(100);
    expect(quote?.outAmount).toBe(100);
    expect(quote?.quantity).toBe(100);
  });

  it("fills at the quoted outAmount, keeps the floor as a sensitivity, and does not invent a quote", async () => {
    const fixture = await listen((url) => {
      const amount = url.searchParams.get("amount");
      const output = url.searchParams.get("outputMint");
      if (amount === "7") return { inAmount: amount, outAmount: "2500" };
      if (output === USDC_MINT) {
        // 150 USD per SOL: lamports * 150e-9 USD = lamports * 0.15 raw USDC (6 decimals).
        if (amount === "1234") return null;
        return { inAmount: amount, outAmount: String(Math.floor(Number(amount) * 0.15)) };
      }
      if (output === SOL_MINT) {
        if (amount === "1234")
          return { inAmount: amount, outAmount: "1234", otherAmountThreshold: "1200" };
        return {
          inAmount: amount,
          outAmount: "2500000",
          otherAmountThreshold: "2400000",
          routePlan: [{ swapInfo: { feeAmount: "7", feeMint: "Mint" } }],
        };
      }
      return {
        inAmount: amount,
        outAmount: "2500",
        otherAmountThreshold: "2400",
        routePlan: [{ swapInfo: { feeAmount: "15", feeMint: SOL_MINT } }],
      };
    });
    const provider = jupiterQuoteProvider({ baseUrl: fixture.baseUrl });
    const now = new Date(Date.now() - 30_000);
    const bought = await provider.fill?.({ ...fillRequest(now), inAmount: 1_000_000 });
    expect(bought?.outAmount).toBe(2500);
    expect(bought?.otherAmountThreshold).toBe(2400);
    // The declared primary fill is the quoted output, not the slippage floor.
    expect(bought?.quantity).toBe(2500);
    expect(bought?.fee).toBe(15);
    // Observed when the response arrived, not at the caller's (stale) cycle time.
    expect((bought?.observedAt.getTime() ?? 0) >= now.getTime() + 29_000).toBe(true);
    const missingFloor = await provider.fill?.({ ...fillRequest(now), inAmount: 7 });
    expect(missingFloor).toBeNull();
    const down = jupiterQuoteProvider({
      baseUrl: fixture.baseUrl,
      fetchImpl: async () => new Response("no", { status: 503 }),
    });
    expect(await down.fill?.(fillRequest(now))).toBeNull();
    const malformed = jupiterQuoteProvider({
      baseUrl: fixture.baseUrl,
      fetchImpl: async () => new Response("not-json", { status: 200 }),
    });
    expect(await malformed.fill?.(fillRequest(now))).toBeNull();
    const sell: ExitQuoteRequest = {
      mint: "Mint",
      positionId: "pos",
      legId: "leg",
      quantity: 995_000,
      now,
    };
    const sold = await provider.quote(sell);
    // 2,500,000 lamports at 150 USD/SOL is 0.375 USD. Pool fees are inside outAmount.
    expect(sold?.proceeds).toBeCloseTo(0.375, 9);
    expect(sold?.fee).toBe(0);
    expect(sold?.quantity).toBe(995_000);
    expect((sold?.observedAt.getTime() ?? 0) >= now.getTime() + 29_000).toBe(true);
    expect(sold?.modelVersion).toContain("unit=usd");
    expect(sold?.modelVersion).toContain("threshold_lamports=2400000");
    // No USD price for the lamports: no outcome rather than a guessed one.
    expect(await provider.quote({ ...sell, quantity: 1234 })).toBeNull();
    const blocked = jupiterQuoteProvider({ baseUrl: "https://api.jup.ag/swap/v1/swap" });
    expect(await blocked.fill?.(fillRequest(now))).toBeNull();
  });
});
