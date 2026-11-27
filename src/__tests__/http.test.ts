import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { HttpClient } from "../lib/http.ts";
import { ApiError } from "../lib/errors.ts";
import { callSignal } from "../lib/cancel.ts";
import { callNotes, type CallNotes } from "../lib/notes.ts";
import { lenientArray } from "../lib/upstream.ts";
import { recordingLogger, silentLogger, jsonResponse, mockFetch, installFetch } from "./helpers.ts";

const any = { schema: z.unknown() };
const ok = { schema: z.object({ ok: z.boolean() }) };

function client(extra: { retries?: number; timeoutMs?: number } = {}): HttpClient {
  return new HttpClient({ baseUrl: "https://example.test/api", logger: silentLogger(), ...extra });
}

test("getJson parses the body and sends a User-Agent + query params", async (t) => {
  const mock = mockFetch((_url) => jsonResponse({ ok: true }));
  installFetch(t, mock);
  const res = await client().getJson("thing", {
    ...ok,
    query: { q: "frieren", limit: 5, skip: undefined },
  });
  assert.equal(res.ok, true);
  assert.equal(mock.calls.length, 1);
  const call = mock.calls[0]!;
  assert.match(call.url, /q=frieren/);
  assert.match(call.url, /limit=5/);
  assert.ok(!call.url.includes("skip")); // undefined dropped
  const headers = call.init?.headers as Record<string, string>;
  assert.match(headers["User-Agent"] ?? "", /^mal-mcp\//);
});

test("a body the schema rejects is the upstream's bad_response, naming the request path", async (t) => {
  installFetch(
    t,
    mockFetch(() => jsonResponse({ ok: "yes" })),
  );
  await assert.rejects(
    () => client({ retries: 2 }).getJson("anime/1/full", ok),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, "bad_response");
      assert.match(err.message, /anime\/1\/full: ok:/);
      return true;
    },
  );
});

test("does not retry a 404 and maps it to not_found", async (t) => {
  const mock = mockFetch(() => jsonResponse({ error: "nope" }, { status: 404 }));
  installFetch(t, mock);
  await assert.rejects(
    () => client({ retries: 2 }).getJson("missing", any),
    (err: unknown) => err instanceof ApiError && err.code === "not_found",
  );
  assert.equal(mock.calls.length, 1);
});

test("surfaces an upstream's structured error message", async (t) => {
  const mock = mockFetch(() =>
    jsonResponse({ status: 500, type: "InternalException", message: "boom" }, { status: 500 }),
  );
  installFetch(t, mock);
  await assert.rejects(
    () => client({ retries: 0 }).getJson("oops", any),
    (err: unknown) => err instanceof ApiError && /boom/.test(err.message),
  );
});

test("retries a 5xx then succeeds", async (t) => {
  let n = 0;
  const mock = mockFetch(() => {
    n += 1;
    return n === 1 ? jsonResponse({ e: 1 }, { status: 500 }) : jsonResponse({ ok: true });
  });
  installFetch(t, mock);
  const res = await client({ retries: 1 }).getJson("flaky", ok);
  assert.equal(res.ok, true);
  assert.equal(mock.calls.length, 2);
});

test("honors Retry-After on 429", async (t) => {
  let n = 0;
  const mock = mockFetch(() => {
    n += 1;
    return n === 1
      ? jsonResponse({}, { status: 429, headers: { "retry-after": "0" } })
      : jsonResponse({ ok: true });
  });
  installFetch(t, mock);
  const res = await client({ retries: 1 }).getJson("limited", ok);
  assert.equal(res.ok, true);
  assert.equal(mock.calls.length, 2);
});

test("waits the exact Retry-After delay, not blind exponential backoff", async (t) => {
  let n = 0;
  const mock = mockFetch(() => {
    n += 1;
    // 50ms — well under the ~500ms first-attempt blind backoff, so a passing
    // test proves the hint drove the wait instead of being silently ignored.
    return n === 1
      ? jsonResponse({}, { status: 429, headers: { "retry-after": "0.05" } })
      : jsonResponse({ ok: true });
  });
  installFetch(t, mock);
  const start = Date.now();
  const res = await client({ retries: 1 }).getJson("limited", ok);
  const elapsed = Date.now() - start;
  assert.equal(res.ok, true);
  assert.ok(elapsed < 400, `expected the 50ms Retry-After hint to be honored, took ${elapsed}ms`);
});

test("throws ApiError when a 200 response body isn't valid JSON", async (t) => {
  const mock = mockFetch(
    () => new Response("not-json{", { status: 200, headers: { "content-type": "text/plain" } }),
  );
  installFetch(t, mock);
  await assert.rejects(
    () => client().getJson("thing", any),
    (err: unknown) =>
      err instanceof ApiError && err.code === "bad_response" && /invalid JSON/i.test(err.message),
  );
});

test("returns undefined for a 204 No Content response", async (t) => {
  const mock = mockFetch(() => new Response(null, { status: 204 }));
  installFetch(t, mock);
  const res = await client().getJson("thing", any);
  assert.equal(res, undefined);
});

