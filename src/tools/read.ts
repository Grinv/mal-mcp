// Read-only tools backed by Tenrai (no credentials required). Each tool maps a
// validated input to one TenraiClient call (registerTools wraps the result and any
// failure), so the handlers stay one-liners. Descriptions and
// per-field `.describe()` text are written for the calling model: they explain
// when to use a tool and the meaning/units of every parameter.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "../lib/logger.ts";
import type { TenraiClient } from "../clients/tenrai.ts";
import {
  ANIME_MEDIA_TYPES,
  MANGA_MEDIA_TYPES,
  CONTENT_RATINGS,
  ANIME_STATUSES,
  MANGA_STATUSES,
  SORT_DIRS,
  ANIME_ORDER_BY,
  MANGA_ORDER_BY,
  ANIME_TOP_FILTERS,
  MANGA_TOP_FILTERS,
  SEASON_NAMES,
  SEASON_ORDER_BY,
  SCHEDULE_DAYS,
  REVIEW_SORTS,
  TRI_STATES,
  REVIEW_SENTIMENTS,
  CHARACTER_ORDER_BY,
  PERSON_ORDER_BY,
  PRODUCER_ORDER_BY,
  MAGAZINE_ORDER_BY,
  GENRE_FILTERS,
  STACK_ORDER_BY,
  STACK_TYPES,
} from "../clients/tenraiEnums.ts";
import { defineTool, registerTools } from "./spec.ts";
import {
  animeDetailSchema,
  animeSummarySchema,
  animeVideosSchema,
  charactersSchema,
  characterEntitySchema,
  episodesSchema,
  genresSchema,
  listPageSchema,
  magazineSchema,
  mangaDetailSchema,
  mangaSummarySchema,
  newsItemSchema,
  personEntitySchema,
  producerSchema,
  producerDetailSchema,
  recommendationsSchema,
  recentRecommendationsSchema,
  reviewsSchema,
  seasonsListSchema,
  staffSchema,
  statisticsSchema,
  stacksSchema,
  stackDetailSchema,
} from "../lib/format.schemas.ts";
import {
  ANIME_LIST_FALLBACK_GAPS,
  ANIME_DETAIL_FALLBACK_GAPS_FULL,
  ANIME_STATISTICS_FALLBACK_GAPS,
  MANGA_LIST_FALLBACK_GAPS,
  MANGA_DETAIL_FALLBACK_GAPS_FULL,
} from "../lib/formatOfficial.ts";

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

/** Render a fallback field-gap list as backtick-joined names for a tool description — kept in
 *  sync with the actual fallback behavior via formatOfficial.ts's exported gap constants and the
 *  tests that check them against a fully-populated node (see formatOfficial.test.ts). */
const gapList = (fields: readonly string[]) => fields.map((f) => `\`${f}\``).join("/");

// Every z.enum(...) below builds directly off the `as const` arrays exported by tenraiEnums.ts —
// that module is the single source of truth for which values Tenrai actually accepts; nothing
// here re-types a literal value list, so the two layers cannot drift apart.
const animeType = z.enum(ANIME_MEDIA_TYPES).describe("A media type.");
const animeStatus = z.enum(ANIME_STATUSES).describe("Filter by airing status.");
const mangaType = z.enum(MANGA_MEDIA_TYPES).describe("A publication type.");
const mangaStatus = z.enum(MANGA_STATUSES).describe("Filter by publication status.");
// Tenrai ignores `sort` unless `order_by` is also set (verified live: `sort=asc`/`desc` alone
// return the identical default order).
const sortDir = z
  .enum(SORT_DIRS)
  .describe("Sort direction. Only takes effect together with `order_by`; ignored on its own.");
// search_anime/search_manga: the same, and ascending by default (verified live: order_by=score
// lists 1.89, 2.03, … first; order_by=members lists 0-member entries first).
const searchSortDir = z
  .enum(SORT_DIRS)
  .describe(
    "Sort direction. Only takes effect together with `order_by`, and defaults to asc " +
      "(lowest/fewest first): pass desc for the highest score or most members first.",
  );
// Directories (producers, magazines) sort on their own too, ascending by default (verified live:
// /producers lists ids 1, 2, 3, and with sort=desc alone 3428, 3426, 3425).
const directorySortDir = z
  .enum(SORT_DIRS)
  .describe(
    "Sort direction; defaults to asc, and applies with or without `order_by`: pass desc for " +
      "the most `count` first.",
  );
// Interest stacks sort on their own too, newest first by default (verified live: /stacks lists
// 94493, 94487, … and with sort=asc alone 11, 12, 13).
const stackSortDir = z
  .enum(SORT_DIRS)
  .describe(
    "Sort direction; defaults to desc (newest/largest first), or asc (A-Z) for `title`, and " +
      "applies with or without `order_by`.",
  );
// Tenrai v1.0.24: every `limit`-taking list endpoint shares one 100-per-page ceiling (verified
// live — `limit=101` is a 400 "must be <= 100").
const limit = z.int().min(1).max(100).describe("Max results per page (1-100).");
// Tenrai caps every `q` at 300 characters (verified live: 301 is a 400), so each query field
// below carries .max(300) to fail fast with a clear message instead.
// Tenrai v1.0.24: one 20000-page ceiling on every page-taking route, top lists included
// (verified live — `page=20001` is a 400 "Page must be 20000 or lower").
const page = z.int().min(1).max(20000).describe("1-based page number for pagination (1-20000).");
/** Every free-text query field: trimmed, non-empty, and within Tenrai's 300-character cap. */
const qText = z.string().trim().min(1).max(300);
const sfw = z
  .boolean()
  .describe(
    "If true, exclude adult/explicit-rated entries (R+ Mild Nudity and up). Defaults to " +
      "false (no filtering). Note: this alone still allows mainstream, safely-rated shows " +
      "tagged with the Ecchi genre (fanservice) through — use `sfw_strict` to also exclude those.",
  );
const sfwStrict = z
  .boolean()
  .describe(
    "If true, exclude adult/explicit-rated entries AND anything tagged with the Ecchi genre, " +
      "even otherwise-mainstream/safely-rated shows. Stricter than `sfw` alone. Defaults to false.",
  );
/** Spread into any inputSchema that takes both content-filter flags — every such tool takes the
 *  identical pair, so this keeps them from drifting independently. */
const sfwParams = { sfw: sfw.optional(), sfw_strict: sfwStrict.optional() };
const malId = z.int().positive().describe("MyAnimeList numeric ID.");
const genreFilter = z
  .enum(GENRE_FILTERS)
  .describe("Restrict to one kind of tag. Omit to list all.");
/** Tenrai caps every comma-separated ID list at 25 entries. */
const commaIds = z
  .string()
  .regex(/^\d+(,\d+)*$/, "Comma-separated numeric IDs, e.g. '1,4' — no other format.")
  .refine((s) => s.split(",").length <= 25, "Maximum 25 comma-separated IDs.");
const genreIds = (lookupTool: string) =>
  commaIds.describe(
    `Comma-separated MAL genre IDs to include (max 25), e.g. '1,4'. Look up IDs with ${lookupTool}.`,
  );
const genreIdsExclude = (lookupTool: string) =>
  commaIds.describe(
    `Comma-separated MAL genre IDs to exclude (max 25), e.g. '1,4'. Look up IDs with ${lookupTool}.`,
  );
