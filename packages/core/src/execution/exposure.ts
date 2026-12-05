/**
 * One risk book. The authorizer is configured with these; a request cannot choose a new
 * domain, so a new run or strategy label does not open a second account for the same wallet.
 * An independent simulated portfolio is a different authorizer domain, not a different run.
 */
export const PRIMARY_EXECUTION_DOMAIN = "simulated:primary";
export const PRIMARY_CLUSTER = "solana";

/** Domain and cluster come from the service process, never from a request body. */
export function serviceExposureConfig(): {
  executionDomain: string;
  cluster: string;
  account: string | null;
} {
  const executionDomain = process.env["EXECUTION_DOMAIN"]?.trim() || PRIMARY_EXECUTION_DOMAIN;
  const cluster = process.env["EXECUTION_CLUSTER"]?.trim() || PRIMARY_CLUSTER;
  // The trading account is the signer's public key. The authorizer refuses requests for any other.
  const signerAccount = process.env["SIGNER_PUBLIC_KEY"]?.trim() || null;
  const namedAccount = process.env["EXECUTION_ACCOUNT"]?.trim() || null;
  if (signerAccount && namedAccount && signerAccount !== namedAccount) {
    throw new Error("execution account and signer disagree");
  }
  const account = namedAccount || signerAccount;
  if (executionDomain.length === 0 || executionDomain.length > 80) {
    throw new Error("execution domain is not configured");
  }
  if (cluster.length === 0 || cluster.length > 80) {
    throw new Error("execution cluster is not configured");
  }
  if (account !== null && account.length > 64) {
    throw new Error("execution account is not configured");
  }
  return { executionDomain, cluster, account };
}

export function exposureKey(input: {
  executionDomain: string;
  cluster: string;
  account: string;
  mint: string;
}): string {
  return `${input.executionDomain}\0${input.cluster}\0${input.account}\0${input.mint}`;
}
