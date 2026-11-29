// One row per edge case in AGENTS.md's "Policies and their edge cases" tables (cancellation's rows
// are tested where cancellation lives: http, cache, rateLimit, singleflight and mal tests). A new
// edge case is decided in that table first, then gets its row here.
import { inspect } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError, parseUpstream, redact, secret } from "../lib/errors.ts";
import { HttpClient } from "../lib/http.ts";
import { callNotes, type CallNotes } from "../lib/notes.ts";
import { lenientArray, responseList } from "../lib/upstream.ts";
import { toProblem } from "../lib/result.ts";
import { MalClient } from "../clients/mal.ts";
import { OfficialReadsClient } from "../clients/officialReads.ts";
import { withFallback } from "../clients/readFallback.ts";
import { rawPersonFullSchema } from "../lib/format.ts";
import { TokenStore, type TokenState } from "../lib/tokenStore.ts";
import { loadConfig } from "../config.ts";
import {
  connectServer,
  installFetch,
  jsonResponse,
  mockFetch,
  recordingLogger,
  silentLogger,
  toolText,
} from "./helpers.ts";

const entry = z.looseObject({
  mal_id: z.int().positive(),
  genres: lenientArray(z.looseObject({ name: z.string() })).optional(),
});
const list = z.looseObject({ data: responseList(entry) });
const isBadResponse = (err: unknown) => err instanceof ApiError && err.code === "bad_response";
function parsed(body: unknown): { out?: unknown; err?: unknown; notes: CallNotes } {
  const notes: CallNotes = {};
  try {
    return { out: callNotes.run(notes, () => parseUpstream(list, body, "anime")), notes };
  } catch (err) {
    return { err, notes };
  }
}

test("unreadable response: each row of the policy table", async (t) => {
  const http = new HttpClient({ baseUrl: "https://example.test", logger: silentLogger() });
  installFetch(
    t,
    mockFetch(() => new Response("<html>maintenance</html>", { status: 200 })),
  );
  await assert.rejects(http.getJson("anime", { schema: list }), isBadResponse, "body is not JSON");

  assert.ok(
    isBadResponse(parsed({ pagination: {} }).err),
    "a field always sent (`data`) is absent",
  );
  assert.ok(isBadResponse(parsed({ data: [{ mal_id: "1" }, { mal_id: "2" }] }).err), "none usable");
  assert.ok(isBadResponse(parsed({ data: [{ mal_id: "1" }] }).err), "none usable, one element");
  assert.deepEqual(parsed({ data: [] }).out, { data: [] }, "an empty list is a valid answer");
  const some = parsed({ data: [{ mal_id: 1 }, { mal_id: "2" }] });
  assert.equal((some.out as { data: unknown[] }).data.length, 1, "some malformed: kept answered");
  const nested = parsed({ data: [{ mal_id: 1, genres: [{ name: 5 }, { name: 6 }] }] });
  assert.deepEqual((nested.out as { data: unknown[] }).data, [{ mal_id: 1, genres: [] }]);
  assert.deepEqual(
    nested.notes,
    { dropped: 2 },
    "a nested list with all malformed: entry kept, noted",
  );
  assert.ok(
    isBadResponse(parsed({ data: [{ mal_id: -1 }] }).err),
    "a rejected value: bad_response",
  );
});

test("notices: each row of the policy table", () => {
  const notesOf = (schema: z.ZodType, data: unknown) => {
    const notes: CallNotes = {};
    callNotes.run(notes, () => schema.parse(data));
    return notes;
  };
  const items = [{ mal_id: 1 }, { mal_id: 2 }, { mal_id: "bad" }];
  assert.deepEqual(notesOf(lenientArray(entry), items), { dropped: 1 }, "a shown element dropped");
  assert.equal(
    notesOf(lenientArray(entry, { shown: 2 }), items).dropped,
    undefined,
    "past a fixed cap",
  );
  const droppedParent = [{ mal_id: 1 }, { genres: [{ name: 5 }, { name: 6 }] }];
  assert.deepEqual(
    notesOf(lenientArray(entry), droppedParent),
    { dropped: 1 },
    "nested in a dropped one",
  );
});

