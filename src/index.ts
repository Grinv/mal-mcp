// Bin entry point. tsdown prepends the `#!/usr/bin/env node` shebang.
import { start } from "./server.ts";
import { redact } from "./lib/errors.ts";

start().catch((err: unknown) => {
  // Fatal startup error: report on stderr and exit non-zero.
  // Not through the logger, so redacted here.
  process.stderr.write(
    `[mal-mcp] fatal: ${redact(err instanceof Error ? err.message : String(err))}\n`,
  );
  process.exit(1);
});
