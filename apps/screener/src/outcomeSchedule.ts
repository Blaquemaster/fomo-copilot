/** Execution observations must keep running even when a horizon batch is slow. */
export const EXECUTION_QUOTE_POLL_MS = 5_000;
export const HORIZON_QUOTE_POLL_MS = 20_000;

export function waitForOutcomeTick(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function runOutcomeSchedule(input: {
  signal: AbortSignal;
  execution: () => Promise<void>;
  horizons: () => Promise<void>;
  failed: (job: "execution" | "horizons") => void;
}): Promise<void> {
  async function loop(job: "execution" | "horizons", interval: number): Promise<void> {
    while (!input.signal.aborted) {
      try {
        await input[job]();
      } catch {
        if (!input.signal.aborted) input.failed(job);
      }
      await waitForOutcomeTick(interval, input.signal);
    }
  }
  await Promise.all([
    loop("execution", EXECUTION_QUOTE_POLL_MS),
    loop("horizons", HORIZON_QUOTE_POLL_MS),
  ]);
}

/** Bound both headers and body reads; never follow a quote request to a signing endpoint. */
export function boundedQuoteFetch(
  signal: AbortSignal,
  request: typeof fetch = fetch,
  reserve?: () => Promise<boolean>,
): typeof fetch {
  return async (input, init) => {
    signal.throwIfAborted();
    init?.signal?.throwIfAborted();
    // A failed/denied reservation never reaches the network; retries reserve again.
    if (reserve && !(await reserve())) throw new Error("quote collection budget refused");
    signal.throwIfAborted();
    init?.signal?.throwIfAborted();
    const signals = [signal, AbortSignal.timeout(10_000)];
    if (init?.signal) signals.push(init.signal);
    return request(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
  };
}
