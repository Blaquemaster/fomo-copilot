/**
 * Frozen entry-sizing settings. These are engineering choices, not a claim that the
 * values are optimal. Valuation is USDC-equivalent. Native lamports stay a separate number.
 */
export const PRIMARY_ALLOCATION_MICRO_USD = 20_000_000;
export const ENTRY_EXTERNAL_CASH_CAP_MICRO_USD = 20_000;
export const REFERENCE_FRESHNESS_MS = 15_000;
export const REFERENCE_ORDER_SKEW_MS = 5_000;
export const REFERENCE_SLIPPAGE_BPS = 50;
export const SWAP_SLIPPAGE_BPS = 100;
export const ROUND_TRIP_CAP = 0.1;
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * L = floor((A − Fmax) / P × 10^9).
 * A and Fmax are micro-USD. P is the reference quote's USDC atoms for one SOL (1e9 lamports).
 * Returns null when the cap consumes the allocation or the quote has no output.
 */
export function sizeEntryLamports(input: {
  allocationMicroUsd?: number;
  feeCapMicroUsd?: number;
  usdcAtomsOut: bigint | number | string;
}): bigint | null {
  let out: bigint;
  try {
    out = BigInt(input.usdcAtomsOut);
  } catch {
    return null;
  }
  const allocation = BigInt(input.allocationMicroUsd ?? PRIMARY_ALLOCATION_MICRO_USD);
  const cap = BigInt(input.feeCapMicroUsd ?? ENTRY_EXTERNAL_CASH_CAP_MICRO_USD);
  if (out <= 0n || allocation <= cap) return null;
  return ((allocation - cap) * 1_000_000_000n) / out;
}

/** USDC atoms a one-SOL reference quote must return for the sizing formula to yield `lamports`. */
export function usdcAtomsForLamports(lamports: bigint | number): bigint | null {
  const wanted = BigInt(lamports);
  if (wanted <= 0n) return null;
  const allocatable =
    BigInt(PRIMARY_ALLOCATION_MICRO_USD) - BigInt(ENTRY_EXTERNAL_CASH_CAP_MICRO_USD);
  if (allocatable <= 0n) return null;
  return (allocatable * 1_000_000_000n) / wanted;
}
