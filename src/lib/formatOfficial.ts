// Shapes the official MAL API's search/ranking/season responses into the same
// agent-facing keys as format.ts's summarizeAnime/summarizeManga (non-detailed
// output). Used only by clients/officialReads.ts, the fallback for when Tenrai's
// read requests to it fail — the
// official API uses entirely different field names/shapes than Tenrai, so this
// keeps search_anime/search_manga/get_top_anime/get_top_manga/get_seasonal_anime/
// get_upcoming_season returning a consistent shape regardless of which upstream
// actually answered.
import { parseUpstream } from "./errors.ts";
import type { z } from "zod";
import {
  names,
  score,
  trimSynopsis,
  clean,
  mapLenient,
  projectAnimeSummary,
  projectMangaSummary,
  type AnimeSummaryFields,
  type MangaSummaryFields,
} from "./format.ts";
import {
  animeDetailSchema,
  mangaDetailSchema,
  recommendationEntrySchema,
  recommendationsSchema,
  statisticsSchema,
} from "./format.schemas.ts";

/** This file's shapers all build from the official MAL API data (see errors.ts parseUpstream). */
function shaped<T>(schema: z.ZodType<T>, data: unknown): T {
  return parseUpstream(schema, data, "the official MAL API");
}

const OFFICIAL_ANIME_STATUS: Record<string, string> = {
  currently_airing: "Currently Airing",
  finished_airing: "Finished Airing",
  not_yet_aired: "Not yet aired",
};
const OFFICIAL_MANGA_STATUS: Record<string, string> = {
  currently_publishing: "Publishing",
  finished: "Finished",
  not_yet_published: "Not yet published",
  on_hiatus: "On Hiatus",
  discontinued: "Discontinued",
};

// MAL's snake_case `media_type`/`rating` enums mapped to Tenrai's display text (verified live
// against Tenrai, e.g. "TV", "Light Novel", "R - 17+ (violence & profanity)"), so a fallback
// response reads the same as a Tenrai one. An unmapped value falls back to the raw value.
export const OFFICIAL_ANIME_MEDIA_TYPE: Record<string, string> = {
  tv: "TV",
  ova: "OVA",
  movie: "Movie",
  special: "Special",
  ona: "ONA",
  music: "Music",
  cm: "CM",
  pv: "PV",
  tv_special: "TV Special",
};
export const OFFICIAL_MANGA_MEDIA_TYPE: Record<string, string> = {
  manga: "Manga",
  novel: "Novel",
  light_novel: "Light Novel",
  one_shot: "One-shot",
  doujinshi: "Doujinshi",
  manhwa: "Manhwa",
  manhua: "Manhua",
  oel: "OEL",
};
export const OFFICIAL_RATING: Record<string, string> = {
  g: "G - All Ages",
  pg: "PG - Children",
  pg_13: "PG-13 - Teens 13 or older",
  r: "R - 17+ (violence & profanity)",
  "r+": "R+ - Mild Nudity",
  rx: "Rx - Hentai",
};

