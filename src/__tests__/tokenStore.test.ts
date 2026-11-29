// TokenStore had no tests of its own: mal.test.ts only exercised it incidentally, on the happy
// path. The invariant its own comments promise — the file ends up 0600 no matter what was there
// before — went unverified, and that is the one worth pinning: it guards a credential at rest.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenStore, defaultTokenStorePath, type TokenState } from "../lib/tokenStore.ts";
import { recordingLogger, silentLogger } from "./helpers.ts";
import { createLogger, type Logger } from "../lib/logger.ts";

// POSIX modes are advisory on Windows (the file inherits directory ACLs), so the permission
// assertions below would fail there for reasons that say nothing about this code.
const posix = process.platform !== "win32";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "mal-mcp-tokenstore-"));
}

function capturingLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  const base = createLogger("silent");
  return { ...base, warnings, warn: (msg: string) => warnings.push(msg) };
}

const STATE: TokenState = { accessToken: "a", refreshToken: "r", expiresAt: 1_700_000_000_000 };

test("save then load round-trips the token state", () => {
  const dir = tempDir();
  try {
    const store = new TokenStore(join(dir, "tokens.json"), silentLogger());
    store.save(STATE);
    assert.deepEqual(store.load(), STATE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("save creates the file 0600", { skip: !posix }, () => {
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    new TokenStore(path, silentLogger()).save(STATE);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("save tightens an existing world-readable token file to 0600", { skip: !posix }, () => {
  // writeFileSync's `mode` only applies on create, so an in-place rewrite would keep 0644.
  // Writing to a temp file and renaming over the target is what makes this hold.
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    writeFileSync(path, "{}", { mode: 0o644 });
    new TokenStore(path, silentLogger()).save(STATE);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("save is unaffected by a leftover loose-permissioned temp file", { skip: !posix }, () => {
  // Regression: the temp name is `<path>.<pid>.tmp`, and pids get reused, so a temp file left
  // behind by a killed process can still be sitting there. Writing into it would hit the same
  // mode-only-on-create rule, and rename() would then carry 0666 onto the real token file.
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    writeFileSync(`${path}.${process.pid}.tmp`, "stale", { mode: 0o666 });
    new TokenStore(path, silentLogger()).save(STATE);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")) as TokenState, STATE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("save creates the parent directory 0700", { skip: !posix }, () => {
  const dir = tempDir();
  try {
    const nested = join(dir, "config", "mal-mcp");
    new TokenStore(join(nested, "tokens.json"), silentLogger()).save(STATE);
    assert.equal(statSync(nested).mode & 0o777, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load returns undefined when the file does not exist", () => {
  const dir = tempDir();
  try {
    assert.equal(new TokenStore(join(dir, "absent.json"), silentLogger()).load(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load warns and reports a file that is not valid JSON as unusable", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    writeFileSync(path, "not json{");
    const logger = capturingLogger();
    assert.equal(new TokenStore(path, logger).load(), "unusable");
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0]!, /is not valid JSON; ignoring it/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load warns and reports valid JSON of the wrong shape as unusable", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    writeFileSync(path, JSON.stringify({ nothing: "useful" }));
    const logger = capturingLogger();
    assert.equal(new TokenStore(path, logger).load(), "unusable");
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0]!, /is malformed; ignoring it/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load rejects a file where any one field has the wrong type", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    for (const bad of [
      { accessToken: "a", expiresAt: 1 }, // refreshToken missing
      { accessToken: "a", refreshToken: "r", expiresAt: "1" }, // string expiry → NaN math later
    ]) {
      writeFileSync(path, JSON.stringify(bad));
      assert.equal(new TokenStore(path, silentLogger()).load(), "unusable", JSON.stringify(bad));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed save leaves no temp copy of the tokens behind", () => {
  const dir = tempDir();
  try {
    // A directory where the file should be makes the final rename fail after the temp write.
    const path = join(dir, "tokens.json");
    mkdirSync(join(path, "occupied"), { recursive: true });
    assert.throws(() => new TokenStore(path, silentLogger()).save(STATE));
    const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load reports a directory in place of the file as unusable", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "tokens.json");
    mkdirSync(path);
    assert.equal(new TokenStore(path, capturingLogger()).load(), "unusable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultTokenStorePath prefers MAL_TOKEN_STORE over every OS convention", () => {
  assert.equal(
    defaultTokenStorePath({ MAL_TOKEN_STORE: "/custom/tokens.json", XDG_CONFIG_HOME: "/xdg" }),
    "/custom/tokens.json",
  );
});

test("defaultTokenStorePath honors XDG_CONFIG_HOME", { skip: !posix }, () => {
  const path = defaultTokenStorePath({ XDG_CONFIG_HOME: "/xdg" });
  assert.equal(path, join("/xdg", "mal-mcp", "tokens.json"));
});

test("defaultTokenStorePath falls back to the home directory", () => {
  const path = defaultTokenStorePath({});
  assert.match(path, /mal-mcp/);
  assert.match(path, /tokens\.json$/);
});

// The store's cross-process lock (AGENTS.md "Token state"): held exclusively, broken when its
// holder is gone, never blocking a refresh when it can't be created.
function lockSetup() {
  const dir = mkdtempSync(join(tmpdir(), "mal-mcp-lock-"));
  const path = join(dir, "tokens.json");
  return { dir, path, lock: `${path}.lock`, store: () => new TokenStore(path, silentLogger()) };
}
const pending = (p: Promise<unknown>) =>
  Promise.race([p.then(() => false), new Promise((r) => setTimeout(() => r(true), 300))]);

test("withLock: a second holder waits until the first releases", async (t) => {
  const { dir, store } = lockSetup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const order: string[] = [];
  let release!: () => void;
  const first = store().withLock(async () => {
    order.push("first in");
    await new Promise<void>((r) => (release = r));
    order.push("first out");
  });
  await new Promise((r) => setTimeout(r, 20));
  const second = store().withLock(async () => {
    order.push("second in");
  });
  assert.equal(await pending(second), true, "waits while the first holds it");
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first in", "first out", "second in"]);
});

test("withLock: a lock older than the wait is a dead holder's, whatever it holds", async (t) => {
  const { dir, lock, store } = lockSetup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(lock, ""); // a holder that died between creating and writing it
  const old = new Date(Date.now() - 6 * 60_000);
  utimesSync(lock, old, old);
  assert.equal(await pending(store().withLock(async () => {})), false, "taken at once");
});

test("withLock: a fresh lock is waited for, and taken once it is older than the wait", async (t) => {
  const { dir, path, lock } = lockSetup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(lock, "a holder that never releases");
  const waiting = new TokenStore(path, silentLogger(), 400).withLock(async () => {});
  assert.equal(await pending(waiting), true, "honored while fresh");
  await waiting; // past 400 ms it is taken to be a dead holder's
});

// A lock others keep retaking never ages: the wait itself is bounded, then the work runs unlocked
// (the refusal path keeps that safe), and their lock is left alone.
test("withLock: a lock that never frees up is waited for only so long", async (t) => {
  const { dir, path, lock } = lockSetup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(lock, "busy");
  const busy = setInterval(() => {
    const now = new Date();
    utimesSync(lock, now, now);
  }, 20);
  t.after(() => clearInterval(busy));
  const logger = recordingLogger();
  let ran = false;
  await new TokenStore(path, logger, 200).withLock(async () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.ok(logger.lines.some((l) => /going ahead without the lock/.test(l)));
  assert.equal(readFileSync(lock, "utf8"), "busy", "not ours to remove");
});

test("withLock: releasing never removes a lock someone else holds now", async (t) => {
  const { dir, lock, store } = lockSetup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await store().withLock(async () => {
    // Broken as stale and taken over by another process while we still ran.
    writeFileSync(lock, "theirs");
  });
  assert.equal(readFileSync(lock, "utf8"), "theirs");
});

test(
  "withLock: a lock that can't be created doesn't block the refresh",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const { dir, store } = lockSetup();
    t.after(() => {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    });
    chmodSync(dir, 0o500);
    let ran = false;
    await store().withLock(async () => {
      ran = true;
    });
    assert.equal(ran, true);
  },
);
