// Persists the MAL OAuth token state (access + rotated refresh token) so the
// silent-refresh flow survives restarts. MAL rotates the refresh token on each
// refresh, so we must write the new one back. The file is created 0600 inside
// the user's OS config directory.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "./logger.ts";
import { secret } from "./errors.ts";

export interface TokenState {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds at which the access token expires. */
  expiresAt: number;
}

// The lock is best-effort: a race it misses is still safe (malAuth.ts adopts the pair another
// process saved after MAL refuses the spent token), so it may only make things better. A wait is
// bounded by this, and a lock older than it is taken to be a dead holder's: a refresh is one
// token request (TOKEN_TIMEOUT_MS, 60 s), and a crashed one's lock is stale long before the next
// refresh, so no pid or host check is needed (pids are reused, host names change).
const LOCK_WAIT_MS = 90_000;
const LOCK_POLL_MS = 100;

export class TokenStore {
  readonly #path: string;
  readonly #logger: Logger;
  readonly #lockWaitMs: number;

  constructor(path: string, logger: Logger, lockWaitMs = LOCK_WAIT_MS) {
    this.#path = path;
    this.#logger = logger;
    this.#lockWaitMs = lockWaitMs;
  }

  get path(): string {
    return this.#path;
  }

  /** The persisted state; `undefined` when there is no file; `"unusable"` (warned) when there
   *  is one this build can't read or understand — a file is never treated as absent, so it is
   *  neither shadowed by the env tokens nor overwritten except by a new login (malAuth.ts). */
  load(): TokenState | "unusable" | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.#path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // not created yet
      this.#logger.warn(
        `token store at ${this.#path} can't be read (${(err as NodeJS.ErrnoException).code}); ` +
          "ignoring it",
      );
      return "unusable";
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
      this.#logger.warn(`token store at ${this.#path} is malformed; ignoring it`);
      return "unusable";
    } catch {
      this.#logger.warn(`token store at ${this.#path} is not valid JSON; ignoring it`);
      return "unusable";
    }
  }

  /** Run `fn` holding the store's cross-process lock (`<path>.lock`, created exclusively, which
   *  is atomic on every platform), so one process at a time spends the shared refresh token (MAL
   *  rotates it on every use) or saves a login. Best-effort (see LOCK_WAIT_MS): when it can't be
   *  had in time, or created at all, `fn` runs without it, warned. */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async #lock(): Promise<() => void> {
    const lock = `${this.#path}.lock`;
    const mine = randomUUID();
    const unlocked = (why: string) => {
      this.#logger.warn(`can't lock ${lock} (${why}); going ahead without the lock`);
      return () => {};
    };
    try {
      mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
    } catch (err) {
      return unlocked((err as NodeJS.ErrnoException).code ?? String(err));
    }
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      try {
        writeFileSync(lock, mine, { flag: "wx", mode: 0o600 });
        // Released only while it is still ours: a waiter may have taken it to be stale.
        return () => {
          if (readLock(lock) === mine) rmSync(lock, { force: true });
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // EPERM/EBUSY: on Windows, a lock file still being deleted by its last holder.
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY")
          return unlocked(String(code));
      }
      // Whatever it holds (even nothing: a holder that died mid-write), its age decides.
      const held = readLock(lock);
      if (lockAge(lock) > this.#lockWaitMs) {
        if (readLock(lock) === held) rmSync(lock, { force: true }); // unless just retaken
        continue;
      }
      if (Date.now() > deadline) return unlocked(`held for over ${this.#lockWaitMs / 1000} s`);
      await sleep(LOCK_POLL_MS);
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

/** The lock's content (its holder's id), or undefined once it is gone. */
function readLock(lock: string): string | undefined {
  try {
    return readFileSync(lock, "utf8");
  } catch {
    return undefined;
  }
}

/** How long ago the lock was taken; 0 once it is gone (the next attempt takes it). */
function lockAge(lock: string): number {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch {
    return 0;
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