// MAL's refresh verdicts: recorded replies where MAL was observed, synthetic ones where the
// behaviour is ours (outages) or the RFC's (invalid_grant).
const recorded = (
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "mal-live.json"), "utf8")) as {
    responses: Record<string, { status: number; body: unknown }>;
  }
).responses;
const real = (name: string) => () =>
  jsonResponse(recorded[name]!.body, { status: recorded[name]!.status });
const VERDICTS: [label: string, reply: () => Response, dead: boolean, hint?: string][] = [
  [
    "invalid_grant (RFC 6749)",
    () => jsonResponse({ error: "invalid_grant" }, { status: 400 }),
    true,
  ],
  ["401 invalid_request (MAL's real reply)", real("token-refresh-garbage"), true],
  ["400 invalid_request (a malformed request, real)", real("token-refresh-malformed"), false],
  [
    "401 invalid_client (a wrong MAL_CLIENT_ID, real)",
    real("token-refresh-wrong-client"),
    false,
    "client_id_rejected",
  ],
  [
    "401 invalid_request, token issued under another Client ID (real)",
    real("token-refresh-other-client"),
    false,
    "refresh_token_other_client",
  ],
  [
    "the same said in the message, with no hint",
    () =>
      jsonResponse(
        { error: "invalid_request", message: "Token is not linked to client" },
        { status: 401 },
      ),
    false,
    "refresh_token_other_client",
  ],
  [
    "the same with no message (the hint alone decides)",
    () =>
      jsonResponse(
        { error: "invalid_request", hint: "Token is not linked to client" },
        { status: 401 },
      ),
    false,
    "refresh_token_other_client",
  ],
  ["5xx", () => jsonResponse({ error: "boom" }, { status: 503 }), false],
  [
    "network",
    () => {
      throw new TypeError("fetch failed");
    },
    false,
  ],
  ["bad_response (a 200 that isn't a token)", () => new Response("<html>", { status: 200 }), false],
  [
    "bad_response (a JSON 200 with no access_token)",
    () => jsonResponse({ token_type: "Bearer" }),
    false,
  ],
];
for (const [label, reply, dead, hint] of VERDICTS) {
  test(`refresh token verdict: ${label} -> ${dead ? "dead" : "kept"}`, async (t) => {
    const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
    t.after(() => rmSync(storePath, { force: true }));
    const store = new TokenStore(storePath, silentLogger());
    store.save({ accessToken: "old", refreshToken: "R", expiresAt: 0 });
    const logger = recordingLogger();
    installFetch(
      t,
      mockFetch((url) =>
        url.includes("/oauth2/token")
          ? reply()
          : jsonResponse({ error: "invalid_token" }, { status: 401 }),
      ),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "cid", MAL_REFRESH_TOKEN: "R", HTTP_RETRIES: "0" }),
      logger,
      store,
    );
    const err = await client.getMyUserInfo().then(
      () => undefined,
      (e: unknown) => e,
    );
    const stored = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(stored.refreshToken, dead ? "" : "R");
    assert.equal(stored.accessToken, dead ? "" : "old", "the access token goes with a dead one");
    // Attached by malAuth, except client_id_rejected: toProblem derives that from the facts.
    const attached = dead
      ? "refresh_token_rejected"
      : hint === "client_id_rejected"
        ? undefined
        : hint;
    assert.equal((err as ApiError).hint, attached);
    if (hint === "client_id_rejected") {
      assert.match(toProblem(err, silentLogger()).detail, /doesn't recognize MAL_CLIENT_ID/);
    }
    if (hint === "refresh_token_other_client") {
      assert.match(toProblem(err, silentLogger()).detail, /issued for a different MAL_CLIENT_ID/);
    }
    // Ending the login is never silent: the emptied store now outranks any env token.
    assert.equal(
      logger.lines.some((l) => l.includes(`; cleared ${storePath}`)),
      dead,
    );
    // MAL's diagnosis stays in the log (the real dead-token reply carries one).
    if (label.startsWith("401 invalid_request (MAL's real reply)")) {
      assert.ok(logger.lines.some((l) => l.includes("(Cannot decrypt the refresh token)")));
    }
  });
}

