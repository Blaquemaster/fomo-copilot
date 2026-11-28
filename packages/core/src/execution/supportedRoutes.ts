import { JUPITER_EXECUTE_URL, JUPITER_SWAP_V2_SCHEMA, JUPITER_ORDER_URL } from "./contract.js";

/**
 * Swap V2 is the HTTP contract: GET /swap/v2/order then POST /swap/v2/execute.
 * Decoding a Jupiter instruction named route_v2 does not by itself prove that API.
 */
export const SUPPORTED_ROUTES = [
  {
    schema: JUPITER_SWAP_V2_SCHEMA,
    orderUrl: JUPITER_ORDER_URL,
    executeUrl: JUPITER_EXECUTE_URL,
    instruction: "route",
    program: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  },
  {
    schema: JUPITER_SWAP_V2_SCHEMA,
    orderUrl: JUPITER_ORDER_URL,
    executeUrl: JUPITER_EXECUTE_URL,
    instruction: "route_v2",
    program: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  },
] as const;

/** Named so an unsupported path is reported, not treated as a supported Jupiter route. */
export const UNSUPPORTED_ROUTES = [
  {
    id: "pump-router",
    program: "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB",
    reason: "outer program is not Jupiter Swap V2",
  },
] as const;

export function routeSupport(instruction: string): (typeof SUPPORTED_ROUTES)[number] | null {
  return SUPPORTED_ROUTES.find((route) => route.instruction === instruction) ?? null;
}

/**
 * The wallet's own token account and the quoted platform-fee account are
 * payments the swap is allowed to make. A transfer to any other account is not.
 */
export function authorizedPayment(input: {
  destination: string;
  wallet: string;
  walletTokenAccounts: readonly string[];
  platformFeeAccounts: readonly string[];
}): boolean {
  if (input.destination === input.wallet) return true;
  if (input.walletTokenAccounts.includes(input.destination)) return true;
  return input.platformFeeAccounts.includes(input.destination);
}
