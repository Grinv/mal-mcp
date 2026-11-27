// Trims verbose Tenrai payloads down to the fields agents actually need, to
// keep responses token-efficient. Summaries are used for list endpoints; the
// `*Full` shapers keep the long fields (full synopsis, relations, streaming)
// for single-item lookups.
//
// Two halves. The raw*Schema input schemas are what HttpClient reads each Tenrai response
// through (lib/http.ts), so a shaper only ever sees data that has already been checked: a
// response that doesn't fit is Tenrai's bad_response, raised at the boundary. The shapers are
// then plain typed mappings from a Raw* type to the z.input of the tool's outputSchema
// (./format.schemas.ts): the compiler rejects a key the schema doesn't have, a value of the wrong
// type and a missing required field. A field a shaper leaves undefined is absent on the wire
// (lib/result.ts's jsonResult), so presentational choices (score 0, empty lists) are made here
// explicitly; registerTools still checks every result against its outputSchema at runtime.
import { z } from "zod";
import { lenientArray, lenientDate, opt } from "./upstream.ts";
import type {
  animeDetailSchema,
  animeSummarySchema,
  charactersSchema,
  characterEntrySchema,
  characterEntitySchema,
  creditEntrySchema,
  episodesSchema,
  episodeEntrySchema,
  episodePreviewEntrySchema,
  genresSchema,
  genreEntrySchema,
  magazineSchema,
  mangaDetailSchema,
  mangaSummarySchema,
  newsItemSchema,
  pageSchema,
  personEntitySchema,
  producerSchema,
  producerDetailSchema,
  animeVideosSchema,
  videoClipEntrySchema,
  recommendationsSchema,
  recommendationEntrySchema,
  recentRecommendationsSchema,
  recentRecommendationEntrySchema,
  reviewsSchema,
  reviewEntrySchema,
  seasonsListSchema,
  seasonEntrySchema,
  staffSchema,
  staffEntrySchema,
  statisticsSchema,
  stackSummarySchema,
  stackEntrySchema,
  voiceActorEntrySchema,
  stackDetailSchema,
  stacksSchema,
} from "./format.schemas.ts";

// ---- Input schemas -------------------------------------------------------------------------
// Tolerant readers (lib/upstream.ts): only the fields a shaper reads, null reads as absent, a
// malformed list element is left out and noted. The Raw* types are their outputs. A value
// constraint here (a non-negative count, a positive id) is a property of the upstream data, so a
// violation is Tenrai's bad_response — or, inside a list, a dropped entry — never this server's
// internal error. scripts/check-spec.ts compares these against Tenrai's OpenAPI spec (its
// RAW_SOURCES list).

const str = () => opt(z.string());
const count = () => opt(z.int().nonnegative());
const year = () => opt(z.int().min(1900).max(2100));
/** A MAL id the output requires: an entry without one is malformed (it exists to be chained into
 *  another tool — see characterEntrySchema's comment in format.schemas.ts). */
const id = () => z.int().positive();

// A {name} reference (genre, studio, author, …); names() reads just the name.
const refs = () => opt(lenientArray(z.looseObject({ name: str() })));

const rawLinkSchema = z.looseObject({ name: str(), url: str() });
const links = () => opt(lenientArray(rawLinkSchema));

const rawImagesSchema = z.looseObject({
  jpg: opt(z.looseObject({ image_url: str(), large_image_url: str() })),
});
type RawImages = z.output<typeof rawImagesSchema>;

// A related-entry ref carries the specific media type of the related work ("Light Novel", "TV",
// "Movie"), which `type` alone ("anime"/"manga") doesn't say. mal_id may be missing: such an
// entry is skipped by relationEntries(), not counted as malformed.
const rawRelationRefSchema = z.looseObject({
  mal_id: opt(id()),
  type: str(),
  name: str(),
  url: str(),
  media_type: str(),
});
type RelationRef = z.output<typeof rawRelationRefSchema>;
const relations = () =>
  opt(
    lenientArray(
      z.looseObject({ relation: str(), entry: opt(lenientArray(rawRelationRefSchema)) }),
    ),
  );

const dateRange = () => opt(z.looseObject({ string: str() }));

// Fields Tenrai returns for both anime and manga entries alike. A list endpoint (search, top,
// season, schedule) is read with only what the list-mode summary emits, so a malformed
// detail-only field can't cost a list its entry; /full adds the detail fields.
const rawEntryBase = {
  mal_id: id(),
  url: str(),
  title: str(),
  title_english: str(),
  type: str(),
  status: str(),
  score: opt(z.number()),
  rank: opt(z.int().positive()),
  popularity: opt(z.int().positive()),
  members: count(),
  synopsis: str(),
  images: opt(rawImagesSchema),
  genres: refs(),
  themes: refs(),
  demographics: refs(),
};
const rawEntryDetail = {
  title_japanese: str(),
  scored_by: count(),
  favorites: count(),
  background: str(),
  // Free-text editor note; Tenrai's 1.0.19 spec added it to /manga/{id}/full too.
  moreinfo: str(),
  explicit_genres: refs(),
  title_synonyms: opt(lenientArray(z.string())),
  external: links(),
  relations: relations(),
};