test("falls back to the raw body when an error response isn't JSON", async (t) => {
  const mock = mockFetch(() => new Response("<html>Service Unavailable</html>", { status: 503 }));
  installFetch(t, mock);
  await assert.rejects(
    () => client({ retries: 0 }).getJson("oops", any),
    (err: unknown) => err instanceof ApiError && /Service Unavailable/.test(err.message),
  );
});

test("honors Retry-After given as an HTTP date rather than seconds", async (t) => {
  let n = 0;
  const mock = mockFetch(() => {
    n += 1;
    if (n === 1) {
      // HTTP dates only have whole-second precision, so Date.parse() can truncate up to ~999ms
      // off the intended offset (whenever Date.now() falls near a second boundary) — the offset
      // must survive that worst case and still land clearly above the assertion threshold below
      // (and clearly distinguishable from the ~500ms blind-backoff fallback).
      const retryAt = new Date(Date.now() + 3000).toUTCString();
      return jsonResponse({}, { status: 429, headers: { "retry-after": retryAt } });
    }
    return jsonResponse({ ok: true });
  });
  installFetch(t, mock);
  const start = Date.now();
  const res = await client({ retries: 1 }).getJson("limited", ok);
  const elapsed = Date.now() - start;
  assert.equal(res.ok, true);
  assert.equal(mock.calls.length, 2);
  // Comfortably above the ~500ms blind-backoff fallback: proves the parsed date, not a fallback,
  // drove the wait.
  assert.ok(elapsed >= 1200, `expected the HTTP-date Retry-After to be honored, took ${elapsed}ms`);
});

test("aborts on timeout and maps to a timeout error", async (t) => {
  const mock = mockFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  installFetch(t, mock);
  await assert.rejects(
    () => client({ retries: 0, timeoutMs: 30 }).getJson("slow", any),
    (err: unknown) => err instanceof ApiError && err.code === "timeout",
  );
});

test("a caller abort is propagated as a non-retryable error (no retries)", async (t) => {
  const mock = mockFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  installFetch(t, mock);
  const controller = new AbortController();
  const p = client({ retries: 3 }).getJson("x", { ...any, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(
    () => p,
    (err: unknown) =>
      err instanceof ApiError && err.code === "cancelled" && err.retryable === false,
  );
  assert.equal(mock.calls.length, 1); // not retried
});

test("times out while the response body is still streaming", { timeout: 5000 }, async (t) => {
  // fetch() settles as soon as the headers land, so a body that never finishes used to escape the
  // timeout entirely: the timer had already been cleared and the call hung forever with no error.
  const mock = mockFetch((_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () =>
          controller.error(new DOMException("aborted", "AbortError")),
        );
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  installFetch(t, mock);
  await assert.rejects(
    () => client({ retries: 0, timeoutMs: 30 }).getJson("stalled-body", any),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, "timeout");
      assert.equal(err.retryable, true);
      assert.equal(err.message, "Request timed out after 30ms");
      return true;
    },
  );
});

test("a caller abort during the body read stays non-retryable", { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  const mock = mockFetch((_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        init?.signal?.addEventListener("abort", () =>
          c.error(new DOMException("aborted", "AbortError")),
        );
      },
    });
    setTimeout(() => controller.abort(), 10);
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  installFetch(t, mock);
  await assert.rejects(
    () =>
      client({ retries: 0, timeoutMs: 5000 }).getJson("stalled-body", {
        ...any,
        signal: controller.signal,
      }),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, "cancelled");
      assert.equal(err.retryable, false);
      assert.equal(err.message, "Request cancelled by the caller");
      return true;
    },
  );
  assert.equal(mock.calls.length, 1);
});

test("returns undefined for an empty 200 body (some DELETEs answer that way)", async (t) => {
  installFetch(
    t,
    mockFetch(() => new Response("", { status: 200 })),
  );
  assert.equal(await client().getJson("thing", any), undefined);
});

test(
  "caps a huge Retry-After so one tool call can't stall for an hour",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    installFetch(
      t,
      mockFetch(() =>
        ++calls === 1
          ? jsonResponse({}, { status: 429, headers: { "retry-after": "3600" } })
          : jsonResponse({ ok: true }),
      ),
    );
    const pending = client({ retries: 1 }).getJson("thing", any);
    // 20 × 8s is far short of the hour asked for; only the cap lets the retry happen in time.
    for (let i = 0; i < 20 && calls < 2; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(8000);
    }
    assert.equal(calls, 2, "the retry should fire within the 8s cap");
    assert.deepEqual(await pending, { ok: true });
  },
);

