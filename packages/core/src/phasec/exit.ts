export function planExit(input: {
  openedAt: Date;
  now: Date;
  entryQuote: number;
  latestQuote: number | null;
  stopPct: number;
  horizonMs: number;
  screenFailed: boolean;
}): { exit: false } | { exit: true; reason: "invalidation" | "stop" | "horizon" } {
  if (input.screenFailed) return { exit: true, reason: "invalidation" };
  if (
    input.latestQuote !== null &&
    input.entryQuote > 0 &&
    input.latestQuote <= input.entryQuote * (1 - input.stopPct / 100)
  ) {
    return { exit: true, reason: "stop" };
  }
  if (
    input.now.getTime() >= input.openedAt.getTime() + input.horizonMs &&
    input.latestQuote !== null
  ) {
    return { exit: true, reason: "horizon" };
  }
  return { exit: false };
}

/**
 * A take-profit check for a path outside the frozen primary protocol.
 * EXPERIMENT_PROTOCOL.takeProfit stays false, and planExit does not call this.
 */
export function planTakeProfit(input: {
  entryQuote: number;
  latestQuote: number | null;
  takeProfitPct: number;
}): { exit: false } | { exit: true; reason: "take_profit" } {
  if (
    input.latestQuote !== null &&
    input.entryQuote > 0 &&
    input.latestQuote >= input.entryQuote * (1 + input.takeProfitPct / 100)
  ) {
    return { exit: true, reason: "take_profit" };
  }
  return { exit: false };
}
