// Tiny in-memory TTL cache for read endpoints. Caching cuts latency and eases
// pressure on rate-limited upstreams. Expired entries are retained (bounded by
// max size) so they can be served as a stale fallback when the upstream is down.
import { isOutage } from "./errors.ts";
import { callNotes, note, type CallNotes } from "./notes.ts";
import { callSignal, raceAbort } from "./cancel.ts";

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

export class TtlCache<T> {
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #map = new Map<string, Entry<T>>();
  // In-flight compute() promises, keyed like #map. Without this, two callers
  // racing on the same cold/expired key (e.g. two tools reading the same
  // cached resource at once) would each fire their own upstream request; the
  // second now shares the first's promise instead.
  readonly #pending = new Map<string, Promise<{ value: T; notes: CallNotes }>>();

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
  async wrap(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.#fresh(key);
    if (hit) return replay(hit);
    return replay(await raceAbort(this.#dedupe(key, compute), callSignal.getStore()));
  }

  /**
   * Like wrap, but if `compute` fails with an outage (errors.ts KIND) and a recently expired
   * value exists, serve that instead of failing, noting its age. Lets reads degrade gracefully
   * while the upstream is down; an authoritative answer (a 404, a bad request) is never
   * papered over.
   */
  async wrapStaleOnError(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.#fresh(key);
    if (hit) return replay(hit);
    try {
      return replay(await raceAbort(this.#dedupe(key, compute), callSignal.getStore()));
    } catch (err) {
      const stale = isOutage(err) ? this.#stale(key) : undefined;
      if (!stale) throw err;
      note({ staleAgeMs: Date.now() - stale.fetched });
      return replay(stale);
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

  // Share one in-flight compute() promise across concurrent callers of the
  // same key, so a cold/expired key triggers exactly one upstream fetch no
  // matter how many callers race on it. compute() runs in its own notes record,
  // handed to every waiter with the value. The value is cached exactly once (by
  // the shared promise, not per-caller) — unless it came from the official-API
  // fallback, which is thinner and would stay pinned for the whole TTL long after
  // Tenrai recovered. A rejection propagates to every waiter and clears the slot
  // so the next call retries.
  #dedupe(key: string, compute: () => Promise<T>): Promise<{ value: T; notes: CallNotes }> {
    const inFlight = this.#pending.get(key);
    if (inFlight) return inFlight;
    const notes: CallNotes = {};
    // Shared by every waiter, so no single caller's cancellation may abort it; each waiter
    // stops waiting on its own (raceAbort above), and a finished fetch still gets cached.
    const promise = callSignal
      .run(undefined, () => callNotes.run(notes, compute))
      .then((value) => {
        if (!notes.fallback) this.set(key, value, notes);
        return { value, notes };
      })
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, promise);
    return promise;
  }
}

/** Note on the current call what an entry noted, and return its value. */
function replay<T>({ value, notes }: { value: T; notes: CallNotes }): T {
  note(notes);
  return value;
}
