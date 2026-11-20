// guard() is the one net between a tool handler and the MCP protocol: nothing it
// wraps may ever throw past it. Exercised indirectly by every end-to-end tool test
// (tools.test.ts) for the ApiError/success paths — this file covers it directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guard } from "../tools/guard.ts";
import { ApiError } from "../lib/errors.ts";
import { jsonResult, PROBLEM_META_KEY, type Problem, type ToolResult } from "../lib/result.ts";
import { silentLogger, toolText } from "./helpers.ts";

const problemOf = (res: ToolResult) => (res._meta as Record<string, Problem>)[PROBLEM_META_KEY]!;

test("guard passes through a successful result unchanged", async () => {
  const res = await guard(() => Promise.resolve(jsonResult({ ok: true })), silentLogger());
  assert.equal(res.isError, undefined);
  assert.deepEqual(res.structuredContent, { ok: true });
});

test("guard converts a thrown ApiError into its problem", async () => {
  const res = await guard((): Promise<ToolResult> => {
    throw new ApiError({ code: "not_found", message: "no such anime" });
  }, silentLogger());
  assert.equal(res.isError, true);
  assert.match(toolText(res), /no matching resource/i);
  assert.equal(problemOf(res).detail, toolText(res));
});

test("guard turns any other throw, even a non-Error, into an internal problem", async () => {
  for (const thrown of [new Error("kaboom"), "plain string failure"]) {
    const res = await guard((): Promise<ToolResult> => {
      throw thrown;
    }, silentLogger());
    assert.equal(res.isError, true);
    assert.match(problemOf(res).type, /#internal$/);
    assert.doesNotMatch(toolText(res), /kaboom|plain string/);
  }
});
