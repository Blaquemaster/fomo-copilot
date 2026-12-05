export const PRIMARY_COMPARISON = {
  population: "freshly graduated pools",
  venuePaths: 1,
  cohort: "frozen wallet list",
  control: "contemporaneous screened no-wallet",
  cashUsd: 20,
  entryDelaySec: 180,
  exit: "fixed 60 minutes",
  scaleOut: false,
  stop: false,
  takeProfit: false,
  social: false,
  worthwhileAdvantage: 0.05,
  endpointDays: 60,
  inferentialGoEnabled: false,
} as const;

export interface PrimaryRow {
  enrolled: boolean;
  filled: boolean;
  outcome: number | null;
}

export const EXECUTION_ASSUMPTIONS = {
  version: "2026-11-28.3",
  costBasis: "jupiter",
  latency: "measured_automated",
  sensitivities: ["fomo_fees", "entry_delay_180s"],
} as const;

export interface StageCoverage {
  stage: "trench" | "near_graduation" | "post_graduation" | "second_wave";
  buy: "available" | "unavailable" | "unknown";
  sell: "available" | "unavailable" | "unknown";
}

export function evaluationRunner(input: {
  assumptionsVersion: string;
  rows: readonly PrimaryRow[];
  coverage: readonly StageCoverage[];
}):
  | { scored: false; reason: "assumptions_version_mismatch" }
  | {
      scored: true;
      report: ReturnType<typeof primaryReport>;
      assumptions: typeof EXECUTION_ASSUMPTIONS;
      buyAndSellRecorded: boolean;
    } {
  if (input.assumptionsVersion !== EXECUTION_ASSUMPTIONS.version) {
    return { scored: false, reason: "assumptions_version_mismatch" };
  }
  return {
    scored: true,
    report: primaryReport(input.rows),
    assumptions: EXECUTION_ASSUMPTIONS,
    buyAndSellRecorded: input.coverage.every(
      (row) => row.buy !== "unknown" && row.sell !== "unknown",
    ),
  };
}

/**
 * Frozen-comparison membership is the frozen enrollment and its arm. A candidate-stage
 * mismatch is only a consistency failure. Labels, readiness, and a simulated run are not enrollment.
 */
export function inFrozenComparison(row: {
  stage: string | null;
  listVersion: string | null;
  policyVersion: string | null;
  readiness: string | null;
  candidateStage: string | null;
  enrollmentId: string | null;
  arm: string | null;
  enrolled: boolean;
}): boolean {
  const member =
    row.enrolled &&
    row.enrollmentId !== null &&
    (row.arm === "wallet" || row.arm === "control") &&
    row.stage === "post_graduation" &&
    row.listVersion === "v3" &&
    row.policyVersion === "2026-11-28.3";
  if (!member) return false;
  if (row.candidateStage !== null && row.candidateStage !== "post_graduation") return false;
  // Intention to treat: an enrollment with no executor decision yet (for example one recorded
  // during a signing halt) is still a member; its outcome stays unresolved.
  return (
    row.readiness === null || row.readiness === "ready" || row.readiness === "enrolled_unfilled"
  );
}

/**
 * A missing decision stays unresolved. A closed window finalizes an unfilled outcome only once
 * non-execution is established. An uncertain or signed attempt is never finalized as zero.
 * A terminal unfilled_paused enrollment stays that way.
 */
export function finalizedUnfilledState(input: {
  executionState: string | null;
  windowClosed: boolean;
  nonExecutionEstablished: boolean;
  uncertain: boolean;
}): string | null {
  if (input.uncertain) return "signing_unknown";
  if (input.executionState === "unfilled_paused") return "unfilled_paused";
  if (!input.windowClosed || !input.nonExecutionEstablished) return input.executionState;
  return input.executionState === "expired_unfilled" ? "expired_unfilled" : "expired_unfilled";
}

/** An unexecuted entry with no fee is zero. A fee is a loss. Uncertain execution stays unresolved. */
export function comparisonOutcome(input: { executionState: string | null; fee: number | null }): {
  enrolled: true;
  filled: false;
  outcome: number | null;
} {
  if (
    input.executionState === null ||
    input.executionState === "unresolved" ||
    input.executionState === "signing_unknown"
  ) {
    return { enrolled: true, filled: false, outcome: null };
  }
  if (input.fee !== null && input.fee > 0)
    return { enrolled: true, filled: false, outcome: -input.fee };
  if (input.executionState === "expired_unfilled" || input.executionState === "unfilled_paused") {
    return { enrolled: true, filled: false, outcome: 0 };
  }
  return { enrolled: true, filled: false, outcome: null };
}

export function primaryReport(rows: readonly PrimaryRow[]): {
  comparison: typeof PRIMARY_COMPARISON;
  enrolled: number;
  missing: number;
  mean: number | null;
} {
  const enrolled = rows.filter((row) => row.enrolled);
  const missing = enrolled.filter((row) => row.outcome === null).length;
  if (missing > 0) {
    return { comparison: PRIMARY_COMPARISON, enrolled: enrolled.length, missing, mean: null };
  }
  const scored = enrolled.filter((row) => row.outcome !== null);
  const mean =
    scored.length === 0
      ? null
      : scored.reduce((sum, row) => sum + (row.outcome ?? 0), 0) / scored.length;
  return { comparison: PRIMARY_COMPARISON, enrolled: enrolled.length, missing, mean };
}
