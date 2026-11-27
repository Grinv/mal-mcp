// Live contract tests against the real, OAuth-authenticated MyAnimeList API
// (MalClient). Skipped unless RUN_LIVE is set AND real credentials are present
// (MAL_ACCESS_TOKEN, or MAL_CLIENT_ID + MAL_REFRESH_TOKEN) — see docs/auth.md.
// These exist to catch upstream schema drift the new response-validation in
// mal.ts (MyUserInfoSchema/MalListResponseSchema/ListStatusUpdateResponseSchema)
// would reject — a mocked test can't tell us the *real* API still matches them.
//   RUN_LIVE=1 npm test   (reads .env via --env-file, see scripts/run-tests.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MalClient } from "../clients/mal.ts";
import { ApiError } from "../lib/errors.ts";
import { loadConfig } from "../config.ts";
import { silentLogger } from "./helpers.ts";

const hasCreds = Boolean(
  process.env.MAL_ACCESS_TOKEN || (process.env.MAL_CLIENT_ID && process.env.MAL_REFRESH_TOKEN),
);
const skip =
  process.env.RUN_LIVE && hasCreds
    ? false
    : "set RUN_LIVE=1 plus MAL_ACCESS_TOKEN or MAL_CLIENT_ID+MAL_REFRESH_TOKEN to run live MAL contract tests";

const client = new MalClient(loadConfig(), silentLogger());

test("live: getMyUserInfo satisfies MyUserInfoSchema", { skip }, async () => {
  const info = (await client.getMyUserInfo()) as Record<string, unknown>;
  assert.equal(typeof info["id"], "number");
  assert.equal(typeof info["name"], "string");
});

test("live: getMyAnimeList satisfies MalListResponseSchema", { skip }, async () => {
  const res = (await client.getMyAnimeList({ limit: 5 })) as {
    items: Record<string, unknown>[];
    has_next_page: boolean;
  };
  assert.ok(Array.isArray(res.items));
  assert.equal(typeof res.has_next_page, "boolean");
});

test("live: getMyMangaList satisfies MalListResponseSchema", { skip }, async () => {
  const res = (await client.getMyMangaList({ limit: 5 })) as { items: unknown[] };
  assert.ok(Array.isArray(res.items));
});

// A real write, kept safe: only touches an entry that isn't already on the live
// list (checked first — skip rather than risk overwriting real data), and always
// deletes it again in `finally`. Validates ListStatusUpdateResponseSchema against
// an actual update_my_anime_status response, not a mocked one.
test(
  "live: updateMyAnimeStatus satisfies ListStatusUpdateResponseSchema, then cleans up",
  { skip },
  async (t) => {
    const TEST_ANIME_ID = 1; // Cowboy Bebop — just used as a scratch list entry
    const existing = (await client.getMyAnimeList({ limit: 1000 })) as {
      items: { mal_id?: number }[];
    };
    if (existing.items.some((i) => i.mal_id === TEST_ANIME_ID)) {
      t.skip(
        `anime ${TEST_ANIME_ID} is already on the live list — skipping to avoid clobbering it`,
      );
      return;
    }
    try {
      const updated = (await client.updateMyAnimeStatus(TEST_ANIME_ID, {
        status: "plan_to_watch",
      })) as Record<string, unknown>;
      assert.equal(updated["status"], "plan_to_watch");
    } finally {
      await client.deleteMyAnimeListItem(TEST_ANIME_ID);
    }
  },
);

// MAL's verdict on a dead refresh token, live: the code it sends decides whether we clear the
// token (it once differed from the RFC's, and RFC-shaped mocks hid that). Needs only a Client ID;
// the refresh token is garbage and the token store a throwaway file, so no real login is touched.
test(
  "live: MAL's answer to a dead refresh token is recognized as one",
  {
    skip:
      process.env.RUN_LIVE && process.env.MAL_CLIENT_ID
        ? false
        : "set RUN_LIVE=1 and MAL_CLIENT_ID to run the live refresh-rejection check",
  },
  async (t) => {
    const storePath = join(tmpdir(), `mal-mcp-live-dead-refresh-${randomUUID()}.json`);
    t.after(() => rmSync(storePath, { force: true }));
    const dead = new MalClient(
      loadConfig({
        MAL_CLIENT_ID: process.env.MAL_CLIENT_ID,
        MAL_REFRESH_TOKEN: "def50200-not-a-real-refresh-token",
        MAL_TOKEN_STORE: storePath,
      }),
      silentLogger(),
    );
    await assert.rejects(
      () => dead.getMyUserInfo(),
      (err: unknown) =>
        err instanceof ApiError &&
        err.code === "unauthorized" &&
        err.hint === "refresh_token_rejected",
    );
  },
);
