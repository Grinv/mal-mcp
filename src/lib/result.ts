// Helpers that build MCP tool results. Tool handlers return these objects;
// failures become { isError: true } results (never thrown) so the agent
// receives an actionable message instead of a protocol error.
import { inspect } from "node:util";
import {
  ApiError,
  clientIdRejected,
  redact,
  ToolError,
  type ApiErrorCode,
  type ApiErrorHint,
} from "./errors.ts";
import type { Logger } from "./logger.ts";
import { hasNotes, type CallNotes } from "./notes.ts";
import { META_PREFIX, REPO_URL } from "../version.ts";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  // Matches the SDK's CallToolResult index signature.
  [key: string]: unknown;
}

/** Success result carrying both a text mirror and structured data.
 *
 * The text is compact (no indentation): MCP clients that don't read
 * `structuredContent` fall back to this string and feed it to the model, so
 * pretty-print whitespace would be pure token overhead.
 *
 * `notes` (lib/notes.ts) says how the data is degraded. The model must learn it, and it doesn't
 * read `_meta`, so it goes in the data itself as `notice` (in structuredContent and so in the
 * text mirror; registerTools adds the field to every outputSchema), with a typed copy in `_meta`
 * for the client application.
 *
 * The data goes out in its wire form, JSON round-tripped once here, so an absent field is absent
 * in `structuredContent` too, not a key holding `undefined`: a shaper just leaves it unset. */
export function jsonResult(structured: Record<string, unknown>, notes: CallNotes = {}): ToolResult {
  const data = hasNotes(notes) ? { ...structured, notice: noticeText(notes) } : structured;
  // One serialization serves both: the text mirror, and (parsed back) the wire-form data.
  const text = JSON.stringify(data);
  return {
    content: [{ type: "text", text }],
    structuredContent: JSON.parse(text) as Record<string, unknown>,
    ...(hasNotes(notes) ? { _meta: noticeMeta(notes) } : {}),
  };
}

/** `_meta` keys for degraded data, under this server's prefix. */
export const STALE_META_KEY = `${META_PREFIX}stale`;
export const FALLBACK_META_KEY = `${META_PREFIX}fallback`;
export const PARTIAL_META_KEY = `${META_PREFIX}partial`;