function mapped(table: Record<string, string>, v: string | null | undefined): string | undefined {
  // "unknown" is the official API's placeholder; Tenrai has null there, so the field is omitted.
  if (!v || v === "unknown") return undefined;
  return table[v] ?? v;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// One official date ("1998", "1998-04" or "1998-04-03") in MAL's own display style ("1998",
// "Apr 1998", "Apr 3, 1998"). Anything unparseable passes through unchanged.
function formatOfficialDate(d: string): string {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(d);
  const month = m?.[2] ? MONTHS[Number(m[2]) - 1] : undefined;
  if (!m || (m[2] && !month)) return d;
  if (!month) return m[1]!;
  return m[3] ? `${month} ${Number(m[3])}, ${m[1]}` : `${month} ${m[1]}`;
}

/** Tenrai's `aired.string`/`published.string` format, rebuilt from the official start/end dates:
 *  "Apr 3, 1998 to Apr 24, 1999" for a finished run, "Mar 19, 2026 to ?" for one still running,
 *  and a bare "Jul 20, 2001" for a single-date release (a movie, a one-episode ONA, a one-shot:
 *  end equals start, or there's no end but `singleDate` says the entry can't have one). */
export function formatOfficialRange(
  start: string | null | undefined,
  end: string | null | undefined,
  singleDate: boolean,
): string | undefined {
  if (!start) return undefined;
  const from = formatOfficialDate(start);
  if (end) return end === start ? from : `${from} to ${formatOfficialDate(end)}`;
  return singleDate ? from : `${from} to ?`;
}

interface OfficialPicture {
  medium?: string;
  large?: string;
}
interface OfficialGenre {
  name?: string;
}

function officialImageUrl(p: OfficialPicture | undefined): string | undefined {
  return p?.large ?? p?.medium;
}

// MAL's `source` enum (snake_case) mapped to Tenrai's own display text, so get_anime's fallback
// reads the same regardless of which upstream answered. Falls back to the raw value for any
// enum member not covered here rather than dropping the field.
const OFFICIAL_SOURCE_LABELS: Record<string, string> = {
  other: "Other",
  original: "Original",
  manga: "Manga",
  "4_koma_manga": "4-koma manga",
  web_manga: "Web manga",
  digital_manga: "Digital manga",
  novel: "Novel",
  light_novel: "Light novel",
  visual_novel: "Visual novel",
  game: "Game",
  card_game: "Card game",
  book: "Book",
  picture_book: "Picture book",
  radio: "Radio",
  music: "Music",
  web_novel: "Web novel",
  mixed_media: "Mixed media",
  doujinshi: "Doujinshi",
};

function officialSource(s: string | null | undefined): string | undefined {
  if (!s) return undefined;
  return OFFICIAL_SOURCE_LABELS[s] ?? s;
}

// The official API gives episode duration in seconds; Tenrai's own `duration` field is already
// a human string ("24 min per ep", "1 hr 30 min per ep") — mirror that format here.
function formatDuration(seconds: number | null | undefined): string | undefined {
  if (!seconds) return undefined;
  const totalMin = Math.round(seconds / 60);
  const hr = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hr === 0) return `${totalMin} min per ep`;
  return min === 0 ? `${hr} hr per ep` : `${hr} hr ${min} min per ep`;
}

interface OfficialBroadcast {
  day_of_the_week?: string;
  start_time?: string;
}

// MAL broadcast times are always JST — matches Tenrai's own `broadcast.string` convention
// (e.g. "Fridays at 23:00 (JST)"), so the fallback reads the same as the primary source.
function formatBroadcast(b: OfficialBroadcast | undefined): string | undefined {
  if (!b?.day_of_the_week || !b?.start_time) return undefined;
  const day = b.day_of_the_week.charAt(0).toUpperCase() + b.day_of_the_week.slice(1);
  return `${day}s at ${b.start_time} (JST)`;
}

interface OfficialRelationEdge {
  node?: { id?: number; title?: string };
  relation_type_formatted?: string;
}

// The official API returns related_anime/related_manga as flat per-title edges; Tenrai groups
// them by relation type instead. Merge both lists (an anime can relate to manga and vice versa)
// into the same {relation, entries} shape Tenrai uses, so get_anime/get_manga's `relations` field
// looks identical regardless of which upstream answered.
interface RelationEntry {
  mal_id: number;
  type: string;
  name?: string;
}

function groupRelations(
  ...edgeLists: { edges: OfficialRelationEdge[] | undefined; type: "anime" | "manga" }[]
): { relation: string; entries: RelationEntry[] }[] {
  const byRelation = new Map<string, RelationEntry[]>();
  for (const { edges, type } of edgeLists) {
    for (const e of edges ?? []) {
      // Drop an edge with no id for the same reason the Tenrai shaper does: relationEntrySchema
      // requires mal_id, because an entry the caller can't look up is not usable as a relation.
      if (!e.relation_type_formatted || typeof e.node?.id !== "number") continue;
      const list = byRelation.get(e.relation_type_formatted) ?? [];
      list.push({ mal_id: e.node.id, type, name: e.node.title });
      byRelation.set(e.relation_type_formatted, list);
    }
  }
  return [...byRelation.entries()].map(([relation, entries]) => ({ relation, entries }));
}

