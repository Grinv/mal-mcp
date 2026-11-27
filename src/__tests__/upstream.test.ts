import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { lenientArray, lenientDate, opt } from "../lib/upstream.ts";
import { parseUpstream, ApiError } from "../lib/errors.ts";
import { callNotes, type CallNotes } from "../lib/notes.ts";

const item = z.looseObject({ mal_id: z.int().positive(), title: opt(z.string()) });

test("opt reads an explicit null as absent", () => {
  assert.deepEqual(item.parse({ mal_id: 1, title: null }), { mal_id: 1, title: undefined });
});

test("lenientArray leaves a malformed element out and notes it on the call", () => {
  const notes: CallNotes = {};
  const out = callNotes.run(notes, () =>
    parseUpstream(
      lenientArray(item),
      [{ mal_id: 1 }, { title: "no id" }, null, { mal_id: 2 }],
      "x",
    ),
  );
  assert.deepEqual(
    out.map((i) => i.mal_id),
    [1, 2],
  );
  assert.equal(notes.dropped, 2);
});

test("a response that fails to parse notes nothing it dropped on the way", () => {
  const schema = z.looseObject({ data: lenientArray(item), total: z.int() });
  const notes: CallNotes = {};
  assert.throws(
    () => callNotes.run(notes, () => parseUpstream(schema, { data: [{}], total: "x" }, "x")),
    (err: unknown) => err instanceof ApiError && err.code === "bad_response",
  );
  assert.equal(notes.dropped, undefined);
});

test("lenientDate reads an unparseable date as absent instead of failing", () => {
  const schema = z.looseObject({ date: lenientDate() });
  assert.equal(schema.parse({ date: "not-a-date" }).date, undefined);
  assert.equal(schema.parse({ date: null }).date, undefined);
  assert.equal(
    schema.parse({ date: "2024-01-02T00:00:00+00:00" }).date,
    "2024-01-02T00:00:00+00:00",
  );
});

// A dropped element counts once: the bad entries nested inside it must not be counted too
// (they used to be — `dropped: 3` for one entry left out).
test("lenientArray counts a dropped element once, not its nested drops", () => {
  const entry = z.looseObject({
    mal_id: z.int().positive(),
    genres: opt(lenientArray(z.looseObject({ name: z.string() }))),
  });
  const notes: CallNotes = {};
  const out = callNotes.run(notes, () =>
    lenientArray(entry).parse([{ mal_id: 1 }, { genres: [{ name: 5 }, { name: 6 }] }]),
  );
  assert.equal(out.length, 1);
  assert.deepEqual(notes, { dropped: 1 });

  // A kept element's own nested drops do count.
  const kept: CallNotes = {};
  callNotes.run(kept, () => lenientArray(entry).parse([{ mal_id: 1, genres: [{ name: 5 }] }]));
  assert.deepEqual(kept, { dropped: 1 });
});

// Every element malformed is systematic drift, not a few bad entries: with `floor` the response
// fails (bad_response at the boundary, so the fallback or a cached copy can cover it) instead of
// reading as an empty list. An honestly empty list still parses.
test("lenientArray with floor fails when every element is malformed, not when the list is empty", () => {
  const list = z.looseObject({ data: lenientArray(item, { floor: true }) });
  assert.throws(
    () => parseUpstream(list, { data: [{ mal_id: "1" }, { mal_id: "2" }] }, "anime"),
    (err: unknown) => err instanceof ApiError && err.code === "bad_response",
  );
  assert.deepEqual(parseUpstream(list, { data: [] }, "anime"), { data: [] });
  const partial = parseUpstream(list, { data: [{ mal_id: 1 }, { mal_id: "2" }] }, "anime");
  assert.equal(partial.data.length, 1);
});

// A drop is noted only where the shaper would have shown the element: past `shown` it costs the
// agent nothing, so "this result is incomplete" would be false.
test("lenientArray notes only drops the shaper would have shown", () => {
  const notesOf = (schema: z.ZodType, data: unknown) => {
    const notes: CallNotes = {};
    callNotes.run(notes, () => schema.parse(data));
    return notes;
  };
  const three = [{ mal_id: 1 }, { mal_id: 2 }, { mal_id: "bad" }];
  // Not news to the agent (no `dropped`), still drift for the operator log (`unshownDrops`).
  assert.deepEqual(notesOf(lenientArray(item, { shown: 2 }), three), { unshownDrops: 1 });
  assert.deepEqual(notesOf(lenientArray(item, { shown: 3 }), three), { dropped: 1 });
});

// No usable element means nothing to answer with, a lone element included: bad_response, so the
// fallback or a cached copy can answer instead of "empty, 1 entry left out".
test("lenientArray floor fails a list whose only element is malformed", () => {
  const list = z.looseObject({ data: lenientArray(item, { floor: true }) });
  assert.throws(
    () => parseUpstream(list, { data: [{ mal_id: "1" }] }, "anime"),
    (err: unknown) => err instanceof ApiError && err.code === "bad_response",
  );
});
