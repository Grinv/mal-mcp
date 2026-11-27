import type { z } from "zod";
import { callNotes, note, type CallNotes } from "./notes.ts";

// Typed errors. Clients throw `ApiError` for upstream failures; tool handlers throw
// `ToolError` for failures this server detects itself. lib/result.ts's toProblem() turns
// either into an MCP tool result. Both carry facts only: all tool-facing prose lives in
// result.ts, and `message` is for logs (it may hold a raw response body).

export type ApiErrorCode =
  | "unauthorized" // 401 — token missing/expired/invalid
  | "forbidden" // 403 — insufficient permissions/scope
  | "not_found" // 404 — no such resource
  | "not_modified" // 304 — cached content still fresh (conditional request)
  | "rate_limited" // 429 — slow down
  | "server_error" // 5xx — upstream broke
  | "network" // connection failed
  | "timeout" // request aborted by our timeout
  | "cancelled" // the client cancelled the tool call (lib/cancel.ts)
  | "bad_request" // 400/405/422 — malformed or unsupported request
  | "bad_response" // a success status with a body we can't use (invalid JSON, no data, wrong shape)
  | "unknown"; // any other upstream status

/**
 * Two properties of each kind of failure, decided only here (a Record, so the compiler rejects
 * a code without an entry). Retry, the official-API fallback and the stale cache all read this
 * table, so they can't disagree about what a failure means:
 * - `transient`: retrying soon can help, so HttpClient retries it and the problem says so.
 * - `outage`: the upstream couldn't answer, as opposed to answering authoritatively (a 404, a
 *   rejected token, a bad request), which a different backend or an old cached copy would only
 *   contradict. Only an outage may fall back to the official API or serve stale data.
 */
const KIND: Record<ApiErrorCode, { transient: boolean; outage: boolean }> = {
  unauthorized: { transient: false, outage: false },
  forbidden: { transient: false, outage: false },
  not_found: { transient: false, outage: false },
  not_modified: { transient: false, outage: false },
  // Tenrai's quota is keyed to our IP, the official API's to the Client ID, so a 429 says
  // nothing about the fallback. HttpClient has already used up its Retry-After backoff here.
  rate_limited: { transient: true, outage: true },
  server_error: { transient: true, outage: true },
  network: { transient: true, outage: true },
  timeout: { transient: true, outage: true },
  // The caller's own decision: never retried, never covered by the fallback or a cached copy.
  cancelled: { transient: false, outage: false },
  bad_request: { transient: false, outage: false },
  // A CDN or maintenance page behind a 200 won't change on an immediate retry, but the API
  // itself wasn't reached: an outage wearing a success status.
  bad_response: { transient: false, outage: true },
  // An unclassified status: unknown, so it isn't papered over.
  unknown: { transient: false, outage: false },
};

// A fact a client attaches to an ApiError for result.ts to explain; the client never authors
// the sentence itself.
export type ApiErrorHint =
  | "client_id_would_help" // Tenrai failed and no MAL_CLIENT_ID enables the fallback
  | "fallback_also_failed" // Tenrai failed and so did the official-API fallback
  | "refresh_token_rejected" // MAL refused the stored refresh token
  | "no_login_in_progress" // submit_mal_redirect with no login_mal pending
  | "oauth_state_mismatch" // a redirect from an older login_mal than the pending one
  | "client_id_rejected" // MAL says MAL_CLIENT_ID is wrong (implied by clientIdRejected, toProblem)
  | "fallback_client_id_rejected"; // Tenrai failed; the fallback couldn't run: same reason

export interface ApiErrorOptions {
  code: ApiErrorCode;
  message: string;
  /** The upstream's own stated reason (e.g. Tenrai's JSON `message`), unredacted. */
  upstreamReason?: string;
  /** The upstream's machine-readable error code, e.g. OAuth's `error: "invalid_grant"`. */
  upstreamError?: string;
  status?: number;
  /** Override KIND[code].transient for one occurrence. */
  retryable?: boolean;
  cause?: unknown;
  hint?: ApiErrorHint;
  /** Which credential the request carried (set by the HttpClient built for it): lets
   *  result.ts tell "MAL rejected MAL_CLIENT_ID" from any endpoint, not one it was wired to. */
  credential?: Credential;
}

export type Credential = "client_id" | "token";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly hint: ApiErrorHint | undefined;
  readonly credential: Credential | undefined;
  readonly upstreamReason: string | undefined;
  readonly upstreamError: string | undefined;

  constructor(opts: ApiErrorOptions) {
    super(opts.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ApiError";
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? KIND[opts.code].transient;
    this.hint = opts.hint;
    this.credential = opts.credential;
    this.upstreamReason = opts.upstreamReason;
    this.upstreamError = opts.upstreamError;
  }
}

/**
 * Read an upstream value through `schema` (lib/http.ts does it for every response body). Anything
 * the schema rejects is the upstream answering with something unusable — bad_response, an outage
 * the fallback or a cached copy can cover — since by construction nothing of this server's own
 * has touched the value yet. `source` (the request path) names it in the log. What the schema
 * notes while parsing (lib/upstream.ts's dropped entries) reaches the call only when the whole
 * value parses: a rejected response contributes no data, so nothing of it is left out either.
 */
