import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiError, ToolError, type ApiErrorCode, secret } from "../lib/errors.ts";
import {
  jsonResult,
  PROBLEM_CODES,
  problemResult,
  PROBLEM_META_KEY,
  toProblem,
} from "../lib/result.ts";
import { recordingLogger, silentLogger } from "./helpers.ts";

// Spelled out, not imported: these URIs are a published contract, so the test
// pins them rather than following whatever the code computes.
const TYPE_BASE = "https://github.com/Grinv/mal-mcp/blob/main/docs/errors.md#";

describe("jsonResult", () => {
  test("carries both text and structuredContent", () => {
    const r = jsonResult({ a: 1 });
    assert.equal(r.isError, undefined);
    assert.deepEqual(r.structuredContent, { a: 1 });
    assert.match(r.content[0]!.text, /"a":1/); // compact, no pretty-print whitespace
  });

  test("sends an unset field as absent, not as a key holding undefined", () => {
    const r = jsonResult({ a: 1, b: undefined });
    assert.ok(!("b" in r.structuredContent!));
  });
});

describe("toProblem: ApiError", () => {
  test("produces an actionable detail and a stable type per error code", () => {
    const cases: [ApiErrorCode, RegExp][] = [
      ["unauthorized", /expired|login_mal/],
      ["forbidden", /denied access/i],
      ["not_found", /no matching resource/i],
      ["not_modified", /not changed/i],
      ["rate_limited", /rate-limiting/i],
      ["server_error", /returned an error/i],
      ["network", /network/i],
      ["timeout", /timed out/i],
      ["bad_request", /invalid/i],
      ["bad_response", /unreadable/i],
      ["unknown", /unexpected/i],
    ];
    for (const [code, re] of cases) {
      const p = toProblem(new ApiError({ code, message: "diagnostics only" }), silentLogger());
      assert.equal(p.type, TYPE_BASE + code);
      assert.match(p.detail, re);
      assert.doesNotMatch(p.detail, /diagnostics only/, `${code} leaked err.message`);
    }
  });

  test("quotes the upstream's reason (redacted), keeps the status and retryability", () => {
    secret("SECRET-TOKEN");
    const p = toProblem(
      new ApiError({
        code: "server_error",
        status: 503,
        retryable: true,
        message: "HTTP 503",
        upstreamReason: "maintenance, access_token=SECRET-TOKEN",
      }),
      silentLogger(),
    );
    assert.equal(
      p.detail,
      'The upstream service returned an error (503). Please retry later. The upstream said: "maintenance, access_token=***"',
    );
    assert.equal(p.retryable, true);
    assert.equal(p.upstream_status, 503);
  });

  test("says retry only when the failure is retryable", () => {
    const p = toProblem(new ApiError({ code: "bad_request", message: "x" }), silentLogger());
    assert.equal(p.retryable, false);
    assert.doesNotMatch(p.detail, /retry/i);
    assert.equal(p.upstream_status, undefined);
  });

  test("appends each hint's centrally-owned sentence", () => {
    const cases = [
      ["client_id_would_help", /MAL_CLIENT_ID/],
      ["fallback_also_failed", /fallback failed too/],
      ["refresh_token_rejected", /refresh token .* run login_mal/],
      ["no_login_in_progress", /No login is in progress/],
    ] as const;
    for (const [hint, re] of cases) {
      const p = toProblem(
        new ApiError({ code: "server_error", message: "x", hint }),
        silentLogger(),
      );
      assert.match(p.detail, re, hint);
    }
  });

  // bad_response is logged where it happens (lib/http.ts), since a fallback or a cached copy may
  // cover it and it then never reaches toProblem; logging it here too would double it.
  test("logs an unknown status's diagnostics, and leaves bad_response to the boundary", () => {
    for (const [code, logged] of [
      ["unknown", true],
      ["bad_response", false],
    ] as const) {
      const logger = recordingLogger();
      toProblem(new ApiError({ code, message: "shape: missing id" }), logger);
      assert.equal(
        logger.lines.some((l) => l.includes("shape: missing id")),
        logged,
        code,
      );
    }
  });
});

describe("toProblem: anything else", () => {
  test("is an internal error: logged in full, with a stable text", () => {
    const logger = recordingLogger();
    const p = toProblem(new Error("kaboom refresh_token=LEAKED"), logger);
    assert.equal(p.type, TYPE_BASE + "internal");
    assert.doesNotMatch(p.detail, /kaboom|LEAKED/);
    assert.match(p.detail, /server log/);
    assert.ok(
      logger.lines.some((l) => l.includes("kaboom") && l.includes("at ")),
      "stack logged",
    );
  });

  test("a thrown non-Error value is internal too", () => {
    const p = toProblem("plain string failure", silentLogger());
    assert.equal(p.type, TYPE_BASE + "internal");
  });
});

test("a ToolError becomes its own problem type with its own sentence", () => {
  const p = toProblem(new ToolError("invalid_arguments", "Provide a field."), silentLogger());
  assert.equal(p.type, TYPE_BASE + "invalid_arguments");
  assert.equal(p.title, "Invalid arguments");
  assert.equal(p.detail, "Provide a field.");
  assert.equal(p.retryable, false);
});

test("problemResult: the text is the detail, the problem rides in _meta", () => {
  const problem = toProblem(new ToolError("not_configured", "Set MAL_CLIENT_ID."), silentLogger());
  const r = problemResult(problem);
  assert.equal(r.isError, true);
  assert.equal(r.content[0]!.text, "Set MAL_CLIENT_ID.");
  assert.equal(r.structuredContent, undefined);
  assert.equal(PROBLEM_META_KEY, "io.github.Grinv.mal-mcp/problem");
  assert.deepEqual(r._meta, { [PROBLEM_META_KEY]: problem });
});

// Each problem's `type` URI points at docs/errors.md#<code>; a code without a
// section (or a section without a code) is a broken or dead link.
test("docs/errors.md has a section for exactly every problem type", () => {
  const doc = readFileSync(join(import.meta.dirname, "../../docs/errors.md"), "utf8");
  const sections = [...doc.matchAll(/^## (\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(sections.sort(), [...PROBLEM_CODES].sort());
});

// The general unauthorized advice suggests the very refresh-token setup that just failed.
test("a rejected refresh token's hint replaces the general unauthorized advice", () => {
  const p = toProblem(
    new ApiError({ code: "unauthorized", message: "x", hint: "refresh_token_rejected" }),
    silentLogger(),
  );
  assert.doesNotMatch(p.detail, /MAL_REFRESH_TOKEN/);
  assert.match(p.detail, /refresh token has expired or been revoked.*run login_mal/);
});
