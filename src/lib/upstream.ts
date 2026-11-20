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

/** An array whose invalid elements are left out instead of failing the whole response; how many
 *  is noted on the call (lib/notes.ts), so the agent learns the result is incomplete. Each element
 *  parses in its own notes record, kept only if the element is: a dropped element counts once,
 *  not once more for every bad entry nested inside it. (Typed by its element's input and output,
 *  which z.array(z.unknown()) alone would erase for check-spec and the shapers.) */
export function lenientArray<T extends z.ZodType>(item: T) {
  return z.array(z.unknown()).transform((items) => {
    const kept: z.output<T>[] = [];
    for (const element of items) {
      const own: CallNotes = {};
      const result = callNotes.run(own, () => item.safeParse(element));
      if (!result.success) continue;
      kept.push(result.data);
      note(own);
    }
    if (kept.length < items.length) note({ dropped: items.length - kept.length });
    return kept;
  }) as unknown as z.ZodType<z.output<T>[], z.input<T>[]>;
}

/** An ISO date-time that is display-only: unparseable reads as absent. */
export function lenientDate() {
  return opt(z.iso.datetime({ offset: true })).catch(undefined);
}
