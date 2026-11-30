import { test, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { MalClient } from "../clients/mal.ts";
import { ApiError, ToolError } from "../lib/errors.ts";
import { callSignal } from "../lib/cancel.ts";
import { TokenStore, type TokenState } from "../lib/tokenStore.ts";
import { loadConfig } from "../config.ts";
import { silentLogger, recordingLogger, jsonResponse, mockFetch, installFetch } from "./helpers.ts";

// Unique per call: a fixed name let two runs at once read and wipe each other's token file.
function tempStorePath(name: string): string {
  return join(tmpdir(), `mal-mcp-test-${name}-${randomUUID()}.json`);
}

// Login tests bind real localhost ports. Fixed numbers made two runs at once (two worktrees, a
// watch run next to CI-style run) steal each other's port and fail; the OS hands out free ones.

/** Hold a random free port on `host` for the rest of the test, to make the callback port busy. */
async function occupyPort(t: TestContext, host = "127.0.0.1"): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

/** A port that was free a moment ago on both loopbacks the login listener binds (127.0.0.1 and,
 *  where there is one, ::1), for a test whose own listener must bind it. */
async function freePort(): Promise<number> {
  const bind = (port: number, host: string) =>
    new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(port, host, () => resolve(server));
    });
  const close = (server: ReturnType<typeof createServer>) =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  for (;;) {
    const v4 = await bind(0, "127.0.0.1");
    const { port } = v4.address() as AddressInfo;
    try {
      await close(await bind(port, "::1"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") {
        await close(v4);
        continue; // taken on ::1 only; try another
      }
      if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") throw err;
    }
    await close(v4);
    return port;
  }
}

test("silent refresh: 401 triggers refresh, retries, and persists the rotated token", async (t) => {
  const storePath = tempStorePath("refresh");
  rmSync(storePath, { force: true });

  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "id",
    MAL_REFRESH_TOKEN: "refresh0",
  });
  const store = new TokenStore(storePath, silentLogger());

  let refreshCalls = 0;
  const mock = mockFetch((url, init) => {
    if (url.includes("/oauth2/token")) {
      refreshCalls += 1;
      return jsonResponse({ access_token: "new", refresh_token: "rot1", expires_in: 2_592_000 });
    }
    const auth = (init?.headers as Record<string, string>)["Authorization"];
    if (auth === "Bearer old") return jsonResponse({ error: "unauthorized" }, { status: 401 });
    return jsonResponse({ id: 42, name: "tester" });
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    const info = (await client.getMyUserInfo()) as Record<string, unknown>;
    assert.equal(info["name"], "tester");
    assert.equal(refreshCalls, 1);

    const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(persisted.accessToken, "new");
    assert.equal(persisted.refreshToken, "rot1");
    assert.ok(persisted.expiresAt > Date.now());
  } finally {
    rmSync(storePath, { force: true });
  }
});

test("getMyUserInfo rejects a malformed response instead of forwarding it as-is", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  // Missing the required id/name fields — e.g. an upstream schema change or a proxy error page.
  const mock = mockFetch(() => jsonResponse({ unexpected: "shape" }));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  await assert.rejects(
    () => client.getMyUserInfo(),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "bad_response" &&
      /unexpected response shape/i.test(err.message),
  );
});

test("updateMyAnimeStatus rejects a response that isn't the expected object shape", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  // A broken upstream/proxy returning a bare array instead of the list_status object.
  const mock = mockFetch(() => jsonResponse([]));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  await assert.rejects(
    () => client.updateMyAnimeStatus(1, { status: "watching" }),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "bad_response" &&
      /unexpected response shape from anime\/1\/my_list_status/i.test(err.message),
  );
});

test("updateMyMangaStatus uses the manga endpoint and PATCH", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() => jsonResponse({ status: "reading", score: 7 }));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  const res = (await client.updateMyMangaStatus(55, { status: "reading", score: 7 })) as Record<
    string,
    unknown
  >;
  assert.equal(res["status"], "reading");
  assert.equal(mock.calls[0]!.init?.method, "PATCH");
  assert.match(mock.calls[0]!.url, /manga\/55\/my_list_status$/);
});

test("proactively refreshes an access token that's already expired (no 401 needed)", async (t) => {
  const storePath = tempStorePath("proactive-refresh");
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "old", refreshToken: "refresh0", expiresAt: Date.now() - 1000 });
  const config = loadConfig({ MAL_CLIENT_ID: "id" });

  let refreshCalls = 0;
  const authHeaders: (string | undefined)[] = [];
  const mock = mockFetch((url, init) => {
    if (url.includes("/oauth2/token")) {
      refreshCalls += 1;
      return jsonResponse({ access_token: "new", refresh_token: "rot1", expires_in: 2_592_000 });
    }
    authHeaders.push((init?.headers as Record<string, string>)["Authorization"]);
    return jsonResponse({ id: 1, name: "tester" });
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    const info = (await client.getMyUserInfo()) as Record<string, unknown>;
    assert.equal(info["name"], "tester");
    assert.equal(refreshCalls, 1);
    // The already-expired token must never be sent — refresh happens up front.
    assert.deepEqual(authHeaders, ["Bearer new"]);
  } finally {
    rmSync(storePath, { force: true });
  }
});

test("getMyUserInfo throws when no token is configured and refresh isn't possible", async (t) => {
  installFetch(
    t,
    mockFetch(() => {
      throw new Error("must not fetch — no token should mean no request is ever sent");
    }),
  );
  const client = new MalClient(loadConfig({}), silentLogger());
  await assert.rejects(
    () => client.getMyUserInfo(),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "unauthorized" &&
      /No MyAnimeList access token configured/.test(err.message),
  );
});

test("returns a stale access token when refresh isn't possible, letting the request itself fail", async (t) => {
  const storePath = tempStorePath("stale-no-refresh");
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "stale", refreshToken: "r", expiresAt: Date.now() - 1000 });
  const config = loadConfig({}); // no MAL_CLIENT_ID → cannot refresh regardless of refreshToken
  const mock = mockFetch((_url, init) => {
    const auth = (init?.headers as Record<string, string>)["Authorization"];
    return auth === "Bearer stale"
      ? jsonResponse({ error: "unauthorized" }, { status: 401 })
      : jsonResponse({});
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    await assert.rejects(
      () => client.getMyUserInfo(),
      (err: unknown) => err instanceof ApiError && err.code === "unauthorized",
    );
    assert.equal(mock.calls.length, 1); // sent the stale token as-is; no refresh attempted
  } finally {
    rmSync(storePath, { force: true });
  }
});

test("delete returns a confirmation and uses DELETE", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() => jsonResponse({}, { status: 200 }));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  const res = (await client.deleteMyAnimeListItem(123)) as Record<string, unknown>;
  assert.deepEqual(res, { deleted: true, anime_id: 123 });
  assert.equal(mock.calls[0]!.init?.method, "DELETE");
  assert.match(mock.calls[0]!.url, /anime\/123\/my_list_status$/);
});

test("getMyAnimeList requests and round-trips the list_status annotation fields", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() =>
    jsonResponse({
      data: [
        {
          node: { id: 1, title: "Test" },
          list_status: {
            status: "watching",
            score: 8,
            priority: 1,
            tags: ["fav"],
            comments: "note",
            num_times_rewatched: 2,
            rewatch_value: 3,
          },
        },
      ],
      paging: { next: "https://api/next" },
    }),
  );
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  const res = (await client.getMyAnimeList({})) as {
    items: { list_status: Record<string, unknown> }[];
    has_next_page: boolean;
  };
  // The request must ask MAL for the write-capable annotation fields.
  const url = mock.calls[0]!.url;
  for (const f of ["priority", "tags", "comments", "num_times_rewatched", "rewatch_value"])
    assert.ok(decodeURIComponent(url).includes(f), `list request should request ${f}`);
  // And trimList must pass them straight through to the caller.
  const ls = res.items[0]!.list_status;
  assert.equal(ls["priority"], 1);
  assert.deepEqual(ls["tags"], ["fav"]);
  assert.equal(ls["comments"], "note");
  assert.equal(res.has_next_page, true);
});