export interface OfficialAnimeNode {
  id: number;
  title?: string;
  // Bare `alternative_titles` (no nested-field syntax) already returns en/ja/synonyms —
  // verified live, see docs/api-references.md.
  alternative_titles?: { en?: string | null; ja?: string | null; synonyms?: string[] };
  main_picture?: OfficialPicture;
  start_date?: string | null;
  end_date?: string | null;
  start_season?: { year?: number; season?: string };
  synopsis?: string | null;
  mean?: number | null;
  rank?: number | null;
  popularity?: number | null;
  num_list_users?: number | null;
  num_scoring_users?: number | null;
  media_type?: string | null;
  status?: string | null;
  genres?: OfficialGenre[];
  num_episodes?: number | null;
  rating?: string | null;
  studios?: OfficialGenre[];
  source?: string | null;
  average_episode_duration?: number | null;
  background?: string | null;
  broadcast?: OfficialBroadcast;
  related_anime?: OfficialRelationEdge[];
  related_manga?: OfficialRelationEdge[];
  // Not surfaced in the summarized output — used by officialReads.ts's #list to backstop an
  // explicit `sfw: true` client-side (ranking ignores the server-side `nsfw` param).
  nsfw?: string | null;
}

// The single source of truth for which animeSummarySchema fields this fallback can never
// populate — read.ts's tool descriptions render this list instead of hardcoding it, and
// formatOfficial.test.ts asserts summarizeOfficialAnime actually leaves exactly these fields
// (and no others) empty against a fully-populated node, so the two can't drift apart silently.
export const ANIME_LIST_FALLBACK_GAPS = ["themes", "demographics", "broadcast"] as const;

export function summarizeOfficialAnime(
  n: OfficialAnimeNode,
): ReturnType<typeof projectAnimeSummary> {
  const fields: AnimeSummaryFields = {
    mal_id: n.id,
    title: n.title,
    title_english: n.alternative_titles?.en ?? undefined,
    type: mapped(OFFICIAL_ANIME_MEDIA_TYPE, n.media_type),
    episodes: n.num_episodes || undefined,
    status: (n.status && OFFICIAL_ANIME_STATUS[n.status]) ?? n.status ?? undefined,
    airing: n.status === "currently_airing",
    score: score(n.mean),
    rank: n.rank ?? undefined,
    popularity: n.popularity ?? undefined,
    members: n.num_list_users ?? undefined,
    year: n.start_season?.year ?? undefined,
    season: n.start_season?.season ?? undefined,
    rating: mapped(OFFICIAL_RATING, n.rating),
    aired: formatOfficialRange(n.start_date, n.end_date, n.num_episodes === 1),
    genres: names(n.genres),
    // The official API doesn't split themes/demographics out of genres like Tenrai does.
    themes: [],
    demographics: [],
    studios: names(n.studios),
    synopsis: trimSynopsis(n.synopsis, false),
    url: `https://myanimelist.net/anime/${n.id}`,
    image_url: officialImageUrl(n.main_picture),
  };
  return projectAnimeSummary(fields);
}

// Detail-mode fallback for get_anime: the official API covers most of Tenrai's `detailed: true`
// extras (title_japanese, source, duration, broadcast, background, relations, scored_by), but
// these have no official-API equivalent at all and are simply absent during a fallback — a
// degraded-mode trade-off, same spirit as the search/season fallback's dropped filters. See
// ANIME_LIST_FALLBACK_GAPS above for how this list stays honest against the real function.
export const ANIME_DETAIL_FALLBACK_GAPS = [
  "producers",
  "licensors",
  "streaming",
  "opening_themes",
  "ending_themes",
  "trailer",
  "favorites",
  "moreinfo",
  "explicit_genres",
  "external",
] as const;

// What a *detail* fallback actually drops. ANIME_DETAIL_FALLBACK_GAPS alone understates it: the
// detail shapers build on summarizeOfficialAnime, which hardcodes empty themes/demographics
// (the official API returns one flat `genres` array with no such split), and clean() then strips
// them. get_anime's description renders this list, and formatOfficial.test.ts asserts against
// it, so the two cannot drift. `broadcast` is deliberately absent here: it is a list-mode gap
// only, since the detail fallback requests that field explicitly.
export const ANIME_DETAIL_FALLBACK_GAPS_FULL = [
  "themes",
  "demographics",
  ...ANIME_DETAIL_FALLBACK_GAPS,
] as const;

