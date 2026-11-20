// Serializes calls and spaces them to respect both a minimum interval and any
// number of sliding-window limits (e.g. Tenrai's documented 4 req/s AND 120
// req/min public limits — see api.tenrai.org/llms.txt "Auth & Rate Limits"). A
// single min-interval can satisfy the per-second cap but not the per-minute
// one, so the window rules are what keep sustained traffic under the
// published ceiling.
//
// Acquisitions are ordered through a tail-promise chain, so only one runs at a
// time and the window bookkeeping stays consistent. In-flight network time still
// overlaps because acquire() resolves before the request itself runs.

export interface RateRule {
  /** Max granted acquisitions allowed within any `windowMs` span. */
  limit: number;
  windowMs: number;
}

export class RateLimiter {
  readonly #minIntervalMs: number;
  readonly #rules: RateRule[];
  readonly #maxWindowMs: number;
  // Ascending timestamps of granted acquisitions, pruned to the largest window.
  readonly #history: number[] = [];
  #tail: Promise<void> = Promise.resolve();
  // `null` is an explicit "no acquisition has happened yet" sentinel — not a
  // reliance on real Date.now() always being far from 0 (true for any real
  // clock, but not for one mocked to start at/near the epoch in tests).
  #lastStart: number | null = null;

  constructor(minIntervalMs: number, rules: RateRule[] = []) {
    this.#minIntervalMs = Math.max(0, minIntervalMs);
    this.#rules = rules;
    this.#maxWindowMs = rules.reduce((max, r) => Math.max(max, r.windowMs), 0);
  }

  /** Resolves when the caller is allowed to proceed. A caller whose `signal` aborts while it
   *  waits gives its turn away unused: no slot is recorded and the next waiter moves up. (The
   *  caller stops waiting through its own raceAbort; this only keeps the turn from being spent.) */
  acquire(signal?: AbortSignal): Promise<void> {
    const prev = this.#tail;
    const { promise, resolve: release } = Promise.withResolvers<void>();
    this.#tail = promise;

    return prev.then(async () => {
      try {
        const wait = this.#delayUntilAllowed();
        if (wait > 0 && !signal?.aborted) await delay(wait, signal);
        if (signal?.aborted) return;
        const now = Date.now();
        this.#lastStart = now;
        this.#record(now);
      } finally {
        // Release the next waiter's gate; the spacing above keeps them in line.
        release();
      }
    });
  }

  /** Earliest delay (ms) before another acquisition stays within every limit. */
  #delayUntilAllowed(): number {
    const now = Date.now();
    let until = this.#lastStart !== null ? this.#lastStart + this.#minIntervalMs : 0;
    for (const rule of this.#rules) {
      if (this.#history.length < rule.limit) continue;
      // Once the `limit`-th most recent request leaves the window, there is
      // room for one more. Stale entries land in the past and drop out via max.
      const nth = this.#history[this.#history.length - rule.limit]!;
      until = Math.max(until, nth + rule.windowMs);
    }
    return Math.max(0, until - now);
  }

  #record(ts: number): void {
    this.#history.push(ts);
    const cutoff = ts - this.#maxWindowMs;
    let stale = 0;
    while (stale < this.#history.length && this.#history[stale]! <= cutoff) stale += 1;
    if (stale > 0) this.#history.splice(0, stale);
  }
}

/** Waits `ms`, or less if `signal` aborts first (resolving, not rejecting: acquire() checks). */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}