test("getMyAnimeList/getMyMangaList send nsfw=true — MAL otherwise hides the user's own gray entries", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() => jsonResponse({ data: [], paging: {} }));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  await client.getMyAnimeList({});
  await client.getMyMangaList({});
  for (const call of mock.calls) assert.match(call.url, /[?&]nsfw=true(&|$)/);
});

test("getMyMangaList requests the manga-specific annotation fields", async (t) => {
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() => jsonResponse({ data: [], paging: {} }));
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  await client.getMyMangaList({});
  const url = decodeURIComponent(mock.calls[0]!.url);
  for (const f of ["num_times_reread", "reread_value", "priority", "tags", "comments"])
    assert.ok(url.includes(f), `manga list request should request ${f}`);
});

test("getMyAnimeList drops a list entry with no node instead of failing the whole page", async (t) => {
  // A real (if rare) MAL data quirk: an entry pointing at a removed/merged title comes back
  // with no `node` at all.
  const config = loadConfig({ MAL_ACCESS_TOKEN: "tok" });
  const mock = mockFetch(() =>
    jsonResponse({
      data: [
        { node: { id: 1, title: "Real" }, list_status: { status: "completed" } },
        { list_status: { status: "completed" } },
      ],
      paging: {},
    }),
  );
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  const res = (await client.getMyAnimeList({})) as { items: { mal_id: number }[] };
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]!.mal_id, 1);
});

test("a stored token takes precedence over the env access token", async (t) => {
  const storePath = tempStorePath("precedence");
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "stored", refreshToken: "r", expiresAt: Date.now() + 3_600_000 });

  const config = loadConfig({ MAL_ACCESS_TOKEN: "env-token" });
  const mock = mockFetch((_url, init) => {
    const auth = (init?.headers as Record<string, string>)["Authorization"];
    return jsonResponse({ id: 1, name: "tester", used: auth });
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    const res = (await client.getMyUserInfo()) as Record<string, unknown>;
    assert.equal(res["used"], "Bearer stored");
  } finally {
    rmSync(storePath, { force: true });
  }
});

describe("login", { timeout: 10_000 }, () => {
  test("startLogin builds an authorize URL; submitRedirect exchanges the code (no secret) and configures the client", async (t) => {
    const port = await freePort();
    const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
    const tokenBodies: string[] = [];
    const mock = mockFetch((url, init) => {
      if (url.includes("/oauth2/token")) {
        tokenBodies.push(String(init?.body ?? ""));
        return jsonResponse({ access_token: "acc", refresh_token: "ref", expires_in: 2_592_000 });
      }
      return jsonResponse({ id: 1, name: "me" });
    });
    installFetch(t, mock);
    const client = new MalClient(config, silentLogger());
    assert.notEqual(client.loginState(), "ready");

    const { authorizeUrl, redirectUri } = await client.startLogin({ open: () => {} });
    assert.match(authorizeUrl, /\/authorize\?/);
    assert.match(authorizeUrl, /code_challenge_method=plain/);
    assert.equal(redirectUri, `http://localhost:${port}/callback`);

    // Round-trip the exact `state` startLogin issued (MAL echoes it on the redirect).
    const state = new URL(authorizeUrl).searchParams.get("state");
    assert.ok(state, "authorize URL carries a random state");
    await client.submitRedirect(`http://localhost:${port}/callback?code=THECODE&state=${state}`);
    assert.equal(client.loginState(), "ready"); // token obtained → tools unlock live

    const body = tokenBodies[0] ?? "";
    assert.match(body, /grant_type=authorization_code/);
    assert.match(body, /code=THECODE/);
    assert.match(body, /code_verifier=/);
    assert.doesNotMatch(body, /client_secret/); // public client — no secret sent

    // A personal-list call now works with the freshly obtained token.
    const info = (await client.getMyUserInfo()) as { name?: string };
    assert.equal(info.name, "me");
  });

  test("falls back to manual-paste mode when the local callback port is busy", async (t) => {
    const port = await occupyPort(t);

    const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
    const client = new MalClient(config, silentLogger());
    const { authorizeUrl, listening } = await client.startLogin({ open: () => {} });
    assert.equal(listening, false);
    assert.match(authorizeUrl, /\/authorize\?/);
  });

  test("submitRedirect rejects a redirect whose state doesn't match the issued one", async (t) => {
    // Occupy the callback port so startLogin can't bind a localhost listener
    // (listening: false) — keeps this test from leaking an open server handle.
    const port = await occupyPort(t);

    const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
    const client = new MalClient(config, silentLogger());
    await client.startLogin({ open: () => {} });
    await assert.rejects(
      () => client.submitRedirect(`http://localhost:${port}/callback?code=X&state=forged`),
      // The agent reads only the hint's sentence (toProblem never shows `message`), so the
      // mismatch must carry one telling it to use the newest login URL.
      (err: unknown) =>
        err instanceof ApiError &&
        /state mismatch/i.test(err.message) &&
        err.hint === "oauth_state_mismatch",
    );
  });

  // A bad paste is the caller's input, not a server bug: invalid_arguments with what to do.
  test("submitRedirect turns a denied, code-less or blank paste into invalid_arguments", async (t) => {
    const port = await occupyPort(t);
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) }),
      silentLogger(),
    );
    await client.startLogin({ open: () => {} });
    for (const [paste, re] of [
      [
        `http://localhost:${port}/callback?error=access_denied&state=x`,
        /not granted \(access_denied\)/,
      ],
      [`http://localhost:${port}/callback?state=x`, /has no `code`/],
      ["   ", /Paste the redirected URL/],
    ] as const) {
      await assert.rejects(
        () => client.submitRedirect(paste),
        (err: unknown) =>
          err instanceof ToolError && err.code === "invalid_arguments" && re.test(err.message),
      );
    }
  });

  // A refresh token rejected while a login finished meanwhile must not erase the new login.
  // The race's other two sides: a refresh that *succeeds* late must not overwrite the login, and
  // "replaced meanwhile" is decided by state identity, not by comparing tokens.
  async function raceLogin(
    t: TestContext,
    opts: { refreshReply: () => Response; loginReply: object; env: Record<string, string> },
  ) {
    const port = await occupyPort(t);
    const storePath = tempStorePath("race");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    const store = new TokenStore(storePath, silentLogger());
    const { promise: refreshAnswer, resolve: answerRefresh } = Promise.withResolvers<void>();
    let refreshPosts = 0;
    installFetch(
      t,
      mockFetch(async (url, init) => {
        if (url.includes("/oauth2/token")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          if (body.get("grant_type") === "authorization_code") return jsonResponse(opts.loginReply);
          refreshPosts += 1;
          await refreshAnswer;
          return opts.refreshReply();
        }
        return jsonResponse({ id: 1, name: "me" });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port), ...opts.env }),
      silentLogger(),
      store,
    );
    const call = client.getMyUserInfo().catch((e: unknown) => e);
    const { authorizeUrl } = await client.startLogin({ open: () => {} });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await client.submitRedirect(`http://localhost:${port}/callback?code=C&state=${state}`);
    answerRefresh();
    const result = await call;
    return {
      client,
      result,
      refreshPosts,
      persisted: JSON.parse(readFileSync(storePath, "utf8")) as TokenState,
    };
  }

  test("a refresh that succeeds after a login completed doesn't overwrite it", async (t) => {
    const { persisted } = await raceLogin(t, {
      env: { MAL_REFRESH_TOKEN: "R1" },
      refreshReply: () =>
        jsonResponse({ access_token: "OLD", refresh_token: "R1b", expires_in: 3600 }),
      loginReply: { access_token: "A2", refresh_token: "R2", expires_in: 3600 },
    });
    assert.equal(persisted.accessToken, "A2");
    assert.equal(persisted.refreshToken, "R2");
  });

  // The replaced state's access token is used rather than another refresh, which (before #state
  // was the only source) re-sent the env token MAL had just rejected.
  test("a rejected refresh after a login answers with the login's token, without refreshing again", async (t) => {
    const { result, refreshPosts, persisted } = await raceLogin(t, {
      env: { MAL_REFRESH_TOKEN: "R1" },
      refreshReply: () => jsonResponse({ error: "invalid_grant" }, { status: 400 }),
      loginReply: { access_token: "A2", refresh_token: "R2", expires_in: 3600 },
    });
    assert.deepEqual(result, { id: 1, name: "me" });
    assert.equal(refreshPosts, 1);
    assert.equal(persisted.accessToken, "A2");
  });

  // Whatever the refresh's outcome: a refused token (dead, or another Client ID's), a rejected
  // Client ID, an outage. The other-client row once failed the call despite the new login.
  const REFRESH_REPLIES: [string, () => Response][] = [
    ["invalid_grant", () => jsonResponse({ error: "invalid_grant" }, { status: 401 })],
    [
      "another Client ID's token",
      () =>
        jsonResponse(
          { error: "invalid_request", hint: "Token is not linked to client" },
          { status: 401 },
        ),
    ],
    ["invalid_client", () => jsonResponse({ error: "invalid_client" }, { status: 401 })],
    ["5xx", () => jsonResponse({ error: "boom" }, { status: 503 })],
  ];
  for (const [label, refreshReply] of REFRESH_REPLIES)
    test(`a refresh failing (${label}) after a login completed keeps the new login`, async (t) => {
      const port = await occupyPort(t);
      const storePath = tempStorePath("refresh-vs-login");
      rmSync(storePath, { force: true });
      const store = new TokenStore(storePath, silentLogger());
      store.save({ accessToken: "old", refreshToken: "R1", expiresAt: 0 });
      const { promise: refreshAnswer, resolve: answerRefresh } = Promise.withResolvers<void>();
      installFetch(
        t,
        mockFetch(async (url, init) => {
          if (url.includes("/oauth2/token")) {
            const body = new URLSearchParams(String(init?.body ?? ""));
            if (body.get("grant_type") === "authorization_code") {
              return jsonResponse({ access_token: "A2", refresh_token: "R2", expires_in: 3600 });
            }
            await refreshAnswer; // R1's refresh is slow; the login completes meanwhile
            return refreshReply();
          }
          const auth = new Headers(init?.headers).get("authorization");
          return auth === "Bearer A2"
            ? jsonResponse({ id: 1, name: "me" })
            : jsonResponse({ error: "unauthorized" }, { status: 401 });
        }),
      );
      try {
        const client = new MalClient(
          loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port), HTTP_RETRIES: "0" }),
          silentLogger(),
          store,
        );
        const call = client.getMyUserInfo().catch((e: unknown) => e);
        const { authorizeUrl } = await client.startLogin({ open: () => {} });
        const state = new URL(authorizeUrl).searchParams.get("state")!;
        await client.submitRedirect(`http://localhost:${port}/callback?code=C&state=${state}`);
        answerRefresh();
        assert.deepEqual(
          await call,
          { id: 1, name: "me" },
          "the call is answered with the new login",
        );
        const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
        assert.equal(persisted.refreshToken, "R2", "the new login survives R1's rejection");
        assert.equal(client.loginState(), "ready");
      } finally {
        rmSync(storePath, { force: true });
      }
    });

  test("submitRedirect without a started login errors", async () => {
    const client = new MalClient(loadConfig({ MAL_CLIENT_ID: "cid" }), silentLogger());
    await assert.rejects(
      () => client.submitRedirect("http://x/cb?code=Y"),
      /no login in progress/i,
    );
  });

  test("startLogin requires a client id", async () => {
    const client = new MalClient(loadConfig({}), silentLogger());
    await assert.rejects(() => client.startLogin({ open: () => {} }), /MAL_CLIENT_ID/);
  });
});

