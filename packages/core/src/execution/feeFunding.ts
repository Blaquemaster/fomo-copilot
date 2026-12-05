/**
 * Whether the wallet can pay a transaction fee. This is not the fee-cap check (`fee_shortfall`).
 * An unknown balance is not ready for live execution. The caller supplies the RPC; this module
 * does not contact a network.
 */
export interface FeeBalance {
  lamports: number;
  /** Slot of the getBalance context. A balance is an observation, not a reservation. */
  slot: number;
}

export interface FeeFundingRpc {
  getBalanceLamports: (wallet: string) => Promise<number | null>;
  /** Present when the reader can name the slot. Missing slot is not usable evidence. */
  getBalance?: (wallet: string) => Promise<FeeBalance | null>;
}

export type FeeFunding =
  { ready: true; lamports: number } | { ready: false; reason: "unknown" | "shortfall" };

export async function readFeeFunding(
  rpc: FeeFundingRpc,
  wallet: string,
  requiredLamports: number,
): Promise<FeeFunding> {
  let balance: number | null;
  try {
    balance = await rpc.getBalanceLamports(wallet);
  } catch {
    balance = null;
  }
  if (balance === null || !Number.isFinite(balance)) return { ready: false, reason: "unknown" };
  if (balance < requiredLamports) return { ready: false, reason: "shortfall" };
  return { ready: true, lamports: balance };
}

/** Live execution needs both the fee cap and known, sufficient funding. */
export function liveExecutionReady(input: { feeCapOk: boolean; funding: FeeFunding }): boolean {
  return input.feeCapOk && input.funding.ready;
}

/** Lamports one new authorization commits for its fee, before outstanding commitments. */
export const LIVE_FEE_RESERVE_LAMPORTS = 5_000;

/** A getBalance observation older than this is not fresh evidence. */
export const FEE_OBSERVATION_MAX_AGE_MS = 30_000;

/**
 * The execution boundary's submission decision. Live submission is held, so a ready
 * balance is recorded and still does not submit.
 */
export function executionBoundary(input: {
  feeCapOk: boolean;
  funding: FeeFunding;
  liveSubmission: false;
}): { submit: false; ready: boolean; reason: "ready" | "unknown" | "shortfall" } {
  const ready = liveExecutionReady({ feeCapOk: input.feeCapOk, funding: input.funding });
  const reason = input.funding.ready
    ? input.feeCapOk
      ? "ready"
      : "shortfall"
    : input.funding.reason;
  return { submit: input.liveSubmission, ready, reason };
}

/**
 * A Solana JSON-RPC `getBalance` reader for `readFeeFunding`. The caller supplies the endpoint;
 * nothing here picks or contacts a default. Any transport error, timeout, RPC error, or response
 * that is not a non-negative safe integer balance reads as unknown (null), never as funded.
 */
export function jsonRpcFeeFunding(input: {
  endpoint: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): FeeFundingRpc {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 5_000;
  const read = async (wallet: string): Promise<FeeBalance | null> => {
    let body: unknown;
    try {
      const response = await fetchImpl(input.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getBalance",
          params: [wallet, { commitment: "confirmed" }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return null;
      body = await response.json();
    } catch {
      return null;
    }
    if (typeof body !== "object" || body === null) return null;
    const record = body as {
      error?: unknown;
      result?: { value?: unknown; context?: { slot?: unknown } };
    };
    if (record.error !== undefined) return null;
    const value = record.result?.value;
    const slot = record.result?.context?.slot;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0) return null;
    return { lamports: value, slot };
  };
  return {
    getBalance: read,
    getBalanceLamports: async (wallet) => (await read(wallet))?.lamports ?? null,
  };
}
