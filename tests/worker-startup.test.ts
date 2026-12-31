import { describe, expect, it } from "vitest";
import {
  WORKER_START_RETRY_DELAYS_MS,
  WORKER_START_TIMEOUT_MS,
  retryDelayMs,
  workerStartError,
} from "@/lib/worker/startup";

describe("worker startup resilience", () => {
  it("allows slow dev compiles instead of the old 20s hard fail", () => {
    expect(WORKER_START_TIMEOUT_MS).toBeGreaterThan(20_000);
  });
  it("retries with backoff, then exhausts", () => {
    expect(retryDelayMs(0)).toBe(WORKER_START_RETRY_DELAYS_MS[0]);
    expect(retryDelayMs(1)).toBe(WORKER_START_RETRY_DELAYS_MS[1]);
    expect(retryDelayMs(1)!).toBeGreaterThan(retryDelayMs(0)!);
    expect(retryDelayMs(2)).toBeNull();
    expect(retryDelayMs(99)).toBeNull();
  });
  it("final error offers retry, not a page reload", () => {
    expect(workerStartError().message).toContain("Retry");
    expect(workerStartError().message).not.toContain("Reload");
  });
});
