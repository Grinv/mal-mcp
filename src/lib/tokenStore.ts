// Persists the MAL OAuth token state (access + rotated refresh token) so the
// silent-refresh flow survives restarts. MAL rotates the refresh token on each
// refresh, so we must write the new one back. The file is created 0600 inside
// the user's OS config directory.
import { mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import type { Logger } from "./logger.ts";
import { secret } from "./errors.ts";

export interface TokenState {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds at which the access token expires. */
  expiresAt: number;
}

export class TokenStore {
  readonly #path: string;
  readonly #logger: Logger;
  // load() runs before every MAL call (malAuth.ts reads the file as the source of truth): a file
  // that stays unreadable is warned about once, again only after it changed or was fine meanwhile.
  #lastWarning: string | undefined;

  constructor(path: string, logger: Logger) {
    this.#path = path;
    this.#logger = logger;
  }

  get path(): string {
    return this.#path;
  }

  /** The persisted state; `undefined` when there is no file; `"unusable"` (warned) when there
   *  is one this build can't read or understand — a file is never treated as absent, so it is
   *  neither shadowed by the env tokens nor overwritten except by a new login (malAuth.ts). */
  load(): TokenState | "unusable" | undefined {
    const result = this.#read();
    if (typeof result !== "string") {
      this.#lastWarning = undefined;
      return result;
    }
    if (result !== this.#lastWarning) this.#logger.warn(result);
    this.#lastWarning = result;
    return "unusable";
  }

  /** The state; undefined when there is no file; otherwise why the file is unusable. */
  #read(): TokenState | string | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.#path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // not created yet
      return (
        `token store at ${this.#path} can't be read (${(err as NodeJS.ErrnoException).code}); ` +
        "ignoring it"
      );
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TokenState>;
      if (
        typeof parsed.accessToken === "string" &&
        typeof parsed.refreshToken === "string" &&
        typeof parsed.expiresAt === "number"
      ) {
        // Only the fields this version knows: a key an older build wrote isn't carried forward.
        const { accessToken, refreshToken, expiresAt } = parsed;
        secret(accessToken, refreshToken);
        return { accessToken, refreshToken, expiresAt };
      }
      return `token store at ${this.#path} is malformed; ignoring it`;
    } catch {
      return `token store at ${this.#path} is not valid JSON; ignoring it`;
    }
  }

  save(state: TokenState): void {
    // POSIX modes restrict access on macOS/Linux. Windows ignores them (the
    // file inherits directory ACLs) — best effort, no error there.
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    // Write to a temp file then rename over the target. rename() is atomic on the
    // same filesystem, so a crash mid-write can't leave a truncated token file
    // (load() would silently drop it and force a re-login). It also guarantees the
    // result is 0600 even when the destination already exists: writeFileSync's
    // `mode` only applies when it creates the file, so an in-place rewrite of a
    // pre-existing looser-permissioned file would otherwise keep the old mode.
    // The pid suffix keeps two processes' temp files from colliding. It does not make the name
    // unique over time, though: pids are reused, so a temp file left behind by a killed process
    // can still be sitting there. Writing into that leftover would hit the very `mode`-only-on-
    // create rule this whole dance exists to dodge, and rename() would then carry its looser
    // permissions onto the real file. `wx` fails instead of reusing it, so clear it out first.
    const tmp = `${this.#path}.${process.pid}.tmp`;
    rmSync(tmp, { force: true });
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.#path);
    } catch (err) {
      // Don't leave a stray copy of live tokens next to the real file.
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

/** Default token store path, honoring MAL_TOKEN_STORE then OS conventions. */
export function defaultTokenStorePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MAL_TOKEN_STORE) return env.MAL_TOKEN_STORE;
  const base =
    platform() === "win32"
      ? (env.APPDATA ?? join(homedir(), "AppData", "Roaming"))
      : (env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
  return join(base, "mal-mcp", "tokens.json");
}