const contentRating = z
  .enum(CONTENT_RATINGS)
  .describe(
    "A MAL content rating: g (All Ages), pg (Children), pg13 (Teens 13+), r17 (17+ violence/" +
      "profanity), r (R+ Mild Nudity), rx (Rx Hentai).",
  );
const ratingFilter = z
  .array(contentRating)
  .describe(
    "Restrict to one or more specific content ratings. More granular than `sfw`/`sfw_strict` " +
      "— use this to target a precise rating band instead of a blanket adult-content cutoff.",
  );
const minScore = z.number().min(0).max(10).describe("Minimum average MAL score (inclusive), 0-10.");
const maxScore = z.number().min(1).max(10).describe("Maximum average MAL score (inclusive), 1-10.");
const minMembers = z
  .int()
  .min(0)
  .describe("Minimum member count (MAL users with the entry on their list), inclusive.");
const maxMembers = z
  .int()
  .min(0)
  .describe(
    "Maximum member count (MAL users with the entry on their list), inclusive — a low cap " +
      "surfaces lesser-known entries.",
  );
/** get_top_anime/get_top_manga's score and popularity bounds; Tenrai-only (see each description). */
const yearValue = z.int().min(1).max(9999);
/** Start-year filters, shared by get_top_* and search_* (Tenrai takes the same three on both). */
const yearParams = {
  year: z
    .array(yearValue)
    .min(1)
    .max(25)
    .describe(
      "Only entries that started (aired/published) in one of these calendar years, e.g. [2024]. " +
        "For anime this can differ from MAL's season year. Cannot be combined with " +
        "min_year/max_year.",
    )
    .optional(),
  min_year: yearValue
    .describe("Only entries that started in this calendar year or later.")
    .optional(),
  max_year: yearValue
    .describe("Only entries that started in this calendar year or earlier.")
    .optional(),
};
const topRangeParams = {
  min_score: minScore.optional(),
  max_score: maxScore.optional(),
  min_members: minMembers.optional(),
  max_members: maxMembers.optional(),
  ...yearParams,
};
const scoredByParams = {
  min_scored_by: z
    .int()
    .min(0)
    .describe(
      "Minimum number of MAL users who scored the entry, inclusive — screens out scores based on a handful of votes.",
    )
    .optional(),
  max_scored_by: z
    .int()
    .min(0)
    .describe("Maximum number of MAL users who scored the entry, inclusive.")
    .optional(),
};
/** get_top_*: Tenrai rejects `year` together with `min_year`/`max_year`. */
const notYearAndRange = (a: { year?: number[]; min_year?: number; max_year?: number }) =>
  !(a.year && (a.min_year !== undefined || a.max_year !== undefined));
const notYearAndRangeError = {
  message: "`year` cannot be combined with `min_year`/`max_year` — pass one or the other.",
  path: ["year"],
};
/** search_*: Tenrai rejects `score` together with `min_score`/`max_score` (400, verified live). */
const notScoreAndRange = (a: { score?: number; min_score?: number; max_score?: number }) =>
  !(a.score !== undefined && (a.min_score !== undefined || a.max_score !== undefined));
const notScoreAndRangeError = {
  message: "`score` cannot be combined with `min_score`/`max_score` — pass one or the other.",
  path: ["score"],
};
const searchIds = (kind: string) =>
  commaIds.describe(
    `Comma-separated MAL ${kind} IDs to restrict to (max 25), e.g. '1,5114' — fetches the ` +
      "summaries (score, genres, …) of several known mal_ids in one call.",
  );
const letterFilter = z
  .string()
  .length(1)
  .describe("Restrict results to entries whose title starts with this single letter.");
/** search_anime/search_manga: Tenrai 400s on `letter` together with `q` ("The letter query
 *  parameter cannot be combined with q", verified live) — reject it before the round-trip. */
const notBothQAndLetter = (a: { q?: string; letter?: string }): boolean =>
  !(a.q !== undefined && a.letter !== undefined);
const notBothQAndLetterError = {
  message: "`letter` cannot be combined with `q` — pass one or the other.",
  path: ["letter"],
};
// Tenrai also accepts a bare year or year-month (verified live: `2020-05` and `2020-05-01` match
// the same set).
const partialDate = z
  .string()
  .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, "Date must be YYYY, YYYY-MM or YYYY-MM-DD.");
const startDate = partialDate.describe(
  "Only include entries whose start date is on or after this date: YYYY-MM-DD, or YYYY-MM / " +
    "YYYY for the start of that month/year.",
);
const endDate = partialDate.describe(
  "Only include entries whose end date is on or before this date: YYYY-MM-DD, or YYYY-MM / " +
    "YYYY for the end of that month/year. Entries with no end date are excluded.",
);
const unapproved = z
  .enum(TRI_STATES)
  .describe(
    "Entries not yet approved by MAL's moderators: 'true' also includes them, 'false' " +
      "(default) excludes them, 'only' returns exclusively unapproved entries.",
  );
const kidsFlag = z
  .boolean()
  .describe("If true, exclude entries tagged as children's/kids content. Defaults to false.");
// The per-title review endpoints take no `limit` and always serve a fixed 20-review page
// (verified live), so `limit` can only trim that page client-side — never more than 20.
const reviewLimit = z
  .int()
  .min(1)
  .max(20)
  .describe("How many of the page's reviews to return (1-20; a page holds 20).");
const reviewSort = z
  .enum(REVIEW_SORTS)
  .describe("Sort order. Defaults to most_helpful (Tenrai's own default) when omitted.");
const reviewTriState = (subject: string) =>
  z
    .enum(TRI_STATES)
    .describe(
      `Filter by ${subject}. 'true' includes them alongside other reviews, 'false' (default) ` +
        `excludes them, 'only' returns exclusively ${subject} reviews.`,
    );
const stackOrderBy = z
  .enum(STACK_ORDER_BY)
  .describe("Field to order by. Defaults to created_at (newest stacks first).");
/** Tenrai's include/exclude/only flag, as used by the interest-stack endpoints. */
const stackTriState = (subject: string) =>
  z
    .enum(TRI_STATES)
    .describe(
      `Filter by ${subject}. 'true' includes them alongside the rest, 'false' (default) ` +
        `excludes them, 'only' returns exclusively those.`,
    )
    .optional();
const reviewSentiment = z
  .enum(REVIEW_SENTIMENTS)
  .describe("Restrict to reviews with this overall sentiment tag. Omit for all sentiments.");

/** The filter set shared by get_seasonal_anime and get_upcoming_season (Tenrai's three
 *  `/seasons/*` list endpoints all accept the same one). */
