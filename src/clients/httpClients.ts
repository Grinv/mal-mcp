// Shared HttpClient construction. `malApiHttpClient` covers the official MAL API
// (`config.malBaseUrl`): both `MalClient` (OAuth, personal-list reads/writes) and
// `OfficialReadsClient` (Client-ID-only public reads) talk to the same base URL with the
// same timeout/retry config — this keeps their construction in sync instead of duplicating
// the options object in both files. `withThrottle`, below, is API-agnostic and is also used
// by `TenraiClient` (the unofficial Tenrai API, not `config.malBaseUrl`).
import { HttpClient, type HttpClientOptions } from "../lib/http.ts";
import { RateLimiter, type RateRule } from "../lib/rateLimit.ts";
import type { Logger } from "../lib/logger.ts";
import type { Config } from "../config.ts";

export function malApiHttpClient(
  config: Config,
  logger: Logger,
  extra?: Partial<HttpClientOptions>,
): HttpClient {
  return new HttpClient({
    baseUrl: config.malBaseUrl,
    logger,
    timeoutMs: config.httpTimeoutMs,
    retries: config.httpRetries,
    ...extra,
  });
}

/** `HttpClientOptions.beforeRequest` wired to a fresh `RateLimiter` — the two-line
 *  "own a limiter, throttle through its `acquire()`" idiom every rate-limited client
 *  (TenraiClient, OfficialReadsClient) otherwise repeats. Spread into an HttpClient(Options)
 *  literal: `{ ...withThrottle(minIntervalMs, rules) }`. `MalClient` deliberately omits this —
 *  see the comment at its `#http` construction. */
export function withThrottle(
  minIntervalMs: number,
  rules: RateRule[] = [],
): Pick<HttpClientOptions, "beforeRequest"> {
  const limiter = new RateLimiter(minIntervalMs, rules);
  return { beforeRequest: (signal) => limiter.acquire(signal) };
}

/** Serialize a plain object to application/x-www-form-urlencoded, skipping nullish values.
 *  Shared by MalClient (personal-list writes) and MalAuthManager (token exchange/refresh) —
 *  both POST form bodies to the official MAL API. */
export function formBody(fields: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  return params.toString();
}
