import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../lib/rateLimit.ts";

// Small windows keep the test fast while exercising the real timing logic.
async function timeAcquires(limiter: RateLimiter, n: number): Promise<number[]> {
  const start = Date.now();
  const stamps: number[] = [];
  for (let i = 0; i < n; i += 1) {
    await limiter.acquire();
    stamps.push(Date.now() - start);
  }
  return stamps;
}

test("no rules and zero interval imposes no delay", async () => {
  const stamps = await timeAcquires(new RateLimiter(0), 5);
  assert.ok(stamps[4]! < 30, `expected near-instant, got ${stamps[4]}ms`);
});

test("min interval spaces consecutive acquisitions", async () => {
  const stamps = await timeAcquires(new RateLimiter(40), 3);
  assert.ok(stamps[1]! >= 35, `2nd should wait ~40ms, got ${stamps[1]}ms`);
  assert.ok(stamps[2]! >= 75, `3rd should wait ~80ms, got ${stamps[2]}ms`);
});

test("a sliding window caps a burst beyond its limit", async () => {
  // Allow 3 per 100ms window, no min interval: the 4th must wait for the
  // first to fall out of the window (~100ms).
  const limiter = new RateLimiter(0, [{ limit: 3, windowMs: 100 }]);
  const stamps = await timeAcquires(limiter, 4);
  assert.ok(stamps[2]! < 30, `first 3 should burst, got ${stamps[2]}ms`);
  assert.ok(stamps[3]! >= 90, `4th should wait for the window, got ${stamps[3]}ms`);
});

test("first acquisition never waits, even when the clock starts at/near the epoch", async (t) => {
  // Regression: #delayUntilAllowed used to compare against a `#lastStart = 0`
  // sentinel, silently relying on Date.now() always being far from 0 — true
  // for any real clock, but not for one mocked to start at 0. Mock only Date
  // (not setTimeout) and measure REAL elapsed time via performance.now()
  // (unaffected by the Date mock): if the bug were back, the first acquire()
  // would await a genuine ~40ms setTimeout, which this would catch.
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const limiter = new RateLimiter(40);
  const realStart = performance.now();
  await limiter.acquire();
  const realElapsed = performance.now() - realStart;
  assert.ok(realElapsed < 20, `first acquisition should not really wait, took ${realElapsed}ms`);
});

test("the window counts from the oldest request still inside it", async () => {
  // Requests at ~0, ~60 and ~120ms with a 3-per-200ms rule: the 4th may go once the one at 0
  // leaves the window (~200ms), not once the one at 60 does (~260ms).
  const limiter = new RateLimiter(0, [{ limit: 3, windowMs: 200 }]);
  const start = Date.now();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  await limiter.acquire();
  await pause(60);
  await limiter.acquire();
  await pause(60);
  await limiter.acquire();
  await limiter.acquire();
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 190 && elapsed < 245, `4th should go at ~200ms, went at ${elapsed}ms`);
});

// Cancelled while it waits out the interval: the wait ends at once, and the turn is given away
// unused (no slot recorded), so the next caller waits only what remains of the first interval.
test("a waiter cancelled in the queue gives its turn away unused", async () => {
  const limiter = new RateLimiter(200);
  await limiter.acquire(); // the next acquisition must wait ~200ms
  const cancelled = new AbortController();
  const queued = limiter.acquire(cancelled.signal);
  await new Promise((r) => setTimeout(r, 30)); // it is now inside its wait
  const abortedAt = Date.now();
  cancelled.abort();
  await queued;
  assert.ok(Date.now() - abortedAt < 50, `the cancelled wait took ${Date.now() - abortedAt}ms`);
  const start = Date.now();
  await limiter.acquire();
  // ~170ms expected; a second full interval would be ~370ms, so 300ms separates them on a slow CI.
  assert.ok(
    Date.now() - start < 300,
    `no extra interval for the unused turn, got ${Date.now() - start}ms`,
  );
});
