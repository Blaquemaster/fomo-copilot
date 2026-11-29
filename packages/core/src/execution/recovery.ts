import type { RiskMode } from "./ledger.js";

export type CheckpointStage =
  "reserved" | "authorized" | "signed" | "submitted" | "confirmed" | "ambiguous" | "failed";

export interface RecoveryDecision {
  releaseReservation: boolean;
  submitReplacement: boolean;
  keepSignature: boolean;
  keepSubmission: boolean;
  admitNewEntry: boolean;
}

/**
 * The durable checkpoint is the truth after a crash. A stage that was only in
 * memory is replayed from the last written stage. Uncertain exposure stays reserved.
 * A signing halt does not erase a signature or a submission that already exists.
 */
export function recoverExecution(input: {
  stage: CheckpointStage;
  mode: RiskMode;
  outcome: "none" | "ambiguous" | "confirmed" | "rejected" | "partial" | "fee_only";
  authorizationExpired: boolean;
  alreadySigned: boolean;
  alreadySubmitted: boolean;
}): RecoveryDecision {
  const halt = input.mode === "signing_halt";
  const entriesClosed = input.mode === "entries_paused" || input.mode === "exits_only" || halt;
  const failed = input.stage === "failed" || input.outcome === "rejected";
  const uncertain =
    !failed &&
    (input.outcome === "ambiguous" || input.stage === "ambiguous" || input.stage === "submitted");
  const signedKept = input.alreadySigned && input.stage === "signed";
  const releaseReservation =
    input.outcome === "rejected" || input.outcome === "confirmed" || failed;
  return {
    releaseReservation: failed || (releaseReservation && !uncertain),
    submitReplacement:
      !failed &&
      !signedKept &&
      !uncertain &&
      !input.alreadySubmitted &&
      !halt &&
      input.outcome !== "partial",
    keepSignature: input.alreadySigned && !failed,
    keepSubmission: input.alreadySubmitted && !failed,
    admitNewEntry: !failed && !entriesClosed && !input.authorizationExpired,
  };
}

/** The second worker loses. An expired lease does not clear an uncertain reservation. */
export function claimWork(input: {
  holder: string | null;
  workerId: string;
  leaseExpired: boolean;
  outcome: "none" | "ambiguous" | "confirmed" | "rejected";
}): { ok: boolean; reason: string; releaseReservation: boolean } {
  if (input.holder !== null && input.holder !== input.workerId) {
    return { ok: false, reason: "other_worker", releaseReservation: false };
  }
  if (input.leaseExpired && (input.outcome === "ambiguous" || input.outcome === "none")) {
    return { ok: false, reason: "lease_expired_uncertain", releaseReservation: false };
  }
  return { ok: true, reason: "claimed", releaseReservation: input.outcome === "rejected" };
}