// The dead-verdict warning never claims "cleared" for a save that failed, and doesn't guess what a
// restart will find: it says where the refused token may still be (the file, the env).
for (const [label, hadFile, envToken] of [
  ["a token file that couldn't be emptied", true, "R"],
  ["no token file, and none could be written", false, "R"],
  ["a token file that couldn't be emptied, refused token not the env one", true, "R-env-spent"],
] as const) {
  test(
    `logs: a dead verdict with ${label} says where the refused token may remain`,
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (t) => {
      const dir = join(tmpdir(), `mal-mcp-policy-${randomUUID()}`);
      mkdirSync(dir);
      t.after(() => {
        chmodSync(dir, 0o700);
        rmSync(dir, { recursive: true, force: true });
      });
      const storePath = join(dir, "tokens.json");
      if (hadFile) {
        new TokenStore(storePath, silentLogger()).save({
          accessToken: "old",
          refreshToken: "R",
          expiresAt: 0,
        });
      }
      chmodSync(dir, 0o500); // readable, not writable: the save of the emptied state fails
      installFetch(
        t,
        mockFetch((url) =>
          url.includes("/oauth2/token")
            ? real("token-refresh-garbage")()
            : jsonResponse({ error: "invalid_token" }, { status: 401 }),
        ),
      );
      const logger = recordingLogger();
      const client = new MalClient(
        loadConfig({ MAL_CLIENT_ID: "cid", HTTP_RETRIES: "0", MAL_REFRESH_TOKEN: envToken }),
        logger,
        new TokenStore(storePath, logger),
      );
      await assert.rejects(() => client.getMyUserInfo());
      const log = logger.lines.join("\n");
      assert.match(
        log,
        /could not save that to .*may send the refused token again: remove it from that file/,
      );
      // The env is named only when its token is the one refused.
      assert.equal(/MAL_REFRESH_TOKEN/.test(log), envToken === "R", log);
      assert.doesNotMatch(log, /it works for now|; cleared /);
    },
  );
}

