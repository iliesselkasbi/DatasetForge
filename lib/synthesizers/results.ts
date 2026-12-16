export class CustomEndpointDisabledError extends Error {
  constructor() {
    super("Custom endpoints are disabled on this server.");
  }
}

function isRateLimit(reason: unknown): boolean {
  const error = reason as { statusCode?: number; lastError?: { statusCode?: number } } | null;
  return error?.statusCode === 429 || error?.lastError?.statusCode === 429;
}

/** Keeps successful results and reports how many failed. */
export function summarize<T>(settled: PromiseSettledResult<T>[]) {
  const values: T[] = [];
  const reasons: unknown[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") values.push(result.value);
    else reasons.push(result.reason);
  }
  return { values, failed: reasons.length, status: reasons.some(isRateLimit) ? 429 : 502 };
}