// No client method passes a signal: the tool call's own (lib/cancel.ts) reaches every request.
test("the current tool call's signal aborts its request, and its retry backoff", async (t) => {
  const hanging = mockFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  installFetch(t, hanging);
  const call = new AbortController();
  const p = callSignal.run(call.signal, () => client().getJson("x", any));
  setTimeout(() => call.abort(), 5);
  await assert.rejects(p, (err: unknown) => err instanceof ApiError && err.code === "cancelled");

  // A 503 schedules a retry; cancelling during the backoff ends it without a second request.
  const failing = mockFetch(() => jsonResponse({}, { status: 503 }));
  installFetch(t, failing);
  const call2 = new AbortController();
  const started = Date.now();
  const p2 = callSignal.run(call2.signal, () => client({ retries: 2 }).getJson("x", any));
  setTimeout(() => call2.abort(), 20);
  await assert.rejects(p2, (err: unknown) => err instanceof ApiError && err.code === "cancelled");
  assert.equal(failing.calls.length, 1);
  assert.ok(Date.now() - started < 400, "stopped during the ~500ms backoff");
});

test("a tool call's cancellation never aborts a non-GET request", async (t) => {
  let aborted = false;
  const mock = mockFetch(async (_url, init) => {
    init?.signal?.addEventListener("abort", () => (aborted = true));
    await new Promise((r) => setTimeout(r, 20));
    return jsonResponse({ ok: true });
  });
  installFetch(t, mock);
  const call = new AbortController();
  const p = callSignal.run(call.signal, () =>
    client().requestJson("x", { ...any, method: "POST" }),
  );
  setTimeout(() => call.abort(), 5);
  assert.deepEqual(await p, { ok: true });
  assert.equal(aborted, false);
});

// A schema mismatch is logged where it happens: a fallback or a cached copy may cover it, and
// then nothing downstream ever reports which path and which fields failed.
test("a body that fails its schema is logged with its path and fields", async (t) => {
  installFetch(
    t,
    mockFetch(() => jsonResponse({ score: "8.75" })),
  );
  const logger = recordingLogger();
  const http = new HttpClient({ baseUrl: "https://example.test/api", logger });
  await assert.rejects(
    http.getJson("anime/1", { schema: z.looseObject({ score: z.number() }) }),
    (err: unknown) => err instanceof ApiError && err.code === "bad_response",
  );
  assert.ok(logger.lines.some((l) => l.includes("anime/1") && l.includes("score")));
});

// A body cut anywhere can hold a credential redact() no longer recognizes (a token without its
// closing quote), so invalid JSON is logged by size and kind, never by its text.
test("an invalid-JSON body is logged without its text", async (t) => {
  installFetch(
    t,
    mockFetch(
      () =>
        new Response('{"token_type":"Bearer","access_token":"SECRET-TOKEN-VALUE', { status: 200 }),
    ),
  );
  const logger = recordingLogger();
  const http = new HttpClient({ baseUrl: "https://example.test/api", logger });
  await assert.rejects(http.getJson("token", { schema: z.unknown() }));
  assert.ok(logger.lines.some((l) => l.includes("invalid JSON")));
  assert.ok(!logger.lines.some((l) => l.includes("SECRET-TOKEN")), "no body text in the log");
});

// Drops the shaper would cut anyway aren't news to the agent (no notice), but they are still
// drift for whoever runs the server: logged.
test("drops past `shown` are logged for the operator but not noted for the agent", async (t) => {
  installFetch(
    t,
    mockFetch(() => jsonResponse({ data: [{ id: 1 }, { id: "bad" }] })),
  );
  const logger = recordingLogger();
  const http = new HttpClient({ baseUrl: "https://example.test/api", logger });
  const notes: CallNotes = {};
  await callNotes.run(notes, () =>
    http.getJson("list", {
      schema: z.looseObject({ data: lenientArray(z.looseObject({ id: z.int() }), { shown: 1 }) }),
    }),
  );
  assert.equal(notes.dropped, undefined);
  assert.ok(logger.lines.some((l) => l.includes("left out 1 malformed entries of list")));
});

// A non-GET is never abandoned once sent, but one whose call was already cancelled isn't sent:
// it would change the user's data (a list update) for a call nobody waits on.
test("a non-GET from an already-cancelled call is not sent", async (t) => {
  const mock = mockFetch(() => jsonResponse({ ok: true }));
  installFetch(t, mock);
  const call = new AbortController();
  call.abort();
  await assert.rejects(
    callSignal.run(call.signal, () =>
      client().requestJson("x", { method: "PATCH", schema: z.unknown() }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "cancelled",
  );
  assert.equal(mock.calls.length, 0);
});

// Checked per attempt, not once: a cancel during the retry backoff stops the next PATCH too.
test("a non-GET retry is not sent after its call was cancelled during the backoff", async (t) => {
  const mock = mockFetch(() => jsonResponse({}, { status: 503 }));
  installFetch(t, mock);
  const call = new AbortController();
  const p = callSignal.run(call.signal, () =>
    client({ retries: 2 }).requestJson("x", { method: "PATCH", schema: z.unknown() }),
  );
  setTimeout(() => call.abort(), 20); // during the ~500ms backoff after the first 503
  await assert.rejects(p, (err: unknown) => err instanceof ApiError && err.code === "cancelled");
  assert.equal(mock.calls.length, 1, "the retry was not sent");
});