export const rawAnimeSchema = z.looseObject({
  ...rawEntryBase,
  episodes: count(),
  airing: opt(z.boolean()),
  aired: dateRange(),
  season: str(),
  year: year(),
  rating: str(),
  broadcast: opt(z.looseObject({ string: str() })),
  studios: refs(),
});
export type RawAnime = z.output<typeof rawAnimeSchema>;

export const rawAnimeFullSchema = rawAnimeSchema.extend({
  ...rawEntryDetail,
  source: str(),
  duration: str(),
  trailer: opt(z.looseObject({ url: str(), embed_url: str() })),
  theme: opt(
    z.looseObject({
      openings: opt(lenientArray(z.string())),
      endings: opt(lenientArray(z.string())),
    }),
  ),
  producers: refs(),
  licensors: refs(),
  streaming: links(),
});
export type RawAnimeFull = z.output<typeof rawAnimeFullSchema>;

export const rawMangaSchema = z.looseObject({
  ...rawEntryBase,
  chapters: count(),
  volumes: count(),
  published: dateRange(),
  authors: refs(),
});
export type RawManga = z.output<typeof rawMangaSchema>;

export const rawMangaFullSchema = rawMangaSchema.extend({
  ...rawEntryDetail,
  publishing: opt(z.boolean()),
  serializations: refs(),
});
export type RawMangaFull = z.output<typeof rawMangaFullSchema>;

export const rawPaginationSchema = z.looseObject({
  current_page: opt(z.int().positive()),
  has_next_page: opt(z.boolean()),
  last_visible_page: opt(z.int().positive()),
  items: opt(z.looseObject({ total: count() })),
});
export type RawPagination = z.output<typeof rawPaginationSchema>;

// ---- Presentational helpers ------------------------------------------------------------------

const SYNOPSIS_PREVIEW = 350;

export function names(refs: { name?: string | undefined }[] | undefined): string[] {
  return (refs ?? []).map((r) => r.name).filter((n): n is string => typeof n === "string");
}

/** An empty list reads as absent, keeping the output compact. */
export function nonEmpty<T>(items: T[] | undefined): T[] | undefined {
  return items?.length ? items : undefined;
}

// `||`, not `??`: an empty-string URL is no image either.
function imageUrl(images: RawImages | undefined): string | undefined {
  return images?.jpg?.large_image_url || images?.jpg?.image_url || undefined;
}

// Tenrai returns score 0 to mean "no score yet" (see docs "JSON Notes"); surface
// that as absent rather than a literal 0 an agent might read as a 0/10 rating.
export function score(value: number | undefined): number | undefined {
  return value ? value : undefined;
}

/** `text` cut to at most `max` UTF-16 units plus an ellipsis, never between the two halves of a
 *  surrogate pair: a lone surrogate (half an emoji) is ill-formed text strict consumers reject,
 *  and a tool result stays in the conversation. */
function cut(text: string, max: number): string {
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end).trimEnd() + "…";
}

export function trimSynopsis(synopsis: string | undefined, detailed: boolean): string | undefined {
  if (!synopsis) return undefined;
  if (detailed || synopsis.length <= SYNOPSIS_PREVIEW) return synopsis;
  return cut(synopsis, SYNOPSIS_PREVIEW);
}

/** Truncate free text to `max` chars with an ellipsis; drops empty. */
function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  return text.length <= max ? text : cut(text, max);
}

// What a shaper builds: the outputSchema's own type, so the compiler checks every key and value.
// A nested list's entries are typed explicitly (`(e): Item<…> =>`): a callback's object literal
// is only checked for excess keys against a declared return type.
type Out<S extends z.ZodType> = z.input<S>;
type Item<S extends z.ZodType, K extends keyof Out<S>> =
  NonNullable<Out<S>[K]> extends (infer E)[] ? E : never;
type Relation = Item<typeof animeDetailSchema, "relations">;
type RelationEntry = NonNullable<Relation["entries"]>[number];
const link = (l: z.output<typeof rawLinkSchema>): Item<typeof animeDetailSchema, "external"> => ({
  name: l.name,
  url: l.url,
});

/** Related entries, keeping the ids and types a caller needs to actually follow the relation.
 *  Entries with no resolvable mal_id are dropped rather than emitted unfollowable. */
