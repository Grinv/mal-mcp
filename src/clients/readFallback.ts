// Fallback-retry policy for TenraiClient: when a Tenrai call fails with a genuine upstream error
// (not a real 4xx) and an official-API fallback is configured, retry once there instead of
// failing the tool outright. Kept separate from tenrai.ts's HTTP/caching/rate-limit mechanics —
// this module is purely about *when* and *how* to fall back, independently testable. Tenrai is
// itself a beta service (per its own docs) that can have its own outages independent of MAL's —
// this fallback tier is defense-in-depth against that, not against any one upstream's specific
// failure mode.
import { ApiError, isOutage } from "../lib/errors.ts";
import type { Logger } from "../lib/logger.ts";
import { note } from "../lib/notes.ts";

// Structurally satisfied by OfficialReadsClient (see server.ts wiring) — kept as an interface
// here so this module doesn't need to import that client module directly. `sfw` is the one
// content filter the official API can approximate (its `nsfw` param plus a client-side check of
// the `nsfw` response field — see officialReads.ts), and a season's members-descending order is
// the one ordering it can reproduce; genre/status/the rest of order_by/sort have no
// official-API equivalent and are simply unavailable during a fallback (documented
// degraded-mode trade-off).
import type { SeasonOrderBy, SortDir } from "./tenraiEnums.ts";
export interface ReadFallback {
  hasClientId(): boolean;
  searchAnimeOfficial(p: {
    q: string;
    limit?: number;
    page?: number;
    sfw?: boolean;
  }): Promise<Record<string, unknown>>;
  searchMangaOfficial(p: {
    q: string;
    limit?: number;
    page?: number;
    sfw?: boolean;
  }): Promise<Record<string, unknown>>;
  topAnimeOfficial(p: {
    type?: string;
    filter?: string;
    sfw?: boolean;
    limit?: number;
    page?: number;
  }): Promise<Record<string, unknown>>;
  topMangaOfficial(p: {
    type?: string;
    filter?: string;
    sfw?: boolean;
    limit?: number;
    page?: number;
  }): Promise<Record<string, unknown>>;
  seasonOfficial(
    year: number,
    season: string,
    p: {
      limit?: number;
      page?: number;
      sfw?: boolean;
      order_by?: SeasonOrderBy;
      sort?: SortDir;
    },
  ): Promise<Record<string, unknown>>;
  animeRecommendationsOfficial(id: number): Promise<Record<string, unknown>>;
  mangaRecommendationsOfficial(id: number): Promise<Record<string, unknown>>;
  animeDetailsOfficial(id: number): Promise<Record<string, unknown>>;
  mangaDetailsOfficial(id: number): Promise<Record<string, unknown>>;
  animeStatisticsOfficial(id: number): Promise<Record<string, unknown>>;
}

/** Run `primary`; on an outage (errors.ts KIND: Tenrai couldn't answer, so a different backend
 *  plausibly can; a 400/401/403/404/422 is a real answer the official API would repeat) with a Client-ID
 *  fallback configured, retry once via `fallback` instead of throwing. `fallback` always loses
 *  some filtering fidelity vs `primary` (the official API's params don't line up 1:1 with
 *  Tenrai's) — a degraded-mode trade-off, not parity, so a fallback answer is noted
 *  (lib/notes.ts): the agent is told, and TtlCache doesn't store it. */
export async function withFallback(
  logger: Logger,
  fallback: ReadFallback | undefined,
  label: string,
  primary: () => Promise<Record<string, unknown>>,
  fallbackCall: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  try {
    return await primary();
  } catch (err) {
    if (!isOutage(err)) throw err;
    const upstream = err;
    if (!fallback?.hasClientId()) {
      // No fallback available for this outage — attach the fact; result.ts owns the sentence.
      throw new ApiError({
        code: upstream.code,
        status: upstream.status,
        retryable: upstream.retryable,
        message: upstream.message,
        upstreamReason: upstream.upstreamReason,
        cause: upstream,
        hint: "client_id_would_help",
      });
    }
    logger.warn(`Tenrai ${label} failed (${upstream.code}); falling back to the official MAL API`);
    try {
      const result = await fallbackCall();
      note({ fallback: true });
      return result;
    } catch (fallbackErr) {
      // The caller cancelled while the fallback ran: that is the outcome, not a second outage.
      if (fallbackErr instanceof ApiError && fallbackErr.code === "cancelled") throw fallbackErr;
      // The fallback's own error must never be the one the agent sees: it describes a backend the
      // caller never asked for, and its code misdirects. A 401 from a revoked Client ID reads as
      // "run login_mal" on a read tool that needs no token; a 404 reads as "no such entry" for an
      // entry that exists. Log it for whoever runs the server, then rethrow the ORIGINAL Tenrai
      // failure, since result.ts turns its code/status/retryable into the tool's message.
      const detail = fallbackErr instanceof ApiError ? fallbackErr.code : "non-ApiError";
      logger.warn(
        `Official MAL API fallback for ${label} also failed (${detail}); ` +
          `rethrowing the original Tenrai ${upstream.code}`,
        fallbackErr,
      );
      throw new ApiError({
        code: upstream.code,
        status: upstream.status,
        retryable: upstream.retryable,
        // The code stays the caller's contract; the hint tells the agent not to read the silence
        // as "the official API was fine".
        message: `${upstream.message} (the official MAL API fallback also failed)`,
        upstreamReason: upstream.upstreamReason,
        cause: upstream,
        hint: "fallback_also_failed",
      });
    }
  }
}

export const SEASON_ORDER = ["winter", "spring", "summer", "fall"] as const;

/** The anime season (per MAL's own month grouping — winter=Jan-Mar, etc.) containing `now`. */
export function currentSeason(now: Date): { year: number; season: string } {
  return { year: now.getUTCFullYear(), season: SEASON_ORDER[Math.floor(now.getUTCMonth() / 3)]! };
}

/** The season following `now`'s — used for the upcoming-season fallback (the official API has no
 *  direct "upcoming" endpoint, only `season/{year}/{season}`, so the caller must compute it). */
export function nextSeason(now: Date): { year: number; season: string } {
  const cur = currentSeason(now);
  const idx = SEASON_ORDER.indexOf(cur.season as (typeof SEASON_ORDER)[number]);
  return idx === SEASON_ORDER.length - 1
    ? { year: cur.year + 1, season: SEASON_ORDER[0] }
    : { year: cur.year, season: SEASON_ORDER[idx + 1]! };
}
