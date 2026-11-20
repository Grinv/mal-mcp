// Tiny in-memory TTL cache for read endpoints. Caching cuts latency and eases
// pressure on rate-limited upstreams. Expired entries are retained (bounded by
// max size) so they can be served as a stale fallback when the upstream is down.
import { isOutage } from "./errors.ts";
import { callNotes, note, type CallNotes } from "./notes.ts";
import { callSignal } from "./cancel.ts";
import { SingleFlight } from "./singleflight.ts";

// How long past expiry an entry may still stand in during an outage: a day-old anime page beats
// an error, but the cache must not resurrect arbitrarily old data in a long-running server.
const MAX_STALE_MS = 24 * 60 * 60 * 1000;

interface Entry<T> {
  value: T;
  fetched: number;
  // What computing the value noted (e.g. dropped malformed entries), replayed on every hit so a
  // cached result says what the fresh one said.
  notes: CallNotes;
}

// `T` bounds every value; a call can narrow it to its own `V`. One cache holds many value types
// (TenraiClient keeps one for all its reads), and the key decides which: a caller never reads a
// key it didn't write with the same compute, which is what makes the cast in #dedupe/replay sound.
export class TtlCache<T = unknown> {
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #map = new Map<string, Entry<T>>();
  // In-flight computes, keyed like #map. Without this, two callers racing on the
  // same cold/expired key (e.g. two tools reading the same cached resource at
  // once) would each fire their own upstream request; the second now joins the
  // first's run instead.
  readonly #flights = new SingleFlight<{ value: T; notes: CallNotes }>();

  constructor(ttlMs: number, max = 500) {
    this.#ttlMs = ttlMs;
    this.#max = max;
  }

  /** Fresh (non-expired) value, or undefined. */
  get(key: string): T | undefined {
    return this.#fresh(key)?.value;
  }

  /** A value expired no longer than MAX_STALE_MS ago, or undefined — the stale fallback. */
  getStale(key: string): T | undefined {
    return this.#stale(key)?.value;
  }

  set(key: string, value: T, notes: CallNotes = {}): void {
    if (this.#ttlMs <= 0) return;
    if (!this.#map.has(key) && this.#map.size >= this.#max) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
    this.#map.set(key, { value, fetched: Date.now(), notes });
  }

  /** Get-or-compute, caching the resolved value. The plain counterpart to
   *  wrapStaleOnError; a given server may call only one of the two (this one has
   *  no caller here — sibling carcasses use it), but both stay part of this
   *  reusable cache by design. Not dead code. */
  async wrap<V extends T>(key: string, compute: () => Promise<V>): Promise<V> {
    const hit = this.#fresh(key);
    if (hit) return replay(hit) as V;
    return replay(await this.#dedupe(key, compute));
  }

  /**
   * Like wrap, but if `compute` fails with an outage (errors.ts KIND) and a recently expired
   * value exists, serve that instead of failing, noting its age. Lets reads degrade gracefully
   * while the upstream is down; an authoritative answer (a 404, a bad request) is never
   * papered over.
   */
  async wrapStaleOnError<V extends T>(key: string, compute: () => Promise<V>): Promise<V> {
    const hit = this.#fresh(key);
    if (hit) return replay(hit) as V;
    try {
      return replay(await this.#dedupe(key, compute));
    } catch (err) {
      const stale = isOutage(err) ? this.#stale(key) : undefined;
      if (!stale) throw err;
      note({ staleAgeMs: Date.now() - stale.fetched });
      return replay(stale) as V;
    }
  }

  #fresh(key: string): Entry<T> | undefined {
    const hit = this.#map.get(key);
    return hit && hit.fetched + this.#ttlMs > Date.now() ? hit : undefined;
  }

  #stale(key: string): Entry<T> | undefined {
    const hit = this.#map.get(key);
    return hit && Date.now() - (hit.fetched + this.#ttlMs) <= MAX_STALE_MS ? hit : undefined;
  }

  // Run compute() once per key for every concurrent caller (lib/singleflight.ts):
  // the run lives while someone waits for it, so the last caller cancelling
  // aborts its requests (it runs under the flight's own signal, not any one
  // caller's). It runs in its own notes record, handed to every waiter with the
  // value. The value is cached exactly once — unless it came from the official-API
  // fallback, which is thinner and would stay pinned for the whole TTL long after
  // Tenrai recovered. A rejection reaches every waiter, and the next call retries.
  #dedupe<V extends T>(
    key: string,
    compute: () => Promise<V>,
  ): Promise<{ value: V; notes: CallNotes }> {
    return this.#flights.run(
      key,
      async (signal) => {
        const notes: CallNotes = {};
        const value = await callSignal.run(signal, () => callNotes.run(notes, compute));
        if (!notes.fallback) this.set(key, value, notes);
        return { value, notes };
      },
      callSignal.getStore(),
    ) as Promise<{ value: V; notes: CallNotes }>;
  }
}

/** Note on the current call what an entry noted, and return its value. */
function replay<T>({ value, notes }: { value: T; notes: CallNotes }): T {
  note(notes);
  return value;
}
