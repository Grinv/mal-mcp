import { test } from "node:test";
import assert from "node:assert/strict";
import { TtlCache } from "../lib/cache.ts";
import { ApiError } from "../lib/errors.ts";
import { callNotes, note, type CallNotes } from "../lib/notes.ts";
import { callSignal } from "../lib/cancel.ts";

const outage = () => new ApiError({ code: "server_error", message: "upstream down" });

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("wrap caches and reuses the fresh value", async () => {
  const cache = new TtlCache<number>(60_000);
  let calls = 0;
  const compute = async () => {
    calls += 1;
    return 42;
  };
  assert.equal(await cache.wrap("k", compute), 42);
  assert.equal(await cache.wrap("k", compute), 42);
  assert.equal(calls, 1);
});

test("wrapStaleOnError serves the stale value when the upstream has an outage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const cache = new TtlCache<number>(1); // 1ms TTL → expires almost immediately
  await cache.wrapStaleOnError("k", async () => 1);
  t.mock.timers.tick(5);
  const v = await cache.wrapStaleOnError("k", async () => {
    throw outage();
  });
  assert.equal(v, 1);
});

// A 404 (or 400/401) is the upstream's answer: an old copy would contradict it. Before errors.ts
// KIND, any failure served the stale copy, so a deleted entry kept "existing".
test("wrapStaleOnError never serves stale data over an authoritative answer or a bug", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const cache = new TtlCache<number>(1);
  await cache.wrapStaleOnError("k", async () => 1);
  t.mock.timers.tick(5);
  for (const err of [
    new ApiError({ code: "not_found", message: "gone" }),
    new ApiError({ code: "bad_request", message: "bad" }),
    new Error("shaper bug"),
  ]) {
    await assert.rejects(
      () =>
        cache.wrapStaleOnError("k", async () => {
          throw err;
        }),
      (e: unknown) => e === err,
    );
  }
});

test("wrapStaleOnError stops serving a copy more than a day past expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const cache = new TtlCache<number>(1);
  await cache.wrapStaleOnError("k", async () => 1);
  t.mock.timers.tick(24 * 60 * 60 * 1000); // exactly a day past expiry: still served
  assert.equal(await cache.wrapStaleOnError("k", async () => Promise.reject(outage())), 1);
  t.mock.timers.tick(2);
  await assert.rejects(() => cache.wrapStaleOnError("k", async () => Promise.reject(outage())));
});

test("wrapStaleOnError rethrows when nothing was ever cached", async () => {
  const cache = new TtlCache<number>(60_000);
  await assert.rejects(() =>
    cache.wrapStaleOnError("missing", async () => {
      throw new Error("boom");
    }),
  );
});

test("wrap: concurrent calls on a cold key share one in-flight compute()", async () => {
  const cache = new TtlCache<number>(60_000);
  let calls = 0;
  const compute = async () => {
    calls += 1;
    await tick(5);
    return 7;
  };
  // Two callers race on the same key before either resolves.
  const [a, b] = await Promise.all([cache.wrap("k", compute), cache.wrap("k", compute)]);
  assert.equal(a, 7);
  assert.equal(b, 7);
  assert.equal(calls, 1); // only one real compute(), not two
  // A later, non-concurrent call still gets the (now cached) value without recomputing.
  assert.equal(await cache.wrap("k", compute), 7);
  assert.equal(calls, 1);
});

test("wrap: a failed in-flight compute() clears the slot so the next call retries", async () => {
  const cache = new TtlCache<number>(60_000);
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new Error("boom");
  };
  await assert.rejects(() => cache.wrap("k", failing));
  await assert.rejects(() => cache.wrap("k", failing));
  assert.equal(calls, 2); // second call retried, not stuck on a resolved rejection
});

test("wrapStaleOnError: concurrent calls on a cold key share one in-flight compute()", async () => {
  const cache = new TtlCache<number>(60_000);
  let calls = 0;
  const compute = async () => {
    calls += 1;
    await tick(5);
    return 9;
  };
  const [a, b] = await Promise.all([
    cache.wrapStaleOnError("k", compute),
    cache.wrapStaleOnError("k", compute),
  ]);
  assert.equal(a, 9);
  assert.equal(b, 9);
  assert.equal(calls, 1);
});