// Other processes may rotate the token while our refresh and its one retry are in flight: each
// newer pair is taken over and kept (never wiped); past the retry the call stops with a
// retryable error instead of chasing them (the refresh is shared: a loop would hang every
// waiting call), and the next call uses the kept pair.
test("token state: a refusal on the retry keeps the pair saved meanwhile and says to retry", async (t) => {
  const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
  t.after(() => rmSync(storePath, { force: true }));
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "a1", refreshToken: "R1", expiresAt: 0 });
  const posted: string[] = [];
  installFetch(
    t,
    mockFetch((url, init) => {
      if (!url.includes("/oauth2/token")) {
        return new Headers(init?.headers).get("authorization") === "Bearer A4"
          ? jsonResponse({ id: 1, name: "me" })
          : jsonResponse({ error: "invalid_token" }, { status: 401 });
      }
      const sent = new URLSearchParams(String(init?.body ?? "")).get("refresh_token")!;
      posted.push(sent);
      if (sent === "R3")
        return jsonResponse({ access_token: "A4", refresh_token: "R4", expires_in: 3600 });
      // Another process rotated it first and saved the next pair.
      const next = sent === "R1" ? "R2" : "R3";
      new TokenStore(storePath, silentLogger()).save({
        accessToken: `A-${next}`,
        refreshToken: next,
        expiresAt: 0,
      });
      return real("token-refresh-garbage")();
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", HTTP_RETRIES: "0" }),
    silentLogger(),
    store,
  );
  const err = await client.getMyUserInfo().then(
    () => undefined,
    (e: unknown) => e as ApiError,
  );
  assert.equal(err?.hint, "refresh_contended");
  assert.equal(err.retryable, true);
  assert.match(
    toProblem(err, silentLogger()).detail,
    /newest login was kept, so a retry should work/,
  );
  assert.deepEqual(posted, ["R1", "R2"]);
  assert.equal(
    (JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken,
    "R3",
    "kept",
  );
  assert.equal((await client.getMyUserInfo()).name, "me", "the next call uses the kept pair");
  assert.deepEqual(posted, ["R1", "R2", "R3"]);
});

test("logs: each row of the policy table", async (t) => {
  const logger = recordingLogger();
  const http = new HttpClient({ baseUrl: "https://example.test", logger, retries: 0 });
  installFetch(
    t,
    mockFetch(() => new Response('{"access_token":"SECRET', { status: 200 })),
  );
  await assert.rejects(http.getJson("token", { schema: z.unknown() }));
  assert.ok(!logger.lines.some((l) => l.includes("SECRET")), "invalid JSON: never the text");

  installFetch(
    t,
    mockFetch(() => jsonResponse({ data: "x" })),
  );
  await assert.rejects(http.getJson("anime/1", { schema: list }));
  assert.ok(
    logger.lines.some((l) => l.includes("anime/1")),
    "bad_response: logged where it happens",
  );

  const unknown = recordingLogger();
  toProblem(new ApiError({ code: "unknown", message: "teapot" }), unknown);
  assert.ok(
    unknown.lines.some((l) => l.includes("teapot")),
    "unknown: logged by toProblem",
  );

  const bug = recordingLogger();
  assert.match(toProblem(new TypeError("kaboom"), bug).type, /#internal$/);
  assert.ok(
    bug.lines.some((l) => l.includes("kaboom") && l.includes("at ")),
    "a bug: logged with stack",
  );

  const drops = recordingLogger();
  const dropHttp = new HttpClient({ baseUrl: "https://example.test", logger: drops });
  installFetch(
    t,
    mockFetch(() => jsonResponse({ data: [{ mal_id: 1 }, { mal_id: "x" }] })),
  );
  await dropHttp.getJson("anime", { schema: list });
  assert.ok(
    drops.lines.some((l) => l.includes("left out 1 malformed entries of anime")),
    "drops logged",
  );
});

test("notices: past the 200-credit cap is still noted (the recorded shortcut)", () => {
  const credits: unknown[] = Array.from({ length: 201 }, (_, i) => ({
    anime: { mal_id: i + 1, title: "t" },
  }));
  credits[200] = { anime: { mal_id: "bad", title: "t" } };
  const notes: CallNotes = {};
  callNotes.run(notes, () => rawPersonFullSchema.parse({ mal_id: 1, name: "p", anime: credits }));
  assert.deepEqual(notes, { dropped: 1 });
});

test("logs: the size, kind and cause-chain rows", async (t) => {
  const long = recordingLogger();
  const longHttp = new HttpClient({ baseUrl: "https://example.test", logger: long, retries: 0 });
  installFetch(
    t,
    mockFetch(() => jsonResponse({ message: "x".repeat(5000) }, { status: 500 })),
  );
  const capped = await longHttp.getJson("a", { schema: z.unknown() }).catch((e: unknown) => e);
  assert.equal(
    (capped as ApiError).upstreamReason?.length,
    500,
    "an error body: at most 500 chars",
  );

  const html = recordingLogger();
  const htmlHttp = new HttpClient({ baseUrl: "https://example.test", logger: html });
  installFetch(
    t,
    mockFetch(() => new Response("<html>down</html>", { status: 200 })),
  );
  await assert.rejects(htmlHttp.getJson("anime/9", { schema: z.unknown() }));
  assert.ok(
    html.lines.some((l) => l.includes("anime/9") && l.includes("17 chars, HTML")),
    "invalid JSON: path, size and HTML",
  );

  const chained = recordingLogger();
  toProblem(new Error("outer", { cause: new Error("inner cause") }), chained);
  assert.ok(
    chained.lines.some((l) => l.includes("inner cause")),
    "a bug: its cause chain logged",
  );
});

// Masked by value (errors.ts secret/redact): a credential this process holds is masked in any
// encoding around it, and prose and diagnostics are never touched.
test("logs: a held credential is masked in any encoding, nothing else is", () => {
  const token = "R-secret-0123456789";
  secret(token);
  const shapes = [
    String.raw`{"message":"{\"refresh_token\":\"${token}\"}"}`,
    inspect(
      new Error("x", {
        cause: { body: JSON.stringify({ m: JSON.stringify({ refresh_token: token }) }) },
      }),
    ),
    `refresh_token = "${token}"`,
    JSON.stringify({ client_id: token }),
  ];
  for (const s of shapes) assert.ok(!redact(s).includes(token), s);
  const prose = "The refresh_token: parameter is missing, status=401 path=/v2/users/@me";
  assert.equal(redact(prose), prose);
});

// Redacted before the 500-char cut: half a credential is no longer its value.
test("logs: a credential cut by the 500-char cap is masked", async (t) => {
  const token = "A-secret-across-the-cut-0123456789";
  secret(token);
  const message = "x".repeat(480) + `{"access_token":"${token}"}`;
  installFetch(
    t,
    mockFetch(() => jsonResponse({ message }, { status: 400 })),
  );
  const http = new HttpClient({ baseUrl: "http://x.test", logger: silentLogger(), retries: 0 });
  const err = await http.getJson("p", { schema: z.unknown() }).catch((e: unknown) => e as ApiError);
  assert.ok(!(err as ApiError).message.includes("A-secret"), "the logged message");
  assert.ok(!toProblem(err, silentLogger()).detail.includes("A-secret"), "the agent's detail");
});

// Each credential is registered where it comes in: the env, the token store, MAL's token reply.
test("logs: the credentials the server holds are registered where they come in", async (t) => {
  const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
  t.after(() => rmSync(storePath, { force: true }));
  const store = new TokenStore(storePath, silentLogger());
  store.save({
    accessToken: "stored-access-123",
    refreshToken: "stored-refresh-123",
    expiresAt: 0,
  });
  installFetch(
    t,
    mockFetch((url) =>
      url.includes("/oauth2/token")
        ? jsonResponse({
            access_token: "issued-access-123",
            refresh_token: "issued-refresh-123",
            expires_in: 3600,
          })
        : jsonResponse({ id: 1, name: "me" }),
    ),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "client-id-0123456789", MAL_REFRESH_TOKEN: "env-refresh-123" }),
    silentLogger(),
    store,
  );
  await client.getMyUserInfo();
  for (const v of [
    "client-id-0123456789",
    "env-refresh-123",
    "stored-refresh-123",
    "issued-access-123",
    "issued-refresh-123",
  ]) {
    assert.equal(redact(`x ${v} y`), "x *** y", v);
  }
});