function relationGroups(groups: RawAnimeFull["relations"]): Relation[] | undefined {
  return nonEmpty(
    groups?.map((r): Relation => ({
      relation: r.relation,
      entries: nonEmpty(
        (r.entry ?? []).flatMap((e: RelationRef): RelationEntry[] =>
          e.mal_id === undefined
            ? []
            : [
                {
                  mal_id: e.mal_id,
                  type: e.type,
                  name: e.name,
                  url: e.url,
                  media_type: e.media_type,
                },
              ],
        ),
      ),
    })),
  );
}

// ---- Anime / manga ------------------------------------------------------------------------------

export function summarizeAnime(a: RawAnime, detailed = false): Out<typeof animeSummarySchema> {
  return {
    mal_id: a.mal_id,
    title: a.title,
    title_english: a.title_english,
    type: a.type,
    episodes: a.episodes,
    status: a.status,
    airing: a.airing,
    score: score(a.score),
    rank: a.rank,
    popularity: a.popularity,
    members: a.members,
    year: a.year,
    season: a.season,
    rating: a.rating,
    aired: a.aired?.string,
    genres: nonEmpty(names(a.genres)),
    themes: nonEmpty(names(a.themes)),
    demographics: nonEmpty(names(a.demographics)),
    studios: nonEmpty(names(a.studios)),
    synopsis: trimSynopsis(a.synopsis, detailed),
    url: a.url,
    image_url: imageUrl(a.images),
    // Broadcast slot for currently-airing shows; `.string` is the human form
    // (e.g. "Fridays at 23:00 (JST)"). Only present/meaningful while airing.
    broadcast: a.broadcast?.string,
  };
}

/** get_anime / get_random_anime: the summary with the full synopsis, plus the /full fields. */
export function summarizeAnimeFull(a: RawAnimeFull): Out<typeof animeDetailSchema> {
  return {
    ...summarizeAnime(a, true),
    title_japanese: a.title_japanese,
    source: a.source,
    duration: a.duration,
    scored_by: a.scored_by,
    favorites: a.favorites,
    background: a.background,
    producers: nonEmpty(names(a.producers)),
    licensors: nonEmpty(names(a.licensors)),
    streaming: nonEmpty(a.streaming?.map(link)),
    // Opening/ending theme songs (already-formatted strings, e.g.
    // `1: "Yuusha" by YOASOBI (eps 1-16)`).
    opening_themes: nonEmpty(a.theme?.openings),
    ending_themes: nonEmpty(a.theme?.endings),
    // Trailer: prefer the watch URL, fall back to the embed URL.
    trailer: a.trailer?.url ?? a.trailer?.embed_url,
    relations: relationGroups(a.relations),
    moreinfo: a.moreinfo,
    explicit_genres: nonEmpty(names(a.explicit_genres)),
    title_synonyms: nonEmpty(a.title_synonyms),
    external: nonEmpty(a.external?.map(link)),
  };
}

export function summarizeManga(m: RawManga, detailed = false): Out<typeof mangaSummarySchema> {
  return {
    mal_id: m.mal_id,
    title: m.title,
    title_english: m.title_english,
    type: m.type,
    chapters: m.chapters,
    volumes: m.volumes,
    status: m.status,
    score: score(m.score),
    rank: m.rank,
    popularity: m.popularity,
    members: m.members,
    published: m.published?.string,
    genres: nonEmpty(names(m.genres)),
    themes: nonEmpty(names(m.themes)),
    demographics: nonEmpty(names(m.demographics)),
    authors: nonEmpty(names(m.authors)),
    synopsis: trimSynopsis(m.synopsis, detailed),
    url: m.url,
    image_url: imageUrl(m.images),
  };
}

/** get_manga / get_random_manga: the summary with the full synopsis, plus the /full fields. */
export function summarizeMangaFull(m: RawMangaFull): Out<typeof mangaDetailSchema> {
  return {
    ...summarizeManga(m, true),
    title_japanese: m.title_japanese,
    // Whether the manga is still being published (analogous to anime `airing`).
    publishing: m.publishing,
    scored_by: m.scored_by,
    favorites: m.favorites,
    background: m.background,
    moreinfo: m.moreinfo,
    serializations: nonEmpty(names(m.serializations)),
    relations: relationGroups(m.relations),
    explicit_genres: nonEmpty(names(m.explicit_genres)),
    title_synonyms: nonEmpty(m.title_synonyms),
    external: nonEmpty(m.external?.map(link)),
  };
}

export function pageInfo(p: RawPagination | undefined): Out<typeof pageSchema> {
  return {
    current_page: p?.current_page,
    has_next_page: p?.has_next_page,
    last_visible_page: p?.last_visible_page,
    total: p?.items?.total,
  };
}