const seasonListParams = {
  filter: z.array(animeType).min(1).describe("Restrict to one or more media types.").optional(),
  rating: ratingFilter.optional(),
  unapproved: unapproved.optional(),
  continuing: z
    .boolean()
    .describe(
      "If true, also include TV series continuing from a previous season. Defaults to false.",
    )
    .optional(),
  kids: kidsFlag.optional(),
  order_by: z
    .enum(SEASON_ORDER_BY)
    .describe(
      "Field to order by. Defaults to members. Beyond the plain fields: `added` = date MAL added " +
        "the entry (approved entries only, even with `unapproved`), " +
        "`score_change_30d` = change in MAL score over the last 30 days (risers with sort=desc, " +
        "fallers with asc), `score_spread` = standard deviation of user scores (higher = more " +
        "divisive), `members_gained_7d` = net new members over 7 days (what is catching on now).",
    )
    .optional(),
  // Unlike search's, this sort applies on its own too (to the default members order), and it
  // defaults to desc (verified live: order_by=popularity alone puts the least popular first) —
  // except for a title order, which defaults to asc (verified live: order_by=title is A-Z).
  sort: z
    .enum(SORT_DIRS)
    .describe(
      "Sort direction; defaults to desc (largest value first), with or without `order_by`, or to " +
        "asc (A-Z) when ordering by a title. For `rank` and `popularity`, where 1 is the best, " +
        "pass asc to get the best first.",
    )
    .optional(),
  ...sfwParams,
  limit: limit.optional(),
  page: page.optional(),
};
/** Both season tools fall back the same way, so they share one description of it. */
const SEASON_FALLBACK_NOTE =
  "If Tenrai is unavailable and MAL_CLIENT_ID is set, transparently retries via the official " +
  "API — `filter`/`rating`/`unapproved`/`continuing`/`kids` are silently dropped (no " +
  "equivalent there), `order_by`/`sort` keep only the default members-descending order " +
  `(anything else comes back unsorted), ${gapList(ANIME_LIST_FALLBACK_GAPS)} come back empty, ` +
  "and `sfw_strict` degrades to the same filtering as `sfw` there (no Ecchi-genre " +
  "distinction available).";
/** The list params every interest-stack list tool takes (get_interest_stacks adds `q` and
 *  `stack_type`; the per-title ones add `id`). */
const stackListParams = {
  order_by: stackOrderBy.optional(),
  sort: stackSortDir.optional(),
  spoilers: stackTriState("stacks flagged as containing spoilers"),
  challenges: stackTriState("challenge stacks (watch-along style lists)"),
  official: stackTriState("official MAL-editorial stacks"),
  ...sfwParams,
  limit: limit.optional(),
  page: page.optional(),
};

