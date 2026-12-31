// Worker startup resilience: a slow dev compile (especially in a VM) can
// take well over 20s to produce the worker bundle, and a single timeout
// must not brick the session. Startup retries with backoff before any
// error is surfaced to the user.
export const WORKER_START_TIMEOUT_MS = 45_000;
export const WORKER_START_RETRY_DELAYS_MS = [1_000, 3_000] as const;

export function workerStartError(): Error {
  return new Error(
    "The local processing worker could not start after several attempts. " +
    "Your documents and dataset are untouched — use Retry to try starting it again.",
  );
}

/** Delay before retry number `attempt` (0-based), or null when exhausted. */
export function retryDelayMs(attempt: number): number | null {
  return attempt < WORKER_START_RETRY_DELAYS_MS.length
    ? WORKER_START_RETRY_DELAYS_MS[attempt]
    : null;
}
