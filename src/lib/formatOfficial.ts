// Shapes the official MAL API's search/ranking/season responses into the same
// agent-facing keys as format.ts's summarizeAnime/summarizeManga (non-detailed
// output). Used only by clients/officialReads.ts, the fallback for when Tenrai's
// read requests to it fail — the
// official API uses entirely different field names/shapes than Tenrai, so this
// keeps search_anime/search_manga/get_top_anime/get_top_manga/get_seasonal_anime/
// get_upcoming_season returning a consistent shape regardless of which upstream
// actually answered. Same two halves as format.ts: input schemas officialReads.ts reads each
// response through (lib/upstream.ts tolerant readers), and typed shapers building the very
// outputSchema types the Tenrai shapers build — so the compiler holds the fallback to the same
// shape as the primary.
import { z } from "zod";
import { count, lenientArray, opt, text } from "./upstream.ts";
import { names, nonEmpty, score, trimSynopsis } from "./format.ts";
import type {
  animeDetailSchema,
  animeSummarySchema,
  mangaDetailSchema,
  mangaSummarySchema,
  recommendationEntrySchema,
  recommendationsSchema,
  statisticsSchema,
} from "./format.schemas.ts";

type Out<S extends z.ZodType> = z.input<S>;
type Relation = NonNullable<Out<typeof animeDetailSchema>["relations"]>[number];
type RelationEntry = NonNullable<Relation["entries"]>[number];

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

/** `table`'s own entry for `v`: a plain `table[v]` would hand back Object.prototype members
 *  ("constructor", "toString") as labels for an upstream value that happens to be one. */
function label(table: Record<string, string>, v: string): string | undefined {
  return Object.hasOwn(table, v) ? table[v] : undefined;
}

function mapped(table: Record<string, string>, v: string | undefined): string | undefined {
  // "unknown" is the official API's placeholder; Tenrai has null there, so the field is omitted.
  if (!v || v === "unknown") return undefined;
  return label(table, v) ?? v;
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
  start: string | undefined,
  end: string | undefined,
  singleDate: boolean,
): string | undefined {
  if (!start) return undefined;
  const from = formatOfficialDate(start);
  if (end) return end === start ? from : `${from} to ${formatOfficialDate(end)}`;
  return singleDate ? from : `${from} to ?`;
}

const officialPictureSchema = z.looseObject({ medium: text(), large: text() });
const officialNamesSchema = () => opt(lenientArray(z.looseObject({ name: text() })));

function officialImageUrl(
  p: z.output<typeof officialPictureSchema> | undefined,
): string | undefined {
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

function officialSource(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return label(OFFICIAL_SOURCE_LABELS, s) ?? s;
}

// The official API gives episode duration in seconds; Tenrai's own `duration` field is already
// a human string ("24 min per ep", "1 hr 30 min per ep") — mirror that format here.
function formatDuration(seconds: number | undefined): string | undefined {
  if (!seconds) return undefined;
  // A CM or PV runs seconds: "0 min per ep" would say nothing (Tenrai says "15 sec per ep").
  if (seconds < 60) return `${seconds} sec per ep`;
  const totalMin = Math.round(seconds / 60);
  const hr = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hr === 0) return `${totalMin} min per ep`;
  return min === 0 ? `${hr} hr per ep` : `${hr} hr ${min} min per ep`;
}

const officialBroadcastSchema = z.looseObject({ day_of_the_week: text(), start_time: text() });

// MAL broadcast times are always JST — matches Tenrai's own `broadcast.string` convention
// (e.g. "Fridays at 23:00 (JST)"), so the fallback reads the same as the primary source.
function formatBroadcast(
  b: z.output<typeof officialBroadcastSchema> | undefined,
): string | undefined {
  if (!b?.day_of_the_week) return undefined;
  // MAL's "other" (no fixed weekday) reads as Tenrai words it (checked live).
  if (b.day_of_the_week === "other") return "Not scheduled once per week";
  if (!b.start_time) return undefined;
  const day = b.day_of_the_week.charAt(0).toUpperCase() + b.day_of_the_week.slice(1);
  return `${day}s at ${b.start_time} (JST)`;
}

const officialRelationEdgesSchema = () =>
  opt(
    lenientArray(
      z.looseObject({
        node: opt(z.looseObject({ id: opt(z.int().positive()), title: text() })),
        relation_type_formatted: text(),
      }),
    ),
  );
type OfficialRelationEdge = NonNullable<
  z.output<ReturnType<typeof officialRelationEdgesSchema>>
>[number];

// The official API returns related_anime/related_manga as flat per-title edges; Tenrai groups
// them by relation type instead. Merge both lists (an anime can relate to manga and vice versa)
// into the same {relation, entries} shape Tenrai uses, so get_anime/get_manga's `relations` field
// looks identical regardless of which upstream answered.
function groupRelations(
  ...edgeLists: { edges: OfficialRelationEdge[] | undefined; type: "anime" | "manga" }[]
): Relation[] {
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
  return [...byRelation.entries()].map(([relation, entries]): Relation => ({ relation, entries }));
}

