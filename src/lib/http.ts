// Thin fetch wrapper shared by both API clients: timeouts, bounded retries
// with exponential backoff (honoring Retry-After), a default User-Agent, and
// uniform mapping of failures to ApiError. Every body is read through the caller's schema, so
// nothing past this file sees an unchecked upstream value.
import type { z } from "zod";
import { ApiError, classifyStatus, parseUpstream, redact, type Credential } from "./errors.ts";
import { callSignal, cancelledError, delay, raceAbort } from "./cancel.ts";
import { callNotes, note, type CallNotes } from "./notes.ts";
import type { Logger } from "./logger.ts";
import { USER_AGENT } from "../version.ts";

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Already-serialized request body (e.g. URLSearchParams string or JSON). */
  body?: string;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  /** Max retry attempts for retryable failures (network/timeout/5xx/429). */
  retries?: number;
  signal?: AbortSignal;
}

export interface JsonRequestOptions<S extends z.ZodType> extends RequestOptions {
  /** What the body must look like (lib/upstream.ts has the tolerant-reader helpers). A body it
   *  rejects is a `bad_response`; an empty body (204) is parsed as `undefined`. */
  schema: S;
}

export interface HttpClientOptions {
  baseUrl: string;
  logger: Logger;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  /** Gate before each attempt (e.g. a rate limiter); `signal` aborts the wait. */
  beforeRequest?: (signal?: AbortSignal) => Promise<void>;
  /** The credential every request carries; recorded on each HTTP error (errors.ts). */
  credential?: Credential;
}

const MAX_BACKOFF_MS = 8000;

export class HttpClient {
  readonly #opts: HttpClientOptions;

  constructor(opts: HttpClientOptions) {
    this.#opts = opts;
  }

  getJson<S extends z.ZodType>(path: string, options: JsonRequestOptions<S>): Promise<z.output<S>> {
    return this.requestJson(path, { ...options, method: options.method ?? "GET" });
  }

  async requestJson<S extends z.ZodType>(
    path: string,
    options: JsonRequestOptions<S>,
  ): Promise<z.output<S>> {
    const body = await this.#request(path, options);
    // Its own notes record only to log what the schema left out (lib/upstream.ts's lenientArray):
    // the agent hears of it through the result's notice, whoever runs the server through here.
    const seen: CallNotes = {};
    let data: z.output<S>;
    try {
      data = callNotes.run(seen, () => parseUpstream(options.schema, body, path));
    } catch (err) {
      // Logged here, where it happens: a fallback or a cached copy may cover it, and then
      // nothing downstream ever reports these diagnostics (which fields, which path).
      this.#opts.logger.warn(err instanceof Error ? err.message : String(err));
      throw err;
    }
    const left = (seen.dropped ?? 0) + (seen.unshownDrops ?? 0);
    if (left) this.#opts.logger.warn(`left out ${left} malformed entries of ${path}`);
    note(seen);
    return data;
  }

  async #request(path: string, options: RequestOptions): Promise<unknown> {
    const url = this.#buildUrl(path, options.query);
    // The call's signal (an explicit one, else the current tool call's, lib/cancel.ts) cuts every
    // wait (the rate-limit queue, retry backoff) and stops a new attempt from going out, for any
    // method: a non-GET whose call was cancelled before an attempt was sent isn't sent (it would
    // change the user's data for nobody). Only a GET's own in-flight attempt is abandoned with it
    // (RFC 9110: safe). A sent non-GET always gets its answer: every refresh issues a new
    // token pair, so an aborted token request would drop it — and log the user out on a server
    // that revokes the used token (MAL doesn't today) (a timeout still ends it). A shared non-GET (the token refresh) runs
    // under no caller's signal at all.
    const isGet = (options.method ?? "GET") === "GET";
    const call = options.signal ?? callSignal.getStore();
    const signal = isGet ? call : undefined;
    options = { ...options, signal };
    const retries = options.retries ?? this.#opts.retries ?? 2;
    const timeoutMs = options.timeoutMs ?? this.#opts.timeoutMs ?? 15000;