test("concurrent 401s trigger a single (deduped) token refresh", async (t) => {
  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "id",
    MAL_REFRESH_TOKEN: "refresh0",
  });
  let refreshCalls = 0;
  const mock = mockFetch((url, init) => {
    if (url.includes("/oauth2/token")) {
      refreshCalls += 1;
      return jsonResponse({ access_token: "new", refresh_token: "rot1", expires_in: 2_592_000 });
    }
    const auth = (init?.headers as Record<string, string>)["Authorization"];
    if (auth === "Bearer old") return jsonResponse({ error: "unauthorized" }, { status: 401 });
    return jsonResponse({ id: 1, name: "tester", data: [], paging: {} });
  });
  installFetch(t, mock);
  const client = new MalClient(config, silentLogger());
  await Promise.all([client.getMyUserInfo(), client.getMyAnimeList({})]);
  assert.equal(refreshCalls, 1);
});

// MAL always sends `data` on a list page (an empty list is `[]`): a 200 without it is an error
// envelope or a proxy page, not a user with an empty list.
test("a personal list page without data is bad_response, not an empty list", async (t) => {
  installFetch(
    t,
    mockFetch(() => jsonResponse({ error: "something" })),
  );
  const client = new MalClient(loadConfig({ MAL_ACCESS_TOKEN: "tok" }), silentLogger());
  await assert.rejects(
    () => client.getMyAnimeList({}),
    (err: unknown) => err instanceof ApiError && err.code === "bad_response",
  );
});

// What MAL really sends for a spent, revoked or garbage refresh token (captured live,
// 2026-11-22) — not RFC 6749's `invalid_grant`. It must count as dead: cleared once, with the
// login_mal hint, instead of being re-sent to MAL on every personal-list call.
test("MAL's own 401 invalid_request for a dead refresh token clears it once", async (t) => {
  const storePath = tempStorePath("refresh-mal-401");
  rmSync(storePath, { force: true });
  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "cid",
    MAL_REFRESH_TOKEN: "dead",
  });
  const store = new TokenStore(storePath, silentLogger());
  let tokenPosts = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (url.includes("/oauth2/token")) {
        tokenPosts += 1;
        return jsonResponse(
          {
            error: "invalid_request",
            message: "The refresh token is invalid.",
            hint: "Cannot decrypt the refresh token",
          },
          { status: 401 },
        );
      }
      return jsonResponse({ error: "unauthorized" }, { status: 401 });
    }),
  );
  try {
    const client = new MalClient(config, silentLogger(), store);
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () => client.getMyUserInfo(),
        (err: unknown) => err instanceof ApiError && err.code === "unauthorized",
      );
    }
    assert.equal(tokenPosts, 1, "the dead token is not re-sent");
    assert.notEqual(client.loginState(), "ready");
  } finally {
    rmSync(storePath, { force: true });
  }
});

// The refresh itself runs to its end (a POST, shared by every waiting call), but a caller that
// cancelled stops waiting for it at once instead of for up to TOKEN_TIMEOUT_MS.
test("a cancelled call stops waiting for a slow refresh, which still completes", async (t) => {
  const storePath = tempStorePath("refresh-cancel-wait");
  rmSync(storePath, { force: true });
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "old", refreshToken: "R1", expiresAt: 0 });
  const { promise: answer, resolve: release } = Promise.withResolvers<void>();
  installFetch(
    t,
    mockFetch(async (url) => {
      if (url.includes("/oauth2/token")) {
        await answer;
        return jsonResponse({ access_token: "A2", refresh_token: "R2", expires_in: 3600 });
      }
      return jsonResponse({ id: 1, name: "me" });
    }),
  );
  try {
    const client = new MalClient(loadConfig({ MAL_CLIENT_ID: "cid" }), silentLogger(), store);
    const call = new AbortController();
    const pending = callSignal.run(call.signal, () => client.getMyUserInfo());
    await new Promise((r) => setTimeout(r, 10));
    const abortedAt = Date.now();
    call.abort();
    await assert.rejects(
      pending,
      (err: unknown) => err instanceof ApiError && err.code === "cancelled",
    );
    // The refresh is still held (it never answered), so anything near its wait would be a hang.
    assert.ok(Date.now() - abortedAt < 1000, "released without waiting for the refresh");
    release();
    // Wait for the refresh to land instead of guessing how long that takes on a slow runner.
    const stored = () => (JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken;
    for (let i = 0; i < 200 && stored() !== "R2"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(stored(), "R2", "the refresh still completed and was stored");
  } finally {
    rmSync(storePath, { force: true });
  }
});

