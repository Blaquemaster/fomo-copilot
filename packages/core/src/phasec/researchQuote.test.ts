import { describe, expect, it } from "vitest";
import { researchQuoteClient, researchQuoteEndpoint } from "./researchQuote.js";

const request = {
  inputMint: "sol",
  outputMint: "coin",
  amount: "9007199254740993",
  slippageBps: 100,
};
const valid = {
  inputMint: "sol",
  outputMint: "coin",
  inAmount: request.amount,
  outAmount: "12345678901234567",
  otherAmountThreshold: "12222222112222222",
  swapMode: "ExactIn",
  slippageBps: 100,
  router: "metis",
  transaction: null,
  feeBps: 50,
  feeMint: "sol",
  platformFee: { amount: "5", feeBps: 50, feeMint: "sol" },
};
describe("research Swap V2 quote-only boundary", () => {
  it("preserves integer amounts and embedded fees without requesting a transaction", async () => {
    let called = false;
    const client = researchQuoteClient({
      signal: new AbortController().signal,
      fetchImpl: async (input, init) => {
        called = true;
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe("https://api.jup.ag/swap/v2/order");
        expect([...url.searchParams.keys()].sort()).toEqual([
          "amount",
          "inputMint",
          "outputMint",
          "slippageBps",
          "swapMode",
        ]);
        expect(url.searchParams.get("amount")).toBe(request.amount);
        expect(init?.method).toBe("GET");
        expect(init?.redirect).toBe("error");
        return Response.json(valid);
      },
    });
    const result = await client(request);
    expect(called).toBe(true);
    expect(result.status).toBe("quote");
    expect(result.quote?.outAmount).toBe(valid.outAmount);
    expect(result.quote?.platformFee).toEqual(valid.platformFee);
  });
  it("rejects transaction, identity, slippage and amount mismatches", async () => {
    for (const changed of [
      { transaction: "unsigned-transaction" },
      { taker: "some-wallet" },
      { inputMint: "other" },
      { outputMint: "other" },
      { inAmount: "1" },
      { slippageBps: 50 },
      { feeBps: undefined },
      { otherAmountThreshold: "99999999999999999" },
      { outAmount: "18446744073709551616" },
      { errorCode: 1 },
      { error: "no route" },
      { swapMode: "ExactOut" },
    ]) {
      const client = researchQuoteClient({
        signal: new AbortController().signal,
        fetchImpl: async () => Response.json({ ...valid, ...changed }),
      });
      expect((await client(request)).status).toBe("invalid_response");
    }
  });
  it("keeps HTTP/transport failures and zero recovery distinct from death or success", async () => {
    for (const status of [400, 404, 429, 503]) {
      const client = researchQuoteClient({
        signal: new AbortController().signal,
        apiKey: "fixture-api-secret",
        fetchImpl: async () => new Response("fixture-api-secret", { status }),
      });
      expect(await client(request)).toEqual({
        status: "http_error",
        httpStatus: status,
        body: "[redacted]",
        quote: null,
      });
    }
    const transport = researchQuoteClient({
      signal: new AbortController().signal,
      fetchImpl: async () => {
        throw new Error("network");
      },
    });
    expect((await transport(request)).status).toBe("transport_error");
    const zero = researchQuoteClient({
      signal: new AbortController().signal,
      fetchImpl: async () =>
        Response.json({ ...valid, outAmount: "0", otherAmountThreshold: "0", feeBps: 0 }),
    });
    expect((await zero(request)).quote?.outAmount).toBe("0");
  });
  it("bounds responses and refuses unapproved endpoints or amounts before transmission", async () => {
    for (const url of [
      "https://api.jup.ag/swap/v2/execute",
      "https://api.jup.ag/swap/v1/quote",
      "https://user:password@api.jup.ag/swap/v2/order",
      "https://api.jup.ag/swap/v2/order?taker=x",
      "https://other.test/swap/v2/order",
      "http://127.0.0.1/swap/v2/order",
    ])
      expect(() => researchQuoteEndpoint(url)).toThrow();
    expect(researchQuoteEndpoint("http://127.0.0.1:1234/swap/v2/order", true).port).toBe("1234");
    let sent = 0;
    const client = researchQuoteClient({
      signal: new AbortController().signal,
      fetchImpl: async () => {
        sent++;
        return new Response("x".repeat(512001));
      },
    });
    for (const amount of ["0", "-1", "1.5", "18446744073709551616"])
      await expect(client({ ...request, amount })).rejects.toThrow();
    expect(sent).toBe(0);
    expect((await client(request)).body).toBe("response_too_large");
  });
});
