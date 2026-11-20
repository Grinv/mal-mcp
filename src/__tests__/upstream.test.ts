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
