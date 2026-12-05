import type { IngestRepository } from "@fomo/core";

/** Started by the ingestor loop. One pass per minute for the monitored universe. */
export async function runHistoryMaintenance(input: {
  repo: IngestRepository;
  signal: AbortSignal;
  /** PUMP_SUBSCRIBE_TRADES. Off means every minute is written as not observed. */
  tradesSubscribed: boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const wait = input.sleep ?? sleep;
  while (!input.signal.aborted) {
    await input.repo.syncMarketMinutes(new Date(), { tradesSubscribed: input.tradesSubscribed });
    if (input.signal.aborted) return;
    await wait(60_000, input.signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
