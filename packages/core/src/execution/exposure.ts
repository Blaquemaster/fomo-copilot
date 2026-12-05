/**
 * One risk book. The authorizer is configured with these; a request cannot choose a new
 * domain, so a new run or strategy label does not open a second account for the same wallet.
 * An independent simulated portfolio is a different authorizer domain, not a different run.
 */
export const PRIMARY_EXECUTION_DOMAIN = "simulated:primary";
export const PRIMARY_CLUSTER = "solana";

export function exposureKey(input: {
  executionDomain: string;
  cluster: string;
  account: string;
  mint: string;
}): string {
  return `${input.executionDomain}\0${input.cluster}\0${input.account}\0${input.mint}`;
}