// A caller that already cancelled must not start a refresh: it rotates the token for nobody, and
// its failure would then be an unhandled rejection.
test("an already-cancelled call starts no refresh", async (t) => {
  let tokenPosts = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (url.includes("/oauth2/token")) tokenPosts += 1;
      return jsonResponse({ error: "boom" }, { status: 503 });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", MAL_REFRESH_TOKEN: "R" }),
    silentLogger(),
  );
  const call = new AbortController();
  call.abort();
  await assert.rejects(
    callSignal.run(call.signal, () => client.getMyUserInfo()),
    (err: unknown) => err instanceof ApiError && err.code === "cancelled",
  );
  assert.equal(tokenPosts, 0);
});

// The env refresh token only seeds the state at start: a state with no refresh token must not fall
// back to it later, so it needs a new login (docs/policies.md "a state with no refresh token").
test("a login without a refresh token never refreshes with the env one", async (t) => {
  const storePath = tempStorePath("login-no-refresh");
  rmSync(storePath, { force: true });
  t.after(() => rmSync(storePath, { force: true }));
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "A2", refreshToken: "", expiresAt: 0 }); // what such a login leaves
  let tokenPosts = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (url.includes("/oauth2/token")) tokenPosts += 1;
      return jsonResponse({ error: "invalid_token" }, { status: 401 });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", MAL_REFRESH_TOKEN: "R1-env" }),
    silentLogger(),
    store,
  );
  await assert.rejects(() => client.getMyUserInfo());
  assert.equal(tokenPosts, 0, "the env refresh token was not used");
});

