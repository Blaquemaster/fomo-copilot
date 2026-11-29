import { describe, expect, it } from "vitest";

import { decideAt, replaySchedule, visibleFacts } from "../evaluation/logicalReplay.js";
import { claimWork, recoverExecution } from "./recovery.js";

describe("recovery", () => {
  it("keeps an uncertain reservation when two workers race or a lease expires", () => {
    expect(
      claimWork({ holder: "a", workerId: "b", leaseExpired: false, outcome: "ambiguous" }),
    ).toEqual({ ok: false, reason: "other_worker", releaseReservation: false });
    expect(
      claimWork({ holder: "a", workerId: "a", leaseExpired: true, outcome: "ambiguous" }),
    ).toMatchObject({ ok: false, releaseReservation: false });
  });

  it("does not replace a lost submission or revoke a signed transaction after halt or expiry", () => {
    const lost = recoverExecution({
      stage: "submitted",
      mode: "open",
      outcome: "ambiguous",
      authorizationExpired: false,
      alreadySigned: true,
      alreadySubmitted: true,
    });
    expect(lost.releaseReservation).toBe(false);
    expect(lost.submitReplacement).toBe(false);
    expect(lost.keepSignature).toBe(true);
    expect(lost.keepSubmission).toBe(true);
    const halted = recoverExecution({
      stage: "signed",
      mode: "signing_halt",
      outcome: "none",
      authorizationExpired: false,
      alreadySigned: true,
      alreadySubmitted: true,
    });
    expect(halted.keepSignature).toBe(true);
    expect(halted.keepSubmission).toBe(true);
    expect(halted.admitNewEntry).toBe(false);
    const expired = recoverExecution({
      stage: "signed",
      mode: "open",
      outcome: "none",
      authorizationExpired: true,
      alreadySigned: true,
      alreadySubmitted: false,
    });
    expect(expired.admitNewEntry).toBe(false);
    expect(expired.keepSignature).toBe(true);
    expect(expired.submitReplacement).toBe(false);
    const refused = recoverExecution({
      stage: "failed",
      mode: "open",
      outcome: "rejected",
      authorizationExpired: false,
      alreadySigned: false,
      alreadySubmitted: false,
    });
    expect(refused.releaseReservation).toBe(true);
    expect(refused.submitReplacement).toBe(false);
    expect(refused.keepSignature).toBe(false);
    const paused = recoverExecution({
      stage: "reserved",
      mode: "entries_paused",
      outcome: "none",
      authorizationExpired: false,
      alreadySigned: false,
      alreadySubmitted: false,
    });
    expect(paused.admitNewEntry).toBe(false);
    expect(paused.releaseReservation).toBe(false);
  });
});

describe("logical replay", () => {
  it("hides later outcomes during warm-up and the scored window", () => {
    const start = Date.parse("2026-01-01T00:00:00Z");
    const schedule = replaySchedule(start);
    expect(schedule.scoredEnds - schedule.warmupEnds).toBe(60 * 24 * 60 * 60 * 1000);
    const facts = [
      {
        id: "admit",
        observedAt: schedule.warmupEnds,
        kind: "admission" as const,
        quoted: null,
        simulated: null,
        confirmed: null,
      },
      {
        id: "quote",
        observedAt: schedule.warmupEnds + 1_000,
        kind: "quote" as const,
        quoted: 10,
        simulated: 9,
        confirmed: null,
      },
      {
        id: "outcome",
        observedAt: schedule.outcomeDue,
        kind: "outcome" as const,
        quoted: null,
        simulated: null,
        confirmed: 8,
      },
    ];
    const during = decideAt({
      facts,
      clock: schedule.warmupEnds + 60_000,
      observedAt: schedule.warmupEnds,
      signedAt: schedule.warmupEnds + 61_000,
      confirmedAt: null,
    });
    expect(during.visibleIds).toEqual(["admit", "quote"]);
    expect(during.quoted).toBe(10);
    expect(during.simulated).toBe(9);
    expect(during.confirmed).toBeNull();
    expect(during.outcomeOutstanding).toBe(true);
    expect(during.observationToDecisionMs).toBe(60_000);
    expect(during.decisionToSignMs).toBe(1_000);
    expect(during.submissionToConfirmationMs).toBeNull();
    expect(during.provesEdge).toBe(false);
    const after = decideAt({
      facts,
      clock: schedule.outcomeDue,
      observedAt: schedule.warmupEnds,
      signedAt: schedule.outcomeDue,
      confirmedAt: schedule.outcomeDue + 2_000,
    });
    expect(after.confirmed).toBe(8);
    expect(after.outcomeOutstanding).toBe(false);
    expect(after.submissionToConfirmationMs).toBe(2_000);
    expect(visibleFacts(facts, start).map((fact) => fact.id)).toEqual([]);
  });
});