// Fields both node types share. One schema per type covers list and detail reads alike: the list
// requests (officialReads.ts's ANIME_FIELDS/MANGA_FIELDS) never ask for the detail-only fields.
const officialNodeBase = {
  id: z.int().positive(),
  title: text(),
  // Bare `alternative_titles` (no nested-field syntax) already returns en/ja/synonyms —
  // verified live, see docs/api-references.md.
  alternative_titles: opt(
    z.looseObject({ en: text(), ja: text(), synonyms: opt(lenientArray(z.string())) }),
  ),
  main_picture: opt(officialPictureSchema),
  start_date: text(),
  end_date: text(),
  synopsis: text(),
  mean: opt(z.number()),
  rank: opt(z.int().positive()),
  popularity: opt(z.int().positive()),
  num_list_users: count(),
  num_scoring_users: count(),
  media_type: text(),
  status: text(),
  genres: officialNamesSchema(),
  background: text(),
  related_anime: officialRelationEdgesSchema(),
  related_manga: officialRelationEdgesSchema(),
  // Not surfaced in the summarized output — used by officialReads.ts's #list to backstop an
  // explicit `sfw: true` client-side (ranking ignores the server-side `nsfw` param).
  nsfw: text(),
};

export const officialAnimeNodeSchema = z.looseObject({
  ...officialNodeBase,
  start_season: opt(z.looseObject({ year: opt(z.int().min(1900).max(2100)), season: text() })),
  num_episodes: count(),
  rating: text(),
  studios: officialNamesSchema(),
  source: text(),
  average_episode_duration: opt(z.number()),
  broadcast: opt(officialBroadcastSchema),
});
export type OfficialAnimeNode = z.output<typeof officialAnimeNodeSchema>;

// The single source of truth for which animeSummarySchema fields this fallback can never
// populate — read.ts's tool descriptions render this list instead of hardcoding it, and
// formatOfficial.test.ts asserts summarizeOfficialAnime actually leaves exactly these fields
// (and no others) empty against a fully-populated node, so the two can't drift apart silently.
export const ANIME_LIST_FALLBACK_GAPS = ["themes", "demographics", "broadcast"] as const;

