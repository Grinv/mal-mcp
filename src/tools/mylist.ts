// Personal-list tools backed by the official MAL API. These require a user
// token; when none is configured they return a clear, actionable error instead
// of failing the whole server. Write tools carry destructive/idempotent hints.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  type MalClient,
  MyUserInfoSchema,
  ListStatusUpdateResponseSchema,
} from "../clients/mal.ts";
import type { LoginState } from "../clients/malAuth.ts";
import {
  ANIME_LIST_STATUSES,
  MANGA_LIST_STATUSES,
  ANIME_LIST_SORT,
  MANGA_LIST_SORT,
} from "../clients/malEnums.ts";
import {
  myListSchema,
  deleteAnimeItemSchema,
  deleteMangaItemSchema,
} from "../lib/format.schemas.ts";
import type { Logger } from "../lib/logger.ts";
import { ToolError } from "../lib/errors.ts";
import { defineTool, registerTools } from "./spec.ts";

// What to do, per reason the personal-list tools can't run (MalClient.loginState).
const NEEDS_LOGIN: Record<Exclude<LoginState, "ready">, string> = {
  no_client_id:
    "This tool needs a MyAnimeList login: register a MAL API app (type 'other') at " +
    "https://myanimelist.net/apiconfig, set MAL_CLIENT_ID in your MCP client config, then run " +
    "login_mal once — the token is stored and refreshed automatically afterwards. See " +
    "docs/auth.md (it also covers supplying a token through the environment instead).",
  not_logged_in:
    "This tool needs a MyAnimeList login: run login_mal once — the token is stored and " +
    "refreshed automatically afterwards. See docs/auth.md.",
  logged_out:
    "The saved MyAnimeList login can no longer be renewed (MyAnimeList refused its refresh " +
    "token): run login_mal to log in again. See docs/auth.md.",
  store_unusable:
    "The saved MyAnimeList token file can't be read (the server log says where and why): " +
    "run login_mal to replace it, or fix the file. See docs/auth.md.",
};

const animeListStatus = z.enum(ANIME_LIST_STATUSES).describe("List status bucket.");
const mangaListStatus = z.enum(MANGA_LIST_STATUSES).describe("List status bucket.");
const score = z.int().min(0).max(10).describe("Score 0-10 (0 clears the score).");
const priority = z.int().min(0).max(2).describe("List priority: 0 = low, 1 = medium, 2 = high.");
const rewatchValue = z
  .int()
  .min(0)
  .max(5)
  .describe("Rewatch/reread value: 0 = none … 5 = very high.");
const tags = z.string().describe("Comma-separated free-text tags.");
const listLimit = z.int().min(1).max(1000).describe("Max results (1-1000).");
const offset = z.int().min(0).describe("Offset for pagination.");
const malId = z
  .int()
  .positive()
  .describe(
    "MyAnimeList numeric ID of the target entry. (The read tools call this same id `id`; it's " +
      "named anime_id/manga_id here to match MAL's own write endpoints.) Obtain it from " +
      "search_anime/search_manga, or from get_my_anime_list/get_my_manga_list for an entry " +
      "already on your list.",
  );
const date = z.iso.date().describe("Date as YYYY-MM-DD.");

