// What one tool call learned about the quality of its data, gathered where it happens (the
// cache, the official-API fallback, a shaper dropping a malformed entry) without any client
// method passing it along. tools/spec.ts's registerTools runs each call inside a fresh record,
// and lib/result.ts turns a non-empty one into the result's `notice` and `_meta`.
import { AsyncLocalStorage } from "node:async_hooks";

export interface CallNotes {
  /** Age (ms since fetched) of the oldest stale cached value served instead of an error. */
  staleAgeMs?: number;
  /** Part of the result came from the official MAL API instead of Tenrai. */
  fallback?: boolean;
  /** Malformed upstream entries left out of the result. */
  dropped?: number;
  /** Malformed entries the shaper would have cut anyway: not news to the agent (no notice), but
   *  still drift for whoever runs the server (HttpClient logs them). */
  unshownDrops?: number;
}

export const callNotes = new AsyncLocalStorage<CallNotes>();

/** Merge `n` into `into`: the oldest stale age, any fallback, the sum of dropped entries. */
export function mergeNotes(into: CallNotes, n: CallNotes): void {
  if (n.staleAgeMs !== undefined) into.staleAgeMs = Math.max(into.staleAgeMs ?? 0, n.staleAgeMs);
  if (n.fallback) into.fallback = true;
  if (n.dropped) into.dropped = (into.dropped ?? 0) + n.dropped;
  if (n.unshownDrops) into.unshownDrops = (into.unshownDrops ?? 0) + n.unshownDrops;
}

/** Record `n` on the current call, if there is one. */
export function note(n: CallNotes): void {
  const record = callNotes.getStore();
  if (record) mergeNotes(record, n);
}

export function hasNotes(n: CallNotes): boolean {
  return n.staleAgeMs !== undefined || Boolean(n.fallback) || Boolean(n.dropped);
}
