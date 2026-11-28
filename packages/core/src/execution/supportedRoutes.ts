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

export const OUTER_PUMP_ROUTER_REASON = "outer_pump_router_unsupported" as const;

export const UNSUPPORTED_ROUTES = [
  {
    id: "pump-router",
    program: CAPTURED_SWAP_V2.pumpRouter,
    reason: OUTER_PUMP_ROUTER_REASON,
    detail:
      "Swap V2 can return a transaction from another routing engine. An outer Pump-router transaction is not one of the tested Jupiter route or route_v2 forms, so it stays rejected.",
  },
] as const;

const JUPITER_PROGRAM = SUPPORTED_ROUTES[0].program;

/** Supported means a tested Jupiter outer instruction, not every Pump transaction. */
export function stageCoverage(input: {
  stage: "trench" | "near_graduation" | "post_graduation" | "second_wave";
  buyOuterProgram: string | null;
  sellOuterProgram: string | null;
}): {
  stage: (typeof input)["stage"];
  buy: "available" | "unavailable";
  sell: "available" | "unavailable";
  buyReason: string | null;
  sellReason: string | null;
} {
  const side = (
    program: string | null,
  ): { state: "available" | "unavailable"; reason: string | null } => {
    if (program === JUPITER_PROGRAM) return { state: "available", reason: null };
    if (program === CAPTURED_SWAP_V2.pumpRouter) {
      return { state: "unavailable", reason: OUTER_PUMP_ROUTER_REASON };
    }
    return { state: "unavailable", reason: program === null ? null : "program_not_allowed" };
  };
  const buy = side(input.buyOuterProgram);
  const sell = side(input.sellOuterProgram);
  return {
    stage: input.stage,
    buy: buy.state,
    sell: sell.state,
    buyReason: buy.reason,
    sellReason: sell.reason,
  };
}

/** An open position with no supported sell stays on the books. */
export function blockedExit(input: { hasPosition: boolean; sellReason: string | null }): {
  report: "blocked_exit" | "none";
  reason: string | null;
  releaseReservation: false;
  worthless: false;
  retainInventory: boolean;
} {
  if (input.hasPosition && input.sellReason !== null) {
    return {
      report: "blocked_exit",
      reason: input.sellReason,
      releaseReservation: false,
      worthless: false,
      retainInventory: true,
    };
  }
  return {
    report: "none",
    reason: null,
    releaseReservation: false,
    worthless: false,
    retainInventory: input.hasPosition,
  };
}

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
