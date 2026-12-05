export const EXIT_LEASE_MS = 120_000;
export const EXIT_RENEW_MS = 30_000;

export interface ExitClaim {
  workerId: string | null;
  generation: number;
  leasedUntil: number;
  signature: string | null;
}

export type ExitFence =
  | { ok: true; generation: number; leasedUntil: number; reconcileFirst: boolean; renew: boolean }
  | {
      ok: false;
      reason: "other_worker" | "lost_fence" | "reconcile_first";
      releaseInventory: false;
    };

/**
 * Lease time is the database clock. A stale generation cannot authorize, sign, or finalize.
 * Reclaiming a signed attempt reconciles it first. Lease expiry does not release inventory.
 */
export function fenceExit(input: {
  claim: ExitClaim | null;
  workerId: string;
  knownGeneration: number | null;
  now: number;
  phase: "authorize" | "sign" | "submit" | "finalize";
}): ExitFence {
  const claim = input.claim;
  if (claim === null) {
    return {
      ok: true,
      generation: 1,
      leasedUntil: input.now + EXIT_LEASE_MS,
      reconcileFirst: false,
      renew: false,
    };
  }
  const held = claim.leasedUntil > input.now && claim.workerId !== null;
  if (held && claim.workerId !== input.workerId) {
    return { ok: false, reason: "other_worker", releaseInventory: false };
  }
  if (
    input.knownGeneration !== null &&
    claim.workerId === input.workerId &&
    input.knownGeneration !== claim.generation
  ) {
    return { ok: false, reason: "lost_fence", releaseInventory: false };
  }
  const reclaim = !held || claim.workerId !== input.workerId;
  if (reclaim && claim.signature !== null) {
    return { ok: false, reason: "reconcile_first", releaseInventory: false };
  }
  const renew = !reclaim && claim.leasedUntil - input.now <= EXIT_LEASE_MS - EXIT_RENEW_MS;
  return {
    ok: true,
    generation: reclaim ? claim.generation + 1 : claim.generation,
    leasedUntil: input.now + EXIT_LEASE_MS,
    reconcileFirst: false,
    renew,
  };
}
