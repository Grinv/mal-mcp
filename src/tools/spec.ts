// A tool as one named, independently addressable object — name/title/description/schemas/
// annotations/handler together — instead of a bare positional server.registerTool(name, config,
// handler) call. registerReadTools/registerMyListTools/registerLoginTools build an array of
// these and register each in a thin loop, so finding, reviewing, or programmatically iterating
// one tool (e.g. a future tool-description-check pass) doesn't require scanning the whole file.
// defineTool() is an identity function — it exists only so each call site's own inputSchema
// literal drives the generic, giving `handler` the exact same argument-type inference a plain
// server.registerTool() call already gets.
import { z } from "zod";
import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import type { Logger } from "../lib/logger.ts";
import { callNotes, type CallNotes } from "../lib/notes.ts";
import { callSignal } from "../lib/cancel.ts";
import { jsonResult } from "../lib/result.ts";
import { guard } from "./guard.ts";

export interface ToolSpec<In extends z.ZodType, Out extends z.ZodType> {
  name: string;
  title: string;
  description: string;
  inputSchema: In;
  outputSchema: Out;
  annotations: ToolAnnotations;
  /** Returns the structured result, typed by `outputSchema` so the compiler checks every tool
   *  against what it advertises; a failure is thrown (ApiError, ToolError) and becomes an
   *  isError result in registerTools, so no handler builds a result shape itself. */
  handler: (args: z.infer<In>) => Promise<z.input<Out>>;
}

export function defineTool<In extends z.ZodType, Out extends z.ZodType>(
  spec: ToolSpec<In, Out>,
): ToolSpec<In, Out> {
  return spec;
}

/** Register every tool in `specs` on `server` — the one place that maps a ToolSpec onto the
 *  SDK's positional server.registerTool(name, config, handler) shape, shared by all three
 *  registerReadTools/registerMyListTools/registerLoginTools callers instead of each repeating
 *  its own copy of this loop. Every handler runs inside guard() here, so no tool can let a
 *  failure past it. */
// `specs` is a heterogeneous array of ToolSpec<In, Out> for many different In/Out; a shared
// existential type isn't expressible here, and the loop body only ever touches fields common to
// every ToolSpec.
export function registerTools(
  server: McpServer,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above.
  specs: ToolSpec<any, any>[],
  logger: Logger,
): void {
  for (const tool of specs) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: withNotice(tool.outputSchema),
        annotations: tool.annotations,
      },
      (args: unknown, ctx: { mcpReq: { signal: AbortSignal } }) =>
        guard(async () => {
          const notes: CallNotes = {};
          const data = await callSignal.run(ctx.mcpReq.signal, () =>
            callNotes.run(notes, () => tool.handler(args)),
          );
          // Every upstream value was checked where it came in (lib/http.ts), so data that fails
          // here was built wrong by this server: thrown, so it reports as internal with a stack.
          const checked = tool.outputSchema.safeParse(data);
          if (!checked.success) {
            throw new Error(`${tool.name} built a result its outputSchema rejects`, {
              cause: checked.error,
            });
          }
          return jsonResult(checked.data, notes);
        }, logger),
    );
  }
}

/** Every tool's output may carry a `notice` (lib/result.ts's jsonResult), so its advertised
 *  schema must allow one. */
function withNotice(schema: z.ZodType): z.ZodType {
  if (!(schema instanceof z.ZodObject)) {
    throw new Error("Every tool's outputSchema must be an object schema, to carry `notice`.");
  }
  return schema.extend({
    notice: z
      .string()
      .describe(
        "Present only when the data is degraded: served from the official MAL API fallback, " +
          "a cached copy while Tenrai is down, or with malformed upstream entries left out. " +
          "Mention it when it affects the answer.",
      )
      .optional(),
  });
}