describe("token store shared by several server processes", () => {
  // Each MCP client runs its own server process, and they all share one token file. MAL rotates
  // the refresh token on every use, so a process still holding the old one is holding a dead one.
  function rotatingTokenEndpoint(): { posted: string[]; handler: (body: string) => Response } {
    const valid = new Set(["r0"]);
    const posted: string[] = [];
    let n = 0;
    return {
      posted,
      handler: (body) => {
        const token = new URLSearchParams(body).get("refresh_token") ?? "";
        posted.push(token);
        if (!valid.delete(token)) return jsonResponse({ error: "invalid_grant" }, { status: 400 });
        n += 1;
        valid.add(`r${n}`);
        return jsonResponse({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600 });
      },
    };
  }

  function sharedSetup(t: TestContext, name: string) {
    const storePath = tempStorePath(name);
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const endpoint = rotatingTokenEndpoint();
    installFetch(
      t,
      mockFetch((url, init) =>
        url.includes("/oauth2/token")
          ? endpoint.handler(String(init?.body ?? ""))
          : jsonResponse({ id: 1, name: "tester" }),
      ),
    );
    const config = loadConfig({ MAL_CLIENT_ID: "id" });
    const client = () =>
      new MalClient(config, silentLogger(), new TokenStore(storePath, silentLogger()));
    return { storePath, endpoint, client };
  }

  // What another process writes to the store while our refresh is in flight (docs/policies.md
  // "Token state"): a pair, the newer save, wins and answers; a file this build can't read is
  // left alone. Either way the next call needs no further refresh.
  const fresh = Date.now() + 3_600_000;
  const SAVED_MEANWHILE: { name: string; write: string; answers: string; kept: boolean }[] = [
    {
      name: "a login",
      write: JSON.stringify({ accessToken: "A-login", refreshToken: "R-login", expiresAt: fresh }),
      answers: "new login",
      kept: true,
    },
    { name: "a file this build can't read", write: '{"v":99}', answers: "refreshed", kept: true },
  ];
  for (const row of SAVED_MEANWHILE) {
    test(`a refresh meeting ${row.name} saved meanwhile`, async (t) => {
      const storePath = tempStorePath("cas-login");
      rmSync(storePath, { force: true });
      t.after(() => rmSync(storePath, { force: true }));
      new TokenStore(storePath, silentLogger()).save({
        accessToken: "a0",
        refreshToken: "r0",
        expiresAt: 0,
      });
      let tokenPosts = 0;
      installFetch(
        t,
        mockFetch((url, init) => {
          if (url.includes("/oauth2/token")) {
            tokenPosts += 1;
            writeFileSync(storePath, row.write); // another process, mid-refresh
            return jsonResponse({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
          }
          const auth = new Headers(init?.headers).get("authorization");
          if (auth === "Bearer A-login") return jsonResponse({ id: 1, name: "new login" });
          if (auth === "Bearer a1") return jsonResponse({ id: 1, name: "refreshed" });
          return jsonResponse({ error: "invalid_token" }, { status: 401 });
        }),
      );
      const client = new MalClient(
        loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
        silentLogger(),
        new TokenStore(storePath, silentLogger()),
      );
      assert.equal((await client.getMyUserInfo()).name, row.answers);
      const file = readFileSync(storePath, "utf8");
      if (row.kept) assert.equal(file, row.write, "not overwritten");
      else assert.equal((JSON.parse(file) as TokenState).refreshToken, "r1", "ours saved over it");
      assert.equal((await client.getMyUserInfo()).name, row.answers, "the next call too");
      assert.equal(tokenPosts, 1, "no further refresh");
    });
  }

  test("a dead-token verdict leaves a file this build can't read as it is", async (t) => {
    const storePath = tempStorePath("dead-unusable");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    installFetch(
      t,
      mockFetch(() => {
        writeFileSync(storePath, '{"v":99}'); // another build, mid-refresh
        return jsonResponse({ error: "invalid_grant" }, { status: 400 });
      }),
    );
    const logger = recordingLogger();
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      logger,
      new TokenStore(storePath, silentLogger()),
    );
    await assert.rejects(
      client.getMyUserInfo(),
      (e: ApiError) => e.hint === "refresh_token_rejected",
    );
    assert.equal(readFileSync(storePath, "utf8"), '{"v":99}');
    // Not "remove the refused token from that file": it holds another build's tokens.
    assert.ok(logger.lines.some((l) => l.includes("as it is (this build can't read")));
    assert.ok(!logger.lines.some((l) => l.includes("remove it from that file")));
  });

  // MAL always sends both (live): a reply without one is unreadable, and the stored pair is kept.
  for (const missing of ["refresh_token", "expires_in"] as const)
    test(`a token response missing ${missing} is a bad_response that keeps the stored pair`, async (t) => {
      const storePath = tempStorePath("missing-field");
      rmSync(storePath, { force: true });
      t.after(() => rmSync(storePath, { force: true }));
      const store = new TokenStore(storePath, silentLogger());
      store.save({ accessToken: "a0", refreshToken: "r0", expiresAt: 0 });
      const reply: Record<string, unknown> = {
        access_token: "a1",
        refresh_token: "r1",
        expires_in: 3600,
      };
      delete reply[missing];
      installFetch(
        t,
        mockFetch((url) =>
          jsonResponse(url.includes("/oauth2/token") ? reply : { id: 1, name: "tester" }),
        ),
      );
      const client = new MalClient(
        loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
        silentLogger(),
        store,
      );
      await assert.rejects(client.getMyUserInfo(), (e: ApiError) => e.code === "bad_response");
      assert.equal((JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken, "r0");
    });

  // Two processes refreshing at the same moment: no lock (Node has no cross-process one), so the
  // second's spent token is refused and it adopts the first's pair — one extra request, both
  // calls answered, nothing lost.
  test("two processes refreshing at once both answer, and the shared pair survives", async (t) => {
    const storePath = tempStorePath("shared-at-once");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const endpoint = rotatingTokenEndpoint();
    installFetch(
      t,
      mockFetch(async (url, init) => {
        if (!url.includes("/oauth2/token")) return jsonResponse({ id: 1, name: "tester" });
        await new Promise((r) => setTimeout(r, 30)); // slow enough for the two to overlap
        return endpoint.handler(String(init?.body ?? ""));
      }),
    );
    const config = loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" });
    const proc = () =>
      new MalClient(config, silentLogger(), new TokenStore(storePath, silentLogger()));
    const [a, b] = await Promise.all([proc().getMyUserInfo(), proc().getMyUserInfo()]);
    assert.equal(a.name, "tester");
    assert.equal(b.name, "tester");
    assert.deepEqual(endpoint.posted, ["r0", "r0"], "the second's spent token is refused once");
    assert.equal((JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken, "r1");
  });

  // The other order: the second's refusal arrives before the first has saved, so nothing newer is
  // in the store yet and the refusal reads as a dead token. That call fails and the store is
  // briefly emptied; the first's save restores it, and the second's next call takes it over.
  test("two processes refreshing at once: a refusal that beats the other's save fails only that call", async (t) => {
    const storePath = tempStorePath("shared-refusal-first");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const endpoint = rotatingTokenEndpoint();
    const { promise: refusalHandled, resolve: refusalDone } = Promise.withResolvers<void>();
    installFetch(
      t,
      mockFetch(async (url, init) => {
        if (!url.includes("/oauth2/token")) return jsonResponse({ id: 1, name: "tester" });
        const res = endpoint.handler(String(init?.body ?? ""));
        // The success is held until the refusal is handled (bounded: a regression where nothing
        // is refused fails the asserts below instead of hanging).
        if (res.ok)
          await Promise.race([refusalHandled, new Promise((r) => setTimeout(r, 2000).unref())]);
        return res;
      }),
    );
    const config = loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" });
    const proc = () =>
      new MalClient(config, silentLogger(), new TokenStore(storePath, silentLogger()));
    const procs = [proc(), proc()];
    const calls = procs.map((p) => p.getMyUserInfo());
    for (const c of calls) c.catch(() => refusalDone()); // whichever MAL refused
    const results = await Promise.allSettled(calls);
    const failed = results.findIndex((r) => r.status === "rejected");
    const ok = results[1 - failed];
    assert.equal(ok?.status === "fulfilled" && ok.value.name, "tester");
    const refusal = results[failed];
    assert.equal(
      refusal?.status === "rejected" && (refusal.reason as ApiError).hint,
      "refresh_token_rejected",
    );
    assert.equal((JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken, "r1");
    assert.equal((await procs[failed]!.getMyUserInfo()).name, "tester", "the next call takes r1");
    assert.deepEqual(endpoint.posted, ["r0", "r0"]);
  });

  // The file is the source of truth: a login saved by another process (maybe another account)
  // is used from the next call on, also by a process whose own token is still fresh.
  test("a login another process saved is used from the next call, even with a fresh token", async (t) => {
    const storePath = tempStorePath("read-through");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    const save = (accessToken: string) =>
      new TokenStore(storePath, silentLogger()).save({
        accessToken,
        refreshToken: `R-${accessToken}`,
        expiresAt: Date.now() + 3_600_000,
      });
    save("A-mine");
    installFetch(
      t,
      mockFetch((_url, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        return jsonResponse({ id: 1, name: auth.replace("Bearer ", "") });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id" }),
      silentLogger(),
      new TokenStore(storePath, silentLogger()),
    );
    assert.equal((await client.getMyUserInfo()).name, "A-mine");
    save("A-other-login"); // another process's login_mal
    assert.equal((await client.getMyUserInfo()).name, "A-other-login");
  });

  // A refusal while another process saved a pair: the newer save answers, and isn't wiped.
  test("a refused refresh takes the pair another process saved meanwhile", async (t) => {
    const storePath = tempStorePath("refused-theirs");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const theirs = {
      accessToken: "A-theirs",
      refreshToken: "R-theirs",
      expiresAt: Date.now() + 3_600_000,
    };
    const posted: string[] = [];
    installFetch(
      t,
      mockFetch((url, init) => {
        if (url.includes("/oauth2/token")) {
          posted.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token")!);
          new TokenStore(storePath, silentLogger()).save(theirs);
          return jsonResponse({ error: "invalid_grant" }, { status: 400 });
        }
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer A-theirs"
          ? jsonResponse({ id: 1, name: "theirs" })
          : jsonResponse({ error: "invalid_token" }, { status: 401 });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      silentLogger(),
      new TokenStore(storePath, silentLogger()),
    );
    assert.equal((await client.getMyUserInfo()).name, "theirs");
    assert.deepEqual(posted, ["r0"]);
    assert.equal(
      (JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken,
      "R-theirs",
    );
  });

  // A call that reads the store while a refresh is in flight takes the newer save; the refresh
  // then sees its state replaced and answers with it, without saving over it.
  test("a login another process saved, read by a call during a refresh, wins over that refresh", async (t) => {
    const storePath = tempStorePath("sync-during-refresh");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const { promise: release, resolve: answer } = Promise.withResolvers<void>();
    const { promise: posted, resolve: onPost } = Promise.withResolvers<void>();
    installFetch(
      t,
      mockFetch(async (url, init) => {
        if (url.includes("/oauth2/token")) {
          onPost();
          await release;
          return jsonResponse({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
        }
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer A-login"
          ? jsonResponse({ id: 1, name: "the login" })
          : jsonResponse({ error: "invalid_token" }, { status: 401 });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      silentLogger(),
      new TokenStore(storePath, silentLogger()),
    );
    const call = client.getMyUserInfo();
    await posted;
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "A-login",
      refreshToken: "R-login",
      expiresAt: Date.now() + 3_600_000,
    });
    assert.equal(client.loginState(), "ready"); // another tool call's guard reads the store
    answer();
    assert.equal((await call).name, "the login");
    assert.equal(
      (JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken,
      "R-login",
    );
  });

  // The newer save wins also when it has aged in the file (and over env tokens, whose expiry is
  // unknown): it is refreshed, never overwritten by our older login.
  test("a login another process saved that aged in the file is taken over and refreshed", async (t) => {
    const storePath = tempStorePath("aged-login");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    const posted: string[] = [];
    installFetch(
      t,
      mockFetch((url, init) => {
        if (url.includes("/oauth2/token")) {
          posted.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token")!);
          return jsonResponse({
            access_token: "A-login-2",
            refresh_token: "R-login-2",
            expires_in: 3600,
          });
        }
        const auth = new Headers(init?.headers).get("authorization");
        return jsonResponse({ id: 1, name: auth === "Bearer A-login-2" ? "the login" : "env" });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", MAL_ACCESS_TOKEN: "A-env", MAL_REFRESH_TOKEN: "R-env" }),
      silentLogger(),
      new TokenStore(storePath, silentLogger()),
    );
    assert.equal((await client.getMyUserInfo()).name, "env");
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "A-login",
      refreshToken: "R-login",
      expiresAt: 0, // saved long ago, by another process's login_mal
    });
    assert.equal((await client.getMyUserInfo()).name, "the login");
    assert.deepEqual(posted, ["R-login"]);
  });

  // The file may hold another pair than the refused one (our save of a newer one failed): not
  // the verdict's to end — the call carries on with it, as a restart would.
  test("a dead verdict carries on with another pair the file holds", async (t) => {
    const storePath = tempStorePath("dead-other-pair");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "aP",
      refreshToken: "rP",
      expiresAt: 0,
    });
    const posted: string[] = [];
    installFetch(
      t,
      mockFetch((url, init) => {
        if (!url.includes("/oauth2/token")) return jsonResponse({ id: 1, name: "tester" });
        const sent = new URLSearchParams(String(init?.body ?? "")).get("refresh_token")!;
        posted.push(sent);
        return sent === "rP" // expires_in 1: past the refresh skew, so the next call refreshes
          ? jsonResponse({ access_token: `a${posted.length}`, refresh_token: "r1", expires_in: 1 })
          : jsonResponse({ error: "invalid_grant" }, { status: 400 });
      }),
    );
    const store = new TokenStore(storePath, silentLogger());
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      silentLogger(),
      store,
    );
    const save = t.mock.method(store, "save", () => {
      throw new Error("EACCES");
    });
    await client.getMyUserInfo(); // refreshed rP → r1, but the save failed: the file holds rP
    save.mock.restore();
    assert.equal((await client.getMyUserInfo()).name, "tester", "r1 refused: carried on with rP");
    assert.deepEqual(posted, ["rP", "r1", "rP"]);
    assert.equal(client.loginState(), "ready");
  });

  // The other pair's access token isn't trusted: its refresh token was spent by us, and after the
  // app was revoked every token is dead — the call gets the verdict's advice, not a bare 401.
  test("a dead verdict carrying on with another pair refreshes it, so a revoked app ends there", async (t) => {
    const storePath = tempStorePath("dead-other-revoked");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    const older = { accessToken: "aP", refreshToken: "rP", expiresAt: Date.now() + 3_600_000 };
    new TokenStore(storePath, silentLogger()).save(older);
    let revoked = false;
    installFetch(
      t,
      mockFetch((url, init) => {
        if (url.includes("/oauth2/token")) {
          return revoked
            ? jsonResponse({ error: "invalid_grant" }, { status: 400 })
            : jsonResponse({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
        }
        const auth = new Headers(init?.headers).get("authorization");
        return !revoked && auth === "Bearer a1"
          ? jsonResponse({ id: 1, name: "tester" })
          : jsonResponse({ error: "invalid_token" }, { status: 401 });
      }),
    );
    const store = new TokenStore(storePath, silentLogger());
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      silentLogger(),
      store,
    );
    const save = t.mock.method(store, "save", () => {
      throw new Error("EACCES");
    });
    // aP gets a 401 → refresh rP → a1/r1, whose save fails: the file keeps the older pair.
    await client.getMyUserInfo();
    save.mock.restore();
    revoked = true; // the user revokes the app: every token is dead now
    await assert.rejects(
      client.getMyUserInfo(),
      (e: ApiError) => e.hint === "refresh_token_rejected",
    );
  });

  // Every process sharing a file another process emptied (its dead verdict) reaches its own
  // verdict too: the log says the file was cleared, not that it holds another pair.
  test("a dead verdict over a file another process emptied logs it as cleared", async (t) => {
    const storePath = tempStorePath("dead-emptied");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    const logger = recordingLogger();
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      logger,
      new TokenStore(storePath, silentLogger()),
    );
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "",
      refreshToken: "",
      expiresAt: 0,
    });
    installFetch(
      t,
      mockFetch(() => jsonResponse({ error: "invalid_grant" }, { status: 400 })),
    );
    await assert.rejects(
      client.getMyUserInfo(),
      (e: ApiError) => e.hint === "refresh_token_rejected",
    );
    assert.ok(
      logger.lines.some((l) => l.includes(`cleared ${storePath}`)),
      logger.lines.join("\n"),
    );
  });

  // Not a logout: a running server keeps its cached pair and writes it back on its next refresh.
  test("deleting the store file while a server runs doesn't log it out", async (t) => {
    const storePath = tempStorePath("deleted-store");
    rmSync(storePath, { force: true });
    t.after(() => rmSync(storePath, { force: true }));
    new TokenStore(storePath, silentLogger()).save({
      accessToken: "a0",
      refreshToken: "r0",
      expiresAt: 0,
    });
    let n = 0;
    installFetch(
      t,
      mockFetch((url) => {
        if (!url.includes("/oauth2/token")) return jsonResponse({ id: 1, name: "tester" });
        n += 1; // expires_in 1: past the refresh skew at once, so each call refreshes
        return jsonResponse({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 1 });
      }),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "id", HTTP_RETRIES: "0" }),
      silentLogger(),
      new TokenStore(storePath, silentLogger()),
    );
    await client.getMyUserInfo();
    rmSync(storePath);
    assert.equal(client.loginState(), "ready");
    await client.getMyUserInfo();
    assert.equal((JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken, "r2");
  });

  test("a process that starts with an outdated token takes over the one another process saved", async (t) => {
    const { storePath, endpoint, client } = sharedSetup(t, "shared-adopt");
    const a = client();
    const b = client(); // both loaded r0
    await a.getMyUserInfo(); // A spends r0, saves r1
    await b.getMyUserInfo(); // B must not spend r0 again
    assert.deepEqual(endpoint.posted, ["r0"]);
    const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(persisted.refreshToken, "r1");
  });

  test("losing a refresh race to another process doesn't wipe the shared store", async (t) => {
    const { storePath, endpoint, client } = sharedSetup(t, "shared-race");
    const a = client();
    const b = client();
    await a.getMyUserInfo(); // saves r1 + a fresh a1
    // B rereads the store before refreshing; make it look unchanged until B has posted, as if A's
    // write landed just after B's reads, so B really does post its spent r0 and gets the 400.
    const realLoad = TokenStore.prototype.load;
    t.mock.method(TokenStore.prototype, "load", function (this: TokenStore) {
      if (endpoint.posted.length < 2)
        return { accessToken: "a0", refreshToken: "r0", expiresAt: 0 };
      return realLoad.call(this);
    });
    const info = await b.getMyUserInfo();
    assert.equal(info.name, "tester");
    assert.deepEqual(endpoint.posted, ["r0", "r0"]);
    const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(persisted.refreshToken, "r1");
  });
});

test("an emptied token store (logged out) is kept over an env access token", (t) => {
  const storePath = tempStorePath("empty-store");
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "", refreshToken: "", expiresAt: 0 });
  t.after(() => rmSync(storePath, { force: true }));
  const client = new MalClient(
    loadConfig({ MAL_ACCESS_TOKEN: "env-token" }),
    silentLogger(),
    store,
  );
  assert.notEqual(client.loginState(), "ready");
});

test("a rejected refresh token reports as unauthorized and points at login_mal", async (t) => {
  // MAL answers an expired or revoked refresh token with 400, which used to reach the agent as
  // "The request was rejected as invalid" with no hint that re-authorizing is the fix.
  const storePath = tempStorePath("refresh-rejected");
  rmSync(storePath, { force: true });

  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "id",
    MAL_REFRESH_TOKEN: "dead",
  });
  const store = new TokenStore(storePath, silentLogger());

  const mock = mockFetch((url) => {
    if (url.includes("/oauth2/token")) {
      return jsonResponse({ error: "invalid_grant" }, { status: 400 });
    }
    return jsonResponse({ error: "unauthorized" }, { status: 401 });
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    await assert.rejects(
      () => client.getMyUserInfo(),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "unauthorized");
        assert.match(err.message, /expired or been revoked/);
        assert.match(err.message, /login_mal/);
        return true;
      },
    );
    // The dead token is dropped rather than replayed against MAL on every later call.
    const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(persisted.refreshToken, "");
    assert.equal(persisted.accessToken, "");
  } finally {
    rmSync(storePath, { force: true });
  }
});

test("a rejected env refresh token isn't replayed against MAL on every call", async (t) => {
  let refreshCalls = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (url.includes("/oauth2/token")) {
        refreshCalls += 1;
        return jsonResponse({ error: "invalid_grant" }, { status: 400 });
      }
      return jsonResponse({ error: "unauthorized" }, { status: 401 });
    }),
  );
  const config = loadConfig({ MAL_CLIENT_ID: "id", MAL_REFRESH_TOKEN: "dead" });
  const client = new MalClient(config, silentLogger());
  await assert.rejects(() => client.getMyUserInfo(), /login_mal/);
  await assert.rejects(() => client.getMyUserInfo());
  assert.equal(refreshCalls, 1);
  assert.notEqual(client.loginState(), "ready");
});

