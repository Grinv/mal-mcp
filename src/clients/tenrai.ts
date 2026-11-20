// Read-only client for the Tenrai API (a free, unofficial MyAnimeList mirror — no credentials
// needed). Wraps HttpClient with a polite rate limiter and a TTL cache. It only fetches and
// caches; all raw→agent-facing shaping lives in ../lib/format.js.
import { z } from "zod";
import { HttpClient } from "../lib/http.ts";
import type { RateRule } from "../lib/rateLimit.ts";
import { TtlCache } from "../lib/cache.ts";
import { lenientArray, opt } from "../lib/upstream.ts";
import { withThrottle } from "./httpClients.ts";
import { withFallback, currentSeason, nextSeason, type ReadFallback } from "./readFallback.ts";
import {
  pageInfo,
  summarizeAnime,
  summarizeAnimeFull,
  summarizeManga,
  summarizeMangaFull,
  summarizeCharacters,
  summarizeRecommendations,
  summarizeRecentRecommendations,
  summarizeReviews,
  summarizeEpisodes,
  summarizeGenres,
  summarizeCharacter,
  summarizeCharacterFull,
  summarizePerson,
  summarizePersonFull,
  summarizeStaff,
  summarizeStatistics,
  summarizeProducer,
  summarizeProducerFull,
  summarizeMagazine,
  summarizeAnimeVideos,
  summarizeSeasonsList,
  summarizeNewsItem,
  summarizeStacks,
  summarizeStack,
  rawAnimeSchema,
  rawAnimeFullSchema,
  rawMangaSchema,
  rawMangaFullSchema,
  rawPaginationSchema,
  rawCharacterSchema,
  rawRecommendationSchema,
  rawRecentRecommendationSchema,
  rawReviewSchema,
  rawEpisodeSchema,
  rawGenreSchema,
  rawCharacterEntitySchema,
  rawCharacterFullSchema,
  rawPersonEntitySchema,
  rawPersonFullSchema,
  rawStaffSchema,
  rawStatisticsSchema,
  rawProducerSchema,
  rawProducerFullSchema,
  rawMagazineSchema,
  rawAnimeVideosSchema,
  rawSeasonEntrySchema,
  rawNewsItemSchema,
  rawStackSchema,
  rawStackFullSchema,
} from "../lib/format.ts";
import type { Logger } from "../lib/logger.ts";
import type { Config } from "../config.ts";
import type { GenreFilter } from "./tenraiEnums.ts";
import type {
  CharacterSearchParams,
  PersonSearchParams,
  ProducerSearchParams,
  MagazineSearchParams,
  AnimeSearchParams,
  MangaSearchParams,
  AnimeTopParams,
  MangaTopParams,
  SeasonParams,
  ScheduleParams,
  ReviewParams,
  StackParams,
  StackSearchParams,
} from "./tenraiParams.ts";

type Query = Record<string, string | number | boolean | undefined>;

// Tenrai's two response envelopes. `data` is required: a 200 without it (an error envelope, a JSON
// maintenance page) is the upstream misbehaving, a bad_response at the boundary (lib/http.ts),
// which lets withFallback try the official API. A malformed list element is left out
// (lib/upstream.ts), not the whole page.
function listOf<T extends z.ZodType>(item: T) {
  return z.looseObject({ data: lenientArray(item), pagination: opt(rawPaginationSchema) });
}
function itemOf<T extends z.ZodType>(item: T) {
  return z.looseObject({ data: item });
}
type ListSchema = z.ZodType<{ data: unknown[]; pagination?: z.output<typeof rawPaginationSchema> }>;
type ItemSchema = z.ZodType<{ data: unknown }>;
const ANIME_LIST = listOf(rawAnimeSchema);
const MANGA_LIST = listOf(rawMangaSchema);
const ANIME_FULL = itemOf(rawAnimeFullSchema);
const MANGA_FULL = itemOf(rawMangaFullSchema);
const CHARACTERS = itemOf(lenientArray(rawCharacterSchema));
const RECOMMENDATIONS = itemOf(lenientArray(rawRecommendationSchema));
const RECENT_RECOMMENDATIONS = listOf(rawRecentRecommendationSchema);
const REVIEWS = listOf(rawReviewSchema);
const EPISODES = listOf(rawEpisodeSchema);
const VIDEOS = itemOf(rawAnimeVideosSchema);
const GENRES = itemOf(lenientArray(rawGenreSchema));
const CHARACTER_LIST = listOf(rawCharacterEntitySchema);
const CHARACTER_FULL = itemOf(rawCharacterFullSchema);
const PERSON_LIST = listOf(rawPersonEntitySchema);
const PERSON_FULL = itemOf(rawPersonFullSchema);
const STAFF = itemOf(lenientArray(rawStaffSchema));
const STATISTICS = itemOf(rawStatisticsSchema);
const PRODUCER_LIST = listOf(rawProducerSchema);
const PRODUCER_FULL = itemOf(rawProducerFullSchema);
const MAGAZINE_LIST = listOf(rawMagazineSchema);
const SEASONS = itemOf(lenientArray(rawSeasonEntrySchema));
const NEWS_LIST = listOf(rawNewsItemSchema);
const STACK_LIST = listOf(rawStackSchema);
const STACK_FULL = itemOf(rawStackFullSchema);