export function summarizeOfficialAnime(n: OfficialAnimeNode): Out<typeof animeSummarySchema> {
  return {
    mal_id: n.id,
    title: n.title,
    title_english: n.alternative_titles?.en,
    type: mapped(OFFICIAL_ANIME_MEDIA_TYPE, n.media_type),
    episodes: n.num_episodes || undefined,
    status: (n.status && label(OFFICIAL_ANIME_STATUS, n.status)) ?? n.status,
    airing: n.status === "currently_airing",
    score: score(n.mean),
    rank: n.rank,
    popularity: n.popularity,
    members: n.num_list_users,
    year: n.start_season?.year,
    season: n.start_season?.season,
    rating: mapped(OFFICIAL_RATING, n.rating),
    aired: formatOfficialRange(n.start_date, n.end_date, n.num_episodes === 1),
    genres: nonEmpty(names(n.genres)),
    // The official API doesn't split themes/demographics out of genres like Tenrai does.
    themes: undefined,
    demographics: undefined,
    studios: nonEmpty(names(n.studios)),
    synopsis: trimSynopsis(n.synopsis, false),
    url: `https://myanimelist.net/anime/${n.id}`,
    image_url: officialImageUrl(n.main_picture),
  };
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
// detail shapers build on summarizeOfficialAnime, which leaves themes/demographics unset
// (the official API returns one flat `genres` array with no such split). get_anime's description renders this list, and formatOfficial.test.ts asserts against
// it, so the two cannot drift. `broadcast` is deliberately absent here: it is a list-mode gap
// only, since the detail fallback requests that field explicitly.
export const ANIME_DETAIL_FALLBACK_GAPS_FULL = [
  "themes",
  "demographics",
  ...ANIME_DETAIL_FALLBACK_GAPS,
] as const;

export function summarizeOfficialAnimeDetailed(
  n: OfficialAnimeNode,
): Out<typeof animeDetailSchema> {
  return {
    ...summarizeOfficialAnime(n),
    synopsis: trimSynopsis(n.synopsis, true),
    title_japanese: n.alternative_titles?.ja,
    source: officialSource(n.source),
    duration: formatDuration(n.average_episode_duration),
    broadcast: formatBroadcast(n.broadcast),
    scored_by: n.num_scoring_users,
    background: n.background,
    relations: nonEmpty(
      groupRelations(
        { edges: n.related_anime, type: "anime" },
        { edges: n.related_manga, type: "manga" },
      ),
    ),
    title_synonyms: nonEmpty(n.alternative_titles?.synonyms),
  };
}

export const officialMangaNodeSchema = z.looseObject({
  ...officialNodeBase,
  num_chapters: count(),
  num_volumes: count(),
  authors: opt(
    lenientArray(
      z.looseObject({ node: opt(z.looseObject({ first_name: text(), last_name: text() })) }),
    ),
  ),
  serialization: opt(lenientArray(z.looseObject({ node: opt(z.looseObject({ name: text() })) }))),
});
export type OfficialMangaNode = z.output<typeof officialMangaNodeSchema>;

// The official API's recommendations field is a summary edge (node + a raw vote count), not the
// richer entry Tenrai returns — shaped here into the same {mal_id,title,votes,url} keys as
// format.ts's summarizeRecommendations so get_anime_recommendations/get_manga_recommendations
// return a consistent shape regardless of which upstream answered.
// A recommendation edge with no resolvable node id is malformed (left out — lib/upstream.ts).
export const officialRecommendationEdgeSchema = z.looseObject({
  node: z.looseObject({ id: z.int().positive(), title: text() }),
  num_recommendations: count(),
});
export type OfficialRecommendationEdge = z.output<typeof officialRecommendationEdgeSchema>;

/** No client-side cap: MAL itself returns at most 10 recommendations and has no way to ask for
 *  more (verified live 2026-10-22 — `recommendations.limit(n)` is ignored), well under Tenrai's
 *  top-25. */
export function summarizeOfficialRecommendations(
  kind: "anime" | "manga",
  edges: OfficialRecommendationEdge[],
): Out<typeof recommendationsSchema> {
  return {
    recommendations: edges.map((e): Out<typeof recommendationEntrySchema> => ({
      mal_id: e.node.id,
      title: e.node.title,
      votes: e.num_recommendations,
      url: `https://myanimelist.net/${kind}/${e.node.id}`,
    })),
  };
}

// Anime-only: MangaForDetails has no `statistics` property at all (verified against the schema
// at myanimelist.net/apiconfig/references/api/v2) — get_manga_statistics stays fully Tenrai-only.
// The official API sends the status counts as numeric strings (e.g. "190892"), unlike
// num_list_users which is a real number — verified live against
// /v2/anime/{id}?fields=statistics. Coerced to number here.
const numericCount = () => opt(z.coerce.number().int().nonnegative());
export const officialAnimeStatisticsSchema = z.looseObject({
  num_list_users: count(),
  // Required: it is what `fields=statistics` asks for, and MAL always sends it (checked live).
  status: z.looseObject({
    watching: numericCount(),
    completed: numericCount(),
    on_hold: numericCount(),
    dropped: numericCount(),
    plan_to_watch: numericCount(),
  }),
});
export type OfficialAnimeStatistics = z.output<typeof officialAnimeStatisticsSchema>;

// Covers Tenrai's watch-status counts, but the official API has no score-distribution histogram
// at all — `scores` is simply absent during this fallback, not approximated. See
// ANIME_LIST_FALLBACK_GAPS above for how this list stays honest against the real function.
export const ANIME_STATISTICS_FALLBACK_GAPS = ["scores"] as const;

export function summarizeOfficialAnimeStatistics(
  s: OfficialAnimeStatistics,
): Out<typeof statisticsSchema> {
  return {
    watching: s.status.watching,
    completed: s.status.completed,
    on_hold: s.status.on_hold,
    dropped: s.status.dropped,
    plan_to_watch: s.status.plan_to_watch,
    total: s.num_list_users,
  };
}

// See ANIME_LIST_FALLBACK_GAPS above for how this list stays honest against the real function.
export const MANGA_LIST_FALLBACK_GAPS = ["themes", "demographics"] as const;

export function summarizeOfficialManga(n: OfficialMangaNode): Out<typeof mangaSummarySchema> {
  return {
    mal_id: n.id,
    title: n.title,
    title_english: n.alternative_titles?.en,
    type: mapped(OFFICIAL_MANGA_MEDIA_TYPE, n.media_type),
    chapters: n.num_chapters || undefined,
    volumes: n.num_volumes || undefined,
    status: (n.status && label(OFFICIAL_MANGA_STATUS, n.status)) ?? n.status,
    score: score(n.mean),
    rank: n.rank,
    popularity: n.popularity,
    members: n.num_list_users,
    published: formatOfficialRange(n.start_date, n.end_date, n.media_type === "one_shot"),
    genres: nonEmpty(names(n.genres)),
    themes: undefined,
    demographics: undefined,
    authors: nonEmpty(
      (n.authors ?? [])
        .map((a) => [a.node?.first_name, a.node?.last_name].filter(Boolean).join(" "))
        .filter((name) => name.length > 0),
    ),
    synopsis: trimSynopsis(n.synopsis, false),
    url: `https://myanimelist.net/manga/${n.id}`,
    image_url: officialImageUrl(n.main_picture),
  };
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
): Out<typeof mangaDetailSchema> {
  return {
    ...summarizeOfficialManga(n),
    synopsis: trimSynopsis(n.synopsis, true),
    title_japanese: n.alternative_titles?.ja,
    publishing: n.status === "currently_publishing",
    scored_by: n.num_scoring_users,
    background: n.background,
    serializations: nonEmpty(
      (n.serialization ?? [])
        .map((s) => s.node?.name)
        .filter((name): name is string => Boolean(name)),
    ),
    relations: nonEmpty(
      groupRelations(
        { edges: n.related_anime, type: "anime" },
        { edges: n.related_manga, type: "manga" },
      ),
    ),
    title_synonyms: nonEmpty(n.alternative_titles?.synonyms),
  };
}
