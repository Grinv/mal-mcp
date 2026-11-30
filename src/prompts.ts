// Reusable MCP prompts. They orchestrate the read tools so a client can offer
// one-click flows without the user having to chain tool calls manually.
import { z } from "zod";
import { completable, type McpServer } from "@modelcontextprotocol/server";
import type { TenraiClient } from "./clients/tenrai.ts";
import { currentSeason } from "./clients/readFallback.ts";

const COMPLETION_LIMIT = 8;

export function registerPrompts(server: McpServer, tenrai: TenraiClient): void {
  server.registerPrompt(
    "recommend_similar",
    {
      title: "Recommend similar anime",
      description:
        "Suggest anime similar to a given title, with reasons. title is optional — if omitted, " +
        "asks which title instead of failing.",
      argsSchema: {
        // Optional rather than required: not every MCP client elicits a missing
        // required prompt argument from the user (e.g. Claude Code doesn't — it
        // just fails the call), so a missing title is instead handled in the
        // prompt text below, universally across clients.
        title: completable(
          z
            .string()
            .describe(
              "An anime title to base recommendations on. Start typing for live title " +
                "suggestions. Omit to be asked which title you mean.",
            ),
          async (value) => {
            // A 1-2 letter Latin prefix matches too much to be useful, and live typing would
            // otherwise cost one Tenrai request per keystroke against a 4 req/s budget. CJK titles
            // are often just two characters (銀魂), so non-ASCII input starts at two.
            const q = value.trim();
            if ([...q].length < (/[^\p{ASCII}]/u.test(q) ? 2 : 3)) return [];
            // Best-effort: a completion list is a nice-to-have, so a transient
            // upstream failure degrades to no suggestions instead of an error
            // surfacing in the client's live-typing UI.
            try {
              const r = await tenrai.searchAnime({ q, limit: COMPLETION_LIMIT });
              return r.results
                .map((a) => a.title)
                .filter((t): t is string => Boolean(t))
                .slice(0, COMPLETION_LIMIT);
            } catch {
              return [];
            }
          },
        ).optional(),
      },
    },
    ({ title }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: title
              ? `Recommend anime similar to "${title}".\n` +
                "Steps: call search_anime to resolve its mal_id, then get_anime_recommendations, " +
                "then one search_anime call with `ids` set to the top picks' mal_ids to get their " +
                "scores and genres (get_anime_recommendations doesn't include them; if that call " +
                "fails, call get_anime for each pick instead). Present 5-8 " +
                "recommendations with a one-line reason each, noting score and genres."
              : "Ask me which anime I'm basing recommendations on before doing anything else — " +
                "I didn't say which one.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "seasonal_overview",
    {
      title: "Seasonal anime overview",
      description: "Summarize the notable anime of a given season (or the current one).",
      argsSchema: {
        season: z.enum(["winter", "spring", "summer", "fall"]).describe("Season name.").optional(),
        year: z
          .string()
          .regex(/^\d{4}$/)
          .describe("Four-digit year.")
          .optional(),
      },
    },
    ({ season, year }) => {
      // get_seasonal_anime needs year and season together, but the two arguments here are
      // independently optional, so a partial one used to be dropped in silence: asking for
      // `season: "spring"` rendered the current-season text with no trace of the input, and the
      // model would confidently answer about the wrong season. Every supplied value now reaches
      // the rendered text.
      const { year: thisYear } = currentSeason(new Date());
      let which: string;
      let instruction: string;
      if (season && year) {
        which = `the ${season} ${year} season`;
        instruction = `Call get_seasonal_anime with year=${year} and season=${season}`;
      } else if (season) {
        which = `the ${season} ${thisYear} season`;
        instruction = `Call get_seasonal_anime with year=${thisYear} and season=${season} (no year was given, so this is ${season} of the current year)`;
      } else if (year) {
        which = `the year ${year}`;
        instruction = `Call get_seasonal_anime once per season with year=${year} and season=winter, spring, summer and fall in turn (that tool needs a year and a season together, and only the year was given)`;
      } else {
        which = "the current season";
        instruction = "Call get_seasonal_anime";
      }
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Give an overview of ${which} in anime.\n` +
                instruction +
                ", then group the results into highlights (highest scored / most anticipated) and " +
                "notable genres. Keep it concise.",
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "hidden_gems",
    {
      title: "Find hidden gems",
      description:
        "Surface highly-rated anime or manga that aren't widely known — high score, low popularity.",
      argsSchema: {
        kind: z
          .enum(["anime", "manga"])
          .describe("Look for anime or manga. Defaults to anime.")
          .optional(),
      },
    },
    ({ kind }) => {
      const which = kind ?? "anime";
      const topTool = which === "anime" ? "get_top_anime" : "get_top_manga";
      // Manga audiences are far smaller: the most popular manga has under a million members, so
      // the same cap would let well-known titles through.
      const maxMembers = which === "anime" ? 100000 : 20000;
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Find hidden-gem ${which}: high score but not widely known.\n` +
                `Call ${topTool} with min_score=8, max_members=${maxMembers} and limit=25: highly ` +
                "rated entries that few users have on their list. If the result carries a `notice` (the " +
                "official-API fallback answered, which ignores those bounds), pick the ones whose members " +
                "count is much lower than their score rank would suggest. Present 5-8 picks with title, score, members and a " +
                "one-line reason each noting why it's underrated.",
            },
          },
        ],
      };
    },
  );
}