export function registerMyListTools(server: McpServer, mal: MalClient, logger: Logger): void {
  // Run a personal-list operation only when authenticated; otherwise return an
  // actionable error instead of failing. Checked live (not the startup config
  // snapshot) so a token obtained via login_mal this session unlocks the tools
  // immediately.
  const requireToken = async <T>(fn: () => Promise<T>): Promise<T> => {
    const state = mal.loginState();
    if (state !== "ready") throw new ToolError("not_configured", NEEDS_LOGIN[state]);
    return fn();
  };

  const tools = [
    defineTool({
      name: "get_my_user_info",
      title: "Get my MAL profile",
      description:
        "Get the logged-in user's MyAnimeList profile and anime watch-status statistics. " +
        "Requires a MyAnimeList login. Anime-only — the official API has no manga " +
        "statistics field at all, and there is no tool for a user's manga read stats.",
      inputSchema: z.strictObject({}),
      outputSchema: MyUserInfoSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
      handler: () => requireToken(() => mal.getMyUserInfo()),
    }),
    defineTool({
      name: "get_my_anime_list",
      title: "Get my anime list",
      description:
        "Get the authenticated user's own anime list, with each entry's status, score and progress. " +
        "Requires a MyAnimeList login.",
      inputSchema: z.strictObject({
        status: animeListStatus.optional(),
        sort: z
          .enum(ANIME_LIST_SORT)
          .describe(
            "Sort order. list_score/list_updated_at return highest/most-recent first; " +
              "anime_title returns A-Z.",
          )
          .optional(),
        limit: listLimit.optional(),
        offset: offset.optional(),
      }),
      outputSchema: myListSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
      handler: (args) => requireToken(() => mal.getMyAnimeList(args)),
    }),
    defineTool({
      name: "get_my_manga_list",
      title: "Get my manga list",
      description:
        "Get the authenticated user's own manga list, with status, score and progress. " +
        "Requires a MyAnimeList login.",
      inputSchema: z.strictObject({
        status: mangaListStatus.optional(),
        sort: z
          .enum(MANGA_LIST_SORT)
          .describe(
            "Sort order. list_score/list_updated_at return highest/most-recent first; " +
              "manga_title returns A-Z.",
          )
          .optional(),
        limit: listLimit.optional(),
        offset: offset.optional(),
      }),
      outputSchema: myListSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
      handler: (args) => requireToken(() => mal.getMyMangaList(args)),
    }),
    defineTool({
      name: "update_my_anime_status",
      title: "Update my anime status",
      description:
        "Add or update an anime on the authenticated user's list (status, score, watched episodes, " +
        "dates). Creates the entry if absent; fields you omit are left unchanged on an existing " +
        "entry. Provide at least one field besides anime_id. Setting `completed` makes MAL fill " +
        "in the anime's full episode count, overriding any num_watched_episodes sent with it; the " +
        "returned status shows what MAL stored. Requires a MyAnimeList login.",
      inputSchema: z.strictObject({
        anime_id: malId,
        status: animeListStatus.optional(),
        score: score.optional(),
        num_watched_episodes: z
          .int()
          .min(0)
          .describe(
            "Episodes watched. Note: get_my_anime_list returns this same value as " +
              "`num_episodes_watched` — the field name is intentionally different here.",
          )
          .optional(),
        is_rewatching: z.boolean().describe("Whether currently rewatching.").optional(),
        num_times_rewatched: z.int().min(0).describe("Times rewatched.").optional(),
        rewatch_value: rewatchValue.optional(),
        priority: priority.optional(),
        tags: tags.optional(),
        start_date: date.optional(),
        finish_date: date.optional(),
        comments: z.string().describe("Free-text comments.").optional(),
      }),
      outputSchema: ListStatusUpdateResponseSchema,
      // Destructive: a sent field overwrites what was stored (and `completed` the progress).
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: ({ anime_id, ...update }) =>
        requireToken(async () => {
          if (Object.keys(update).length === 0) {
            throw new ToolError(
              "invalid_arguments",
              "Provide at least one field besides anime_id.",
            );
          }
          return mal.updateMyAnimeStatus(anime_id, update);
        }),
    }),
    defineTool({
      name: "update_my_manga_status",
      title: "Update my manga status",
      description:
        "Add or update a manga on the authenticated user's list (status, score, chapters/volumes " +
        "read, dates). Creates the entry if absent; fields you omit are left unchanged on an existing " +
        "entry. Provide at least one field besides manga_id. Setting `completed` makes MAL fill " +
        "in the manga's full chapter and volume counts, overriding any sent with it; the returned " +
        "status shows what MAL stored. Requires a MyAnimeList login.",
      inputSchema: z.strictObject({
        manga_id: malId,
        status: mangaListStatus.optional(),
        score: score.optional(),
        num_chapters_read: z.int().min(0).describe("Chapters read.").optional(),
        num_volumes_read: z.int().min(0).describe("Volumes read.").optional(),
        start_date: date.optional(),
        finish_date: date.optional(),
        is_rereading: z.boolean().describe("Whether currently rereading.").optional(),
        num_times_reread: z.int().min(0).describe("Times reread.").optional(),
        reread_value: rewatchValue.optional(),
        priority: priority.optional(),
        tags: tags.optional(),
        comments: z.string().describe("Free-text comments.").optional(),
      }),
      outputSchema: ListStatusUpdateResponseSchema,
      // Destructive: a sent field overwrites what was stored (and `completed` the progress).
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: ({ manga_id, ...update }) =>
        requireToken(async () => {
          if (Object.keys(update).length === 0) {
            throw new ToolError(
              "invalid_arguments",
              "Provide at least one field besides manga_id.",
            );
          }
          return mal.updateMyMangaStatus(manga_id, update);
        }),
    }),
    defineTool({
      name: "delete_my_anime_list_item",
      title: "Remove anime from my list",
      description:
        "Remove an anime entry from the authenticated user's list. This cannot be undone. " +
        "Returns `deleted: true` whenever MAL accepts the request — including when the anime " +
        "was never on the list to begin with, since MAL's own delete endpoint doesn't " +
        "distinguish the two — so success alone isn't proof something existed; check " +
        "get_my_anime_list first if you need to confirm. Requires a MyAnimeList login.",
      inputSchema: z.strictObject({ anime_id: malId }),
      outputSchema: deleteAnimeItemSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: ({ anime_id }) => requireToken(() => mal.deleteMyAnimeListItem(anime_id)),
    }),
    defineTool({
      name: "delete_my_manga_list_item",
      title: "Remove manga from my list",
      description:
        "Remove a manga entry from the authenticated user's list. This cannot be undone. " +
        "Returns `deleted: true` whenever MAL accepts the request — including when the manga " +
        "was never on the list to begin with, since MAL's own delete endpoint doesn't " +
        "distinguish the two — so success alone isn't proof something existed; check " +
        "get_my_manga_list first if you need to confirm. Requires a MyAnimeList login.",
      inputSchema: z.strictObject({ manga_id: malId }),
      outputSchema: deleteMangaItemSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: ({ manga_id }) => requireToken(() => mal.deleteMyMangaListItem(manga_id)),
    }),
  ];

  registerTools(server, tools, logger);
}