// ---- Sub-resources ----
// Each summary takes the raw upstream `data` (array or object) and returns the
// trimmed, agent-facing payload. The Tenrai client only fetches + caches and
// delegates the shaping here, so all raw→trim logic lives in one place.

export const rawCharacterSchema = z.looseObject({
  character: z.looseObject({ mal_id: id(), name: str(), url: str() }),
  role: str(),
  favorites: count(),
  voice_actors: opt(
    lenientArray(z.looseObject({ language: str(), person: opt(z.looseObject({ name: str() })) }), {
      // summarizeCharacters keeps only the Japanese cast
      shownIf: (v) => (v as { language?: unknown } | null)?.language === "Japanese",
    }),
  ),
});
export type RawCharacter = z.output<typeof rawCharacterSchema>;

/** Characters of an anime/manga. Anime keeps Japanese voice actors; manga has none. */
export function summarizeCharacters(
  data: RawCharacter[],
  withVoiceActors: boolean,
): Out<typeof charactersSchema> {
  return {
    characters: data.map((c): Out<typeof characterEntrySchema> => ({
      mal_id: c.character.mal_id,
      name: c.character.name,
      role: c.role,
      favorites: c.favorites,
      url: c.character.url,
      voice_actors: withVoiceActors
        ? (c.voice_actors ?? [])
            .filter((v) => v.language === "Japanese")
            .map((v) => v.person?.name)
            .filter((n): n is string => typeof n === "string")
        : undefined,
    })),
  };
}

export const rawRecommendationSchema = z.looseObject({
  entry: z.looseObject({ mal_id: id(), title: str(), url: str() }),
  votes: count(),
});
export type RawRecommendation = z.output<typeof rawRecommendationSchema>;

export function summarizeRecommendations(
  data: RawRecommendation[],
): Out<typeof recommendationsSchema> {
  return {
    // Capped after malformed entries were dropped (at the boundary), so bad leading items can't
    // crowd out valid ones.
    recommendations: data.slice(0, 25).map((r): Out<typeof recommendationEntrySchema> => ({
      mal_id: r.entry.mal_id,
      title: r.entry.title,
      votes: r.votes,
      url: r.entry.url,
    })),
  };
}

// Site-wide feed of recently-submitted recommendation pairs (e.g. "if you liked X, try Y"),
// distinct from the per-title `entry`/`votes` shape above. The upstream item's own `mal_id` is a
// composite pair id like "1-30" (not a real, chainable MAL id), so it's deliberately not read —
// only the two `entry` items' own mal_ids are. A plain (not lenient) array of the two sides: a
// pair missing either side's mal_id is dropped as a whole.
export const rawRecentRecommendationSchema = z.looseObject({
  entry: opt(
    z.array(
      z.looseObject({ mal_id: id(), title: str(), url: str(), images: opt(rawImagesSchema) }),
    ),
  ),
  content: str(),
  date: lenientDate(),
  user: opt(z.looseObject({ username: str() })),
});
export type RawRecentRecommendation = z.output<typeof rawRecentRecommendationSchema>;

export function summarizeRecentRecommendations(
  data: RawRecentRecommendation[],
  pagination: RawPagination | undefined,
): Out<typeof recentRecommendationsSchema> {
  return {
    results: data.map((r): Out<typeof recentRecommendationEntrySchema> => ({
      entries: (r.entry ?? []).map(
        (e): Item<typeof recentRecommendationEntrySchema, "entries"> => ({
          mal_id: e.mal_id,
          title: e.title,
          url: e.url,
          image_url: imageUrl(e.images),
        }),
      ),
      content: r.content,
      date: r.date,
      user: r.user?.username,
    })),
    page: pageInfo(pagination),
  };
}

export const rawReviewSchema = z.looseObject({
  user: opt(z.looseObject({ username: str() })),
  // MAL review scores are always a whole 1-10 star rating (unlike an entry's decimal average).
  score: opt(z.int().min(1).max(10)),
  tags: opt(lenientArray(z.string())),
  date: lenientDate(),
  review: str(),
  url: str(),
  is_spoiler: opt(z.boolean()),
  is_preliminary: opt(z.boolean()),
  // Tenrai names this field differently per media type: anime reviews carry
  // `episodes_watched`, manga reviews carry `chapters_read` — never both on the same item.
  episodes_watched: count(),
  chapters_read: count(),
  reactions: opt(z.record(z.string(), z.int().nonnegative())),
});
export type RawReview = z.output<typeof rawReviewSchema>;

