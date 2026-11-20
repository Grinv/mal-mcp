// Public (Client-ID-only, no OAuth) reads from the official MAL API. Used as a fallback for
// search_anime/search_manga/get_top_anime/get_top_manga/get_seasonal_anime/get_upcoming_season/
// get_anime_recommendations/get_manga_recommendations/get_anime/get_manga/get_anime_statistics
// when Tenrai (the primary read backend, see clients/tenrai.ts) fails — the official API happens
// to expose equivalents for all eleven via GET /anime|manga/{id} plus a wider `fields` list
// (verified live against myanimelist.net/apiconfig/references/api/v2). get_manga_statistics has
// no such equivalent — MangaForDetails carries no `statistics` property at all.
// Structurally implements ReadFallback (see clients/readFallback.ts) — neither module imports
// the other. Deliberately separate from MalClient: that class is about OAuth-authenticated
// personal-list reads/writes, this one needs no user token at all, just an app registration.
import { HttpClient } from "../lib/http.ts";
import { ApiError } from "../lib/errors.ts";
import { malApiHttpClient, withThrottle } from "./httpClients.ts";
import {
  summarizeOfficialAnime,
  summarizeOfficialManga,
  summarizeOfficialRecommendations,
  summarizeOfficialAnimeDetailed,
  summarizeOfficialMangaDetailed,
  summarizeOfficialAnimeStatistics,
  type OfficialAnimeNode,
  type OfficialMangaNode,
  type OfficialRecommendationEdge,
  type OfficialAnimeStatistics,
} from "../lib/formatOfficial.ts";
import type { Logger } from "../lib/logger.ts";
import { note } from "../lib/notes.ts";
import type { SeasonOrderBy, SortDir } from "./tenraiEnums.ts";
import type { Config } from "../config.ts";

// The official API returns only `id,title,main_picture` unless every other field is requested
// explicitly. `authors{first_name,last_name}` is the API's nested-field syntax for sub-objects.
// `nsfw` (white/gray/black — verified live) is always requested so #list can backstop `sfw` by
// filtering client-side — see #list for what the server-side `nsfw` param does and doesn't cover.
const ANIME_FIELDS =
  "alternative_titles,start_date,end_date,start_season,synopsis,mean,rank,popularity,num_list_users," +
  "media_type,status,genres,num_episodes,rating,studios,nsfw";
const MANGA_FIELDS =
  "alternative_titles,start_date,end_date,synopsis,mean,rank,popularity,num_list_users,media_type,status," +
  "genres,num_chapters,num_volumes,authors{first_name,last_name},nsfw";

// Superset of the above for get_anime/get_manga's fallback (a single-item detail lookup, not a
// list) — adds the fields Tenrai's `detailed: true` output also carries. See
// ANIME_DETAIL_FALLBACK_GAPS/MANGA_DETAIL_FALLBACK_GAPS in ../lib/formatOfficial.js for the
// authoritative list of what still can't be reproduced. Keeping a hand-written copy here only
// let it rot: the previous one mixed a list-mode gap in with the detail-mode ones and had gone
// several fields out of date.
const ANIME_DETAIL_FIELDS =
  ANIME_FIELDS +
  ",source,average_episode_duration,broadcast,background,related_anime,related_manga," +
  "num_scoring_users";
const MANGA_DETAIL_FIELDS =
  MANGA_FIELDS + ",background,related_anime,related_manga,serialization,num_scoring_users";

// Official `ranking_type` enums (verified against myanimelist.net/apiconfig/references/api/v2 —
// there is no combined type+filter like TenraiClient's TopParams, just one enum value per request).
const ANIME_RANKING_TYPES = new Set([
  "all",
  "airing",
  "upcoming",
  "tv",
  "ova",
  "movie",
  "special",
  "bypopularity",
  "favorite",
]);
const MANGA_RANKING_TYPES = new Set([
  "all",
  "manga",
  "novels",
  "oneshots",
  "doujin",
  "manhwa",
  "manhua",
  "bypopularity",
  "favorite",
]);
// Tenrai's manga `type` values don't all have an official ranking_type match (e.g. "lightnovel");
// map to the closest official bucket rather than dropping the filter entirely.
const MANGA_TYPE_TO_RANKING: Record<string, string> = {
  manga: "manga",
  novel: "novels",
  lightnovel: "novels",
  oneshot: "oneshots",
  doujin: "doujin",
  manhwa: "manhwa",
  manhua: "manhua",
};

interface RankingParams {
  type?: string;
  filter?: string;
}

// Best-effort mapping, not parity: TenraiClient's TopParams separates `type` and `filter`, the official
// API takes one ranking_type. Prefer `filter` (closer semantic match), fall back to `type`, else "all".
function pickAnimeRankingType(p: RankingParams): string {
  if (p.filter && ANIME_RANKING_TYPES.has(p.filter)) return p.filter;
  if (p.type && ANIME_RANKING_TYPES.has(p.type)) return p.type;
  return "all";
}

