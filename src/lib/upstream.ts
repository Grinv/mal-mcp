// Building blocks for the input schemas HttpClient reads every upstream body through (tolerant
// readers: z.looseObject() with only the fields a shaper reads). All of this server's leniency
// toward upstream data lives here, stated once, instead of being spread across the shapers:
// - an explicit null reads as absent (`opt`): Tenrai sends null for missing values, e.g. every
//   episode's `images.jpg.image_url`, and a null reaching a shaper once emptied
//   get_anime_episodes;
// - an empty text reads as absent too (`text`): the official API sends "" for a missing English
//   title or background (live: 42 of 95 spring-1995 anime), where Tenrai sends null — so both
//   upstreams' answers have the same shape;
// - a malformed list element is left out and noted (`lenientArray`), so one bad entry doesn't
//   cost the agent the other 24 — and the result says it is incomplete;
// - a cosmetic date that doesn't parse reads as absent (`lenientDate`) instead of costing its
//   whole entry.
// Anything else a schema rejects fails the response as bad_response (lib/errors.ts). These
// schemas are never advertised to MCP clients, so .transform()/.catch() are fine here — unlike in
// format.schemas.ts.
import { z } from "zod";
import { callNotes, note, type CallNotes } from "./notes.ts";

/** An optional upstream field; an explicit null reads as absent. */
export function opt<T extends z.ZodType>(schema: T) {
  return schema
    .nullish()
    .transform((v) => v ?? undefined)
    .optional();
}

/** An optional upstream text; null or "" reads as absent. */
export function text() {
  return opt(z.string().transform((s) => s || undefined));
}

/** An optional upstream year, within the range the tools accept (1900-2100). */
export function year() {
  return opt(z.int().min(1900).max(2100));
}

/** An optional upstream count (never negative). */
export function count() {
  return opt(z.int().nonnegative());
}

interface LenientOptions {
  /** How many kept elements the shaper shows (it cuts the rest): a drop past that point loses
   *  the agent nothing, so it isn't noted for the agent (only logged). The output is not cut
   *  here. */
  shown?: number;
}

/** An array whose invalid elements are left out instead of failing the whole response — for a
 *  list nested in an entry (genres, credits, voice actors). A drop that the shaper would have
 *  shown is noted on the call (lib/notes.ts), so the agent learns the result is incomplete; one
 *  it would have cut is only logged. Each element parses in its own notes record, kept only with
 *  the element: a dropped element counts once, not again for every bad entry nested inside it. */
export function lenientArray<T extends z.ZodType>(item: T, options: LenientOptions = {}) {
  return lenient(item, false, options);
}

/** A response's own list (`data`, the official API's `recommendations`): like lenientArray, but
 *  if it has elements and none is usable the response has nothing to answer with — it fails
 *  (bad_response, so the fallback or a cached copy can answer) instead of reading as an empty
 *  answer. Every response envelope builds its list with this; check:spec's floor pass breaks every
 *  element of each Tenrai list and fails if one comes back as anything but bad_response. */
export function responseList<T extends z.ZodType>(item: T, options: LenientOptions = {}) {
  return lenient(item, true, options);
}

// (Typed by its element's input and output, which z.array(z.unknown()) alone would erase for
// check-spec and the shapers.)
function lenient<T extends z.ZodType>(
  item: T,
  floor: boolean,
  { shown = Infinity }: LenientOptions,
) {
  return z.array(z.unknown()).transform((items, ctx) => {
    const kept: z.output<T>[] = [];
    let dropped = 0;
    let unshownDrops = 0;
    for (const element of items) {
      const own: CallNotes = {};
      const result = callNotes.run(own, () => item.safeParse(element));
      const visible = kept.length < shown;
      if (!result.success) {
        if (visible) dropped += 1;
        else unshownDrops += 1;
        continue;
      }
      kept.push(result.data);
      note(visible ? own : { unshownDrops: (own.dropped ?? 0) + (own.unshownDrops ?? 0) });
    }
    if (floor && items.length > 0 && kept.length === 0) {
      ctx.addIssue({ code: "custom", message: `all ${items.length} elements are malformed` });
      return z.NEVER;
    }
    if (dropped || unshownDrops) {
      note({ dropped: dropped || undefined, unshownDrops: unshownDrops || undefined });
    }
    return kept;
  }) as unknown as z.ZodType<z.output<T>[], z.input<T>[]>;
}

/** An ISO date-time that is display-only: unparseable reads as absent. */
export function lenientDate() {
  return opt(z.iso.datetime({ offset: true })).catch(undefined);
}