function noticeText(n: CallNotes): string {
  return [
    n.fallback
      ? "Tenrai was unavailable, so this came from the official MyAnimeList API: some fields " +
        "are missing and some filters were ignored (see this tool's description)."
      : undefined,
    n.staleAgeMs !== undefined
      ? `Tenrai was unavailable, so this is a cached copy fetched ${ageText(n.staleAgeMs)} ago.`
      : undefined,
    n.dropped
      ? `${n.dropped} malformed upstream ${n.dropped === 1 ? "entry was" : "entries were"} ` +
        "left out, so this result is incomplete."
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

function ageText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${Math.round(minutes / 60)} hours`;
}

function noticeMeta(n: CallNotes): Record<string, unknown> {
  return {
    ...(n.staleAgeMs === undefined
      ? {}
      : { [STALE_META_KEY]: { age_seconds: Math.round(n.staleAgeMs / 1000) } }),
    ...(n.fallback ? { [FALLBACK_META_KEY]: true } : {}),
    ...(n.dropped ? { [PARTIAL_META_KEY]: { dropped: n.dropped } } : {}),
  };
}

/**
 * A tool failure as an RFC 9457 problem details object. MCP has no HTTP
 * response, so RFC 9457's `status` is unused; the upstream's status goes in
 * the `upstream_status` extension, and `retryable` says whether trying again
 * can help. The model reads `detail` as the result text; the whole object
 * rides in `_meta`, since `structuredContent` is reserved for data matching
 * the tool's outputSchema.
 */
export interface Problem {
  type: string;
  title: string;
  detail: string;
  retryable: boolean;
  upstream_status?: number;
}

/** `_meta` key for the Problem on an error result, under this server's prefix. */
export const PROBLEM_META_KEY = `${META_PREFIX}problem`;

// Each problem type's URI points at its section in docs/errors.md.
const TYPE_BASE = `${REPO_URL}/blob/main/docs/errors.md#`;

type ProblemCode = ApiErrorCode | "internal" | "not_configured" | "invalid_arguments";

// One entry per problem type (a Record, so the compiler rejects a code without
// one). `title` is fixed per type, as RFC 9457 requires; no `advice` says
// "retry": that comes from the occurrence's `retryable`, so text and flag
// can't disagree.
const PROBLEMS: Record<ProblemCode, { title: string; advice?: string }> = {
  unauthorized: {
    title: "MyAnimeList rejected the authorization",
    advice:
      "It may be missing or expired. Run the login_mal tool to (re)authorize (or, before any " +
      "token file exists, set MAL_CLIENT_ID + MAL_REFRESH_TOKEN). See docs/auth.md.",
  },
  forbidden: {
    title: "MyAnimeList denied access",
    advice: "The token may lack the required permissions.",
  },
  not_found: { title: "No matching resource was found" },
  not_modified: { title: "The content has not changed since the last request" },
  rate_limited: { title: "The upstream service is rate-limiting requests" },
  server_error: { title: "The upstream service returned an error" },
  network: {
    title: "Could not reach the upstream service (network error)",
    advice: "Check connectivity.",
  },
  timeout: { title: "The upstream request timed out" },
  cancelled: { title: "The request was cancelled" },
  bad_request: { title: "The request was rejected as invalid" },
  bad_response: { title: "The upstream service returned an unreadable response" },
  unknown: { title: "Unexpected error talking to the upstream service" },
  internal: {
    title: "Internal error in mal-mcp",
    advice: "Details are in the server log (stderr); please report it.",
  },
  not_configured: { title: "This tool is not configured" },
  invalid_arguments: { title: "Invalid arguments" },
};

const RETRY = "Please retry later.";

/** Every problem type; each `type` URI's section must exist in docs/errors.md. */
export const PROBLEM_CODES = Object.keys(PROBLEMS) as ProblemCode[];

// Prose for each ApiErrorHint — the sole place hint text is authored. Clients (e.g.
// readFallback.ts) only attach the marker fact; they never construct user-facing copy.
const CLIENT_ID_UNKNOWN =
  "MyAnimeList doesn't recognize MAL_CLIENT_ID: check it against your app at " +
  "https://myanimelist.net/apiconfig.";

// `replacesAdvice`: the hint contradicts its code's general advice for this occurrence (that
// advice suggests the very setup that just failed), so it is shown instead of it.
const HINTS: Record<ApiErrorHint, { text: string; replacesAdvice?: true }> = {
  client_id_would_help: {
    text:
      "Tip: setting the MAL_CLIENT_ID environment variable would let this retry via the " +
      "official MAL API when Tenrai has trouble (no login needed) — see docs/auth.md.",
  },
  fallback_also_failed: { text: "The official MAL API fallback failed too." },
  refresh_token_rejected: {
    text:
      "The stored refresh token has expired or been revoked, so it can't be renewed " +
      "automatically: run login_mal.",
    replacesAdvice: true,
  },
  refresh_token_other_client: {
    text:
      "The stored refresh token was issued for a different MAL_CLIENT_ID than the one set: " +
      "set the Client ID it was issued for, or run login_mal to log in with this one.",
    replacesAdvice: true,
  },
  refresh_contended: {
    text:
      "Other mal-mcp processes renewed the shared MyAnimeList login while this call ran; their " +
      "newest login was kept, so a retry should work.",
    replacesAdvice: true,
  },
  no_login_in_progress: { text: "No login is in progress: run login_mal first." },
  client_id_rejected: {
    text: `${CLIENT_ID_UNKNOWN} Logging in again won't help until it's fixed; a stored login is kept.`,
    replacesAdvice: true,
  },
  // Not replacesAdvice: Tenrai's own advice (retry, check connectivity) still holds.
  fallback_client_id_rejected: {
    text: `The official MAL API fallback couldn't be used. ${CLIENT_ID_UNKNOWN}`,
  },
  oauth_state_mismatch: {
    text:
      "This redirect belongs to an earlier login_mal attempt. Open the newest authorize URL " +
      "login_mal returned, click Allow, and paste the URL that one leads to.",
  },
};

/**
 * The one place a failure becomes tool-facing text. An ApiError is described
 * by its code, status, upstream reason and hint, never by its `message`, which
 * may hold a raw response body. A ToolError carries its own sentence. Anything
 * else is a bug in this server: it is logged in full (stack and cause chain)
 * and the caller gets a stable "internal error".
 */
export function toProblem(err: unknown, logger: Logger): Problem {
  if (err instanceof ToolError) return ownProblem(err.code, err.message);
  if (err instanceof ApiError) {
    const { title, advice } = PROBLEMS[err.code];
    // Nothing else carries an unclassified status's diagnostics now that `message` stays out of
    // the text. (bad_response is logged where it happens, lib/http.ts: a fallback or a cached
    // copy may cover it, and then it never reaches here.)
    if (err.code === "unknown") logger.warn(`unknown from upstream: ${err.message}`);
    const status = err.status ? ` (${err.status})` : "";
    // An attached hint, else one the facts imply: a rejected MAL_CLIENT_ID reads the same from
    // the token endpoint and the API alike (errors.ts clientIdRejected).
    const hint = err.hint ?? (clientIdRejected(err) ? "client_id_rejected" : undefined);
    return {
      type: TYPE_BASE + err.code,
      title,
      detail: [
        `${title}${status}.`,
        hint && HINTS[hint].replacesAdvice ? undefined : advice,
        err.retryable ? RETRY : undefined,
        // Masked where text leaves the process: here for the agent, the logger for logs.
        err.upstreamReason ? `The upstream said: "${redact(err.upstreamReason)}"` : undefined,
        hint ? HINTS[hint].text : undefined,
      ]
        .filter(Boolean)
        .join(" "),
      retryable: err.retryable,
      ...(err.status ? { upstream_status: err.status } : {}),
    };
  }
  // A tool error, not a JSON-RPC one: it arises while the tool runs, so the
  // model must see the call failed (MCP's isError rule). See docs/errors.md#internal.
  logger.error("internal error in a tool call:", inspect(err)); // the logger redacts
  return ownProblem("internal");
}

/** A problem this server raises itself: its own `detail`, or the type's title and advice. */
function ownProblem(
  code: "internal" | "not_configured" | "invalid_arguments",
  detail?: string,
): Problem {
  const { title, advice } = PROBLEMS[code];
  return {
    type: TYPE_BASE + code,
    title,
    detail: detail ?? [`${title}.`, advice].filter(Boolean).join(" "),
    retryable: false,
  };
}

/** An isError tool result: the model reads `detail`; the Problem is `_meta`. */
export function problemResult(problem: Problem): ToolResult {
  return {
    content: [{ type: "text", text: problem.detail }],
    isError: true,
    _meta: { [PROBLEM_META_KEY]: problem },
  };
}