    let attempt = 0;
    for (;;) {
      if (this.#opts.beforeRequest) await raceAbort(this.#opts.beforeRequest(call), call);
      if (call?.aborted) throw cancelledError(); // checked per attempt: each one sends
      try {
        return await this.#once(url, options, timeoutMs);
      } catch (err) {
        const apiErr = err instanceof ApiError ? err : toNetworkError(err);
        if (!apiErr.retryable || attempt >= retries) throw apiErr;
        const backoff = backoffMs(attempt, apiErr);
        this.#opts.logger.debug(
          `retrying ${url} after ${backoff}ms (attempt ${attempt + 1}/${retries}, ${apiErr.code})`,
        );
        await raceAbort(delay(backoff, call), call);
        attempt += 1;
      }
    }
  }

  async #once(url: string, options: RequestOptions, timeoutMs: number): Promise<unknown> {
    // A plain (ref'd) timer, not AbortSignal.timeout(): that helper's internal
    // timer is deliberately unref'd, so with no other active handle (as in the
    // mocked-fetch tests, and conceivably a real hung request) the event loop
    // can exit before it ever fires. AbortSignal.any() still merges it with an
    // optional caller signal without manual add/removeEventListener plumbing.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    // Which abort won, as an ApiError. Both the fetch call and the body read need this: fetch
    // settles as soon as the response *headers* arrive, so a stalled body stream aborts later,
    // through a different await.
    const abortError = (err: unknown): ApiError => {
      if (options.signal?.aborted) return cancelledError();
      if (controller.signal.aborted) {
        return new ApiError({
          code: "timeout",
          message: `Request timed out after ${timeoutMs}ms`,
          cause: err,
        });
      }
      return toNetworkError(err);
    };

    // The timer is cleared only once the whole exchange is done, body included. Clearing it when
    // fetch() resolves would leave an upstream that sends headers and then stalls mid-body hanging
    // forever: no timeout left to fire, no error, a tool call that never returns.
    try {
      let res: Response;
      try {
        res = await fetch(url, {
          method: options.method ?? "GET",
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json",
            ...this.#opts.defaultHeaders,
            ...options.headers,
          },
          ...(options.body === undefined ? {} : { body: options.body }),
          signal,
        });
      } catch (err) {
        throw abortError(err);
      }

      if (!res.ok) throw await toHttpError(res, this.#opts.credential);

      if (res.status === 204) return undefined;
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        throw abortError(err);
      }
      if (text.length === 0) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch (err) {
        // Logged here for the same reason as a schema mismatch (requestJson).
        // Size and kind only, never the text: a body that isn't JSON (a CDN or login page) says
        // nothing a reader needs beyond its size and kind.
        const kind = text.trimStart().startsWith("<") ? ", HTML" : "";
        this.#opts.logger.warn(
          `Upstream returned invalid JSON for ${url} (${text.length} chars${kind})`,
        );
        throw new ApiError({
          code: "bad_response",
          message: "Upstream returned invalid JSON",
          cause: err,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  #buildUrl(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(path.replace(/^\//, ""), ensureTrailingSlash(this.#opts.baseUrl));
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }
}

// Common upstream JSON error body shape: { status, type, message, error, path, ... }. `message`
// is the stated reason; `error` and OAuth's `hint` are facts the refresh-token verdict reads
// (malAuth.ts refusedRefreshToken). Every other field is ignored.
interface UpstreamErrorBody {
  message?: string;
  error?: string;
  hint?: string;
}

async function toHttpError(res: Response, credential?: Credential): Promise<ApiError> {
  const code = classifyStatus(res.status);
  let raw = "";
  try {
    raw = await res.text();
  } catch {
    /* ignore body read errors */
  }
  // Prefer the structured `message`; fall back to the raw body for non-JSON (logs only).
  const body = parseErrorBody(raw);
  // Capped at 500 chars (a `message` can be a stack dump) — redacted first: a credential cut in
  // half is no longer its value, and nothing downstream could mask it (errors.ts redact).
  const reason = body?.message ? redact(body.message).slice(0, 500) || undefined : undefined;
  const hint = body?.hint ? redact(body.hint).slice(0, 500) || undefined : undefined;
  // The error code decides verdicts (malAuth.ts), so the log always names it first; with no
  // reason or hint, the raw body follows (it may carry e.g. RFC 6749's error_description).
  const errorCode = body?.error ? redact(body.error).slice(0, 100) : undefined;
  const stated =
    reason || hint
      ? [errorCode && `${errorCode}:`, reason, hint && `(${hint})`].filter(Boolean).join(" ")
      : "";
  const logged =
    stated || [errorCode && `${errorCode}:`, redact(raw).slice(0, 500)].filter(Boolean).join(" ");
  const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
  return new ApiError({
    code,
    status: res.status,
    // HTTP/2 has no reason phrase: statusText is then "".
    message: `HTTP ${[res.status, res.statusText].filter(Boolean).join(" ")}${logged ? `: ${logged}` : ""}`,
    // Only a structured reason reaches the agent; a raw body may be an HTML error page.
    ...(reason ? { upstreamReason: reason } : {}),
    ...(body?.error ? { upstreamError: body.error } : {}),
    ...(hint ? { upstreamHint: hint } : {}),
    credential,
    ...(retryAfter === undefined ? {} : { cause: { retryAfterMs: retryAfter } }),
  });
}

function parseErrorBody(raw: string): UpstreamErrorBody | undefined {
  if (!raw) return undefined;
  try {
    const obj: unknown = JSON.parse(raw);
    if (obj === null || typeof obj !== "object") return undefined;
    const rec = obj as Record<string, unknown>;
    return {
      message: typeof rec.message === "string" ? rec.message : undefined,
      error: typeof rec.error === "string" ? rec.error : undefined,
      hint: typeof rec.hint === "string" ? rec.hint : undefined,
    };
  } catch {
    return undefined; // not JSON — caller falls back to the raw body
  }
}

function toNetworkError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  return new ApiError({
    code: "network",
    message: err instanceof Error ? `Network error: ${err.message}` : "Network error",
    cause: err,
  });
}

function backoffMs(attempt: number, err: ApiError): number {
  const hinted = (err.cause as { retryAfterMs?: number } | undefined)?.retryAfterMs;
  if (typeof hinted === "number" && hinted > 0) return Math.min(hinted, MAX_BACKOFF_MS);
  const base = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
  return base + Math.floor(base * 0.25 * deterministicJitter(attempt));
}

// Jitter without Math.random: small deterministic spread by attempt index.
function deterministicJitter(attempt: number): number {
  return ((attempt * 2654435761) % 1000) / 1000;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function ensureTrailingSlash(s: string): string {
  return s.endsWith("/") ? s : s + "/";
}
