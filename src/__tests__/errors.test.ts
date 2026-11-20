import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  ApiError,
  parseUpstream,
  classifyStatus,
  isOutage,
  redact,
  type ApiErrorCode,
} from "../lib/errors.ts";

test("classifyStatus maps HTTP codes to error codes", () => {
  assert.equal(classifyStatus(401), "unauthorized");
  assert.equal(classifyStatus(403), "forbidden");
  assert.equal(classifyStatus(404), "not_found");
  assert.equal(classifyStatus(422), "bad_request");
  assert.equal(classifyStatus(429), "rate_limited");
  assert.equal(classifyStatus(503), "server_error");
  assert.equal(classifyStatus(418), "unknown");
});

// One table decides retry, fallback and stale cache (errors.ts KIND); these pin its meaning.
test("retryable and outage follow each code's kind", () => {
  const kind = (code: ApiErrorCode) => {
    const err = new ApiError({ code, message: code });
    return { retryable: err.retryable, outage: isOutage(err) };
  };
  for (const code of ["rate_limited", "server_error", "network", "timeout"] as const) {
    assert.deepEqual(kind(code), { retryable: true, outage: true }, code);
  }
  assert.deepEqual(kind("bad_response"), { retryable: false, outage: true });
  for (const code of [
    "unauthorized",
    "forbidden",
    "not_found",
    "not_modified",
    "bad_request",
    "cancelled",
    "unknown",
  ] as const) {
    assert.deepEqual(kind(code), { retryable: false, outage: false }, code);
  }
  assert.equal(new ApiError({ code: "network", message: "x", retryable: false }).retryable, false);
  assert.equal(isOutage(new Error("x")), false);
});

test("redact removes bearer tokens and credential params", () => {
  assert.equal(redact("Authorization: Bearer abc.def-123=="), "Authorization: Bearer ***");
  assert.match(redact("grant&refresh_token=SECRET&x=1"), /refresh_token=\*\*\*/);
  assert.ok(!redact("client_secret=zzz999").includes("zzz999"));
  assert.ok(!redact("access_token=TOK").includes("TOK"));
});

test("redact removes JSON-style credential fields", () => {
  assert.ok(!redact('{"client_secret":"SECRET123"}').includes("SECRET123"));
  assert.ok(!redact('{"access_token":"TOK","refresh_token":"REF"}').includes("TOK"));
  assert.ok(!redact('{"access_token":"TOK","refresh_token":"REF"}').includes("REF"));
});

test("redact removes the PKCE code_verifier and the X-MAL-CLIENT-ID header", () => {
  assert.ok(!redact("grant&code_verifier=VERIF123&x=1").includes("VERIF123"));
  assert.ok(!redact('{"code_verifier":"VERIF123"}').includes("VERIF123"));
  assert.equal(redact("X-MAL-CLIENT-ID: mycid123"), "X-MAL-CLIENT-ID: ***");
  // A bare `code` field is intentionally kept readable — it collides with the
  // ubiquitous diagnostic `code` (e.g. a Node error code) that logs need.
  assert.match(redact('{"code":"E_FAIL"}'), /"code":"E_FAIL"/);
});

test("ApiError carries an optional hint that defaults to undefined", () => {
  const plain = new ApiError({ code: "server_error", message: "boom" });
  assert.equal(plain.hint, undefined);

  const hinted = new ApiError({
    code: "server_error",
    message: "boom",
    hint: "client_id_would_help",
  });
  assert.equal(hinted.hint, "client_id_would_help");
});

// A shaper's schema rejecting an upstream value (Tenrai changed a field's type) is the upstream
// answering unusably — bad_response, an outage the fallback and a cached copy may cover. A key
// the strict schema doesn't know can only come from the shaper itself: our drift, so it stays a
// ZodError and reports as internal instead of hiding behind the fallback.
test("parseUpstream: a rejected value is bad_response; an unknown key stays our bug", () => {
  const schema = z.strictObject({ score: z.number() });
  assert.deepEqual(parseUpstream(schema, { score: 8.75 }, "Tenrai"), { score: 8.75 });
  assert.throws(
    () => parseUpstream(schema, { score: "8.75" }, "Tenrai"),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "bad_response" &&
      isOutage(err) &&
      /from Tenrai: score:/.test(err.message),
  );
  assert.throws(
    () => parseUpstream(schema, { score: 8.75, emitted_by_shaper: 1 }, "Tenrai"),
    (err: unknown) => err instanceof z.ZodError && !isOutage(err),
  );
  assert.equal(isOutage(new Error("bug")), false);
});