export function summarizeReviews(
  data: RawReview[],
  pagination?: RawPagination,
): Out<typeof reviewsSchema> {
  return {
    reviews: data.map((r): Out<typeof reviewEntrySchema> => ({
      user: r.user?.username,
      score: r.score,
      tags: r.tags ?? [],
      date: r.date,
      // clip(), not a bare slice: the trailing ellipsis is the only thing telling the agent the
      // review was cut off rather than ending there, and quoting a truncated review as complete
      // misrepresents the reviewer.
      review: clip(r.review, 1200),
      url: r.url,
      is_spoiler: r.is_spoiler,
      is_preliminary: r.is_preliminary,
      episodes_watched: r.episodes_watched,
      chapters_read: r.chapters_read,
      reactions: r.reactions,
    })),
    page: pageInfo(pagination),
  };
}

export const rawEpisodeSchema = z.looseObject({
  mal_id: opt(id()),
  title: str(),
  title_japanese: str(),
  aired: lenientDate(),
  score: opt(z.number()),
  filler: opt(z.boolean()),
  recap: opt(z.boolean()),
  duration: count(),
  synopsis: str(),
  replies: count(),
  // Every episode's `images.jpg.image_url` comes back null — read as absent (lib/upstream.ts).
  images: opt(rawImagesSchema),
});
export type RawEpisode = z.output<typeof rawEpisodeSchema>;

export function summarizeEpisodes(
  data: RawEpisode[],
  pagination: RawPagination | undefined,
): Out<typeof episodesSchema> {
  return {
    episodes: data.map((e): Out<typeof episodeEntrySchema> => ({
      mal_id: e.mal_id,
      title: e.title,
      title_japanese: e.title_japanese,
      aired: e.aired,
      score: e.score,
      filler: e.filler,
      recap: e.recap,
      duration: e.duration,
      // Per-episode synopses run long and there are hundreds of them on a list endpoint; preview
      // them the same way a list-mode anime synopsis is previewed.
      synopsis: trimSynopsis(e.synopsis, false),
      replies: e.replies,
      image_url: imageUrl(e.images),
    })),
    page: pageInfo(pagination),
  };
}

export const rawGenreSchema = z.looseObject({
  mal_id: id(),
  name: str(),
  count: count(),
  url: str(),
});
export type RawGenre = z.output<typeof rawGenreSchema>;

export function summarizeGenres(data: RawGenre[]): Out<typeof genresSchema> {
  return {
    genres: data.map((g): Out<typeof genreEntrySchema> => ({
      mal_id: g.mal_id,
      name: g.name,
      count: g.count,
      url: g.url,
    })),
  };
}

// ---- Characters & people (entity lookups + search) ----

// A credit's reference to an entry, which the credit exists to chain into: no mal_id, no credit.
const rawTitleRef = () => z.looseObject({ mal_id: id(), title: str() });

// Search/top lists; /full adds the appearances and voice actors.
export const rawCharacterEntitySchema = z.looseObject({
  mal_id: id(),
  url: str(),
  images: opt(rawImagesSchema),
  name: str(),
  name_kanji: str(),
  nicknames: opt(lenientArray(z.string())),
  favorites: count(),
  about: str(),
});
export type RawCharacterEntity = z.output<typeof rawCharacterEntitySchema>;

export const rawCharacterFullSchema = rawCharacterEntitySchema.extend({
  anime: opt(lenientArray(z.looseObject({ role: str(), anime: rawTitleRef() }))),
  manga: opt(lenientArray(z.looseObject({ role: str(), manga: rawTitleRef() }))),
  voices: opt(
    lenientArray(
      z.looseObject({ language: str(), person: z.looseObject({ mal_id: id(), name: str() }) }),
    ),
  ),
});
export type RawCharacterFull = z.output<typeof rawCharacterFullSchema>;

// The compact card for search/top lists; get_character's summarizeCharacterFull adds the
// character's anime/manga appearances and voice actors.
export function summarizeCharacter(
  c: RawCharacterEntity,
  aboutMax = 200,
): Out<typeof characterEntitySchema> {
  return {
    mal_id: c.mal_id,
    name: c.name,
    name_kanji: c.name_kanji,
    nicknames: nonEmpty(c.nicknames),
    favorites: c.favorites,
    about: clip(c.about, aboutMax),
    url: c.url,
    image_url: imageUrl(c.images),
  };
}

export function summarizeCharacterFull(c: RawCharacterFull): Out<typeof characterEntitySchema> {
  return {
    ...summarizeCharacter(c, 1500),
    anime: nonEmpty(
      c.anime?.map((a): Out<typeof creditEntrySchema> => ({
        role: a.role,
        mal_id: a.anime.mal_id,
        title: a.anime.title,
      })),
    ),
    manga: nonEmpty(
      c.manga?.map((m): Out<typeof creditEntrySchema> => ({
        role: m.role,
        mal_id: m.manga.mal_id,
        title: m.manga.title,
      })),
    ),
    voice_actors: nonEmpty(
      c.voices?.map((v): Out<typeof voiceActorEntrySchema> => ({
        language: v.language,
        mal_id: v.person.mal_id,
        name: v.person.name,
      })),
    ),
  };
}

