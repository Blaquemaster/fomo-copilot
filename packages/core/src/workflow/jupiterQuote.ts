import { quoteUrlAllowed } from "../phasec/market.js";
import { SOL_MINT, USDC_MINT, jupiterQuoteUrl } from "../phasec/quote.js";
import { sizeEntryLamports } from "../execution/entrySizing.js";
import {
  fixtureExitQuoteProvider,
  fixtureQuotesAllowed,
  type EntryFillRequest,
  type EntryQuotes,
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
      if (echoed !== input.quantity) return null;
      // The ledger is in USD. The sale returns lamports, so the same adapter prices those
      // lamports in USDC. Without that second quote there is no outcome, not a guessed price.
      const usd = await requestQuote(SOL_MINT, USDC_MINT, String(Math.floor(outAmount)));
      if (!usd) return null;
      const usdcOut = Number(usd["outAmount"]);
      if (!(usdcOut > 0) || Number(usd["inAmount"]) !== Math.floor(outAmount)) return null;
      const pool = poolFee(body);
      const observedAt = new Date();
      return {
        quantity: input.quantity,
        proceeds: usdcOut / 1_000_000,
        // Jupiter outAmount already includes pool fees. They are kept as evidence, not charged again.
        fee: 0,
        observedAt,
        expiresAt: new Date(observedAt.getTime() + 60_000),
        route: "jupiter",
        modelVersion: `jupiter-quote-v1 unit=usd out_lamports=${outAmount} threshold_lamports=${threshold} usdc_out=${usdcOut} pool_fee=${pool.amount}${pool.mint ? `:${pool.mint}` : ""}`,
        outAmount,
        otherAmountThreshold: threshold,
        provider: "jupiter",
      };
    },
    async entry(input: { mint: string }): Promise<EntryQuotes | null> {
      // Stamped at dispatch and on arrival. Freshness is counted from the request.
      const refRequestAt = new Date();
      const ref = await requestQuote(SOL_MINT, USDC_MINT, "1000000000");
      const refResponseAt = new Date();
      if (!ref) return null;
      const refOut = integerText(ref["outAmount"]);
      if (refOut === null || integerText(ref["inAmount"]) !== "1000000000") return null;
      const lamports = sizeEntryLamports({ usdcAtomsOut: refOut });
      if (lamports === null || lamports <= 0n) return null;
      const orderRequestAt = new Date();
      const order = await requestQuote(SOL_MINT, input.mint, lamports.toString());
      const orderResponseAt = new Date();
      if (!order) return null;
      const orderOut = integerText(order["outAmount"]);
      const threshold = integerText(order["otherAmountThreshold"]);
      if (orderOut === null || threshold === null || BigInt(threshold) > BigInt(orderOut)) {
        return null;
      }
      if (integerText(order["inAmount"]) !== lamports.toString()) return null;
      if (order["outputMint"] !== undefined && order["outputMint"] !== input.mint) return null;
      if (ref["outputMint"] !== undefined && ref["outputMint"] !== USDC_MINT) return null;
      return {
        reference: {
          inAmount: "1000000000",
          outAmount: refOut,
          requestAt: refRequestAt,
          responseAt: refResponseAt,
          expiresAt: null,
          providerId: contextId(ref),
        },
        order: {
          inAmount: lamports.toString(),
          outAmount: orderOut,
          requestAt: orderRequestAt,
          responseAt: orderResponseAt,
          expiresAt: null,
          providerId: contextId(order),
        },
        provider: "jupiter",
      };
    },
    async fill(input: EntryFillRequest): Promise<SimulatedQuote | null> {
      const body = await requestQuote(input.inputMint, input.outputMint, String(input.inAmount));
      if (!body) return null;
      // Observed when the response arrived, not when the cycle started. A worker that stalls
      // cannot stamp a late quote with an earlier time.
      const observedAt = new Date();
      const outAmount = Number(body["outAmount"]);
      const threshold = Number(body["otherAmountThreshold"]);
      const echoed = Number(body["inAmount"]);
      if (!(outAmount > 0) || !(threshold > 0) || threshold > outAmount) return null;
      if (echoed !== input.inAmount) return null;
      return {
        // Declared primary fill: the quoted outAmount. otherAmountThreshold is the slippage
        // floor. It is kept as a labeled sensitivity and is not the inventory.
        quantity: outAmount,
        proceeds: 0,
        fee: poolFee(body).amount,
        observedAt,
        expiresAt: new Date(observedAt.getTime() + 60_000),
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

/** A positive integer amount as decimal text, or null. Amounts stay exact; no float rounding. */
function integerText(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && /^[1-9][0-9]*$/.test(text) ? text : null;
}

function contextId(body: Record<string, unknown>): string | null {
  const slot = body["contextSlot"];
  return typeof slot === "number" || typeof slot === "string" ? String(slot) : null;
}

/** Pool fee from the route plan, in the fee mint's raw units. Evidence only; mixed mints are not summed. */
function poolFee(body: Record<string, unknown>): { amount: number; mint: string | null } {
  const routes = body["routePlan"];
  if (!Array.isArray(routes)) return { amount: 0, mint: null };
  let fee = 0;
  let mint: string | null = null;
  for (const route of routes) {
    if (!route || typeof route !== "object") continue;
    const info = (route as { swapInfo?: { feeAmount?: unknown; feeMint?: unknown } }).swapInfo;
    const amount = Number(info?.feeAmount);
    const feeMint = typeof info?.feeMint === "string" ? info.feeMint : null;
    if (!(Number.isFinite(amount) && amount > 0)) continue;
    if (mint !== null && feeMint !== mint) return { amount: 0, mint: "mixed" };
    mint = feeMint;
    fee += amount;
  }
  return { amount: fee, mint };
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
