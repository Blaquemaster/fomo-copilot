export type AuthorizationNext =
  "reconcile" | "retry_same" | "durable_refusal" | "expired" | "usable" | "absent";

/**
 * A blockhash authorization expires at lastValidBlockHeight, not on a wall clock.
 * A missing recent-signature result is not proof the transaction never executed.
 * A signature, or a submission that might have landed, is reconciled before any replacement.
 */
export function nextAuthorization(input: {
  present: boolean;
  signature: string | null;
  submitted: boolean;
  signer: "none" | "refused" | "unknown" | "signed";
  consumed: boolean;
  invalidated: boolean;
  lastValidBlockHeight: number | null;
  currentBlockHeight: number | null;
}): AuthorizationNext {
  if (!input.present && input.signer === "none") return "absent";
  if (input.signature !== null || input.submitted || input.signer === "signed") return "reconcile";
  if (input.signer === "unknown") return "retry_same";
  if (input.signer === "refused") return "durable_refusal";
  if (
    input.lastValidBlockHeight !== null &&
    input.currentBlockHeight !== null &&
    input.currentBlockHeight > input.lastValidBlockHeight &&
    !input.consumed
  ) {
    return "expired";
  }
  if (input.invalidated) return "durable_refusal";
  if (input.consumed) return "reconcile";
  return "usable";
}

/** Consume and cancel are one update each. The loser sees the winner's row. */
export function competeAuthorization(input: {
  consumed: boolean;
  invalidated: boolean;
  action: "consume" | "cancel";
}): { consumed: boolean; invalidated: boolean; won: boolean } {
  if (input.action === "consume") {
    if (input.consumed || input.invalidated) return { ...input, won: false };
    return { consumed: true, invalidated: false, won: true };
  }
  if (input.consumed || input.invalidated) return { ...input, won: false };
  return { consumed: false, invalidated: true, won: true };
}
