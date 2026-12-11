import { z } from "zod";

// API contract: https://developers.jup.ag/docs/api-reference/swap/order
export const RESEARCH_QUOTE_URL = "https://api.jup.ag/swap/v2/order";
const rawAmount = z
  .string()
  .refine(
    (v) =>
      v.length <= 20 && /^(0|[1-9][0-9]*)$/.test(v) && BigInt(v) <= 18_446_744_073_709_551_615n,
  );
export const researchQuoteSchema = z
  .object({
    inputMint: z.string().min(1),
    outputMint: z.string().min(1),
    inAmount: rawAmount,
    outAmount: rawAmount,
    otherAmountThreshold: rawAmount,
    swapMode: z.literal("ExactIn"),
    slippageBps: z.number().int().min(0).max(10_000),
    router: z.string().min(1),
    transaction: z.null(),
    feeBps: z.number().int().min(0).max(10_000),
    feeMint: z.string().min(1).optional(),
    requestId: z.string().optional(),
    expireAt: z.iso.datetime().nullable().optional(),
    error: z.unknown().optional(),
    errorCode: z.unknown().optional(),
    taker: z.null().optional(),
  })
  .passthrough();
export type ResearchQuote = z.infer<typeof researchQuoteSchema>;
export interface ResearchQuoteRequest {
  inputMint: string;
  outputMint: string;
  amount: string;
  slippageBps: number;
}
export interface ResearchQuoteResponse {
  status: "quote" | "http_error" | "transport_error" | "invalid_response";
  httpStatus: number | null;
  body: string | null;
  quote: ResearchQuote | null;
}

export function researchQuoteEndpoint(base: string, allowLoopback = false): URL {
  const url = new URL(base);
  const publicUrl = url.href === RESEARCH_QUOTE_URL;
  const loopback =
    allowLoopback &&
    url.protocol === "http:" &&
    ["127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/swap/v2/order";
  if ((!publicUrl && !loopback) || url.username || url.password || url.search || url.hash)
    throw new Error("research quote endpoint refused");
  return url;
}

/** Only GET quotes without taker/payer. No transaction construction, signing or execute route. */
export function researchQuoteClient(options: {
  baseUrl?: string;
  allowLoopback?: boolean;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  signal: AbortSignal;
}): (request: ResearchQuoteRequest) => Promise<ResearchQuoteResponse> {
  const endpoint = researchQuoteEndpoint(
    options.baseUrl ?? RESEARCH_QUOTE_URL,
    options.allowLoopback,
  );
  const request = options.fetchImpl ?? fetch;
  return async (input) => {
    if (
      !rawAmount.safeParse(input.amount).success ||
      BigInt(input.amount) <= 0n ||
      !input.inputMint ||
      !input.outputMint ||
      !Number.isInteger(input.slippageBps) ||
      input.slippageBps < 0 ||
      input.slippageBps > 10_000
    )
      throw new Error("invalid research quote request");
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      amount: input.amount,
      swapMode: "ExactIn",
      slippageBps: String(input.slippageBps),
    }).toString();
    let httpStatus: number | null = null;
    let body: string | null = null;
    try {
      const response = await request(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]),
        headers: options.apiKey ? { "x-api-key": options.apiKey } : {},
      });
      httpStatus = response.status;
      // Bound the body while reading it, not after allocating an arbitrary response.
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      if (reader)
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > 512_000) {
              await reader.cancel();
              return {
                status: "invalid_response",
                httpStatus,
                body: "response_too_large",
                quote: null,
              };
            }
            chunks.push(next.value);
          }
        } finally {
          reader.releaseLock();
        }
      body = Buffer.concat(chunks).toString("utf8");
      // Never retain an echoed API credential, including in a provider's error body.
      if (options.apiKey) body = body.replaceAll(options.apiKey, "[redacted]");
      if (!response.ok) return { status: "http_error", httpStatus, body, quote: null };
      let parsed: ReturnType<typeof researchQuoteSchema.safeParse>;
      try {
        parsed = researchQuoteSchema.safeParse(JSON.parse(body));
      } catch {
        return { status: "invalid_response", httpStatus, body, quote: null };
      }
      if (!parsed.success) return { status: "invalid_response", httpStatus, body, quote: null };
      const quote = parsed.data;
      if (
        quote.error != null ||
        quote.errorCode != null ||
        quote.inputMint !== input.inputMint ||
        quote.outputMint !== input.outputMint ||
        quote.inAmount !== input.amount ||
        quote.slippageBps !== input.slippageBps ||
        BigInt(quote.otherAmountThreshold) > BigInt(quote.outAmount)
      )
        return { status: "invalid_response", httpStatus, body, quote: null };
      return { status: "quote", httpStatus, body, quote };
    } catch {
      return { status: "transport_error", httpStatus, body, quote: null };
    }
  };
}
