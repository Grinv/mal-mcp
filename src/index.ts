// Bin entry point. tsdown prepends the `#!/usr/bin/env node` shebang.
import { start } from "./server.ts";

start().catch((err: unknown) => {
  // Fatal startup error: report on stderr and exit non-zero.
  process.stderr.write(`[mal-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