test("wrapStaleOnError: concurrent failures each independently fall back to the same stale value", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const cache = new TtlCache<number>(1); // 1ms TTL → expires almost immediately
  await cache.wrapStaleOnError("k", async () => 5);
  t.mock.timers.tick(5);
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw outage();
  };
  const [a, b] = await Promise.all([
    cache.wrapStaleOnError("k", failing),
    cache.wrapStaleOnError("k", failing),
  ]);
  assert.equal(a, 5);
  assert.equal(b, 5);
  assert.equal(calls, 1); // shared failure, not two independent upstream hits
});

test("set evicts the oldest entry once max size is exceeded", async () => {
  const cache = new TtlCache<number>(60_000, 2);
  await cache.wrap("a", async () => 1);
  await cache.wrap("b", async () => 2);
  await cache.wrap("c", async () => 3); // exceeds max=2 → evicts "a"
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b"), 2);
  assert.equal(cache.get("c"), 3);
});

test("ttl <= 0 disables caching", async () => {
  const cache = new TtlCache<number>(0);
  let calls = 0;
  const compute = async () => {
    calls += 1;
    return 1;
  };
  await cache.wrap("k", compute);
  await cache.wrap("k", compute);
  assert.equal(calls, 2);
});

test("a fallback answer is served but not cached; other notes are cached and replayed", async () => {
  const cache = new TtlCache<string>(60_000);
  let calls = 0;
  const fallback = async () => {
    calls += 1;
    note({ fallback: true });
    return `v${calls}`;
  };
  // A thinner fallback payload must not be pinned under the key for the whole TTL.
  const first: CallNotes = {};
  assert.equal(await callNotes.run(first, () => cache.wrapStaleOnError("k", fallback)), "v1");
  assert.deepEqual(first, { fallback: true });
  assert.equal(await cache.wrapStaleOnError("k", fallback), "v2");
  assert.equal(calls, 2);

  // A cached result still says what the fresh one said.
  await cache.wrapStaleOnError("p", async () => {
    note({ dropped: 2 });
    return "partial";
  });
  const hit: CallNotes = {};
  assert.equal(await callNotes.run(hit, () => cache.wrapStaleOnError("p", fallback)), "partial");
  assert.deepEqual(hit, { dropped: 2 });
});

test("a stale serve notes its age, and every deduped waiter gets the notes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const cache = new TtlCache<number>(1_000);
  await cache.wrapStaleOnError("k", async () => 1);
  t.mock.timers.tick(61_000);
  const a: CallNotes = {};
  assert.equal(
    await callNotes.run(a, () => cache.wrapStaleOnError("k", async () => Promise.reject(outage()))),
    1,
  );
  assert.deepEqual(a, { staleAgeMs: 61_000 });

  const x: CallNotes = {};
  const y: CallNotes = {};
  const compute = async () => {
    note({ dropped: 1 });
    return 2;
  };
  await Promise.all([
    callNotes.run(x, () => cache.wrapStaleOnError("d", compute)),
    callNotes.run(y, () => cache.wrapStaleOnError("d", compute)),
  ]);
  assert.deepEqual([x, y], [{ dropped: 1 }, { dropped: 1 }]);
});

test("a shared fetch lives while someone waits, and is aborted when the last one cancels", async () => {
  const cache = new TtlCache<number>(60_000);
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  let fetchSignal: AbortSignal | undefined;
  const compute = async () => {
    fetchSignal = callSignal.getStore(); // what HttpClient reads
    await gate;
    return 7;
  };
  const one = new AbortController();
  const a = callSignal.run(one.signal, () => cache.wrapStaleOnError("k", compute));
  const b = callSignal.run(new AbortController().signal, () =>
    cache.wrapStaleOnError("k", compute),
  );
  one.abort();
  await assert.rejects(a, (err: unknown) => err instanceof ApiError && err.code === "cancelled");
  assert.equal(fetchSignal?.aborted, false, "another caller still waits");
  open();
  assert.equal(await b, 7);
  assert.equal(cache.get("k"), 7);

  // A sole caller cancelling aborts the fetch itself (get_anime and every other cached read).
  const sole = new AbortController();
  const c = callSignal.run(sole.signal, () =>
    cache.wrapStaleOnError(
      "other",
      () => new Promise<number>(() => (fetchSignal = callSignal.getStore())),
    ),
  );
  sole.abort();
  await assert.rejects(c, (err: unknown) => err instanceof ApiError && err.code === "cancelled");
  assert.equal(fetchSignal?.aborted, true);
});