export function summarizeOfficialAnimeDetailed(
  n: OfficialAnimeNode,
): z.infer<typeof animeDetailSchema> {
  const base = summarizeOfficialAnime(n);
  return shaped(
    animeDetailSchema,
    clean({
      ...base,
      synopsis: trimSynopsis(n.synopsis, true),
      title_japanese: n.alternative_titles?.ja ?? undefined,
      source: officialSource(n.source),
      duration: formatDuration(n.average_episode_duration),
      broadcast: formatBroadcast(n.broadcast),
      scored_by: n.num_scoring_users ?? undefined,
      background: n.background ?? undefined,
      relations: groupRelations(
        { edges: n.related_anime, type: "anime" },
        { edges: n.related_manga, type: "manga" },
      ),
      title_synonyms: n.alternative_titles?.synonyms ?? undefined,
    }),
  );
}

export interface OfficialMangaNode {
  id: number;
  title?: string;
  alternative_titles?: { en?: string | null; ja?: string | null; synonyms?: string[] };
  main_picture?: OfficialPicture;
  start_date?: string | null;
  end_date?: string | null;
  synopsis?: string | null;
  mean?: number | null;
  rank?: number | null;
  popularity?: number | null;
  num_list_users?: number | null;
  num_scoring_users?: number | null;
  media_type?: string | null;
  status?: string | null;
  genres?: OfficialGenre[];
  num_chapters?: number | null;
  num_volumes?: number | null;
  authors?: { node?: { first_name?: string; last_name?: string } }[];
  background?: string | null;
  related_anime?: OfficialRelationEdge[];
  related_manga?: OfficialRelationEdge[];
  serialization?: { node?: { name?: string } }[];
  // Not surfaced in the summarized output — used by officialReads.ts's #list to backstop an
  // explicit `sfw: true` client-side (ranking ignores the server-side `nsfw` param).
  nsfw?: string | null;
}

// The official API's recommendations field is a summary edge (node + a raw vote count), not the
// richer entry Tenrai returns — shaped here into the same {mal_id,title,votes,url} keys as
// format.ts's summarizeRecommendations so get_anime_recommendations/get_manga_recommendations
// return a consistent shape regardless of which upstream answered.
export interface OfficialRecommendationEdge {
  node?: { id: number; title?: string };
  num_recommendations?: number;
}

/** A recommendation edge with no resolvable node id (a malformed/edge-case upstream record) is
 *  dropped rather than failing the whole list — see `mapLenient`. No client-side cap: MAL itself
 *  returns at most 10 recommendations and has no way to ask for more (verified live 2026-10-22 —
 *  `recommendations.limit(n)` is ignored), well under Tenrai's top-25. */
export function summarizeOfficialRecommendations(
  kind: "anime" | "manga",
  edges: OfficialRecommendationEdge[],
): z.infer<typeof recommendationsSchema> {
  return shaped(recommendationsSchema, {
    recommendations: mapLenient(edges, recommendationEntrySchema, (e) => ({
      mal_id: e.node?.id,
      title: e.node?.title,
      votes: e.num_recommendations,
      url: e.node?.id ? `https://myanimelist.net/${kind}/${e.node.id}` : undefined,
    })),
  });
}

// Anime-only: MangaForDetails has no `statistics` property at all (verified against the schema
// at myanimelist.net/apiconfig/references/api/v2) — get_manga_statistics stays fully Tenrai-only.
export interface OfficialAnimeStatistics {
  num_list_users?: number;
  // The official API sends these as numeric strings (e.g. "190892"), unlike
  // num_list_users which is a real number — verified live against
  // /v2/anime/{id}?fields=statistics. Coerced to number below.
  status?: {
    watching?: string;
    completed?: string;
    on_hold?: string;
    dropped?: string;
    plan_to_watch?: string;
  };
}