export const rawPersonEntitySchema = z.looseObject({
  mal_id: id(),
  url: str(),
  images: opt(rawImagesSchema),
  name: str(),
  given_name: str(),
  family_name: str(),
  alternate_names: opt(lenientArray(z.string())),
  birthday: str(),
  favorites: count(),
  about: str(),
});
export type RawPersonEntity = z.output<typeof rawPersonEntitySchema>;

/** Default ceiling on a person's staff-credit lists. Measured against Tenrai before picking it:
 *  over a random sample of 25 people the median is 1 credit and the 90th percentile 23, and even
 *  well-known directors sit far below this (Anno 77, Kanno 62, Watanabe 50). Only the extreme
 *  tail is affected — a sound director like Jin Aketagawa (mal_id 8074) has 534, which is 44 KB
 *  of response on its own. A cap of 50 would instead have truncated exactly the people most
 *  worth asking about. Tenrai has no pagination on any /people/{id}/* route, so this is the only
 *  place such a limit can live. */
const STAFF_CREDIT_CAP = 200;
const VOICE_ROLE_CAP = 50;

/** A person's full record, with credit lists noting drops only among the first `creditsShown`
 *  (summarizePersonFull's cap: STAFF_CREDIT_CAP, or every credit with full_credits). */
export function rawPersonFull(creditsShown: number) {
  return rawPersonEntitySchema.extend({
    anime: opt(
      lenientArray(z.looseObject({ position: str(), anime: rawTitleRef() }), {
        shown: creditsShown,
      }),
    ),
    manga: opt(
      lenientArray(z.looseObject({ position: str(), manga: rawTitleRef() }), {
        shown: creditsShown,
      }),
    ),
    voices: opt(
      lenientArray(
        z.looseObject({
          role: str(),
          anime: opt(z.looseObject({ title: str() })),
          character: opt(z.looseObject({ name: str() })),
        }),
        { shown: VOICE_ROLE_CAP },
      ),
    ),
  });
}
export const rawPersonFullSchema = rawPersonFull(STAFF_CREDIT_CAP);
export type RawPersonFull = z.output<typeof rawPersonFullSchema>;

export function summarizePerson(
  p: RawPersonEntity,
  aboutMax = 200,
): Out<typeof personEntitySchema> {
  return {
    mal_id: p.mal_id,
    name: p.name,
    given_name: p.given_name,
    family_name: p.family_name,
    alternate_names: nonEmpty(p.alternate_names),
    birthday: p.birthday,
    favorites: p.favorites,
    about: clip(p.about, aboutMax),
    url: p.url,
    image_url: imageUrl(p.images),
  };
}

export function summarizePersonFull(
  p: RawPersonFull,
  fullCredits = false,
): Out<typeof personEntitySchema> {
  const anime = p.anime ?? [];
  const manga = p.manga ?? [];
  const cap = fullCredits ? Infinity : STAFF_CREDIT_CAP;
  return {
    ...summarizePerson(p, 1500),
    anime: nonEmpty(
      anime.slice(0, cap).map((a): Out<typeof creditEntrySchema> => ({
        position: a.position,
        mal_id: a.anime.mal_id,
        title: a.anime.title,
      })),
    ),
    manga: nonEmpty(
      manga.slice(0, cap).map((m): Out<typeof creditEntrySchema> => ({
        position: m.position,
        mal_id: m.manga.mal_id,
        title: m.manga.title,
      })),
    ),
    // Say so when a list was cut, rather than leaving the agent to assume it saw everything.
    credits_truncated: anime.length > cap || manga.length > cap ? true : undefined,
    total_anime_credits: anime.length > cap ? anime.length : undefined,
    total_manga_credits: manga.length > cap ? manga.length : undefined,
    // Voiced roles can be huge for prolific actors; cap to keep the payload sane.
    voice_roles: nonEmpty(
      (p.voices ?? [])
        .slice(0, VOICE_ROLE_CAP)
        .map((v): Item<typeof personEntitySchema, "voice_roles"> => ({
          role: v.role,
          character: v.character?.name,
          anime: v.anime?.title,
        })),
    ),
  };
}

export const rawStaffSchema = z.looseObject({
  person: z.looseObject({ mal_id: id(), name: str(), url: str() }),
  positions: opt(lenientArray(z.string())),
});
export type RawStaff = z.output<typeof rawStaffSchema>;

export function summarizeStaff(data: RawStaff[]): Out<typeof staffSchema> {
  return {
    staff: data.map((s): Out<typeof staffEntrySchema> => ({
      mal_id: s.person.mal_id,
      name: s.person.name,
      positions: nonEmpty(s.positions),
      url: s.person.url,
    })),
  };
}

