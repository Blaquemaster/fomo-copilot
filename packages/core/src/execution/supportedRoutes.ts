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
/**
 * Captured Swap V2 orders, not a chain-wide census.
 * Bonding-curve buy 2WMmg5x5P4cG6rYASeoxVbCq8rNmde8wRbaghKmnH9iFekWamMkidAsEXsQEZSZHJoTEeRzEJSWvSoB7AAoohpHq
 * and sell 2NqqkRVB1XpiKazbXFBWdDMPmRTwgCLNgatXWeE3z1BRrx3fVMJDMpoABcWA8VxtvdA8MfjYeT2J6KEMz29ByMTp
 * use Jupiter as the outer program and the Pump program as an inner AMM.
 * Post-graduation buy CXUdoBaR7QgpWihQypwXyWehr61hGv3XLHRqiBwqpHfkpnTTuQvSYemP1AkULH2PZkcxDEAGgy9VbpwZ1REudv4
 * and sell 61oJEU6u4uWPZT3CeZZem3fNDpnAhtZz9MDsgVVhgT6myxZVRQfC1876jx6dTsmu8Bx6Ed1v3s9qR48jqtBa7tbk
 * use the Pump AMM program as an inner AMM.
 * The Pump router does not appear in any of the four.
 */
export const CAPTURED_SWAP_V2 = {
  pumpRouter: "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB",
  pumpRouterPresent: false,
  bondingCurveInnerAmm: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  postGraduationInnerAmm: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
} as const;

export const UNSUPPORTED_ROUTES = [
  {
    id: "pump-router",
    program: CAPTURED_SWAP_V2.pumpRouter,
    reason:
      "absent from the four captured Swap V2 orders; an outer Pump-router transaction is not a Jupiter route",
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
