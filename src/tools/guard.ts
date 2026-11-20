// Shared helper: run a tool body and convert any failure into a tool result
// (never throw), so the agent receives an actionable message.
import type { Logger } from "../lib/logger.ts";
import { problemResult, toProblem, type ToolResult } from "../lib/result.ts";

export async function guard(fn: () => Promise<ToolResult>, logger: Logger): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    return problemResult(toProblem(err, logger));
  }
}
