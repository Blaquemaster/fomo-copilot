/**
 * One risk book. The authorizer is configured with these; a request cannot choose a new
 * domain, so a new run or strategy label does not open a second account for the same wallet.
 * An independent simulated portfolio is a different authorizer domain, not a different run.
 */
export const PRIMARY_EXECUTION_DOMAIN = "simulated:primary";
export const PRIMARY_CLUSTER = "solana";

/** Domain and cluster come from the service process, never from a request body. */
export function serviceExposureConfig(): { executionDomain: string; cluster: string } {
  const executionDomain = process.env["EXECUTION_DOMAIN"]?.trim() || PRIMARY_EXECUTION_DOMAIN;
  const cluster = process.env["EXECUTION_CLUSTER"]?.trim() || PRIMARY_CLUSTER;
  if (executionDomain.length === 0 || executionDomain.length > 80) {
    throw new Error("execution domain is not configured");
  }
  if (cluster.length === 0 || cluster.length > 80) {
    throw new Error("execution cluster is not configured");
  }
  return { executionDomain, cluster };
}

export function exposureKey(input: {
  executionDomain: string;
  cluster: string;
  account: string;
  mint: string;
}): string {
  return `${input.executionDomain}\0${input.cluster}\0${input.account}\0${input.mint}`;
}