/** Tenrai's stricter NSFW filter is the hyphenated query param `sfw-strict` — not a valid JS
 *  object-literal identifier — so `{...p}` alone would send it verbatim under the wrong
 *  (underscored) name. Spread this alongside `{...p}` to correct it: it blanks the wrong key
 *  and adds the right one. */
function sfwStrictQuery(sfwStrict: boolean | undefined): Record<string, boolean | undefined> {
  return { sfw_strict: undefined, "sfw-strict": sfwStrict };
}

/** Tenrai's array-typed query params (`type`, `rating`, seasonal `filter`) use OpenAPI's
 *  `style: form, explode: false` — a single comma-joined string, not repeated query keys. */
function csv(values: string[] | undefined): string | undefined {
  return values && values.length > 0 ? values.join(",") : undefined;
}

/** Shared query-builder for the three `/seasons/*` list endpoints (`{year}/{season}`, `now`,
 *  `upcoming`) — they all accept the same filter set. */
function seasonQuery(p: SeasonParams): Query {
  return {
    filter: csv(p.filter),
    rating: csv(p.rating),
    limit: p.limit,
    page: p.page,
    sfw: p.sfw,
    unapproved: p.unapproved,
    continuing: p.continuing,
    kids: p.kids,
    order_by: p.order_by,
    sort: p.sort,
    ...sfwStrictQuery(p.sfw_strict),
  };
}

/** Query for the interest-stack list endpoints. An omitted `challenges` is sent as an explicit
 *  "false": Tenrai excludes challenge stacks by default, EXCEPT under `official=only`, which
 *  still returns them unless `challenges=false` is sent too (verified live: 77 vs 59 results).
 *  `official` is left alone: every challenge stack is also official, so defaulting it to "false"
 *  would turn `challenges=only` into an always-empty list (verified live: 18 vs 0). */
function stackQuery(p: StackParams): Query {
  return {
    ...p,
    challenges: p.challenges ?? "false",
    ...sfwStrictQuery(p.sfw_strict),
  };
}

// Tenrai's published limits (see api.tenrai.org/llms.txt "Auth & Rate Limits"): 4 req/s AND
// 120 req/min for unauthenticated (public) access. A min-interval alone covers the per-second
// cap but not the sustained per-minute one, so both windows are enforced.
const TENRAI_RATE_RULES: RateRule[] = [
  { limit: 4, windowMs: 1000 },
  { limit: 120, windowMs: 60_000 },
];

/** The official search endpoint rejects a missing or sub-3-character `q` with a 400 "invalid q"
 *  (verified live), so such a search has nothing to fall back to — the Tenrai failure surfaces
 *  as-is instead of being replaced by a less useful official-API error. */
function officialSearchable(q: string | undefined): boolean {
  return q !== undefined && q.length >= 3;
}

/** get_anime_news/get_manga_news query. */
interface EntityNewsParams {
  limit?: number;
  page?: number;
  sfw?: boolean;
  sfwStrict?: boolean;
}

export class TenraiClient {
  readonly #http: HttpClient;
  readonly #cache: TtlCache<Record<string, unknown>>;
  readonly #logger: Logger;
  readonly #fallback: ReadFallback | undefined;