// A call that starts while a refresh is in flight waits for it, even when the old token still
// looks fresh by the clock (the refresh began on a 401): it doesn't send that token again.
test("a call during a refresh started by a 401 waits for the new token", async (t) => {
  const { promise: release, resolve: answer } = Promise.withResolvers<void>();
  const { promise: posted, resolve: onPost } = Promise.withResolvers<void>();
  let oldTokenSent = 0;
  installFetch(
    t,
    mockFetch(async (url, init) => {
      if (url.includes("/oauth2/token")) {
        onPost();
        await release;
        return jsonResponse({ access_token: "a1", refresh_token: "r1", expires_in: 3600 });
      }
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer a1") return jsonResponse({ id: 1, name: "tester" });
      oldTokenSent += 1;
      return jsonResponse({ error: "invalid_token" }, { status: 401 });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "id", MAL_ACCESS_TOKEN: "a0", MAL_REFRESH_TOKEN: "r0" }),
    silentLogger(),
  );
  const first = client.getMyUserInfo(); // a0 (no known expiry) → 401 → refresh
  await posted;
  const second = client.getMyUserInfo(); // starts while that refresh is in flight
  answer();
  assert.equal((await first).name, "tester");
  assert.equal((await second).name, "tester");
  assert.equal(oldTokenSent, 1, "only the first call sent the rejected token");
});

