import { inspect } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  ApiError,
  parseUpstream,
  classifyStatus,
  isOutage,
  redact,
  secret,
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

// An input schema rejecting an upstream value (Tenrai changed a field's type) is the upstream
// answering unusably — bad_response, an outage the fallback and a cached copy may cover. This
// server's own mistakes can't reach parseUpstream: shapers run after it, and registerTools'
// outputSchema check reports theirs as internal (spec.test.ts).
test("parseUpstream: anything the schema rejects is the upstream's bad_response", () => {
  const schema = z.looseObject({ score: z.number() });
  assert.deepEqual(parseUpstream(schema, { score: 8.75 }, "Tenrai"), { score: 8.75 });
  assert.throws(
    () => parseUpstream(schema, { score: "8.75" }, "Tenrai"),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "bad_response" &&
      isOutage(err) &&
      /from Tenrai: score:/.test(err.message),
  );
  assert.equal(isOutage(new Error("bug")), false);
});

// By value: a registered credential is masked in whatever encoding surrounds it, and nothing else
// is touched (no guessing from key names, so prose and diagnostics stay readable).
test("redact masks a registered credential in any encoding, and only it", () => {
  const token = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.tok-123_secret";
  secret(token, "short"); // too short to register: it would mask ordinary words
  const shapes = [
    `access_token=${token}&v=1`,
    `refresh_token = "${token}"`,
    JSON.stringify({ access_token: token }),
    JSON.stringify({ m: JSON.stringify({ m: JSON.stringify({ refresh_token: token }) }) }),
    inspect(new Error("x", { cause: { body: JSON.stringify({ refresh_token: token }) } })),
    inspect({ "x-mal-client-id": token, other: `a'b"${token}` }),
  ];
  for (const s of shapes) assert.ok(!redact(s).includes(token), s);
  assert.equal(redact("refresh_token: is missing; short"), "refresh_token: is missing; short");
  assert.equal(redact("Authorization: Bearer abc.def-123=="), "Authorization: Bearer ***");
});