// ---- Statistics ----
// Anime and manga share one shape; the irrelevant keys are simply absent (e.g.
// `reading`/`plan_to_read` for anime).
export const rawStatisticsSchema = z.looseObject({
  watching: count(),
  completed: count(),
  on_hold: count(),
  dropped: count(),
  plan_to_watch: count(),
  reading: count(),
  plan_to_read: count(),
  total: count(),
  scores: opt(
    lenientArray(
      z.looseObject({
        // The score bucket (1-10), not a decimal average.
        score: opt(z.int().min(1).max(10)),
        votes: count(),
        percentage: opt(z.number()),
      }),
    ),
  ),
});
export type RawStatistics = z.output<typeof rawStatisticsSchema>;

export function summarizeStatistics(s: RawStatistics): Out<typeof statisticsSchema> {
  return {
    watching: s.watching,
    completed: s.completed,
    on_hold: s.on_hold,
    dropped: s.dropped,
    plan_to_watch: s.plan_to_watch,
    reading: s.reading,
    plan_to_read: s.plan_to_read,
    total: s.total,
    scores: nonEmpty(
      s.scores?.map((x): Item<typeof statisticsSchema, "scores"> => ({
        score: x.score,
        votes: x.votes,
        percentage: x.percentage,
      })),
    ),
  };
}

// ---- Producers (studios) ----
export const rawProducerSchema = z.looseObject({
  mal_id: id(),
  url: str(),
  titles: opt(lenientArray(z.looseObject({ type: str(), title: str() }))),
  images: opt(rawImagesSchema),
  favorites: count(),
  established: lenientDate(),
  count: count(),
});
export type RawProducer = z.output<typeof rawProducerSchema>;

// Only /producers/{id}/full has these, not the /producers list endpoint.
export const rawProducerFullSchema = rawProducerSchema.extend({ about: str(), external: links() });
export type RawProducerFull = z.output<typeof rawProducerFullSchema>;

export function summarizeProducer(p: RawProducer): Out<typeof producerSchema> {
  return {
    mal_id: p.mal_id,
    name: (p.titles ?? []).find((t) => t.type === "Default")?.title ?? p.titles?.[0]?.title,
    count: p.count,
    favorites: p.favorites,
    established: p.established,
    url: p.url,
    image_url: imageUrl(p.images),
  };
}

export function summarizeProducerFull(p: RawProducerFull): Out<typeof producerDetailSchema> {
  return {
    ...summarizeProducer(p),
    about: p.about,
    external: nonEmpty(p.external?.map(link)),
  };
}

// ---- Magazines (manga serialization publishers) ----
export const rawMagazineSchema = z.looseObject({
  mal_id: id(),
  name: str(),
  url: str(),
  count: count(),
});
export type RawMagazine = z.output<typeof rawMagazineSchema>;

export function summarizeMagazine(m: RawMagazine): Out<typeof magazineSchema> {
  return { mal_id: m.mal_id, name: m.name, count: m.count, url: m.url };
}

// ---- Anime videos (promos, episode previews, music videos) ----
const rawVideoClipSchema = z.looseObject({
  url: str(),
  embed_url: str(),
  images: opt(z.looseObject({ image_url: str(), large_image_url: str() })),
  views: count(),
  likes: count(),
  // Extended YouTube metadata (Tenrai 1.0.12). `dislikes`, `privacy_status`, `embeddable` and
  // `region_restriction` are also returned but deliberately not surfaced: dislikes are no longer
  // meaningful since YouTube stopped publishing them, and the rest describe playback policy
  // rather than the video, which is not something an agent answering about an anime needs.
  duration: str(),
  published_at: str(),
  comment_count: count(),
});
type RawVideoClip = z.output<typeof rawVideoClipSchema>;

export const rawAnimeVideosSchema = z.looseObject({
  promo: opt(lenientArray(z.looseObject({ title: str(), trailer: opt(rawVideoClipSchema) }))),
  episodes: opt(
    lenientArray(
      z.looseObject({
        mal_id: opt(id()),
        title: str(),
        episode: str(),
        url: str(),
        images: opt(rawImagesSchema),
      }),
    ),
  ),
  music_videos: opt(lenientArray(z.looseObject({ title: str(), video: opt(rawVideoClipSchema) }))),
});
export type RawAnimeVideos = z.output<typeof rawAnimeVideosSchema>;

function videoClip(
  title: string | undefined,
  clip: RawVideoClip | undefined,
): Out<typeof videoClipEntrySchema> {
  return {
    title,
    url: clip?.url ?? clip?.embed_url,
    image_url: clip?.images?.large_image_url ?? clip?.images?.image_url,
    views: clip?.views,
    likes: clip?.likes,
    duration: clip?.duration,
    published_at: clip?.published_at,
    comment_count: clip?.comment_count,
  };
}

