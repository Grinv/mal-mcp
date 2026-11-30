// Pre-deploy health check for the upstream APIs this server depends on.
//
// Distinguishes two failure classes:
//   - CONTRACT drift (404, unexpected status, wrong response shape) → FAIL the
//     release: the API changed and our integration is likely broken.
//   - TRANSIENT outage (5xx / 429 / timeout / network) → WARN only: the upstream
//     is momentarily down; that is no reason to block shipping our own code.
//
// Run: `npm run check:api`. Requests are spaced to respect Tenrai's rate limit.

const TENRAI = process.env.TENRAI_BASE_URL ?? "https://api.tenrai.org/v1";
const MAL = process.env.MAL_BASE_URL ?? "https://api.myanimelist.net/v2";
const SPACING_MS = 700;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class TransientError extends Error {}
class ContractError extends Error {}

// Fetch with retries for transient 429/5xx; network failures are transient too.
async function fetchResilient(url: string, attempts = 3): Promise<Response> {
  let last: TransientError | undefined;
  for (let i = 0; ; i += 1) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status !== 429 && res.status < 500) return res;
      last = new TransientError(`upstream ${res.status}`);
    } catch (err) {
      last = new TransientError(`network: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (i >= attempts - 1) throw last;
    await delay(1000 * (i + 1));
  }
}

interface Check {
  name: string;
  run: () => Promise<void>;
}

const checks: Check[] = [];
const tenrai = (name: string, path: string, assertFn: (body: unknown) => void) =>
  checks.push({
    name,
    run: async () => {
      const res = await fetchResilient(`${TENRAI}${path}`);
      if (res.status !== 200) throw new ContractError(`expected 200, got ${res.status}`);
      assertFn(await res.json());
    },
  });

// Response bodies are untyped JSON; only the `data` envelope is inspected here.
type Body = { data?: unknown } | null | undefined;

const hasData = (b: unknown) => {
  if (!b || (b as Body)?.data === undefined) throw new ContractError("missing `data`");
};
const hasArray = (b: unknown) => {
  if (!Array.isArray((b as Body)?.data)) throw new ContractError("`data` is not an array");
};

tenrai("anime search", "/anime?q=frieren&limit=1", hasArray);
tenrai("anime details", "/anime/52991/full", hasData);
tenrai("anime characters", "/anime/52991/characters", hasArray);
tenrai("anime recommendations", "/anime/52991/recommendations", hasArray);
tenrai("anime reviews", "/anime/52991/reviews?limit=1", hasArray);
tenrai("anime episodes", "/anime/52991/episodes", hasArray);
tenrai("anime genres", "/genres/anime", hasArray);
tenrai("top anime", "/top/anime?limit=1", hasArray);
tenrai("seasonal (now)", "/seasons/now?limit=1", hasArray);
tenrai("schedule", "/schedules?filter=monday&limit=1", hasArray);
tenrai("manga search", "/manga?q=berserk&limit=1", hasArray);
tenrai("manga details", "/manga/2/full", hasData);
tenrai("manga characters", "/manga/2/characters", hasArray);
tenrai("manga recommendations", "/manga/2/recommendations", hasArray);
tenrai("manga reviews", "/manga/2/reviews?limit=1", hasArray);
tenrai("manga genres", "/genres/manga", hasArray);
tenrai("character details", "/characters/1/full", hasData);
tenrai("character search", "/characters?q=spike&limit=1", hasArray);
tenrai("person details", "/people/1/full", hasData);
tenrai("anime staff", "/anime/52991/staff", hasArray);
tenrai("anime statistics", "/anime/52991/statistics", hasData);
tenrai("random anime", "/random/anime", hasData);
tenrai("upcoming season", "/seasons/upcoming?limit=1", hasArray);
tenrai("producers", "/producers?limit=1", hasArray);
tenrai("top people", "/top/people?limit=1", hasArray);
tenrai("top characters", "/top/characters?limit=1", hasArray);
tenrai("seasons list", "/seasons", hasArray);
tenrai("random character", "/random/characters", hasData);
tenrai("anime news", "/anime/52991/news", hasArray);

// ---- What the tool descriptions say about upstream behaviour ------------------------------
// Each check pins one claim a tool description (src/tools/*.ts) makes, verified live when it was
// written (docs/api-references.md). A failure means that description is now wrong: fix the text
// (and its api-references entry), not this check. Named after the tool whose text it guards.

type Entry = Record<string, unknown>;
async function tenraiGet(path: string): Promise<{ status: number; data: Entry[] }> {
  const res = await fetchResilient(`${TENRAI}${path}`);
  const body = (await res.json()) as { data?: unknown };
  return { status: res.status, data: Array.isArray(body?.data) ? (body.data as Entry[]) : [] };
}
async function tenraiList(path: string): Promise<Entry[]> {
  const { status, data } = await tenraiGet(path);
  if (status !== 200) throw new ContractError(`expected 200, got ${status}`);
  if (data.length === 0) throw new ContractError("empty list: nothing to check the claim on");
  return data;
}
const field = (rows: Entry[], key: string) => rows.map((r) => r[key]);
function expect(ok: boolean, claim: string, seen: unknown): void {
  if (!ok) throw new ContractError(`no longer true: ${claim} (saw ${JSON.stringify(seen)})`);
}
const ordered = (xs: unknown[], dir: "asc" | "desc") =>
  xs.every((x, i) => i === 0 || (dir === "asc" ? xs[i - 1]! <= x! : xs[i - 1]! >= x!));
const claim = (name: string, run: () => Promise<void>) => checks.push({ name, run });

claim("search_anime: sort defaults to asc with order_by", async () => {
  const scores = field(await tenraiList("/anime?order_by=score&min_score=1&limit=5"), "score");
  expect(ordered(scores, "asc"), "order_by=score lists the lowest first", scores);
});
claim("search_anime: sort is ignored without order_by", async () => {
  const a = field(await tenraiList("/anime?q=naruto&limit=5"), "mal_id");
  await delay(SPACING_MS);
  const b = field(await tenraiList("/anime?q=naruto&limit=5&sort=asc"), "mal_id");
  expect(JSON.stringify(a) === JSON.stringify(b), "sort alone leaves the order unchanged", [a, b]);
});
claim("search_anime: score can't be combined with min_score", async () => {
  const { status } = await tenraiGet("/anime?q=gintama&score=9&min_score=8");
  expect(status === 400, "score with min_score is a 400 (the tool rejects it first)", status);
});
claim("search_anime: order_by=added drops unapproved entries", async () => {
  const { data } = await tenraiGet("/anime?unapproved=only&order_by=added&limit=1");
  expect(data.length === 0, "unapproved=only with order_by=added is empty", data.length);
});
claim("get_seasonal_anime: members desc by default, title A-Z", async () => {
  const members = field(await tenraiList("/seasons/2024/spring?limit=5"), "members");
  expect(ordered(members, "desc"), "the default order is most members first", members);
  await delay(SPACING_MS);
  const titles = field(await tenraiList("/seasons/2024/spring?order_by=title&limit=5"), "title");
  const lower = titles.map((t) => String(t).toLowerCase());
  expect(ordered(lower, "asc"), "order_by=title defaults to A-Z", titles);
});
claim("get_upcoming_season: every not-yet-aired anime, undated too", async () => {
  const years = field(await tenraiList("/seasons/upcoming?limit=25"), "year");
  expect(years.includes(null), "undated titles are included, not just next season", years);
});
claim("get_producers: sort applies alone, asc by default", async () => {
  const asc = field(await tenraiList("/producers?limit=3"), "mal_id");
  await delay(SPACING_MS);
  const desc = field(await tenraiList("/producers?limit=3&sort=desc"), "mal_id");
  expect(ordered(asc, "asc") && ordered(desc, "desc"), "asc by default, sort=desc alone works", [
    asc,
    desc,
  ]);
});
claim("get_interest_stacks: sort applies alone, desc by default", async () => {
  const desc = field(await tenraiList("/stacks?limit=3"), "mal_id");
  await delay(SPACING_MS);
  const asc = field(await tenraiList("/stacks?limit=3&sort=asc"), "mal_id");
  expect(ordered(desc, "desc") && ordered(asc, "asc"), "newest first, sort=asc alone works", [
    desc,
    asc,
  ]);
});
claim("get_news: an unknown tag is an empty list, not an error", async () => {
  const { status, data } = await tenraiGet("/news?tag=zzzqqq-no-such-tag&limit=1");
  expect(status === 200 && data.length === 0, "200 with an empty list", [status, data.length]);
});
claim("get_anime_schedule: the unknown bucket has no broadcast", async () => {
  const rows = await tenraiList("/schedules?filter=unknown&limit=3");
  const strings = rows.map((r) => (r.broadcast as Entry | undefined)?.string ?? null);
  expect(
    strings.every((s) => s === null),
    "unknown entries carry no broadcast",
    strings,
  );
});

// MAL claims need credentials: skipped (and said so) without them.
const malGet = async (path: string, headers: Record<string, string>) => {
  const res = await fetch(`${MAL}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
  if (res.status === 429 || res.status >= 500) throw new TransientError(`upstream ${res.status}`);
  if (res.status !== 200) throw new ContractError(`expected 200, got ${res.status}`);
  return (await res.json()) as Entry;
};
const clientId = process.env.MAL_CLIENT_ID;
if (clientId) {
  claim('get_anime (fallback): MAL sends "" for a missing English title', async () => {
    const body = await malGet("/anime/season/1995/spring?limit=100&fields=alternative_titles", {
      "X-MAL-CLIENT-ID": clientId,
    });
    const en = (body.data as { node: Entry }[]).map(
      (d) => (d.node.alternative_titles as Entry | undefined)?.en,
    );
    expect(
      en.includes(""),
      'some English titles are "" (read as absent by upstream.ts text())',
      en.length,
    );
  });
} else console.log("  skip  MAL fallback claims (no MAL_CLIENT_ID)");
const accessToken = process.env.MAL_ACCESS_TOKEN;
if (accessToken) {
  claim("get_my_user_info: MAL has no manga statistics", async () => {
    const body = await malGet("/users/@me?fields=anime_statistics,manga_statistics", {
      Authorization: `Bearer ${accessToken}`,
    });
    expect(!("manga_statistics" in body), "manga_statistics is not returned", Object.keys(body));
  });
} else console.log("  skip  MAL user claims (no MAL_ACCESS_TOKEN)");

checks.push({
  name: "MAL reachability (auth required without token)",
  run: async () => {
    const res = await fetchResilient(`${MAL}/users/@me`);
    // Alive + auth gate working: MAL rejects unauthenticated calls with 401/403.
    if (res.status !== 401 && res.status !== 403) {
      throw new ContractError(`expected 401/403, got ${res.status}`);
    }
  },
});

const failures: string[] = [];
const warnings: string[] = [];
for (const check of checks) {
  try {
    await check.run();
    console.log(`  ok    ${check.name}`);
  } catch (err) {
    if (err instanceof TransientError) {
      warnings.push(check.name);
      console.warn(`  warn  ${check.name}: ${err.message} (transient — not blocking)`);
    } else {
      failures.push(check.name);
      console.error(`  FAIL  ${check.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await delay(SPACING_MS);
}

if (warnings.length) {
  console.warn(
    `\n${warnings.length}/${checks.length} checks had transient upstream issues (not blocking).`,
  );
}
if (failures.length) {
  console.error(`\n${failures.length}/${checks.length} API checks failed (contract drift).`);
  process.exit(1);
}
console.log(
  `\nContract checks passed (${checks.length - warnings.length}/${checks.length} reachable).`,
);
