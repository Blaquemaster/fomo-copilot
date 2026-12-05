/**
 * Whether the wallet can pay a transaction fee. This is not the fee-cap check (`fee_shortfall`).
 * An unknown balance is not ready for live execution. The caller supplies the RPC; this module
 * does not contact a network.
 */
export interface FeeFundingRpc {
  getBalanceLamports: (wallet: string) => Promise<number | null>;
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