// Hints come from facts: which credential the request carried plus MAL's reply (recorded). A
// rejected MAL_CLIENT_ID reads the same from any endpoint, and replaces the "log in" advice.
test("hints: each row of the policy table", async (t) => {
  const officialClient = new OfficialReadsClient(
    loadConfig({ MAL_CLIENT_ID: "cid" }),
    silentLogger(),
  );
  const tenraiDown = async (): Promise<never> => {
    throw new ApiError({ code: "server_error", status: 503, message: "503" });
  };
  const officialShaped = tenraiDown as () => ReturnType<typeof officialClient.animeDetailsOfficial>;
  const fallbackWith = async (name: string) => {
    installFetch(t, mockFetch(real(name)));
    return withFallback(silentLogger(), officialClient, "anime details", officialShaped, () =>
      officialClient.animeDetailsOfficial(1),
    ).catch((e: unknown) => e as ApiError);
  };
  const hintOf = (err: unknown) => toProblem(err, silentLogger()).detail;

  const wrongId = (await fallbackWith("official-wrong-client-id")) as ApiError;
  assert.equal(wrongId.code, "server_error", "still Tenrai's error");
  assert.equal(wrongId.hint, "fallback_client_id_rejected");
  assert.match(hintOf(wrongId), /Please retry later/, "Tenrai's advice kept");
  assert.doesNotMatch(hintOf(wrongId), /login/i, "nothing about logging in on a read");
  // A 403 is not a rejected Client ID (MAL sends it without one, and for other reasons).
  for (const name of ["no-client-id", "anime-not-found"]) {
    const other = (await fallbackWith(name)) as ApiError;
    assert.equal(other.hint, "fallback_also_failed", `${name}: the fallback failing another way`);
  }

  const noClientId = await withFallback(
    silentLogger(),
    undefined,
    "x",
    tenraiDown,
    tenraiDown,
  ).catch((e: unknown) => e as ApiError);
  assert.equal((noClientId as ApiError).hint, "client_id_would_help");

  const atTokenEndpoint = new ApiError({
    code: "unauthorized",
    status: 401,
    message: "x",
    upstreamError: "invalid_client",
    credential: "client_id",
  });
  assert.match(hintOf(atTokenEndpoint), /doesn't recognize MAL_CLIENT_ID/);
  assert.doesNotMatch(hintOf(atTokenEndpoint), /Run the login_mal tool/, "replaces the advice");

  const sameTextNoClientId = new ApiError({
    code: "bad_request",
    status: 400,
    message: "x",
    upstreamReason: "Invalid client id",
  });
  assert.doesNotMatch(
    hintOf(sameTextNoClientId),
    /MAL_CLIENT_ID/,
    "no Client ID, no Client ID hint",
  );
});

// The env tokens only start a store that doesn't exist yet: a rotating refresh token is spent
// after first use, and an emptied store is "logged out", not absent — so a restart neither replays
// the dead env token nor claims the tools work. The log says how to start from env again.
// One rule for a file that exists: it wins. One this build can't read or parse may be another
// build's live tokens (a downgrade), so the env doesn't shadow it and nothing but a login
// overwrites it; the log says how to use the env tokens.
test("token state: a store file that can't be parsed still wins over the env", (t) => {
  const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
  t.after(() => rmSync(storePath, { force: true }));
  writeFileSync(storePath, "{not json");
  const logger = recordingLogger();
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", MAL_REFRESH_TOKEN: "R-env" }),
    logger,
    new TokenStore(storePath, logger),
  );
  assert.notEqual(client.loginState(), "ready");
  assert.equal(readFileSync(storePath, "utf8"), "{not json", "left as it was");
  assert.ok(logger.lines.some((l) => /delete that file/.test(l)));
});

