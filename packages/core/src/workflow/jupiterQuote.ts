import { quoteUrlAllowed } from "../phasec/market.js";
import { SOL_MINT, jupiterQuoteUrl } from "../phasec/quote.js";
import {
  fixtureExitQuoteProvider,
  fixtureQuotesAllowed,
  type EntryFillRequest,
  type ExitQuoteProvider,
  type ExitQuoteRequest,
  type SimulatedQuote,
} from "./servicePass.js";

export interface JupiterQuoteOptions {
  fetchImpl?: typeof fetch;
  /** Quote endpoint. Tests point this at a local server. The default is Jupiter's public quote URL. */
  baseUrl?: string;
  apiKey?: string | null;
}

/**
 * The screener's quote adapter. It uses Jupiter's quote request and response.
 * A missing credential, a bad status, or a body without both outAmount and
 * otherAmountThreshold returns null. It does not invent a quote.
 */
export function jupiterQuoteProvider(options: JupiterQuoteOptions = {}): ExitQuoteProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl;

  async function requestQuote(
    inputMint: string,
    outputMint: string,
    amount: string,
  ): Promise<Record<string, unknown> | null> {
    if (!(Number(amount) > 0) || !inputMint || !outputMint) return null;
    const url = jupiterQuoteUrl(inputMint, outputMint, amount, baseUrl);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (!parsed.pathname.endsWith("/quote")) return null;
    if (!quoteUrlAllowed(url, baseUrl)) return null;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: options.apiKey ? { "x-api-key": options.apiKey } : {},
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return null;
    }
    if (!body || typeof body !== "object") return null;
    return body as Record<string, unknown>;
  }

  return {
    async quote(input: ExitQuoteRequest): Promise<SimulatedQuote | null> {
      const body = await requestQuote(input.mint, SOL_MINT, String(input.quantity));
      if (!body) return null;
      const outAmount = Number(body["outAmount"]);
      const threshold = Number(body["otherAmountThreshold"]);
      const echoed = Number(body["inAmount"]);
      if (!(outAmount > 0) || !(threshold > 0) || threshold > outAmount) return null;
      if (String(echoed) !== String(input.quantity) && echoed !== input.quantity) return null;
      return {
        quantity: input.quantity,
        proceeds: outAmount / 1_000_000_000,
        fee: quotedFee(body),
        observedAt: input.now,
        expiresAt: new Date(input.now.getTime() + 60_000),
        route: "jupiter",
        modelVersion: `jupiter-quote-v1 out=${outAmount} threshold=${threshold}`,
        outAmount,
        otherAmountThreshold: threshold,
        provider: "jupiter",
      };
    },
    async fill(input: EntryFillRequest): Promise<SimulatedQuote | null> {
      const body = await requestQuote(input.inputMint, input.outputMint, String(input.inAmount));
      if (!body) return null;
      const outAmount = Number(body["outAmount"]);
      const threshold = Number(body["otherAmountThreshold"]);
      const echoed = Number(body["inAmount"]);
      if (!(outAmount > 0) || !(threshold > 0) || threshold > outAmount) return null;
      if (echoed !== input.inAmount) return null;
      return {
        quantity: threshold,
        proceeds: 0,
        fee: quotedFee(body),
        observedAt: input.now,
        expiresAt: new Date(input.now.getTime() + 60_000),
        route: "jupiter",
        modelVersion: "jupiter-quote-v1",
        outAmount,
        otherAmountThreshold: threshold,
        inAmount: input.inAmount,
        inputMint: input.inputMint,
        outputMint: input.outputMint,
        account: input.account,
        provider: "jupiter",
      };
    },
  };
}

function quotedFee(body: Record<string, unknown>): number {
  const routes = body["routePlan"];
  if (!Array.isArray(routes)) return 0;
  let fee = 0;
  for (const route of routes) {
    if (!route || typeof route !== "object") continue;
    const info = (route as { swapInfo?: { feeAmount?: unknown } }).swapInfo;
    const amount = Number(info?.feeAmount);
    if (Number.isFinite(amount) && amount > 0) fee += amount;
  }
  return fee;
}

/**
 * Fixture quotes exist only when the process asks for them and is not a paper or live run.
 * Anything else uses the Jupiter adapter. There is no fallback from one to the other.
 */
export function quoteProviderFromEnv(
  env: Record<string, string | undefined>,
  options: JupiterQuoteOptions = {},
): ExitQuoteProvider {
  if (env["QUOTE_SOURCE"] === "fixture" || env["FOMO_TEST_QUOTES"] === "1") {
    if (!fixtureQuotesAllowed(env)) {
      throw new Error(
        env["PAPER_ENABLED"] === "true" ||
          env["AUTOBUY_MODE"] === "live" ||
          env["AUTOBUY_LIVE_CONFIRMED"] === "yes"
          ? "fixture quotes are refused for paper and live configs"
          : "fixture quotes require an explicit test run",
      );
    }
    return fixtureExitQuoteProvider();
  }
  return jupiterQuoteProvider({
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl ?? env["JUPITER_QUOTE_BASE"],
    apiKey: options.apiKey ?? env["JUPITER_API_KEY"] ?? null,
  });
}
