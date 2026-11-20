import { test } from "node:test";
import assert from "node:assert/strict";
import { SingleFlight } from "../lib/singleflight.ts";
import { ApiError } from "../lib/errors.ts";

const isCancelled = (err: unknown) => err instanceof ApiError && err.code === "cancelled";

/** A run that resolves when told to, recording the signal it got. */
function controllable() {
  const { promise, resolve } = Promise.withResolvers<string>();
  const runs: AbortSignal[] = [];
  const fn = (signal: AbortSignal) => {
    runs.push(signal);
    return promise;
  };
  return { fn, runs, finish: resolve };
}

test("concurrent callers share one run", async () => {
  const flights = new SingleFlight<string>();
  const { fn, runs, finish } = controllable();
  const a = flights.run("k", fn);
  const b = flights.run("k", fn);
  finish("v");
  assert.deepEqual(await Promise.all([a, b]), ["v", "v"]);
  assert.equal(runs.length, 1);
});

test("the run is aborted only when its last waiter cancels", async () => {
  const flights = new SingleFlight<string>();
  const { fn, runs, finish } = controllable();
  const x = new AbortController();
  const y = new AbortController();
  const a = flights.run("k", fn, x.signal);
  const b = flights.run("k", fn, y.signal);
  x.abort();
  await assert.rejects(a, isCancelled);
  assert.equal(runs[0]!.aborted, false);
  y.abort();
  await assert.rejects(b, isCancelled);
  assert.equal(runs[0]!.aborted, true);
  finish("late"); // a run that ignores its signal settles into nobody's hands, unhandled-free
});

test("a caller without a signal keeps the run alive to the end", async () => {
  const flights = new SingleFlight<string>();
  const { fn, runs, finish } = controllable();
  const x = new AbortController();
  const a = flights.run("k", fn, x.signal);
  const pinned = flights.run("k", fn);
  x.abort();
  await assert.rejects(a, isCancelled);
  assert.equal(runs[0]!.aborted, false);
  finish("v");
  assert.equal(await pinned, "v");
});

test("after a run is aborted, the next caller starts a fresh one", async () => {
  const flights = new SingleFlight<string>();
  const x = new AbortController();
  const first = flights.run("k", () => new Promise<string>(() => {}), x.signal);
  x.abort();
  await assert.rejects(first, isCancelled);
  assert.equal(await flights.run("k", async () => "fresh"), "fresh");
});

test("an already-cancelled caller starts nothing", async () => {
  const flights = new SingleFlight<string>();
  let started = false;
  const x = new AbortController();
  x.abort();
  await assert.rejects(
    flights.run(
      "k",
      async () => {
        started = true;
        return "v";
      },
      x.signal,
    ),
    isCancelled,
  );
  assert.equal(started, false);
});
