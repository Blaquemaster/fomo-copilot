export type QuantityKind = "quoted" | "simulated" | "confirmed";
export type AccountingLegKind = "attempt" | "fee" | "fill" | "correction";

export interface AccountingLeg {
  intentId: string;
  chainEventId: string | null;
  leg: AccountingLegKind;
  amount: number;
  quantityKind: QuantityKind;
}

export interface QuantitySet {
  quoted: number | null;
  simulated: number | null;
  confirmed: number | null;
}

export function emptyQuantities(): QuantitySet {
  return { quoted: null, simulated: null, confirmed: null };
}

/** A simulated amount is not a chain fill. Only a confirmed leg sets confirmed. */
export function recordQuantity(
  current: QuantitySet,
  kind: QuantityKind,
  amount: number,
): QuantitySet {
  if (kind === "quoted") return { ...current, quoted: amount };
  if (kind === "simulated") return { ...current, simulated: amount };
  return { ...current, confirmed: amount };
}

/**
 * Intent identity and chain-event identity stay separate.
 * One chain event may have several legs. A second fill for the same chain event is refused.
 * Deduplicating every leg by intent id, or every leg by signature, is refused by this rule.
 */
export function appendLeg(
  existing: readonly AccountingLeg[],
  next: AccountingLeg,
): { ok: true; legs: AccountingLeg[] } | { ok: false; reason: string } {
  if (next.chainEventId === null && next.leg !== "attempt") {
    return { ok: false, reason: "chain_event_required" };
  }
  const sameChainLeg =
    next.chainEventId !== null &&
    existing.some((row) => row.chainEventId === next.chainEventId && row.leg === next.leg);
  if (sameChainLeg) return { ok: false, reason: "duplicate_chain_leg" };
  const sameIntentAttempt =
    next.leg === "attempt" &&
    existing.some((row) => row.intentId === next.intentId && row.leg === "attempt");
  if (sameIntentAttempt) return { ok: false, reason: "duplicate_intent_attempt" };
  return { ok: true, legs: [...existing, next] };
}

/** A signing halt does not delete a signature or a submission that already happened. */
export function haltKeepsSubmitted(input: { signed: boolean; submitted: boolean }): {
  signatureKept: boolean;
  submissionKept: boolean;
} {
  return {
    signatureKept: input.signed,
    submissionKept: input.submitted,
  };
}

/**
 * One confirmed receipt writes one fill and its fee. A repeated delivery does not
 * add another fill. A lost response writes nothing and does not release the reservation.
 * A rejected transaction can still record the fee that was actually paid.
 */
export function applyReceipt(
  legs: readonly AccountingLeg[],
  receipt: {
    intentId: string;
    chainEventId: string;
    outcome: "confirmed" | "ambiguous" | "rejected";
    confirmedOut: number | null;
    fee: number;
  },
): { legs: AccountingLeg[]; releaseReservation: boolean } {
  if (receipt.outcome === "ambiguous") {
    return { legs: [...legs], releaseReservation: false };
  }
  let next = [...legs];
  if (receipt.fee > 0) {
    const fee = appendLeg(next, {
      intentId: receipt.intentId,
      chainEventId: receipt.chainEventId,
      leg: "fee",
      amount: receipt.fee,
      quantityKind: "confirmed",
    });
    if (fee.ok) next = fee.legs;
  }
  if (receipt.outcome === "confirmed" && receipt.confirmedOut !== null) {
    const fill = appendLeg(next, {
      intentId: receipt.intentId,
      chainEventId: receipt.chainEventId,
      leg: "fill",
      amount: receipt.confirmedOut,
      quantityKind: "confirmed",
    });
    if (fill.ok) next = fill.legs;
  }
  return {
    legs: next,
    releaseReservation: receipt.outcome === "confirmed" || receipt.outcome === "rejected",
  };
}

/** An expired lease does not clear a reservation that is still uncertain. */
export function expiredLeaseReleases(input: {
  outcome: "confirmed" | "rejected" | "ambiguous" | "expired";
}): boolean {
  return input.outcome === "rejected" || input.outcome === "expired";
}