function pickMangaRankingType(p: RankingParams): string {
  if (p.filter && MANGA_RANKING_TYPES.has(p.filter)) return p.filter;
  if (p.type && MANGA_TYPE_TO_RANKING[p.type]) return MANGA_TYPE_TO_RANKING[p.type]!;
  return "all";
}

// MAL's own age-rating field: "white" = safe, "gray"/"black" = suggestive/explicit. Fail closed
// (exclude unless explicitly "white") — this filter's only job is honoring an explicit
// `sfw: true` request, so treating a missing/unexpected value as unsafe is the correct default.
function isSfw(node: { nsfw?: string | null }): boolean {
  return node.nsfw === "white";
}

export interface OfficialSearchParams {
  q: string;
  limit?: number;
  page?: number;
  sfw?: boolean;
}

export interface OfficialTopParams {
  type?: string;
  filter?: string;
  sfw?: boolean;
  limit?: number;
  page?: number;
}

export interface OfficialSeasonParams {
  limit?: number;
  page?: number;
  sfw?: boolean;
  order_by?: SeasonOrderBy;
  sort?: SortDir;
}

// The season endpoint's `sort` only orders descending, and only `anime_num_list_users` actually
// takes effect — `anime_score` returns the same order as no sort at all (verified live
// 2026-10-22). So only Tenrai's members-descending order (also Tenrai's own season default) has
// an official equivalent; score/start_date/ascending fall back to MAL's unsorted order.
function pickSeasonSort(p: OfficialSeasonParams): "anime_num_list_users" | undefined {
  return (p.order_by ?? "members") === "members" && p.sort !== "asc"
    ? "anime_num_list_users"
    : undefined;
}

// No documented rate limit for MAL's official API (unlike Tenrai's published 4/s+120/min — see
// docs/api-references.md). A conservative per-request spacing avoids bursting it during exactly
// the Tenrai-outage scenario this fallback exists for, when many concurrent read-tool calls could
// otherwise fail over at once with no client-side throttling at all.
const MIN_INTERVAL_MS = 350;

export class OfficialReadsClient {
  readonly #http: HttpClient;
  readonly #clientId: string | undefined;
  readonly #logger: Logger;

