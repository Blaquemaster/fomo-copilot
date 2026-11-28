import type { IngestRepository } from "@fomo/core";

/** Started by the ingestor loop. The live cap stays zero inside the sync. */
export async function runSocialMaintenance(input: {
  repo: IngestRepository;
  signal: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const wait = input.sleep ?? sleep;
  while (!input.signal.aborted) {
    await input.repo.syncSocialObservations(new Date());
    if (input.signal.aborted) return;
    await wait(15 * 60 * 1000, input.signal);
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