// Covers Tenrai's watch-status counts, but the official API has no score-distribution histogram
// at all — `scores` is simply absent during this fallback, not approximated. See
// ANIME_LIST_FALLBACK_GAPS above for how this list stays honest against the real function.
export const ANIME_STATISTICS_FALLBACK_GAPS = ["scores"] as const;

export function summarizeOfficialAnimeStatistics(
  s: OfficialAnimeStatistics | undefined,
): z.infer<typeof statisticsSchema> {
  const toNumber = (v: string | undefined): number | undefined =>
    v === undefined ? undefined : Number(v);
  return shaped(
    statisticsSchema,
    clean({
      watching: toNumber(s?.status?.watching),
      completed: toNumber(s?.status?.completed),
      on_hold: toNumber(s?.status?.on_hold),
      dropped: toNumber(s?.status?.dropped),
      plan_to_watch: toNumber(s?.status?.plan_to_watch),
      total: s?.num_list_users,
    }),
  );
}

// See ANIME_LIST_FALLBACK_GAPS above for how this list stays honest against the real function.
export const MANGA_LIST_FALLBACK_GAPS = ["themes", "demographics"] as const;

export function summarizeOfficialManga(
  n: OfficialMangaNode,
): ReturnType<typeof projectMangaSummary> {
  const fields: MangaSummaryFields = {
    mal_id: n.id,
    title: n.title,
    title_english: n.alternative_titles?.en ?? undefined,
    type: mapped(OFFICIAL_MANGA_MEDIA_TYPE, n.media_type),
    chapters: n.num_chapters || undefined,
    volumes: n.num_volumes || undefined,
    status: (n.status && OFFICIAL_MANGA_STATUS[n.status]) ?? n.status ?? undefined,
    score: score(n.mean),
    rank: n.rank ?? undefined,
    popularity: n.popularity ?? undefined,
    members: n.num_list_users ?? undefined,
    published: formatOfficialRange(n.start_date, n.end_date, n.media_type === "one_shot"),
    genres: names(n.genres),
    themes: [],
    demographics: [],
    authors: (n.authors ?? [])
      .map((a) => [a.node?.first_name, a.node?.last_name].filter(Boolean).join(" "))
      .filter((name) => name.length > 0),
    synopsis: trimSynopsis(n.synopsis, false),
    url: `https://myanimelist.net/manga/${n.id}`,
    image_url: officialImageUrl(n.main_picture),
  };
  return projectMangaSummary(fields);
}

// Detail-mode fallback for get_manga — see summarizeOfficialAnimeDetailed's comment for the
// scope of what the official API can and can't reproduce from Tenrai's `detailed: true` output.
export const MANGA_DETAIL_FALLBACK_GAPS = [
  "favorites",
  // Same gap the anime side already declares: the official API has no equivalent of MAL's
  // free-text editor note.
  "moreinfo",
  "explicit_genres",
  "external",
] as const;

/** Manga counterpart of ANIME_DETAIL_FALLBACK_GAPS_FULL — same themes/demographics reasoning. */
export const MANGA_DETAIL_FALLBACK_GAPS_FULL = [
  "themes",
  "demographics",
  ...MANGA_DETAIL_FALLBACK_GAPS,
] as const;

export function summarizeOfficialMangaDetailed(
  n: OfficialMangaNode,
): z.infer<typeof mangaDetailSchema> {
  const base = summarizeOfficialManga(n);
  return shaped(
    mangaDetailSchema,
    clean({
      ...base,
      synopsis: trimSynopsis(n.synopsis, true),
      title_japanese: n.alternative_titles?.ja ?? undefined,
      publishing: n.status === "currently_publishing",
      scored_by: n.num_scoring_users ?? undefined,
      background: n.background ?? undefined,
      serializations: (n.serialization ?? [])
        .map((s) => s.node?.name)
        .filter((name): name is string => Boolean(name)),
      relations: groupRelations(
        { edges: n.related_anime, type: "anime" },
        { edges: n.related_manga, type: "manga" },
      ),
      title_synonyms: n.alternative_titles?.synonyms ?? undefined,
    }),
  );
}
