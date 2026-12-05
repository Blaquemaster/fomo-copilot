/** Frozen entry timing. T0 is the original eligible decision and is never rewritten. */
export const ENTRY_DUE_MS = 180_000;
export const ENTRY_GRACE_MS = 60_000;
/** Authoritative entry deadline: the frozen enrollment's T0 plus four minutes. */
export const ENTRY_DEADLINE_MS = ENTRY_DUE_MS + ENTRY_GRACE_MS;

export interface EntryClock {
  t0: Date;
  due: Date;
  deadline: Date;
}

export function entryClock(t0: Date): EntryClock {
  const due = new Date(t0.getTime() + ENTRY_DUE_MS);
  return { t0, due, deadline: new Date(due.getTime() + ENTRY_GRACE_MS) };
}

export type EntryTiming =
  "open" | "scheduled" | "expired_unfilled" | "window_missing" | "exit_exempt";

/**
 * Entries need an explicit window. A missing T0 fails closed. Exits are not expired by it.
 * The entry is scheduled before it is due, signable from the due time through the deadline,
 * and expired after that.
 */
export function entryTiming(input: {
  purpose: "entry" | "exit";
  t0: Date | null;
  now: Date;
  configured: boolean;
}): EntryTiming {
  if (input.purpose === "exit") return "exit_exempt";
  if (!input.configured || input.t0 === null) return "window_missing";
  const clock = entryClock(input.t0);
  if (input.now.getTime() > clock.deadline.getTime()) return "expired_unfilled";
  if (input.now.getTime() < clock.due.getTime()) return "scheduled";
  return "open";
}
