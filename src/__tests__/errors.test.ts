import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  ApiError,
  asApiError,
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

// A shaper's schema rejecting upstream data (Tenrai changed a field's type) is the upstream
// answering unusably, so the fallback and a cached copy may cover it; a plain Error stays a bug.
test("asApiError lifts a ZodError to bad_response and leaves other errors alone", () => {
  const zodErr = z.strictObject({ score: z.number() }).safeParse({ score: "8.75" }).error!;
  const lifted = asApiError(zodErr);
  assert.equal(lifted?.code, "bad_response");
  assert.equal(lifted?.cause, zodErr);
  assert.equal(isOutage(zodErr), true);
  const api = new ApiError({ code: "not_found", message: "x" });
  assert.equal(asApiError(api), api);
  assert.equal(asApiError(new Error("bug")), undefined);
  assert.equal(isOutage(new Error("bug")), false);
});