test("token state: a restart after a dead verdict keeps the store, not the env token", async (t) => {
  const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
  t.after(() => rmSync(storePath, { force: true }));
  let tokenPosts = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (!url.includes("/oauth2/token")) {
        return jsonResponse({ error: "invalid_token" }, { status: 401 });
      }
      tokenPosts += 1;
      return real("token-refresh-garbage")();
    }),
  );
  const start = (logger = silentLogger()) =>
    new MalClient(
      loadConfig({ MAL_CLIENT_ID: "cid", HTTP_RETRIES: "0", MAL_REFRESH_TOKEN: "R-env" }),
      logger,
      new TokenStore(storePath, silentLogger()),
    );
  await assert.rejects(() => start().getMyUserInfo());
  assert.equal(tokenPosts, 1);
  const logger = recordingLogger();
  const restarted = start(logger);
  assert.equal(restarted.loginState(), "logged_out", "not reported usable");
  await assert.rejects(() => restarted.getMyUserInfo());
  assert.equal(tokenPosts, 1, "the dead env token is not sent again");
  assert.ok(
    logger.lines.some((l) => /delete that file/.test(l)),
    "the log says how to use env",
  );
  rmSync(storePath);
  assert.equal(start().loginState(), "ready", "no store file: the env token starts one");
});