test("a 401 that lands after another call already refreshed reuses that token", async (t) => {
  // Not coalesced by the single-flight refresh: by the time B's 401 arrives, A's refresh is over.
  let refreshCalls = 0;
  const { promise: aDone, resolve: releaseB } = Promise.withResolvers<void>();
  installFetch(
    t,
    mockFetch(async (url, init) => {
      if (url.includes("/oauth2/token")) {
        refreshCalls += 1;
        return jsonResponse({ access_token: "new", refresh_token: "r1", expires_in: 3600 });
      }
      const auth = (init?.headers as Record<string, string>)["Authorization"];
      if (auth === "Bearer old") {
        if (url.includes("/animelist")) await aDone;
        return jsonResponse({ error: "unauthorized" }, { status: 401 });
      }
      return jsonResponse({ id: 1, name: "tester", data: [], paging: {} });
    }),
  );
  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "id",
    MAL_REFRESH_TOKEN: "r0",
  });
  const client = new MalClient(config, silentLogger());
  const b = client.getMyAnimeList({});
  await client.getMyUserInfo();
  releaseB();
  await b;
  assert.equal(refreshCalls, 1);
});

test("a token that can't be saved still works, and login says it won't survive a restart", async (t) => {
  // The store's parent "directory" is a file, so every save fails.
  const blocker = tempStorePath("save-blocker");
  writeFileSync(blocker, "");
  t.after(() => rmSync(blocker, { force: true }));
  const store = new TokenStore(join(blocker, "tokens.json"), silentLogger());

  const port = await occupyPort(t);

  installFetch(
    t,
    mockFetch((url) =>
      url.includes("/oauth2/token")
        ? jsonResponse({ access_token: "acc", refresh_token: "ref", expires_in: 3600 })
        : jsonResponse({ id: 1, name: "me" }),
    ),
  );
  const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
  const client = new MalClient(config, silentLogger(), store);
  const { authorizeUrl } = await client.startLogin({ open: () => {} });
  const state = new URL(authorizeUrl).searchParams.get("state");
  const warning = await client.submitRedirect(
    `http://localhost:${port}/callback?code=C&state=${state}`,
  );
  assert.match(warning ?? "", /could not save/i);
  assert.equal((await client.getMyUserInfo()).name, "me");
});

describe("login callback listener", { timeout: 10_000 }, () => {
  function get(port: number, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      httpGet({ host: "127.0.0.1", port, path }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => resolve(body));
      }).on("error", reject);
    });
  }

  async function started(t: TestContext, port: number) {
    let exchanges = 0;
    installFetch(
      t,
      mockFetch((url) => {
        if (url.includes("/oauth2/token")) {
          exchanges += 1;
          return jsonResponse({ access_token: "acc", refresh_token: "ref", expires_in: 3600 });
        }
        return jsonResponse({ id: 1, name: "me" });
      }),
    );
    const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
    const client = new MalClient(config, silentLogger());
    const { authorizeUrl, listening } = await client.startLogin({ open: () => {} });
    assert.equal(listening, true);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    // A denial ends the login and closes the listener; a no-op if the test already finished it.
    t.after(() => get(port, `/callback?error=cleanup&state=${state}`).catch(() => undefined));
    return { client, state, exchanges: () => exchanges };
  }

  test("a redirect with the wrong state is not shown as a successful login", async (t) => {
    const port = await freePort();
    const { client } = await started(t, port);
    const page = await get(port, "/callback?code=X&state=forged");
    assert.doesNotMatch(page, /Logged in/);
    assert.notEqual(client.loginState(), "ready");
  });

  test("the same code arriving by listener and by paste is exchanged once, and both succeed", async (t) => {
    const port = await freePort();
    const { client, state, exchanges } = await started(t, port);
    const page = await get(port, `/callback?code=ONE&state=${state}`);
    assert.match(page, /Logged in/);
    await client.submitRedirect(`http://localhost:${port}/callback?code=ONE&state=${state}`);
    assert.equal(exchanges(), 1);
    assert.equal(client.loginState(), "ready");
  });

  test("a denied authorization ends the pending login", async (t) => {
    const port = await freePort();
    const { client, state } = await started(t, port);
    await get(port, `/callback?error=access_denied&state=${state}`);
    await assert.rejects(() => client.submitRedirect("BARECODE"), /no login in progress/i);
  });

  test("a port already taken on ::1 counts as busy, so the redirect isn't lost to that server", async (t) => {
    let port: number;
    try {
      port = await occupyPort(t, "::1");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") {
        return t.skip("no IPv6 loopback on this machine");
      }
      throw err;
    }
    const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
    const client = new MalClient(config, silentLogger());
    const { listening } = await client.startLogin({ open: () => {} });
    assert.equal(listening, false);
  });
});

test("a process with no token picks up a login another process saved", async (t) => {
  const storePath = tempStorePath("late-login");
  rmSync(storePath, { force: true });
  t.after(() => rmSync(storePath, { force: true }));
  installFetch(
    t,
    mockFetch((_url, init) => {
      const auth = (init?.headers as Record<string, string>)["Authorization"];
      return jsonResponse({ id: 1, name: "tester", used: auth });
    }),
  );
  const b = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "id" }),
    silentLogger(),
    new TokenStore(storePath, silentLogger()),
  );
  assert.notEqual(b.loginState(), "ready");
  // login_mal ran in another client's server process.
  new TokenStore(storePath, silentLogger()).save({
    accessToken: "from-a",
    refreshToken: "r-a",
    expiresAt: Date.now() + 3_600_000,
  });
  assert.equal(b.loginState(), "ready");
  const res = (await b.getMyUserInfo()) as Record<string, unknown>;
  assert.equal(res["used"], "Bearer from-a");
});

test("a process locked out by a lost refresh race recovers once the winner saves", async (t) => {
  // MAL rejected B's spent token before A had written the rotated pair, so B found nothing newer
  // and wiped. A's save lands afterwards; B must not stay logged out until a restart.
  const storePath = tempStorePath("race-recover");
  rmSync(storePath, { force: true });
  t.after(() => rmSync(storePath, { force: true }));
  const store = new TokenStore(storePath, silentLogger());
  store.save({ accessToken: "a0", refreshToken: "r0", expiresAt: 0 });
  installFetch(
    t,
    mockFetch((url, init) => {
      if (url.includes("/oauth2/token"))
        return jsonResponse({ error: "invalid_grant" }, { status: 400 });
      const auth = (init?.headers as Record<string, string>)["Authorization"];
      return jsonResponse({ id: 1, name: "tester", used: auth });
    }),
  );
  const b = new MalClient(loadConfig({ MAL_CLIENT_ID: "id" }), silentLogger(), store);
  await assert.rejects(() => b.getMyUserInfo(), /login_mal/);
  assert.notEqual(b.loginState(), "ready");
  new TokenStore(storePath, silentLogger()).save({
    accessToken: "a1",
    refreshToken: "r1",
    expiresAt: Date.now() + 3_600_000,
  });
  const res = (await b.getMyUserInfo()) as Record<string, unknown>;
  assert.equal(res["used"], "Bearer a1");
});