export function summarizeAnimeVideos(v: RawAnimeVideos): Out<typeof animeVideosSchema> {
  return {
    promo: (v.promo ?? []).map((p) => videoClip(p.title, p.trailer)),
    episodes: (v.episodes ?? []).map((e): Out<typeof episodePreviewEntrySchema> => ({
      mal_id: e.mal_id,
      title: e.title,
      episode: e.episode,
      url: e.url,
      image_url: imageUrl(e.images),
    })),
    music_videos: (v.music_videos ?? []).map((m) => videoClip(m.title, m.video)),
  };
}

// ---- Seasons list & news ----

// year is what an entry exists for (picking get_seasonal_anime's `year`): required.
export const rawSeasonEntrySchema = z.looseObject({
  year: z.int().min(1900).max(2100),
  seasons: opt(lenientArray(z.string())),
});
export type RawSeasonEntry = z.output<typeof rawSeasonEntrySchema>;

export function summarizeSeasonsList(data: RawSeasonEntry[]): Out<typeof seasonsListSchema> {
  return {
    seasons: data.map((s): Out<typeof seasonEntrySchema> => ({
      year: s.year,
      seasons: s.seasons ?? [],
    })),
  };
}

export const rawNewsItemSchema = z.looseObject({
  mal_id: opt(id()),
  url: str(),
  title: str(),
  date: lenientDate(),
  author_username: str(),
  comments: count(),
  excerpt: str(),
});
export type RawNewsItem = z.output<typeof rawNewsItemSchema>;

export function summarizeNewsItem(n: RawNewsItem): Out<typeof newsItemSchema> {
  return {
    mal_id: n.mal_id,
    title: n.title,
    date: n.date,
    author: n.author_username,
    comments: n.comments,
    excerpt: clip(n.excerpt, 300),
    url: n.url,
  };
}

// ---- Interest stacks ----

export const rawStackSchema = z.looseObject({
  mal_id: id(),
  url: str(),
  stack_type: str(),
  title: str(),
  description: str(),
  author_username: str(),
  author_url: str(),
  is_official: opt(z.boolean()),
  is_challenge: opt(z.boolean()),
  is_spoiler: opt(z.boolean()),
  restack_count: count(),
  entry_count: count(),
  created_at: str(),
});
export type RawStack = z.output<typeof rawStackSchema>;

// /stacks/{id} adds the entries; the list endpoints are read without them.
export const rawStackFullSchema = rawStackSchema.extend({
  // Required (the spec lists it, and every stack checked live has it): it is the response.
  entries: lenientArray(
    z.looseObject({
      mal_id: id(),
      position: opt(z.int().positive()),
      title: str(),
      title_english: str(),
      type: str(),
      episodes: count(),
      aired_from_year: year(),
      volumes: count(),
      published_from_year: year(),
      author_score: opt(z.number()),
      note: str(),
      url: str(),
      images: opt(rawImagesSchema),
    }),
  ),
});
export type RawStackFull = z.output<typeof rawStackFullSchema>;

/** One stack of a page of interest stacks. */
export function summarizeStackSummary(s: RawStack): Out<typeof stackSummarySchema> {
  return {
    mal_id: s.mal_id,
    title: s.title,
    // Stack descriptions are curator blurbs, not essays, but cap them like other free text.
    description: clip(s.description, 500),
    stack_type: s.stack_type,
    author_username: s.author_username,
    entry_count: s.entry_count,
    restack_count: s.restack_count,
    is_official: s.is_official,
    is_challenge: s.is_challenge,
    is_spoiler: s.is_spoiler,
    created_at: s.created_at,
    author_url: s.author_url,
    url: s.url,
  };
}

/** A page of interest stacks. */
export function summarizeStacks(
  data: RawStack[],
  pagination: RawPagination | undefined,
): Out<typeof stacksSchema> {
  return { results: data.map(summarizeStackSummary), page: pageInfo(pagination) };
}

/** One interest stack with its entries in the curator's own order. */
export function summarizeStack(s: RawStackFull): Out<typeof stackDetailSchema> {
  return {
    ...summarizeStackSummary(s),
    entries: nonEmpty(
      s.entries?.map((e): Out<typeof stackEntrySchema> => ({
        mal_id: e.mal_id,
        position: e.position,
        title: e.title,
        title_english: e.title_english,
        type: e.type,
        episodes: e.episodes,
        aired_from_year: e.aired_from_year,
        volumes: e.volumes,
        published_from_year: e.published_from_year,
        author_score: e.author_score,
        note: clip(e.note, 300),
        url: e.url,
        image_url: imageUrl(e.images),
      })),
    ),
  };
}