// Why the personal-list tools can't run decides what the agent is told: each reason has its own
// sentence (tools/mylist.ts), never one text guessing at all of them — after a rejected refresh
// token it once said to register a MAL app and set MAL_CLIENT_ID, both already done.
const LOGIN_STATES: [
  label: string,
  env: NodeJS.ProcessEnv,
  file: string | undefined,
  says: RegExp,
][] = [
  [
    "no MAL_CLIENT_ID",
    {},
    undefined,
    /set MAL_CLIENT_ID in your MCP client config, then run login_mal/,
  ],
  [
    "MAL_CLIENT_ID, no token file yet",
    { MAL_CLIENT_ID: "cid" },
    undefined,
    /^This tool needs a MyAnimeList login: run login_mal once/,
  ],
  [
    "a token file a dead-token verdict emptied (env tokens shadowed)",
    { MAL_CLIENT_ID: "cid", MAL_REFRESH_TOKEN: "R-env" },
    JSON.stringify({ accessToken: "", refreshToken: "", expiresAt: 0 }),
    /can no longer be renewed/,
  ],
  ["a token file that can't be parsed", { MAL_CLIENT_ID: "cid" }, "{not json", /can't be read/],
];
for (const [label, env, file, says] of LOGIN_STATES) {
  test(`login state: ${label} -> its own advice`, async (t) => {
    const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
    t.after(() => rmSync(storePath, { force: true }));
    if (file !== undefined) writeFileSync(storePath, file);
    const { client, close } = await connectServer({ ...env, MAL_TOKEN_STORE: storePath });
    t.after(close);
    const res = await client.callTool({ name: "get_my_anime_list", arguments: {} });
    assert.equal(res.isError, true);
    const text = toolText(res);
    assert.match(text, says);
    // Only the reason that lacks it sends the user to register an app.
    assert.equal(/apiconfig/.test(text), !env.MAL_CLIENT_ID, text);
  });
}

// A refusal for another Client ID is not the end either: a process using the right Client ID may
// have logged in since and saved its pair to the shared store, which is then taken over.
test("token state: after another Client ID's refusal, a newer pair in the store is adopted", async (t) => {
  const storePath = join(tmpdir(), `mal-mcp-policy-${randomUUID()}.json`);
  t.after(() => rmSync(storePath, { force: true }));
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "old", refreshToken: "R-other", expiresAt: 0 });
  const posted: string[] = [];
  installFetch(
    t,
    mockFetch((url, init) => {
      if (url.includes("/oauth2/token")) {
        const token = new URLSearchParams(String(init?.body ?? "")).get("refresh_token")!;
        posted.push(token);
        if (token === "R-other") {
          // Meanwhile another process logged in with this Client ID.
          new TokenStore(storePath, silentLogger()).save({
            accessToken: "A-new",
            refreshToken: "R-new",
            expiresAt: 0,
          });
          return real("token-refresh-other-client")();
        }
        return jsonResponse({
          access_token: "A-fresh",
          refresh_token: "R-fresh",
          expires_in: 3600,
        });
      }
      const auth = new Headers(init?.headers).get("authorization");
      return auth === "Bearer A-fresh"
        ? jsonResponse({ id: 1, name: "me" })
        : jsonResponse({ error: "invalid_token" }, { status: 401 });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", HTTP_RETRIES: "0" }),
    silentLogger(),
    store,
  );
  assert.equal((await client.getMyUserInfo()).name, "me");
  assert.deepEqual(posted, ["R-other", "R-new"]);
});

test("logs: MAL's OAuth hint is capped and redacted like the message", async (t) => {
  const http = new HttpClient({
    baseUrl: "https://example.test",
    logger: silentLogger(),
    retries: 0,
  });
  const held = "held-credential-value-123";
  secret(held);
  installFetch(
    t,
    mockFetch(() =>
      jsonResponse(
        { error: "invalid_request", hint: `${held} ${"x".repeat(2000)}` },
        { status: 401 },
      ),
    ),
  );
  const err = await http.getJson("x", { schema: z.unknown() }).then(
    () => undefined,
    (e: unknown) => e as ApiError,
  );
  assert.ok(err?.upstreamHint && err.upstreamHint.length <= 500);
  assert.ok(!err.upstreamHint.includes(held) && !err.message.includes(held));
  assert.ok(err.message.length < 600);
  // No stated reason: the error code is what the log names.
  assert.match(err.message, /invalid_request: \(\*\*\*/);
});
