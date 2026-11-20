// Tiny in-memory TTL cache for read endpoints. Caching cuts latency and eases
// pressure on rate-limited upstreams. Expired entries are retained (bounded by
// max size) so they can be served as a stale fallback when the upstream is down.
import { isOutage } from "./errors.ts";

// How long past expiry an entry may still stand in during an outage: a day-old anime page beats
// an error, but the cache must not resurrect arbitrarily old data in a long-running server.
const MAX_STALE_MS = 24 * 60 * 60 * 1000;

interface Entry<T> {
  value: T;
  expires: number;
}

export class TtlCache<T> {
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #map = new Map<string, Entry<T>>();
  // In-flight compute() promises, keyed like #map. Without this, two callers
  // racing on the same cold/expired key (e.g. two tools reading the same
  // cached resource at once) would each fire their own upstream request; the
  // second now shares the first's promise instead.
  readonly #pending = new Map<string, Promise<T>>();

  constructor(ttlMs: number, max = 500) {
    this.#ttlMs = ttlMs;
    this.#max = max;
  }

  /** Fresh (non-expired) value, or undefined. */
  get(key: string): T | undefined {
    const hit = this.#map.get(key);
    if (!hit) return undefined;
    return hit.expires > Date.now() ? hit.value : undefined;
  }

  /** A value expired no longer than MAX_STALE_MS ago, or undefined — the stale fallback. */
  getStale(key: string): T | undefined {
    const hit = this.#map.get(key);
    return hit && Date.now() - hit.expires <= MAX_STALE_MS ? hit.value : undefined;
  }

  set(key: string, value: T): void {
    if (this.#ttlMs <= 0) return;
    if (!this.#map.has(key) && this.#map.size >= this.#max) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
    this.#map.set(key, { value, expires: Date.now() + this.#ttlMs });
  }

  /** Get-or-compute, caching the resolved value. The plain counterpart to
   *  wrapStaleOnError; a given server may call only one of the two (this one has
   *  no caller here — sibling carcasses use it), but both stay part of this
   *  reusable cache by design. Not dead code. */
  async wrap(key: string, compute: () => Promise<T>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    return this.#dedupe(key, compute);
  }

  /**
   * Like wrap, but if `compute` fails with an outage (errors.ts KIND) and a recently expired
   * value exists, serve that instead of failing. Lets reads degrade gracefully while the
   * upstream is down; an authoritative answer (a 404, a bad request) is never papered over.
   */
  /** `shouldCache` lets a caller compute a value but decline to store it — used when the value
   *  came from a degraded path (see TenraiClient's official-API fallback) and caching it would
   *  pin the thinner payload under this key for the whole TTL, long after the primary recovered.
   *  Declining to store still serves the value to this caller and to everyone deduped onto the
   *  same in-flight promise. */
  async wrapStaleOnError(
    key: string,
    compute: () => Promise<T>,
    shouldCache?: (value: T) => boolean,
  ): Promise<T> {
    const fresh = this.get(key);
    if (fresh !== undefined) return fresh;
    try {
      return await this.#dedupe(key, compute, shouldCache);
    } catch (err) {
      const stale = isOutage(err) ? this.getStale(key) : undefined;
      if (stale !== undefined) return stale;
      throw err;
    }
  }

  // Share one in-flight compute() promise across concurrent callers of the
  // same key, so a cold/expired key triggers exactly one upstream fetch no
  // matter how many callers race on it. The resolved value is cached exactly
  // once (by the shared promise's own .then, not per-caller); a rejection
  // propagates to every waiter and clears the slot so the next call retries.
  #dedupe(key: string, compute: () => Promise<T>, shouldCache?: (value: T) => boolean): Promise<T> {
    const inFlight = this.#pending.get(key);
    if (inFlight) return inFlight;
    const promise = compute()
      .then((value) => {
        if (!shouldCache || shouldCache(value)) this.set(key, value);
        return value;
      })
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, promise);
    return promise;
  }
}
