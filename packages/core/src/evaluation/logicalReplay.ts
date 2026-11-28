import { EXPERIMENT_WINDOW_DAYS } from "../phasec/experimentProtocol.js";

export const REPLAY_WARMUP_DAYS = 7;
export const REPLAY_SCORED_DAYS = EXPERIMENT_WINDOW_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReplayFact {
  id: string;
  observedAt: number;
  kind: "admission" | "quote" | "outcome";
  quoted: number | null;
  simulated: number | null;
  confirmed: number | null;
}

export interface ReplayDecision {
  clock: number;
  visibleIds: string[];
  quoted: number | null;
  simulated: number | null;
  confirmed: number | null;
  outcomeOutstanding: boolean;
  observationToDecisionMs: number;
  decisionToSignMs: number;
  submissionToConfirmationMs: number | null;
  provesEdge: false;
}

/** Facts observed after the clock are invisible. Block time alone does not count. */
export function visibleFacts(facts: readonly ReplayFact[], clock: number): ReplayFact[] {
  return facts.filter((fact) => fact.observedAt <= clock);
}

export function decideAt(input: {
  facts: readonly ReplayFact[];
  clock: number;
  observedAt: number;
  signedAt: number;
  confirmedAt: number | null;
}): ReplayDecision {
  const visible = visibleFacts(input.facts, input.clock);
  const quote = [...visible].reverse().find((fact) => fact.kind === "quote");
  const outcome = visible.find((fact) => fact.kind === "outcome");
  const pendingOutcome = input.facts.some(
    (fact) => fact.kind === "outcome" && fact.observedAt > input.clock,
  );
  return {
    clock: input.clock,
    visibleIds: visible.map((fact) => fact.id),
    quoted: quote?.quoted ?? null,
    simulated: quote?.simulated ?? null,
    confirmed: outcome?.confirmed ?? null,
    outcomeOutstanding: pendingOutcome && !outcome,
    observationToDecisionMs: input.clock - input.observedAt,
    decisionToSignMs: input.signedAt - input.clock,
    submissionToConfirmationMs:
      input.confirmedAt === null ? null : input.confirmedAt - input.signedAt,
    provesEdge: false,
  };
}

export function replaySchedule(start: number): {
  warmupEnds: number;
  scoredEnds: number;
  outcomeDue: number;
} {
  const warmupEnds = start + REPLAY_WARMUP_DAYS * DAY_MS;
  const scoredEnds = warmupEnds + REPLAY_SCORED_DAYS * DAY_MS;
  return { warmupEnds, scoredEnds, outcomeDue: scoredEnds };
}