export function parseUpstream<S extends z.ZodType>(
  schema: S,
  data: unknown,
  source: string,
): z.output<S> {
  const noted: CallNotes = {};
  const result = callNotes.run(noted, () => schema.safeParse(data));
  if (!result.success) {
    throw new ApiError({
      code: "bad_response",
      message:
        `Unexpected response shape from ${source}: ` +
        result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
      cause: result.error,
    });
  }
  note(noted);
  return result.data;
}

/** Whether MAL rejected the Client ID itself, in the two ways it says so (both captured live with
 *  a wrong id, fixtures/mal-live.json): the token endpoint's `invalid_client`, and the API's
 *  `400 "Invalid client id"` (its `error` code is just bad_request, so the message decides). A
 *  403 is not one: MAL sends it with no Client ID at all; probed live with a valid id (reads, a
 *  missing id, no token, bad params: 200/404/401/400), it never came back 403. */
export function clientIdRejected(err: ApiError): boolean {
  if (err.credential !== "client_id") return false;
  return (
    err.upstreamError === "invalid_client" ||
    (err.code === "bad_request" && /invalid client id/i.test(err.upstreamReason ?? ""))
  );
}

/** `err` with `hint` attached, every other fact kept (the one place an ApiError is re-made). */
export function withHint(err: ApiError, hint: ApiErrorHint, message = err.message): ApiError {
  return new ApiError({
    code: err.code,
    message,
    upstreamReason: err.upstreamReason,
    upstreamError: err.upstreamError,
    status: err.status,
    retryable: err.retryable,
    credential: err.credential,
    cause: err,
    hint,
  });
}

/** Whether `err` is the caller cancelling the call (lib/cancel.ts): the outcome, never a failure
 *  to cover with the fallback or a cached copy. */
export function isCancelled(err: unknown): err is ApiError {
  return err instanceof ApiError && err.code === "cancelled";
}

/** Whether `err` means the upstream couldn't answer (see KIND). */
export function isOutage(err: unknown): err is ApiError {
  return err instanceof ApiError && KIND[err.code].outage;
}

/** A failure this server detects itself while a tool runs, with the sentence the agent reads. */
export class ToolError extends Error {
  readonly code: "not_configured" | "invalid_arguments";

  constructor(code: "not_configured" | "invalid_arguments", detail: string) {
    super(detail);
    this.name = "ToolError";
    this.code = code;
  }
}

/** Map an HTTP status code to an ApiErrorCode. */
export function classifyStatus(status: number): ApiErrorCode {
  if (status === 304) return "not_modified";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 405 || status === 422) return "bad_request";
  if (status >= 500) return "server_error";
  return "unknown";
}

// Credential-shaped tokens redact() masks, in both key=value and JSON shapes:
// the OAuth tokens/ids plus the PKCE `code_verifier` (the login exchange's
// secret). The bare authorization `code` is deliberately NOT listed: it's
// single-use, short-lived, never logged by any current path, and a bare `code`
// key collides with the ubiquitous diagnostic `code` field (Node error codes,
// our own ApiErrorCode) that logs must keep readable.
const CREDENTIAL_KEYS = "access_token|refresh_token|client_secret|client_id|code_verifier";

/** Strip anything that looks like a credential before logging. */
export function redact(input: string): string {
  return (
    input
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***")
      // The Client ID travels as an X-MAL-CLIENT-ID header on official-API reads.
      .replace(/(X-MAL-CLIENT-ID\s*:\s*)\S+/gi, "$1***")
      .replace(new RegExp(`\\b(${CREDENTIAL_KEYS})=([^&\\s"]+)`, "gi"), "$1=***")
      // Same fields, but JSON-body shape ("key":"value") rather than
      // key=value — MAL's token endpoint responds with access_token/
      // refresh_token as JSON, and while this client's own request bodies are
      // form-encoded (no client_secret at all — mal-mcp is a secret-less PKCE
      // client), a raw upstream response body logged verbatim would slip past
      // the key=value pattern above without this.
      // The same inside a JSON string — the logger JSON-encodes an object argument, so a body in
      // one of its strings reads \"key\":\"value\". Read as that encoding: a value unit is a plain
      // char, an escape of the outer string (\n, \/), or an escape of the inner one (\\ then
      // one unit); the value ends at \" (or where the text ends).
      .replace(
        new RegExp(
          `\\\\"(${CREDENTIAL_KEYS})\\\\"\\s*:\\s*\\\\"(?:[^"\\\\]|\\\\[^"\\\\]|\\\\\\\\(?:[^"\\\\]|\\\\.))*(?:\\\\")?`,
          "gi",
        ),
        '\\"$1\\":\\"***\\"',
      )
      // `"?`: a body cut mid-value (logs slice error bodies) has no closing quote, and the value
      // must still go.
      .replace(
        new RegExp(`"(${CREDENTIAL_KEYS})"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"?`, "gi"),
        '"$1":"***"',
      )
  );
}