// A slow exchange of an older login_mal must not replace a newer login that already finished
// (maybe another account), nor save over it.
test("an older login's slow exchange doesn't replace a newer finished login", async (t) => {
  const port = await occupyPort(t);
  const storePath = tempStorePath("two-logins");
  rmSync(storePath, { force: true });
  t.after(() => rmSync(storePath, { force: true }));
  const { promise: slow, resolve: releaseFirst } = Promise.withResolvers<void>();
  installFetch(
    t,
    mockFetch(async (url, init) => {
      if (url.includes("/oauth2/token")) {
        const code = new URLSearchParams(String(init?.body ?? "")).get("code");
        if (code === "C1") await slow;
        return jsonResponse({
          access_token: `A-${code}`,
          refresh_token: `R-${code}`,
          expires_in: 3600,
        });
      }
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      return jsonResponse({ id: 1, name: auth.replace("Bearer ", "") });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) }),
    silentLogger(),
    new TokenStore(storePath, silentLogger()),
  );
  const stateOf = async () =>
    new URL((await client.startLogin({ open: () => {} })).authorizeUrl).searchParams.get("state")!;
  const s1 = await stateOf();
  const first = client.submitRedirect(`http://localhost:${port}/callback?code=C1&state=${s1}`);
  const s2 = await stateOf();
  await client.submitRedirect(`http://localhost:${port}/callback?code=C2&state=${s2}`);
  releaseFirst();
  // An error, not the "logged in, but not saved" warning the callback page and the tool show.
  await assert.rejects(first, (e: ApiError) => e.hint === "login_superseded");
  assert.equal((await client.getMyUserInfo()).name, "A-C2");
  assert.equal((JSON.parse(readFileSync(storePath, "utf8")) as TokenState).refreshToken, "R-C2");
});

test("a code exchange that failed on a blip can be retried with the same paste", async (t) => {
  const port = await occupyPort(t);
  let exchanges = 0;
  installFetch(
    t,
    mockFetch((url) => {
      if (url.includes("/oauth2/token")) {
        exchanges += 1;
        return exchanges === 1
          ? jsonResponse({ error: "boom" }, { status: 503 })
          : jsonResponse({ access_token: "acc", refresh_token: "ref", expires_in: 3600 });
      }
      return jsonResponse({ id: 1, name: "me" });
    }),
  );
  const client = new MalClient(
    loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) }),
    silentLogger(),
  );
  const { authorizeUrl } = await client.startLogin({ open: () => {} });
  const state = new URL(authorizeUrl).searchParams.get("state");
  const redirect = `http://localhost:${port}/callback?code=C&state=${state}`;
  await assert.rejects(() => client.submitRedirect(redirect));
  await client.submitRedirect(redirect);
  assert.equal(exchanges, 2);
  assert.equal(client.loginState(), "ready");
});

test("the callback page says when the token couldn't be saved", { timeout: 10_000 }, async (t) => {
  const blocker = tempStorePath("page-save-blocker");
  writeFileSync(blocker, "");
  t.after(() => rmSync(blocker, { force: true }));
  installFetch(
    t,
    mockFetch(() => jsonResponse({ access_token: "acc", refresh_token: "ref", expires_in: 3600 })),
  );
  const port = await freePort();
  const config = loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) });
  const client = new MalClient(
    config,
    silentLogger(),
    new TokenStore(join(blocker, "t.json"), silentLogger()),
  );
  const { authorizeUrl, listening } = await client.startLogin({ open: () => {} });
  assert.equal(listening, true);
  const state = new URL(authorizeUrl).searchParams.get("state");
  const page = await new Promise<string>((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path: `/callback?code=C&state=${state}` }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve(body));
    }).on("error", reject);
  });
  assert.match(page, /could not be saved/);
});

// MAL rotates the refresh token on every refresh: an aborted token request would spend the old
// token and drop the new one, logging the user out. So a cancelled call must not abort it
// (HttpClient only lets a call's signal abort a GET), and the new token must still be stored.
test("cancelling a call mid-refresh still completes the refresh and stores the new token", async (t) => {
  const storePath = tempStorePath("refresh-cancel");
  rmSync(storePath, { force: true });
  const config = loadConfig({
    MAL_ACCESS_TOKEN: "old",
    MAL_CLIENT_ID: "id",
    MAL_REFRESH_TOKEN: "r1",
  });
  const store = new TokenStore(storePath, silentLogger());
  const { promise: tokenAnswered, resolve: answerToken } = Promise.withResolvers<void>();
  let tokenAborted = false;
  const mock = mockFetch(async (url, init) => {
    if (url.includes("/oauth2/token")) {
      init?.signal?.addEventListener("abort", () => (tokenAborted = true));
      await tokenAnswered; // MAL is slow to answer; the client cancels meanwhile
      return jsonResponse({ access_token: "new", refresh_token: "r2", expires_in: 3600 });
    }
    const auth = new Headers(init?.headers).get("authorization");
    return auth === "Bearer new"
      ? jsonResponse({ id: 1, name: "me" })
      : jsonResponse({ error: "unauthorized" }, { status: 401 });
  });
  installFetch(t, mock);
  try {
    const client = new MalClient(config, silentLogger(), store);
    const call = new AbortController();
    const pending = callSignal.run(call.signal, () => client.getMyUserInfo());
    pending.catch(() => {}); // its outcome no longer matters once cancelled
    while (!mock.calls.some((c) => c.url.includes("/oauth2/token"))) {
      await new Promise((r) => setTimeout(r, 1));
    }
    call.abort();
    answerToken();
    await pending.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(tokenAborted, false, "the token request ran to completion");
    const persisted = JSON.parse(readFileSync(storePath, "utf8")) as TokenState;
    assert.equal(persisted.refreshToken, "r2", "the rotated refresh token was stored");
    assert.equal(persisted.accessToken, "new");
  } finally {
    rmSync(storePath, { force: true });
  }
});

// Real MAL responses (fixtures/mal-live.json, captured live with dummy credentials), so these
// tests check our classification against what MAL actually sends — the RFC-shaped mocks above
// once passed while real MAL's `401 invalid_request` for a dead refresh token went unhandled.
describe("recorded MAL responses", () => {
  const recorded = (
    JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "mal-live.json"), "utf8")) as {
      responses: Record<string, { status: number; body: unknown }>;
    }
  ).responses;
  const reply = (name: string) =>
    jsonResponse(recorded[name]!.body, { status: recorded[name]!.status });

  test("a rejected access token (MAL's real 401 invalid_token) is unauthorized", async (t) => {
    installFetch(
      t,
      mockFetch(() => reply("list-bad-bearer")),
    );
    const client = new MalClient(loadConfig({ MAL_ACCESS_TOKEN: "garbage" }), silentLogger());
    await assert.rejects(
      () => client.getMyAnimeList({}),
      (err: unknown) => err instanceof ApiError && err.code === "unauthorized",
    );
  });

  test("a rejected login code (MAL's real 400 invalid_request) is bad_request, not internal", async (t) => {
    const port = await occupyPort(t);
    installFetch(
      t,
      mockFetch(() => reply("token-code-garbage")),
    );
    const client = new MalClient(
      loadConfig({ MAL_CLIENT_ID: "cid", MAL_OAUTH_PORT: String(port) }),
      silentLogger(),
    );
    const { authorizeUrl } = await client.startLogin({ open: () => {} });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await assert.rejects(
      () => client.submitRedirect(`http://localhost:${port}/callback?code=bad&state=${state}`),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === "bad_request" &&
        /malformed/.test(err.upstreamReason ?? ""),
    );
  });
});