  constructor(config: Config, logger: Logger, fallback?: ReadFallback) {
    // A zero interval disables client-side throttling entirely (used in tests);
    // otherwise enforce both the min interval and Tenrai's documented windows.
    this.#http = new HttpClient({
      baseUrl: config.tenraiBaseUrl,
      logger,
      timeoutMs: config.httpTimeoutMs,
      retries: config.httpRetries,
      ...withThrottle(
        config.tenraiMinIntervalMs,
        config.tenraiMinIntervalMs === 0 ? [] : TENRAI_RATE_RULES,
      ),
    });
    this.#cache = new TtlCache(config.cacheTtlMs);
    this.#logger = logger;
    this.#fallback = fallback;
  }

  /** Fetch a paginated list (a malformed item is already left out — see listOf) and map each
   *  item through `summarize`. */
  async #list<S extends ListSchema, R>(
    path: string,
    query: Query,
    schema: S,
    summarize: (item: z.output<S>["data"][number]) => R,
  ): Promise<{ results: R[]; page: ReturnType<typeof pageInfo> }> {
    const res = await this.#http.getJson(path, { query, schema });
    return { results: res.data.map(summarize), page: pageInfo(res.pagination) };
  }

  /** Cache-key suffix for a query affected by sfw/sfw_strict — the response genuinely differs
   *  between values (see e.g. `#details`'s own comment), so a cached entry can't be shared across
   *  different sfw/sfwStrict combinations. */
  #sfwCacheKey(prefix: string, sfw: boolean | undefined, sfwStrict: boolean | undefined): string {
    return `${prefix}:${Boolean(sfw)}:${Boolean(sfwStrict)}`;
  }

  /** Cache by `key`, GET `path`, then shape the `data` (item or array). */
  async #cached<S extends ItemSchema>(
    key: string,
    path: string,
    schema: S,
    shape: (data: z.output<S>["data"]) => Record<string, unknown>,
    query?: Query,
  ): Promise<Record<string, unknown>> {
    return this.#cache.wrapStaleOnError(key, async () => {
      const res = await this.#http.getJson(path, { query, schema });
      return shape(res.data);
    });
  }

  /** Cache by `key` a read that can fall back to the official API. A fallback answer is
   *  noted (readFallback.ts), which also keeps TtlCache from storing it: the thinner payload
   *  would stay pinned under this key for the whole TTL after Tenrai recovered. */
  #cachedWithFallback(
    key: string,
    label: string,
    primary: () => Promise<Record<string, unknown>>,
    fallbackCall: () => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    return this.#cache.wrapStaleOnError(key, () =>
      withFallback(this.#logger, this.#fallback, label, primary, fallbackCall),
    );
  }

  async searchAnime(p: AnimeSearchParams): Promise<Record<string, unknown>> {
    const primary = () =>
      this.#list(
        "anime",
        {
          ...p,
          type: csv(p.type),
          rating: csv(p.rating),
          year: p.year?.join(","),
          ...sfwStrictQuery(p.sfw_strict),
        },
        ANIME_LIST,
        (a) => summarizeAnime(a),
      );
    // An unsearchable q calls the primary directly, not withFallback(undefined): with no fallback
    // passed, withFallback would still attach the client_id_would_help hint, which is wrong when
    // MAL_CLIENT_ID is set and the q length alone is what rules the official API out.
    if (!officialSearchable(p.q)) return primary();
    return withFallback(this.#logger, this.#fallback, "anime search", primary, () =>
      this.#fallback!.searchAnimeOfficial({
        q: p.q!,
        limit: p.limit,
        page: p.page,
        // The official API's client-side nsfw filter can't distinguish "adult-rated" from
        // "genre-tagged Ecchi but otherwise safe" — sfw_strict degrades to the same sfw
        // filtering as a plain `sfw: true` during a fallback (documented gap, not a bug).
        sfw: p.sfw || p.sfw_strict,
      }),
    );
  }

  async searchManga(p: MangaSearchParams): Promise<Record<string, unknown>> {
    const primary = () =>
      this.#list(
        "manga",
        { ...p, type: csv(p.type), year: p.year?.join(","), ...sfwStrictQuery(p.sfw_strict) },
        MANGA_LIST,
        (m) => summarizeManga(m),
      );
    if (!officialSearchable(p.q)) return primary();
    return withFallback(this.#logger, this.#fallback, "manga search", primary, () =>
      this.#fallback!.searchMangaOfficial({
        q: p.q!,
        limit: p.limit,
        page: p.page,
        sfw: p.sfw || p.sfw_strict,
      }),
    );
  }

  async getAnime(id: number, sfw?: boolean, sfwStrict?: boolean): Promise<Record<string, unknown>> {
    return this.#details("anime", id, sfw, sfwStrict);
  }

  async getManga(id: number, sfw?: boolean, sfwStrict?: boolean): Promise<Record<string, unknown>> {
    return this.#details("manga", id, sfw, sfwStrict);
  }

  // sfw/sfw_strict don't filter the requested anime/manga itself (its own id was asked for
  // explicitly) — they filter NSFW entries out of its nested `relations` list. No effect during
  // an official-API fallback: animeDetailsOfficial/mangaDetailsOfficial take no sfw param.
  #details(
    kind: "anime" | "manga",
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#cachedWithFallback(
      this.#sfwCacheKey(`${kind}:${id}`, sfw, sfwStrict),
      `${kind} details`,
      async () => {
        const query = { sfw, ...sfwStrictQuery(sfwStrict) };
        const path = `${kind}/${id}/full`;
        return kind === "anime"
          ? summarizeAnimeFull((await this.#http.getJson(path, { query, schema: ANIME_FULL })).data)
          : summarizeMangaFull(
              (await this.#http.getJson(path, { query, schema: MANGA_FULL })).data,
            );
      },
      () =>
        kind === "anime"
          ? this.#fallback!.animeDetailsOfficial(id)
          : this.#fallback!.mangaDetailsOfficial(id),
    );
  }

  async getAnimeCharacters(id: number): Promise<Record<string, unknown>> {
    return this.#cached(`anime-characters:${id}`, `anime/${id}/characters`, CHARACTERS, (d) =>
      summarizeCharacters(d, true),
    );
  }

  async getMangaCharacters(id: number): Promise<Record<string, unknown>> {
    return this.#cached(`manga-characters:${id}`, `manga/${id}/characters`, CHARACTERS, (d) =>
      summarizeCharacters(d, false),
    );
  }

  async getAnimeRecommendations(
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#recommendations("anime", id, sfw, sfwStrict);
  }

  async getMangaRecommendations(
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#recommendations("manga", id, sfw, sfwStrict);
  }

  // sfw/sfw_strict filter NSFW entries out of the recommendation list itself. No effect during
  // an official-API fallback: animeRecommendationsOfficial/mangaRecommendationsOfficial take no
  // sfw param.
  #recommendations(
    kind: "anime" | "manga",
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#cachedWithFallback(
      this.#sfwCacheKey(`${kind}-recs:${id}`, sfw, sfwStrict),
      `${kind} recommendations`,
      async () => {
        const res = await this.#http.getJson(`${kind}/${id}/recommendations`, {
          query: { sfw, ...sfwStrictQuery(sfwStrict) },
          schema: RECOMMENDATIONS,
        });
        return summarizeRecommendations(res.data);
      },
      () =>
        kind === "anime"
          ? this.#fallback!.animeRecommendationsOfficial(id)
          : this.#fallback!.mangaRecommendationsOfficial(id),
    );
  }

  // Site-wide feed, not tied to one title — not cached (paginated/frequently-changing, same
  // category as reviews/episodes/random picks).
  async getRecentAnimeRecommendations(p: {
    page?: number;
    limit?: number;
    sfw?: boolean;
    sfw_strict?: boolean;
  }): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("recommendations/anime", {
      query: { page: p.page, limit: p.limit, sfw: p.sfw, ...sfwStrictQuery(p.sfw_strict) },
      schema: RECENT_RECOMMENDATIONS,
    });
    return summarizeRecentRecommendations(res.data, res.pagination);
  }

  async getRecentMangaRecommendations(p: {
    page?: number;
    limit?: number;
    sfw?: boolean;
    sfw_strict?: boolean;
  }): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("recommendations/manga", {
      query: { page: p.page, limit: p.limit, sfw: p.sfw, ...sfwStrictQuery(p.sfw_strict) },
      schema: RECENT_RECOMMENDATIONS,
    });
    return summarizeRecentRecommendations(res.data, res.pagination);
  }

  async getAnimeReviews(
    id: number,
    limit: number,
    params: ReviewParams = {},
  ): Promise<Record<string, unknown>> {
    return this.#reviews("anime", id, limit, params);
  }

  async getMangaReviews(
    id: number,
    limit: number,
    params: ReviewParams = {},
  ): Promise<Record<string, unknown>> {
    return this.#reviews("manga", id, limit, params);
  }

  // Reviews are not cached: they are paginated and change as users post.
  // Tenrai's `/{kind}/{id}/reviews` has no `limit` param at all (confirmed against its
  // OpenAPI spec and live: `?limit=1` and `?limit=2` both still return a full 20-review
  // page) — `limit` is applied here, client-side, to actually honor the tool's own
  // documented default/cap instead of silently ignoring it. `page`/`sort`/`preliminary`/
  // `spoilers`/`sentiment` ARE real upstream params (unlike `limit`) and are forwarded as-is.
  async #reviews(
    kind: "anime" | "manga",
    id: number,
    limit: number,
    params: ReviewParams,
  ): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson(`${kind}/${id}/reviews`, {
      query: { ...params },
      schema: REVIEWS,
    });
    // A malformed review was already left out (listOf), so slicing here can't under-fill `limit`
    // while enough valid reviews exist further in.
    const { reviews, page } = summarizeReviews(res.data, res.pagination);
    return { reviews: reviews.slice(0, limit), page };
  }

  // Not cached: the response is paginated, and the cache key here would not
  // include `page`, so caching would return the wrong page on later calls.
  async getAnimeEpisodes(
    id: number,
    p: { page?: number; filler?: boolean; recap?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson(`anime/${id}/episodes`, { query: p, schema: EPISODES });
    return summarizeEpisodes(res.data, res.pagination);
  }

  async getAnimeVideos(id: number): Promise<Record<string, unknown>> {
    return this.#cached(`anime-videos:${id}`, `anime/${id}/videos`, VIDEOS, (v) =>
      summarizeAnimeVideos(v),
    );
  }

  async getAnimeGenres(
    filter?: GenreFilter,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#genres("anime", filter, sfw, sfwStrict);
  }

  async getMangaGenres(
    filter?: GenreFilter,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#genres("manga", filter, sfw, sfwStrict);
  }

  // Genre IDs feed the `genres` param of search_*; they rarely change, so cache. sfw/sfw_strict
  // drop the adult/Ecchi genres themselves from the list (verified live: 78 → 76 → 75 anime).
  #genres(
    kind: "anime" | "manga",
    filter?: GenreFilter,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#cached(
      this.#sfwCacheKey(`genres:${kind}:${filter ?? "all"}`, sfw, sfwStrict),
      `genres/${kind}`,
      GENRES,
      summarizeGenres,
      { filter, sfw, ...sfwStrictQuery(sfwStrict) },
    );
  }

  async getTopAnime(p: AnimeTopParams): Promise<Record<string, unknown>> {
    return withFallback(
      this.#logger,
      this.#fallback,
      "top anime",
      () =>
        this.#list(
          "top/anime",
          {
            ...p,
            type: csv(p.type),
            rating: csv(p.rating),
            year: p.year?.join(","),
            ...sfwStrictQuery(p.sfw_strict),
          },
          ANIME_LIST,
          (a) => summarizeAnime(a),
        ),
      () =>
        this.#fallback!.topAnimeOfficial({
          type: csv(p.type),
          filter: p.filter,
          limit: p.limit,
          page: p.page,
          sfw: p.sfw || p.sfw_strict,
        }),
    );
  }

  async getTopManga(p: MangaTopParams): Promise<Record<string, unknown>> {
    return withFallback(
      this.#logger,
      this.#fallback,
      "top manga",
      () =>
        this.#list(
          "top/manga",
          { ...p, type: csv(p.type), year: p.year?.join(","), ...sfwStrictQuery(p.sfw_strict) },
          MANGA_LIST,
          (m) => summarizeManga(m),
        ),
      () =>
        this.#fallback!.topMangaOfficial({
          type: csv(p.type),
          filter: p.filter,
          limit: p.limit,
          page: p.page,
          sfw: p.sfw || p.sfw_strict,
        }),
    );
  }

  async getSeason(p: SeasonParams): Promise<Record<string, unknown>> {
    const path = p.year && p.season ? `seasons/${p.year}/${p.season}` : "seasons/now";
    return withFallback(
      this.#logger,
      this.#fallback,
      "seasonal anime",
      () => this.#list(path, seasonQuery(p), ANIME_LIST, (a) => summarizeAnime(a)),
      () => {
        // The official API has no "current season" shortcut — an explicit year+season
        // is required either way, so use the caller's if given, else compute it.
        const { year, season } =
          p.year && p.season ? { year: p.year, season: p.season } : currentSeason(new Date());
        return this.#fallback!.seasonOfficial(year, season, {
          limit: p.limit,
          page: p.page,
          sfw: p.sfw || p.sfw_strict,
          order_by: p.order_by,
          sort: p.sort,
        });
      },
    );
  }

  async getUpcomingSeason(p: SeasonParams): Promise<Record<string, unknown>> {
    return withFallback(
      this.#logger,
      this.#fallback,
      "upcoming season",
      () => this.#list("seasons/upcoming", seasonQuery(p), ANIME_LIST, (a) => summarizeAnime(a)),
      () => {
        const { year, season } = nextSeason(new Date());
        return this.#fallback!.seasonOfficial(year, season, {
          limit: p.limit,
          page: p.page,
          sfw: p.sfw || p.sfw_strict,
          order_by: p.order_by,
          sort: p.sort,
        });
      },
    );
  }

  async getSchedule(p: ScheduleParams): Promise<Record<string, unknown>> {
    return this.#list(
      "schedules",
      {
        filter: p.day,
        limit: p.limit,
        sfw: p.sfw,
        kids: p.kids,
        unapproved: p.unapproved,
        page: p.page,
        ...sfwStrictQuery(p.sfw_strict),
      },
      ANIME_LIST,
      (a) => summarizeAnime(a),
    );
  }

  // ---- characters & people (Tier 1) ----------------------------------------

  async searchCharacters(p: CharacterSearchParams): Promise<Record<string, unknown>> {
    return this.#list("characters", { ...p }, CHARACTER_LIST, (c) => summarizeCharacter(c));
  }

  async getCharacter(
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
  ): Promise<Record<string, unknown>> {
    return this.#cached(
      this.#sfwCacheKey(`character:${id}`, sfw, sfwStrict),
      `characters/${id}/full`,
      CHARACTER_FULL,
      summarizeCharacterFull,
      { sfw, ...sfwStrictQuery(sfwStrict) },
    );
  }

  async searchPeople(p: PersonSearchParams): Promise<Record<string, unknown>> {
    return this.#list("people", { ...p }, PERSON_LIST, (person) => summarizePerson(person));
  }

  async getPerson(
    id: number,
    sfw?: boolean,
    sfwStrict?: boolean,
    fullCredits?: boolean,
  ): Promise<Record<string, unknown>> {
    // full_credits changes the shaped output, not the request, so it belongs in the cache key —
    // otherwise a capped response would be served to a caller that asked for everything.
    return this.#cached(
      `${this.#sfwCacheKey(`person:${id}`, sfw, sfwStrict)}:${Boolean(fullCredits)}`,
      `people/${id}/full`,
      PERSON_FULL,
      (person) => summarizePersonFull(person, fullCredits),
      { sfw, ...sfwStrictQuery(sfwStrict) },
    );
  }

  async getAnimeStaff(id: number): Promise<Record<string, unknown>> {
    return this.#cached(`anime-staff:${id}`, `anime/${id}/staff`, STAFF, summarizeStaff);
  }

  // ---- discovery & statistics (Tier 2) -------------------------------------

  // Random endpoints are never cached — the whole point is a fresh pick.
  async getRandomAnime(sfw?: boolean, sfwStrict?: boolean): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("random/anime", {
      query: { sfw, ...sfwStrictQuery(sfwStrict) },
      schema: ANIME_FULL,
    });
    return summarizeAnimeFull(res.data);
  }

  async getRandomManga(sfw?: boolean, sfwStrict?: boolean): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("random/manga", {
      query: { sfw, ...sfwStrictQuery(sfwStrict) },
      schema: MANGA_FULL,
    });
    return summarizeMangaFull(res.data);
  }

  async getAnimeStatistics(id: number): Promise<Record<string, unknown>> {
    return this.#cachedWithFallback(
      `anime-stats:${id}`,
      "anime statistics",
      async () => {
        const res = await this.#http.getJson(`anime/${id}/statistics`, { schema: STATISTICS });
        return summarizeStatistics(res.data);
      },
      () => this.#fallback!.animeStatisticsOfficial(id),
    );
  }

  // No official-API equivalent for manga statistics (see officialReads.ts) — always Tenrai-only.
  async getMangaStatistics(id: number): Promise<Record<string, unknown>> {
    return this.#cached(
      `manga-stats:${id}`,
      `manga/${id}/statistics`,
      STATISTICS,
      summarizeStatistics,
    );
  }

  // ---- broader surface (Tier 3) --------------------------------------------

  async getProducers(p: ProducerSearchParams): Promise<Record<string, unknown>> {
    return this.#list("producers", { ...p }, PRODUCER_LIST, summarizeProducer);
  }

  async getProducer(id: number): Promise<Record<string, unknown>> {
    return this.#cached(
      `producer:${id}`,
      `producers/${id}/full`,
      PRODUCER_FULL,
      summarizeProducerFull,
    );
  }

  async getMagazines(p: MagazineSearchParams): Promise<Record<string, unknown>> {
    return this.#list("magazines", { ...p }, MAGAZINE_LIST, summarizeMagazine);
  }

  async getTopPeople(p: { limit?: number; page?: number }): Promise<Record<string, unknown>> {
    return this.#list("top/people", { ...p }, PERSON_LIST, (person) => summarizePerson(person));
  }

  async getTopCharacters(p: { limit?: number; page?: number }): Promise<Record<string, unknown>> {
    return this.#list("top/characters", { ...p }, CHARACTER_LIST, (c) => summarizeCharacter(c));
  }

  // ---- curated extras ------------------------------------------------------

  // Lists which years/seasons exist; helps drive get_seasonal_anime. Very static.
  async getSeasonsList(): Promise<Record<string, unknown>> {
    return this.#cached("seasons-list", "seasons", SEASONS, summarizeSeasonsList);
  }

  async getRandomCharacter(): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("random/characters", { schema: CHARACTER_FULL });
    return summarizeCharacterFull(res.data);
  }

  async getRandomPerson(): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("random/people", { schema: PERSON_FULL });
    return summarizePersonFull(res.data);
  }

  async getAnimeNews(id: number, p: EntityNewsParams = {}): Promise<Record<string, unknown>> {
    return this.#news("anime", id, p);
  }

  async getMangaNews(id: number, p: EntityNewsParams = {}): Promise<Record<string, unknown>> {
    return this.#news("manga", id, p);
  }

  #news(
    kind: "anime" | "manga",
    id: number,
    p: EntityNewsParams,
  ): Promise<Record<string, unknown>> {
    return this.#list(
      `${kind}/${id}/news`,
      { limit: p.limit, page: p.page, sfw: p.sfw, ...sfwStrictQuery(p.sfwStrict) },
      NEWS_LIST,
      summarizeNewsItem,
    );
  }

  // Interest Stacks: user-curated anime/manga lists on MAL. Paginated and community-authored, so
  // not cached (same category as searches and news feeds). No official-API equivalent exists.
  async getStacks(p: StackSearchParams): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson("stacks", { query: stackQuery(p), schema: STACK_LIST });
    return summarizeStacks(res.data, res.pagination);
  }

  async getStack(id: number, sfw?: boolean, sfwStrict?: boolean): Promise<Record<string, unknown>> {
    return this.#cached(
      `stack:${this.#sfwCacheKey(String(id), sfw, sfwStrict)}`,
      `stacks/${id}`,
      STACK_FULL,
      summarizeStack,
      {
        sfw,
        ...sfwStrictQuery(sfwStrict),
      },
    );
  }

  async getAnimeStacks(id: number, p: StackParams): Promise<Record<string, unknown>> {
    return this.#entityStacks("anime", id, p);
  }

  async getMangaStacks(id: number, p: StackParams): Promise<Record<string, unknown>> {
    return this.#entityStacks("manga", id, p);
  }

  async #entityStacks(
    kind: "anime" | "manga",
    id: number,
    p: StackParams,
  ): Promise<Record<string, unknown>> {
    const res = await this.#http.getJson(`${kind}/${id}/stacks`, {
      query: stackQuery(p),
      schema: STACK_LIST,
    });
    return summarizeStacks(res.data, res.pagination);
  }

  // Site-wide news feed, not tied to one anime — not cached (paginated/frequently-changing).
  async getNews(p: {
    q?: string;
    tag?: string;
    limit?: number;
    page?: number;
    sfw?: boolean;
    sfw_strict?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.#list(
      "news",
      { ...p, ...sfwStrictQuery(p.sfw_strict) },
      NEWS_LIST,
      summarizeNewsItem,
    );
  }
}
