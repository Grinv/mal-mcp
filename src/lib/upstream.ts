// Building blocks for the input schemas HttpClient reads every upstream body through (tolerant
// readers: z.looseObject() with only the fields a shaper reads). All of this server's leniency
// toward upstream data lives here, stated once, instead of being spread across the shapers:
// - an explicit null reads as absent (`opt`): Tenrai sends null for missing values, e.g. every
//   episode's `images.jpg.image_url`, and a null reaching a shaper once emptied
//   get_anime_episodes;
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

interface LenientOptions {
  /** A response's own list (`data`): if no element is usable, the response has nothing to answer
   *  with — fail it (bad_response, so the fallback or a cached copy can
   *  cover it) instead of answering an empty list. Not for nested lists, where one bad genre
   *  must not cost its entry. */
  floor?: boolean;
  /** How many kept elements the shaper shows (it cuts the rest): a drop past that point loses
   *  the agent nothing, so it isn't noted for the agent (only logged). The output is not cut
   *  here. */
  shown?: number;
}

/** An array whose invalid elements are left out instead of failing the whole response; a drop
 *  that the shaper would have shown is noted on the call (lib/notes.ts), so the agent learns the
 *  result is incomplete — and only then: notes are scoped to what the agent sees. Each element
 *  parses in its own notes record, kept only with the element: a dropped element counts once,
 *  not again for every bad entry nested inside it. (Typed by its element's input and output,
 *  which z.array(z.unknown()) alone would erase for check-spec and the shapers.) */
export function lenientArray<T extends z.ZodType>(
  item: T,
  { floor = false, shown = Infinity }: LenientOptions = {},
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
    // Elements, none usable: the response has nothing to answer with, so it is unreadable — the
    // fallback or a cached copy may answer instead of an empty result (a lone element included).
    if (floor && items.length > 0 && kept.length === 0) {
      ctx.addIssue({ code: "custom", message: `all ${items.length} elements are malformed` });
      return z.NEVER;
    }
    if (dropped || unshownDrops)
      note({ dropped: dropped || undefined, unshownDrops: unshownDrops || undefined });
    return kept;
  }) as unknown as z.ZodType<z.output<T>[], z.input<T>[]>;
}

/** An ISO date-time that is display-only: unparseable reads as absent. */
export function lenientDate() {
  return opt(z.iso.datetime({ offset: true })).catch(undefined);
}