  constructor(config: Config, logger: Logger) {
    this.#clientId = config.auth.clientId;
    // Every request needs the Client ID header — set it once here instead of repeating it
    // at each of this class's four `#http.getJson()` call sites.
    this.#http = malApiHttpClient(config, logger, {
      ...withThrottle(MIN_INTERVAL_MS),
      ...(this.#clientId ? { defaultHeaders: { "X-MAL-CLIENT-ID": this.#clientId } } : {}),
    });
    this.#logger = logger;
  }

  /** Whether Client-ID-only public reads are available (just an app registration — no
   *  user login needed), independent of MalClient's personal-list `isConfigured()`. */
  hasClientId(): boolean {
    return Boolean(this.#clientId);
  }

  searchAnimeOfficial(p: OfficialSearchParams): Promise<Record<string, unknown>> {
    return this.#list<OfficialAnimeNode>(
      "anime",
      ANIME_FIELDS,
      { q: p.q },
      p,
      summarizeOfficialAnime,
    );
  }

  searchMangaOfficial(p: OfficialSearchParams): Promise<Record<string, unknown>> {
    return this.#list<OfficialMangaNode>(
      "manga",
      MANGA_FIELDS,
      { q: p.q },
      p,
      summarizeOfficialManga,
    );
  }

  topAnimeOfficial(p: OfficialTopParams): Promise<Record<string, unknown>> {
    return this.#list<OfficialAnimeNode>(
      "anime/ranking",
      ANIME_FIELDS,
      { ranking_type: pickAnimeRankingType(p) },
      p,
      summarizeOfficialAnime,
    );
  }

  topMangaOfficial(p: OfficialTopParams): Promise<Record<string, unknown>> {
    return this.#list<OfficialMangaNode>(
      "manga/ranking",
      MANGA_FIELDS,
      { ranking_type: pickMangaRankingType(p) },
      p,
      summarizeOfficialManga,
    );
  }

  seasonOfficial(
    year: number,
    season: string,
    p: OfficialSeasonParams,
  ): Promise<Record<string, unknown>> {
    return this.#list<OfficialAnimeNode>(
      `anime/season/${year}/${season}`,
      ANIME_FIELDS,
      { sort: pickSeasonSort(p) },
      p,
      summarizeOfficialAnime,
    );
  }

  animeRecommendationsOfficial(id: number): Promise<Record<string, unknown>> {
    return this.#recommendations("anime", id);
  }

  mangaRecommendationsOfficial(id: number): Promise<Record<string, unknown>> {
    return this.#recommendations("manga", id);
  }

  async #recommendations(kind: "anime" | "manga", id: number): Promise<Record<string, unknown>> {
    if (!this.#clientId) {
      throw new ApiError({ code: "unauthorized", message: "MAL_CLIENT_ID not configured" });
    }
    const res = await this.#http.getJson<{ recommendations?: OfficialRecommendationEdge[] }>(
      `${kind}/${id}`,
      { query: { fields: "recommendations" } },
    );
    return summarizeOfficialRecommendations(kind, res.recommendations ?? []);
  }

  animeDetailsOfficial(id: number): Promise<Record<string, unknown>> {
    return this.#details<OfficialAnimeNode>(
      "anime",
      id,
      ANIME_DETAIL_FIELDS,
      summarizeOfficialAnimeDetailed,
    );
  }

  mangaDetailsOfficial(id: number): Promise<Record<string, unknown>> {
    return this.#details<OfficialMangaNode>(
      "manga",
      id,
      MANGA_DETAIL_FIELDS,
      summarizeOfficialMangaDetailed,
    );
  }

  async #details<T>(
    kind: "anime" | "manga",
    id: number,
    fields: string,
    summarize: (node: T) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.#clientId) {
      throw new ApiError({ code: "unauthorized", message: "MAL_CLIENT_ID not configured" });
    }
    const res = await this.#http.getJson<T>(`${kind}/${id}`, { query: { fields } });
    return summarize(res);
  }

  // Anime-only — see summarizeOfficialAnimeStatistics's comment for why manga has no equivalent.
  async animeStatisticsOfficial(id: number): Promise<Record<string, unknown>> {
    if (!this.#clientId) {
      throw new ApiError({ code: "unauthorized", message: "MAL_CLIENT_ID not configured" });
    }
    const res = await this.#http.getJson<{ statistics?: OfficialAnimeStatistics }>(`anime/${id}`, {
      query: { fields: "statistics" },
    });
    return summarizeOfficialAnimeStatistics(res.statistics);
  }

  async #list<T extends { nsfw?: string | null }>(
    path: string,
    fields: string,
    extraQuery: Record<string, string | undefined>,
    p: { limit?: number; page?: number; sfw?: boolean },
    summarize: (node: T) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.#clientId) {
      throw new ApiError({ code: "unauthorized", message: "MAL_CLIENT_ID not configured" });
    }
    const limit = p.limit ?? 25;
    // Official API paginates by offset, not by page number.
    const offset = ((p.page ?? 1) - 1) * limit;
    const res = await this.#http.getJson<{
      data: { node: T }[];
      paging?: { next?: string };
    }>(path, {
      // Search and season hide every non-"white" (gray) entry unless `nsfw=true` is sent —
      // verified live: 57 vs 90 results for "kanojo", 298 vs 345 for 2024 spring. Without it the
      // fallback would be quietly narrower than Tenrai, which includes NSFW unless `sfw` is set.
      query: { ...extraQuery, limit, offset, fields, nsfw: p.sfw ? undefined : "true" },
    });
    // Client-side nsfw exclusion (see isSfw) still backstops an explicit `sfw: true`: ranking
    // ignores the `nsfw` param and always includes gray entries (verified live). Filtering after
    // the page is fetched means a filtered page can come back shorter than `limit` even when more
    // results exist upstream — an accepted degraded-mode trade-off.
    if (!Array.isArray(res.data)) {
      // Same reasoning as tenrai.ts's #list guard: a 200 with no `data` array must surface as an
      // upstream failure, not as "res.data.filter is not a function" reaching the agent.
      throw new ApiError({
        code: "bad_response",
        message: `Upstream returned a response with no data for ${path}`,
      });
    }
    const nodes = p.sfw ? res.data.filter((d) => isSfw(d.node)) : res.data;
    if (nodes.length < res.data.length) {
      // Say so in the log: an all-filtered page is indistinguishable from a genuinely empty
      // result once it reaches the agent, and "no results" is a very different diagnosis from
      // "every result on this page was NSFW".
      this.#logger.warn(
        `sfw filter dropped ${res.data.length - nodes.length} of ${res.data.length} ${path} results`,
      );
    }
    // One malformed node shouldn't fail the whole page — see tenrai.ts's #list for the
    // same reasoning (a single item missing a required output field would otherwise
    // take out every other result in the response).
    const results: Record<string, unknown>[] = [];
    for (const d of nodes) {
      try {
        results.push(summarize(d.node));
      } catch (err) {
        this.#logger.warn(`dropping malformed ${path} list item`, err);
        note({ dropped: 1 });
      }
    }
    return { results, page: { has_next_page: Boolean(res.paging?.next) } };
  }
}
