/**
 * Tracks in-flight worker requests with an inactivity timeout.
 * Progress messages call `touch` to extend the deadline, so long jobs
 * that keep reporting progress never time out, while a dead worker
 * (no reply, no progress) rejects instead of hanging the UI forever.
 */
export class PendingRequests<T> {
  private entries = new Map<
    number,
    {
      resolve: (value: T) => void;
      reject: (reason: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private timeoutMs: number,
    private onTimeout: (requestId: number) => void,
  ) {}

  add(requestId: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.expire(requestId), this.timeoutMs);
      this.entries.set(requestId, { resolve, reject, timer });
    });
  }

  /** Reset the inactivity deadline (called on progress messages). */
  touch(requestId: number): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.expire(requestId), this.timeoutMs);
  }

  resolve(requestId: number, value: T): boolean {
    const entry = this.entries.get(requestId);
    if (!entry) return false;
    this.entries.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(value);
    return true;
  }

  reject(requestId: number, reason: Error): boolean {
    const entry = this.entries.get(requestId);
    if (!entry) return false;
    this.entries.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(reason);
    return true;
  }

  rejectAll(reason: Error): void {
    for (const [requestId, entry] of this.entries) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      this.entries.delete(requestId);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private expire(requestId: number): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    this.entries.delete(requestId);
    entry.reject(
      new Error(
        `The local processing worker did not respond for ${Math.round(this.timeoutMs / 1000)}s ` +
          "and was restarted. Any loaded sources were lost — please re-add your files.",
      ),
    );
    this.onTimeout(requestId);
  }
}