export function registerReadTools(server: McpServer, tenrai: TenraiClient, logger: Logger): void {
  const tools = [
    defineTool({
      name: "search_anime",
      title: "Search anime",
      description:
        "Search MyAnimeList anime by keyword; returns compact summaries (with the mal_id that " +
        "other anime tools require) plus pagination info. If Tenrai is unavailable and " +
        "MAL_CLIENT_ID is set and `q` has at least 3 characters (the official search rejects " +
        "anything shorter, so a filter-only or 1-2 character search has no fallback), " +
        "transparently retries via the official API, which " +
        "ignores every filter except `q`/`sfw`/`limit`/`page` (`type`/`status`/`genres`/`genres_exclude`/" +
        "`rating`/`score`/`min_score`/`max_score`/`min_scored_by`/`max_scored_by`/`year`/`min_year`/`max_year`/`ids`/`letter`/`producers`/`start_date`/`end_date`/" +
        "`unapproved`/`order_by`/`sort` are silently dropped, and `sfw_strict` degrades to the " +
        "same filtering as `sfw`), " +
        `always returns empty ${gapList(ANIME_LIST_FALLBACK_GAPS)} (no official-API ` +
        "equivalent for any of these), and — for a query with no real title match — comes back with a page of " +
        "unrelated anime instead of an empty result (a quirk of the official search endpoint " +
        "itself, not a mal-mcp bug; don't treat a nonsense-query result as a real match during " +
        "a fallback).",
      inputSchema: z
        .strictObject({
          q: qText
            .describe(
              "Search query, e.g. an anime title. Omit to browse by the other filters alone " +
                "(e.g. genres + order_by). Cannot be combined with `letter`.",
            )
            .optional(),
          type: z
            .array(animeType)
            .min(1)
            .describe("Restrict to one or more media types.")
            .optional(),
          status: animeStatus.optional(),
          rating: ratingFilter.optional(),
          genres: genreIds("get_anime_genres").optional(),
          genres_exclude: genreIdsExclude("get_anime_genres").optional(),
          score: z
            .number()
            .min(1)
            .max(10)
            .describe(
              "Restrict to entries with exactly this average score (rarely useful — prefer " +
                "min_score/max_score for a range; it can't be combined with them).",
            )
            .optional(),
          min_score: minScore.optional(),
          max_score: maxScore.optional(),
          ...scoredByParams,
          ...yearParams,
          ids: searchIds("anime").optional(),
          producers: commaIds
            .describe(
              "Comma-separated MAL producer/studio IDs to restrict to (max 25). Look up IDs with get_producers.",
            )
            .optional(),
          start_date: startDate.optional(),
          end_date: endDate.optional(),
          unapproved: unapproved.optional(),
          letter: letterFilter.optional(),
          order_by: z
            .enum(ANIME_ORDER_BY)
            .describe(
              "Field to order by. Beyond the plain fields: `added` = date MAL added the entry " +
                "(approved entries only, even with `unapproved`), " +
                "`score_change_30d` = change in MAL score over the last 30 days (risers with sort=desc, " +
                "fallers with asc), `score_spread` = standard deviation of user scores (higher = more " +
                "divisive), `members_gained_7d` = net new members over 7 days (what is catching on now).",
            )
            .optional(),
          sort: searchSortDir.optional(),
          ...sfwParams,
          limit: limit.optional(),
          page: page.optional(),
        })
        .refine(notBothQAndLetter, notBothQAndLetterError)
        .refine(notYearAndRange, notYearAndRangeError)
        .refine(notScoreAndRange, notScoreAndRangeError),
      outputSchema: listPageSchema(animeSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.searchAnime(args),
    }),
    defineTool({
      name: "search_manga",
      title: "Search manga",
      description:
        "Search MyAnimeList manga by keyword (also light novels, manhwa/manhua); returns compact " +
        "summaries with the mal_id that other manga tools require. If Tenrai is unavailable and " +
        "MAL_CLIENT_ID is set and `q` has at least 3 characters (the official search rejects " +
        "anything shorter, so a filter-only or 1-2 character search has no fallback), " +
        "transparently retries via the official API, which " +
        "ignores every filter except `q`/`sfw`/`limit`/`page` (`type`/`status`/`genres`/`genres_exclude`/" +
        "`score`/`min_score`/`max_score`/`min_scored_by`/`max_scored_by`/`year`/`min_year`/`max_year`/`ids`/`letter`/`magazines`/`start_date`/`end_date`/" +
        "`unapproved`/`order_by`/`sort` are silently dropped, and `sfw_strict` degrades to the " +
        "same filtering as `sfw`), " +
        `always returns empty ${gapList(MANGA_LIST_FALLBACK_GAPS)} (no official-API equivalent), and — for` +
        " a query with no real title match — comes back with a page of " +
        "unrelated manga instead of an empty result (a quirk of the official search endpoint " +
        "itself, not a mal-mcp bug; don't treat a nonsense-query result as a real match during " +
        "a fallback).",
      inputSchema: z
        .strictObject({
          q: qText
            .describe(
              "Search query, e.g. a manga title. Omit to browse by the other filters alone " +
                "(e.g. genres + order_by). Cannot be combined with `letter`.",
            )
            .optional(),
          type: z
            .array(mangaType)
            .min(1)
            .describe("Restrict to one or more publication types.")
            .optional(),
          status: mangaStatus.optional(),
          genres: genreIds("get_manga_genres").optional(),
          genres_exclude: genreIdsExclude("get_manga_genres").optional(),
          score: z
            .number()
            .min(1)
            .max(10)
            .describe(
              "Restrict to entries with exactly this average score (rarely useful — prefer " +
                "min_score/max_score for a range; it can't be combined with them).",
            )
            .optional(),
          min_score: minScore.optional(),
          max_score: maxScore.optional(),
          ...scoredByParams,
          ...yearParams,
          ids: searchIds("manga").optional(),
          magazines: commaIds
            .describe(
              "Comma-separated MAL magazine IDs to restrict to (max 25). Look up IDs with get_magazines.",
            )
            .optional(),
          start_date: startDate.optional(),
          end_date: endDate.optional(),
          unapproved: unapproved.optional(),
          letter: letterFilter.optional(),
          order_by: z
            .enum(MANGA_ORDER_BY)
            .describe(
              "Field to order by. Beyond the plain fields: " +
                "`score_change_30d` = change in MAL score over the last 30 days (risers with sort=desc, " +
                "fallers with asc), `score_spread` = standard deviation of user scores (higher = more " +
                "divisive), `members_gained_7d` = net new members over 7 days (what is catching on now).",
            )
            .optional(),
          sort: searchSortDir.optional(),
          ...sfwParams,
          limit: limit.optional(),
          page: page.optional(),
        })
        .refine(notBothQAndLetter, notBothQAndLetterError)
        .refine(notYearAndRange, notYearAndRangeError)
        .refine(notScoreAndRange, notScoreAndRangeError),
      outputSchema: listPageSchema(mangaSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.searchManga(args),
    }),
    defineTool({
      name: "get_anime",
      title: "Get anime details",
      description:
        "Get full details for one anime by mal_id: synopsis, score, genres, studios, " +
        "streaming links, external links (official site, social media), alternate title " +
        "synonyms, and related entries. `moreinfo` is a free-text field MAL editors sometimes " +
        "add (e.g. suggested viewing order for a franchise) — usually absent. Only carries the " +
        "single main `trailer` URL — use get_anime_videos for every promo/episode-preview/music " +
        "video. Obtain the mal_id from search_anime first. `sfw`/`sfw_strict` don't affect this " +
        "anime itself (its id was requested explicitly) — they filter NSFW entries out of its " +
        "`relations` list. If Tenrai is unavailable and MAL_CLIENT_ID is set, transparently " +
        `retries via the official API, which omits ${gapList(ANIME_DETAIL_FALLBACK_GAPS_FULL)} (no ` +
        "equivalent fields there) and ignores `sfw`/`sfw_strict` entirely.",
      inputSchema: z.strictObject({
        id: malId,
        ...sfwParams,
      }),
      outputSchema: animeDetailSchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getAnime(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_manga",
      title: "Get manga details",
      description:
        "Get full details for one manga by mal_id: synopsis, score, genres, authors, " +
        "serialization, external links (official site, social media), alternate title " +
        "synonyms, and related entries. Obtain the mal_id from search_manga first. " +
        "`sfw`/`sfw_strict` don't affect this manga itself (its id was requested explicitly) — " +
        "they filter NSFW entries out of its `relations` list. If Tenrai is unavailable and " +
        "MAL_CLIENT_ID is set, transparently retries via the official " +
        `API, which omits ${gapList(MANGA_DETAIL_FALLBACK_GAPS_FULL)} (no equivalent fields there) ` +
        "and ignores `sfw`/`sfw_strict` entirely.",
      inputSchema: z.strictObject({
        id: malId,
        ...sfwParams,
      }),
      outputSchema: mangaDetailSchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getManga(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_anime_characters",
      title: "Get anime characters",
      description:
        "List the characters of an anime (by mal_id) with their roles and Japanese voice actors. " +
        "Get the mal_id from search_anime.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: charactersSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getAnimeCharacters(id),
    }),
    defineTool({
      name: "get_manga_characters",
      title: "Get manga characters",
      description:
        "List the characters of a manga (by mal_id) with their roles. Get the mal_id from search_manga.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: charactersSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getMangaCharacters(id),
    }),
    defineTool({
      name: "get_anime_episodes",
      title: "Get anime episodes",
      description:
        "List an anime's episodes (by mal_id) with titles (English, Japanese, romaji as `title_romanji`), " +
        "air dates and filler/recap flags; " +
        "`filler`/`recap` filter on those flags (e.g. a watch order that skips filler). " +
        "Paginated (~100 per page); use `page` for long-running series. Get the mal_id from search_anime.",
      inputSchema: z.strictObject({
        id: malId,
        filler: z
          .boolean()
          .describe("true: only filler episodes; false: leave filler episodes out.")
          .optional(),
        recap: z
          .boolean()
          .describe("true: only recap episodes; false: leave recap episodes out.")
          .optional(),
        page: page.optional(),
      }),
      outputSchema: episodesSchema,
      annotations: READ_ONLY,
      handler: ({ id, page: pg, filler, recap }) =>
        tenrai.getAnimeEpisodes(id, { page: pg, filler, recap }),
    }),
    defineTool({
      name: "get_anime_videos",
      title: "Get anime videos",
      description:
        "List an anime's promotional videos (PVs/trailers), episode preview clips, and music " +
        "videos (openings/endings), each with a title, watch URL, thumbnail, and view/like " +
        "counts where available. This is richer than get_anime's single `trailer` field — use " +
        "this instead when the caller wants every promo, not just the main one. Get the mal_id " +
        "from search_anime.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: animeVideosSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getAnimeVideos(id),
    }),
    defineTool({
      name: "get_anime_recommendations",
      title: "Get anime recommendations",
      description:
        "Get community recommendations for anime similar to the given mal_id, ordered by votes " +
        "and capped at the top 25 (no pagination). Get the mal_id from search_anime. Use " +
        "get_top_anime instead for a global popularity/score ranking not tied to one title, or " +
        "get_recent_anime_recommendations for a site-wide feed of recommendation pairs not tied " +
        "to this title either. `sfw`/`sfw_strict` filter NSFW entries out of the recommendation " +
        "list itself. If " +
        "Tenrai is unavailable and MAL_CLIENT_ID is set, transparently retries via the official " +
        "API's own recommendations field (same output shape, but at most 10 entries, ordering " +
        "may differ from Tenrai's, and `sfw`/`sfw_strict` are ignored entirely).",
      inputSchema: z.strictObject({
        id: malId,
        ...sfwParams,
      }),
      outputSchema: recommendationsSchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getAnimeRecommendations(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_recent_anime_recommendations",
      title: "Get recent anime recommendations",
      description:
        "Get a site-wide feed of recently-submitted anime recommendation pairs (e.g. 'if you " +
        "liked X, try Y') with the submitting user's own commentary — not tied to any one " +
        "title. Use get_anime_recommendations instead for recommendations similar to a specific " +
        "mal_id. No official-API fallback exists for this tool — it always needs Tenrai itself " +
        "to be reachable.",
      inputSchema: z.strictObject({
        ...sfwParams,
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: recentRecommendationsSchema,
      annotations: READ_ONLY,
      handler: (args) => tenrai.getRecentAnimeRecommendations(args),
    }),
    defineTool({
      name: "get_anime_reviews",
      title: "Get anime reviews",
      description:
        "Get user reviews for one anime (by mal_id): review text (truncated to 1200 " +
        "characters), score, spoiler/preliminary flags, episodes watched at review time " +
        "(`episodes_watched`, not `chapters_read` — that field is manga-only), and community " +
        "reaction counts. `limit` (default 5) caps how many of the fetched page's " +
        "reviews come back — it does not itself fetch further pages, use `page` for Tenrai's " +
        "own 20-per-page listing. `sort`/`preliminary`/`spoilers`/`sentiment` filter/order the " +
        "underlying set before that cap is applied. Get the mal_id from search_anime.",
      inputSchema: z.strictObject({
        id: malId,
        limit: reviewLimit.default(5),
        page: page.optional(),
        sort: reviewSort.optional(),
        preliminary: reviewTriState("preliminary").optional(),
        spoilers: reviewTriState("spoiler").optional(),
        sentiment: reviewSentiment.optional(),
      }),
      outputSchema: reviewsSchema,
      annotations: READ_ONLY,
      handler: ({ id, limit: lim, page: pg, sort, preliminary, spoilers, sentiment }) =>
        tenrai.getAnimeReviews(id, lim, { page: pg, sort, preliminary, spoilers, sentiment }),
    }),
    defineTool({
      name: "get_manga_recommendations",
      title: "Get manga recommendations",
      description:
        "Get community recommendations for manga similar to the given mal_id, ordered by votes " +
        "and capped at the top 25 (no pagination). Get the mal_id from search_manga. Use " +
        "get_top_manga instead for a global popularity/score ranking not tied to one title, or " +
        "get_recent_manga_recommendations for a site-wide feed of recommendation pairs not tied " +
        "to this title either. `sfw`/`sfw_strict` filter NSFW entries out of the recommendation " +
        "list itself. If " +
        "Tenrai is unavailable and MAL_CLIENT_ID is set, transparently retries via the official " +
        "API's own recommendations field (same output shape, but at most 10 entries, ordering " +
        "may differ from Tenrai's, and `sfw`/`sfw_strict` are ignored entirely).",
      inputSchema: z.strictObject({
        id: malId,
        ...sfwParams,
      }),
      outputSchema: recommendationsSchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getMangaRecommendations(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_recent_manga_recommendations",
      title: "Get recent manga recommendations",
      description:
        "Get a site-wide feed of recently-submitted manga recommendation pairs (e.g. 'if you " +
        "liked X, try Y') with the submitting user's own commentary — not tied to any one " +
        "title. Use get_manga_recommendations instead for recommendations similar to a specific " +
        "mal_id. No official-API fallback exists for this tool — it always needs Tenrai itself " +
        "to be reachable.",
      inputSchema: z.strictObject({
        ...sfwParams,
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: recentRecommendationsSchema,
      annotations: READ_ONLY,
      handler: (args) => tenrai.getRecentMangaRecommendations(args),
    }),
    defineTool({
      name: "get_manga_reviews",
      title: "Get manga reviews",
      description:
        "Get user reviews for one manga (by mal_id): review text (truncated to 1200 " +
        "characters), score, spoiler/preliminary flags, chapters read at review time " +
        "(`chapters_read`, not `episodes_watched` — that field is anime-only), and community " +
        "reaction counts. `limit` (default 5) caps how many of the fetched " +
        "page's reviews come back — it does not itself fetch further pages, use `page` for " +
        "Tenrai's own 20-per-page listing. `sort`/`preliminary`/`spoilers`/`sentiment` " +
        "filter/order the underlying set before that cap is applied. Get the mal_id from " +
        "search_manga.",
      inputSchema: z.strictObject({
        id: malId,
        limit: reviewLimit.default(5),
        page: page.optional(),
        sort: reviewSort.optional(),
        preliminary: reviewTriState("preliminary").optional(),
        spoilers: reviewTriState("spoiler").optional(),
        sentiment: reviewSentiment.optional(),
      }),
      outputSchema: reviewsSchema,
      annotations: READ_ONLY,
      handler: ({ id, limit: lim, page: pg, sort, preliminary, spoilers, sentiment }) =>
        tenrai.getMangaReviews(id, lim, { page: pg, sort, preliminary, spoilers, sentiment }),
    }),
    defineTool({
      name: "get_top_anime",
      title: "Get top anime",
      description:
        "Get anime ranked by all-time score/popularity, not tied to any season. Use `filter` for " +
        "special rankings (airing, upcoming, bypopularity, favorite); for a specific season's " +
        "lineup use get_seasonal_anime or get_upcoming_season instead. If Tenrai is unavailable " +
        "and MAL_CLIENT_ID is set, transparently retries via the official API, which takes one " +
        "ranking instead of `type` + `filter`: `filter` wins over `type`; a `type` with no " +
        "official ranking (ona, music, cm, pv, tv_special) or more than one `type` is dropped, " +
        "and with nothing usable left the all-time ranking is returned; " +
        "`rating`, `min_score`/`max_score`, `min_members`/`max_members` and the year filters " +
        "are ignored entirely, " +
        `${gapList(ANIME_LIST_FALLBACK_GAPS)} come back ` +
        "empty, and `sfw_strict` degrades to the same filtering as `sfw` (the official API can't " +
        "separate adult-rated from Ecchi-tagged-but-safely-rated).",
      inputSchema: z
        .strictObject({
          type: z
            .array(animeType)
            .min(1)
            .describe("Restrict to one or more media types.")
            .optional(),
          filter: z.enum(ANIME_TOP_FILTERS).describe("Special ranking filter.").optional(),
          rating: ratingFilter.optional(),
          ...topRangeParams,
          ...sfwParams,
          limit: limit.optional(),
          page: page.optional(),
        })
        .refine(notYearAndRange, notYearAndRangeError),
      outputSchema: listPageSchema(animeSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getTopAnime(args),
    }),
    defineTool({
      name: "get_top_manga",
      title: "Get top manga",
      description:
        "Get manga ranked by all-time score/popularity, not tied to any release window. Use " +
        "`filter` for special rankings (publishing, upcoming, bypopularity, favorite). If Tenrai is unavailable and " +
        "MAL_CLIENT_ID is set, transparently retries via the official API, which takes one " +
        "ranking instead of `type` + `filter`: `filter` publishing/upcoming has no official " +
        "ranking and is dropped, bypopularity/favorite win over `type`, a single `type` maps " +
        "to its closest official ranking (novel and lightnovel share one), more than one `type` " +
        "is dropped, and with nothing usable left the all-time ranking is returned; " +
        "`min_score`/`max_score`, `min_members`/`max_members` and the year filters are ignored " +
        "entirely, " +
        `${gapList(MANGA_LIST_FALLBACK_GAPS)} come back ` +
        "empty, and `sfw_strict` degrades to the same filtering as `sfw` (the official API can't " +
        "separate adult-rated from Ecchi-tagged-but-safely-rated).",
      inputSchema: z
        .strictObject({
          type: z
            .array(mangaType)
            .min(1)
            .describe("Restrict to one or more publication types.")
            .optional(),
          filter: z.enum(MANGA_TOP_FILTERS).describe("Special ranking filter.").optional(),
          ...topRangeParams,
          ...sfwParams,
          limit: limit.optional(),
          page: page.optional(),
        })
        .refine(notYearAndRange, notYearAndRangeError),
      outputSchema: listPageSchema(mangaSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getTopManga(args),
    }),
    defineTool({
      name: "get_seasonal_anime",
      title: "Get seasonal anime",
      description:
        "List anime from a given season — supply both `year` and `season` together, or omit both " +
        "for the current season; supplying only one is treated as omitting both — a future season " +
        "works too (e.g. next season's lineup). For everything not yet aired, undated titles " +
        "included, use get_upcoming_season. " +
        SEASON_FALLBACK_NOTE,
      inputSchema: z.strictObject({
        year: z.int().min(1900).max(2100).describe("Four-digit year, e.g. 2024.").optional(),
        season: z.enum(SEASON_NAMES).describe("Season name.").optional(),
        ...seasonListParams,
      }),
      outputSchema: listPageSchema(animeSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getSeason(args),
    }),
    defineTool({
      name: "get_anime_schedule",
      title: "Get broadcast schedule",
      description:
        "Get the anime broadcast schedule (air times in JST), optionally for a single weekday " +
        "or for today/tomorrow (or the `unknown`/`other` buckets Tenrai uses for shows with no " +
        "fixed weekly slot). " +
        "Shows in the `unknown` bucket carry no `broadcast`. Defaults to 25 results if " +
        "`limit` is omitted; use `page` for further results.",
      inputSchema: z.strictObject({
        day: z
          .enum(SCHEDULE_DAYS)
          .describe(
            "Weekday to filter by, `today`/`tomorrow` (by the date in Japan, so they roll over " +
              "at 15:00 UTC), or `unknown`/`other` for shows with no fixed weekly slot. Omit " +
              "for the whole week.",
          )
          .optional(),
        ...sfwParams,
        kids: kidsFlag.optional(),
        unapproved: unapproved.optional(),
        limit: limit.default(25),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(animeSummarySchema),
      annotations: READ_ONLY,
      handler: ({ day, limit: lim, sfw, sfw_strict, kids, unapproved: u, page: pg }) =>
        tenrai.getSchedule({
          day,
          limit: lim,
          sfw,
          sfw_strict,
          kids,
          unapproved: u,
          page: pg,
        }),
    }),
    defineTool({
      name: "get_anime_genres",
      title: "Get anime genres",
      description:
        "List anime genres/themes/demographics with their MAL IDs. Use this to discover the " +
        "numeric IDs that the `genres` parameter of search_anime expects. `sfw`/`sfw_strict` " +
        "drop the adult (and, for sfw_strict, Ecchi) genres from the list itself.",
      inputSchema: z.strictObject({ filter: genreFilter.optional(), ...sfwParams }),
      outputSchema: genresSchema,
      annotations: READ_ONLY,
      handler: ({ filter, sfw, sfw_strict }) => tenrai.getAnimeGenres(filter, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_manga_genres",
      title: "Get manga genres",
      description:
        "List manga genres/themes/demographics with their MAL IDs. Use this to discover the " +
        "numeric IDs that the `genres` parameter of search_manga expects. `sfw`/`sfw_strict` " +
        "drop the adult (and, for sfw_strict, Ecchi) genres from the list itself.",
      inputSchema: z.strictObject({ filter: genreFilter.optional(), ...sfwParams }),
      outputSchema: genresSchema,
      annotations: READ_ONLY,
      handler: ({ filter, sfw, sfw_strict }) => tenrai.getMangaGenres(filter, sfw, sfw_strict),
    }),

    // ---- characters & people (Tier 1) ----------------------------------------

    defineTool({
      name: "search_characters",
      title: "Search characters",
      description:
        "Search MyAnimeList characters by name. Returns compact summaries and the mal_id needed " +
        "by get_character. Use get_anime_characters instead if you already have an anime's " +
        "mal_id and want its full cast.",
      inputSchema: z.strictObject({
        q: qText.describe("Character name."),
        order_by: z
          .enum(CHARACTER_ORDER_BY)
          .describe(
            "Field to order by. The counts — `appearances` (anime + manga), `anime_appearances`, " +
              "`manga_appearances`, `main_roles`, `supporting_roles`, `voice_languages`, " +
              "`voice_actors` — and `favorites` list the most first unless sort=asc.",
          )
          .optional(),
        sort: sortDir.optional(),
        letter: letterFilter.optional(),
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(characterEntitySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.searchCharacters(args),
    }),
    defineTool({
      name: "get_character",
      title: "Get character details",
      description:
        "Get full details for one character by mal_id: bio, the anime/manga they appear in, and " +
        "their voice actors. Obtain the mal_id from search_characters or get_anime_characters. " +
        "`sfw`/`sfw_strict` filter NSFW/adult-adjacent titles out of the character's own " +
        "anime/manga appearance lists (verified live) rather than affecting the character itself.",
      inputSchema: z.strictObject({
        id: malId,
        ...sfwParams,
      }),
      outputSchema: characterEntitySchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getCharacter(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "search_people",
      title: "Search people",
      description:
        "Search MyAnimeList people (voice actors, directors, authors) by name. Returns the mal_id " +
        "needed by get_person.",
      inputSchema: z.strictObject({
        q: qText.describe("Person name."),
        order_by: z
          .enum(PERSON_ORDER_BY)
          .describe(
            "Field to order by. `anime_credits`/`manga_credits` = number of credited works, " +
              "`voice_roles` = number of characters voiced, `debut`/`last_credit` = start year of " +
              "the earliest/latest credited work. Counts and `favorites` list the most first " +
              "unless sort=asc.",
          )
          .optional(),
        sort: sortDir.optional(),
        letter: letterFilter.optional(),
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(personEntitySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.searchPeople(args),
    }),
    defineTool({
      name: "get_person",
      title: "Get person details",
      description:
        "Get full details for one person by mal_id: bio, their anime/manga staff-credit lists, " +
        "and their voiced roles. Staff credits are capped at the first 200 (only an extreme " +
        "outlier hits that — a prolific sound director can have 500+; a well-known director sits " +
        "under 100); when the cap bites, the response says so via `credits_truncated` plus " +
        "`total_anime_credits`/`total_manga_credits`, and `full_credits: true` returns every " +
        "entry. `voice_roles` is separately capped at the first 50, in whatever order the " +
        "upstream API returns them (not necessarily their most notable roles). Obtain the " +
        "mal_id from search_people, or from get_character's voice_actors (which include each " +
        "actor's mal_id — get_anime_characters' voice_actors are names only, with no id). " +
        "`sfw`/`sfw_strict` filter NSFW/adult-adjacent titles out of the person's own " +
        "anime/manga credit lists (verified live) rather than affecting the person themselves.",
      inputSchema: z.strictObject({
        id: malId,
        full_credits: z
          .boolean()
          .describe(
            "If true, return every staff credit instead of the first 200. Only needed for the " +
              "handful of people whose response reports `credits_truncated`. Defaults to false.",
          )
          .optional(),
        ...sfwParams,
      }),
      outputSchema: personEntitySchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict, full_credits }) =>
        tenrai.getPerson(id, sfw, sfw_strict, full_credits),
    }),
    defineTool({
      name: "get_anime_staff",
      title: "Get anime staff",
      description:
        "List the production staff of an anime (by mal_id) — director, composer, etc. — with their " +
        "roles. Complements get_anime_characters (which covers voice actors). " +
        "Get the mal_id from search_anime.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: staffSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getAnimeStaff(id),
    }),

    // ---- discovery & statistics (Tier 2) -------------------------------------

    defineTool({
      name: "get_random_anime",
      title: "Get a random anime",
      description:
        "Return one random anime (core details: no `relations`/`streaming`/`opening_themes`/" +
        "`ending_themes`/`external`/`moreinfo` — call get_anime with the returned mal_id for those). " +
        "Good for discovery / suggestions. No " +
        "official-API fallback exists for this tool — it always needs Tenrai itself to be " +
        "reachable.",
      inputSchema: z.strictObject({ ...sfwParams }),
      outputSchema: animeDetailSchema,
      annotations: READ_ONLY,
      handler: ({ sfw, sfw_strict }) => tenrai.getRandomAnime(sfw, sfw_strict),
    }),
    defineTool({
      name: "get_random_manga",
      title: "Get a random manga",
      description:
        "Return one random manga (core details: no `relations`/`external`/`moreinfo` — call " +
        "get_manga with the returned mal_id for those). Good for discovery / suggestions. No " +
        "official-API fallback exists for this tool — it always needs Tenrai itself to be " +
        "reachable.",
      inputSchema: z.strictObject({ ...sfwParams }),
      outputSchema: mangaDetailSchema,
      annotations: READ_ONLY,
      handler: ({ sfw, sfw_strict }) => tenrai.getRandomManga(sfw, sfw_strict),
    }),
    defineTool({
      name: "get_upcoming_season",
      title: "Get upcoming season anime",
      description:
        "List anime not yet aired — every future season and undated titles too, not just next " +
        "season. For one specific season (the next one, the current one, a past one) use " +
        "get_seasonal_anime with `year` and `season`. " +
        SEASON_FALLBACK_NOTE +
        " During that fallback only next season's anime come back.",
      inputSchema: z.strictObject({
        ...seasonListParams,
      }),
      outputSchema: listPageSchema(animeSummarySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getUpcomingSeason(args),
    }),
    defineTool({
      name: "get_anime_statistics",
      title: "Get anime statistics",
      description:
        "Get watch-status counts (watching/completed/…) and the score distribution for an anime by mal_id. " +
        "Get the mal_id from search_anime. If Tenrai is unavailable and MAL_CLIENT_ID is set, " +
        "transparently retries via the official API, which omits the score distribution " +
        `(${gapList(ANIME_STATISTICS_FALLBACK_GAPS)}) entirely — no equivalent field there.`,
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: statisticsSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getAnimeStatistics(id),
    }),
    defineTool({
      name: "get_manga_statistics",
      title: "Get manga statistics",
      description:
        "Get read-status counts (reading/completed/…) and the score distribution for a manga by mal_id. " +
        "Get the mal_id from search_manga. Unlike get_anime_statistics, no official-API fallback " +
        "exists for this tool — it always needs Tenrai itself to be reachable.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: statisticsSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getMangaStatistics(id),
    }),

    // ---- broader surface (Tier 3) --------------------------------------------

    defineTool({
      name: "get_producers",
      title: "Get producers/studios",
      description:
        "List or search anime producers and studios with their MAL IDs and counts. Use `q` to " +
        "search by name, then get_producer for one studio's full profile (about text, external " +
        "links), or look up an ID here for search_anime's `producers` filter.",
      inputSchema: z.strictObject({
        q: qText.describe("Filter by name.").optional(),
        order_by: z
          .enum(PRODUCER_ORDER_BY)
          .describe(
            "Field to order by. `count` = number of credited anime, `established` = founding " +
              "date, `debut`/`last_credit` = start year of the earliest/latest credited anime.",
          )
          .optional(),
        sort: directorySortDir.optional(),
        letter: letterFilter.optional(),
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(producerSchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getProducers(args),
    }),
    defineTool({
      name: "get_producer",
      title: "Get producer/studio details",
      description:
        "Get full details for one anime producer/studio by mal_id: about text and external " +
        "links (official site, social media) alongside the fields get_producers already " +
        "returns. Obtain the mal_id from get_producers.",
      inputSchema: z.strictObject({ id: malId }),
      outputSchema: producerDetailSchema,
      annotations: READ_ONLY,
      handler: ({ id }) => tenrai.getProducer(id),
    }),
    defineTool({
      name: "get_magazines",
      title: "Get manga magazines",
      description:
        "List or search manga serialization magazines/publishers (e.g. Weekly Shonen Jump) " +
        "with their MAL IDs and manga counts. Use `q` to search by name, or look up an ID here " +
        "for search_manga's `magazines` filter.",
      inputSchema: z.strictObject({
        q: qText.describe("Filter by name.").optional(),
        order_by: z.enum(MAGAZINE_ORDER_BY).describe("Field to order by.").optional(),
        sort: directorySortDir.optional(),
        letter: letterFilter.optional(),
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(magazineSchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getMagazines(args),
    }),
    defineTool({
      name: "get_top_people",
      title: "Get top people",
      description:
        "Get the most popular/favorited people (voice actors, staff, authors), ranked overall. " +
        "Use search_people instead to look up a specific person by name.",
      inputSchema: z.strictObject({ limit: limit.optional(), page: page.optional() }),
      outputSchema: listPageSchema(personEntitySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getTopPeople(args),
    }),
    defineTool({
      name: "get_top_characters",
      title: "Get top characters",
      description:
        "Get the most popular/favorited characters, ranked overall. Use search_characters instead " +
        "to look up a specific character by name.",
      inputSchema: z.strictObject({ limit: limit.optional(), page: page.optional() }),
      outputSchema: listPageSchema(characterEntitySchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getTopCharacters(args),
    }),

    // ---- curated extras ------------------------------------------------------

    defineTool({
      name: "get_seasons_list",
      title: "List available seasons",
      description:
        "List the years and seasons that have anime data, so you can pick valid arguments for " +
        "get_seasonal_anime.",
      inputSchema: z.strictObject({}),
      outputSchema: seasonsListSchema,
      annotations: READ_ONLY,
      handler: () => tenrai.getSeasonsList(),
    }),
    defineTool({
      name: "get_random_character",
      title: "Get a random character",
      description:
        "Return one random character (core details: no `anime`/`manga`/`voice_actors` — call " +
        "get_character with the returned mal_id for those). Good for discovery / trivia. No " +
        "official-API fallback exists for this tool — it always needs Tenrai itself to be " +
        "reachable.",
      inputSchema: z.strictObject({}),
      outputSchema: characterEntitySchema,
      annotations: READ_ONLY,
      handler: () => tenrai.getRandomCharacter(),
    }),
    defineTool({
      name: "get_random_person",
      title: "Get a random person",
      description:
        "Return one random person — voice actor, director, author (core details: no " +
        "`anime`/`manga`/`voice_roles` — call get_person with the returned mal_id for those). " +
        "Good for discovery / trivia. No official-API fallback exists for this tool — it always " +
        "needs Tenrai itself to be reachable.",
      inputSchema: z.strictObject({}),
      outputSchema: personEntitySchema,
      annotations: READ_ONLY,
      handler: () => tenrai.getRandomPerson(),
    }),
    defineTool({
      name: "get_anime_news",
      title: "Get anime news",
      description:
        "List recent news articles about an anime (by mal_id): headline, date, author and excerpt. " +
        "Useful for 'what's new / any announcements' questions. Get the mal_id from search_anime. " +
        "Use get_news instead for a site-wide feed not tied to one anime. `sfw`/`sfw_strict` " +
        "filter out articles for an NSFW/adult-adjacent anime — verified live this can cut the " +
        "result down sharply (not necessarily to zero) rather than being a no-op.",
      inputSchema: z.strictObject({
        id: malId,
        limit: limit.optional(),
        page: page.optional(),
        ...sfwParams,
      }),
      outputSchema: listPageSchema(newsItemSchema),
      annotations: READ_ONLY,
      handler: ({ id, limit: lim, page: pg, sfw, sfw_strict }) =>
        tenrai.getAnimeNews(id, { limit: lim, page: pg, sfw, sfwStrict: sfw_strict }),
    }),
    defineTool({
      name: "get_manga_news",
      title: "Get manga news",
      description:
        "List recent news articles about a manga (by mal_id): headline, date, author and excerpt. " +
        "Useful for 'what's new / any announcements' questions. Get the mal_id from search_manga. " +
        "Use get_news instead for a site-wide feed not tied to one manga. `sfw`/`sfw_strict` " +
        "filter out articles for an NSFW/adult-adjacent manga — verified live this can cut the " +
        "result down sharply (not necessarily to zero) rather than being a no-op.",
      inputSchema: z.strictObject({
        id: malId,
        limit: limit.optional(),
        page: page.optional(),
        ...sfwParams,
      }),
      outputSchema: listPageSchema(newsItemSchema),
      annotations: READ_ONLY,
      handler: ({ id, limit: lim, page: pg, sfw, sfw_strict }) =>
        tenrai.getMangaNews(id, { limit: lim, page: pg, sfw, sfwStrict: sfw_strict }),
    }),
    // ---- Interest Stacks (user-curated MAL lists) ----------------------------

    defineTool({
      name: "get_interest_stacks",
      title: "Browse interest stacks",
      description:
        "Browse or search MyAnimeList Interest Stacks: themed anime/manga lists curated by real " +
        "users, each entry carrying the curator's own score and note. Use this for taste- or " +
        "mood-shaped requests ('something melancholy', 'cozy slice-of-life') where a ranking or " +
        "a genre filter is the wrong instrument — get_top_anime answers 'what is best', this " +
        "answers 'what goes together'. Returns stack metadata only; pass a stack's mal_id to " +
        "get_interest_stack for its actual entries. For stacks containing one specific title, " +
        "use get_anime_interest_stacks/get_manga_interest_stacks instead. No official-API " +
        "fallback exists for this tool — it always needs Tenrai itself to be reachable.",
      inputSchema: z.strictObject({
        q: qText
          .describe("Free-text search over stack titles and descriptions. Omit to browse all.")
          .optional(),
        stack_type: z
          .enum(STACK_TYPES)
          .describe("Restrict to anime stacks or manga stacks. Omit for both.")
          .optional(),
        ...stackListParams,
      }),
      outputSchema: stacksSchema,
      annotations: READ_ONLY,
      handler: (args) => tenrai.getStacks(args),
    }),
    defineTool({
      name: "get_interest_stack",
      title: "Get one interest stack",
      description:
        "Get one MyAnimeList Interest Stack by mal_id, with its entries in the curator's own " +
        "order — each carrying that curator's score (`author_score`) and note. Obtain the " +
        "stack's mal_id from get_interest_stacks, get_anime_interest_stacks or " +
        "get_manga_interest_stacks. Every entry's own `mal_id` chains into get_anime or " +
        "get_manga (the stack's `stack_type` says which). `sfw`/`sfw_strict` filter NSFW " +
        "entries out of the entry list rather than hiding the stack itself. No official-API " +
        "fallback exists for this tool — it always needs Tenrai itself to be reachable.",
      inputSchema: z.strictObject({
        id: malId.describe("MyAnimeList numeric ID of the interest stack."),
        ...sfwParams,
      }),
      outputSchema: stackDetailSchema,
      annotations: READ_ONLY,
      handler: ({ id, sfw, sfw_strict }) => tenrai.getStack(id, sfw, sfw_strict),
    }),
    defineTool({
      name: "get_anime_interest_stacks",
      title: "Get interest stacks containing an anime",
      description:
        "List the public MyAnimeList Interest Stacks that include a given anime (by mal_id) — " +
        "useful for 'what do people group this with' and as a jumping-off point for " +
        "recommendations rooted in human curation rather than vote counts. Get the mal_id from " +
        "search_anime. Returns stack metadata only; pass a stack's own mal_id to " +
        "get_interest_stack for its entries. No official-API fallback exists for this tool — it " +
        "always needs Tenrai itself to be reachable.",
      inputSchema: z.strictObject({
        id: malId,
        ...stackListParams,
      }),
      outputSchema: stacksSchema,
      annotations: READ_ONLY,
      handler: ({ id, ...p }) => tenrai.getAnimeStacks(id, p),
    }),
    defineTool({
      name: "get_manga_interest_stacks",
      title: "Get interest stacks containing a manga",
      description:
        "List the public MyAnimeList Interest Stacks that include a given manga (by mal_id). " +
        "The manga counterpart of get_anime_interest_stacks. Get the mal_id from search_manga. " +
        "Returns stack metadata only; pass a stack's own mal_id to get_interest_stack for its " +
        "entries. No official-API fallback exists for this tool — it always needs Tenrai itself " +
        "to be reachable.",
      inputSchema: z.strictObject({
        id: malId,
        ...stackListParams,
      }),
      outputSchema: stacksSchema,
      annotations: READ_ONLY,
      handler: ({ id, ...p }) => tenrai.getMangaStacks(id, p),
    }),
    defineTool({
      name: "get_news",
      title: "Get anime/manga news",
      description:
        "List recent MyAnimeList news articles site-wide (headline, date, author, excerpt) — " +
        "not tied to one anime or manga. Use `q` to search by keyword or `tag` to filter by " +
        "topic tag. Use get_anime_news/get_manga_news instead for news about one specific " +
        "anime/manga by mal_id. `sfw`/`sfw_strict` drop articles about adult content.",
      inputSchema: z.strictObject({
        q: qText
          .describe(
            "Search query, e.g. a keyword or title. Verified live to search beyond just the " +
              "headline (a real, unfamiliar-sounding title can still match) — don't assume a " +
              "result's title visibly contains the term.",
          )
          .optional(),
        tag: z
          .string()
          .min(1)
          .max(300)
          .describe("Filter by topic tag. An unrecognized tag returns an empty list, not an error.")
          .optional(),
        ...sfwParams,
        limit: limit.optional(),
        page: page.optional(),
      }),
      outputSchema: listPageSchema(newsItemSchema),
      annotations: READ_ONLY,
      handler: (args) => tenrai.getNews(args),
    }),
  ];

  registerTools(server, tools, logger);
}
