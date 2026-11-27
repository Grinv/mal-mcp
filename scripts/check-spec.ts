// Check what the Tenrai shapers expect against Tenrai's OpenAPI spec — the step to run after
// refreshing the local copy (notes/tenrai-openapi-spec.json, gitignored, so not a CI check).
// Comparing the old spec with the new one is not enough: a field that was already nullable in
// both never shows up in the diff, and that is how every episode image's `null` emptied
// get_anime_episodes. So this compares the spec with the code, two ways:
//
// 1. Static: what each raw*Schema input schema in src/lib/format.ts accepts (its z.input type,
//    read through the TS compiler) against the response schema of every endpoint it parses
//    (RAW_SOURCES below — keep it in step when a shaper or endpoint is added). Fails on a type
//    the spec doesn't allow or a field the spec marks nullable that the schema doesn't accept
//    null for. Fields we declare that an endpoint doesn't send are listed for reading, not
//    failed: most are expected (anime-only fields on a shared anime/manga ref type), but a
//    renamed field the shaper still reads would show up there as silently undefined.
// 2. Behavioural: every Tenrai read tool through the real server, every request answered with a
//    response generated from the spec — once fully populated, once with every nullable field
//    null. Fails on an error result, a dropped entry (`notice`), or a request to a path the spec
//    doesn't have.
//
// Usage: node scripts/check-spec.ts [path/to/openapi.json]
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/lib/logger.ts";

interface Schema {
  $ref?: string;
  type?: string | string[];
  nullable?: boolean;
  properties?: Record<string, Schema>;
  items?: Schema;
  allOf?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
  enum?: unknown[];
  format?: string;
  minimum?: number;
  maximum?: number;
}
interface Spec {
  paths: Record<
    string,
    { get: { responses: Record<string, { content: Record<string, { schema: Schema }> }> } }
  >;
}

const root = join(import.meta.dirname, "..");
const specPath = process.argv[2] ?? join(root, "notes", "tenrai-openapi-spec.json");
if (!existsSync(specPath)) {
  console.error(
    `No spec at ${specPath}: download https://api.tenrai.org/documentation/openapi.json there.`,
  );
  process.exit(1);
}
const spec = JSON.parse(readFileSync(specPath, "utf8")) as Spec;

/** Follow $ref chains. */
function deref(s: Schema | undefined): Schema | undefined {
  let cur = s;
  while (cur?.$ref) {
    let t: unknown = spec;
    for (const k of cur.$ref.split("/").slice(1)) t = (t as Record<string, unknown>)[k];
    cur = t as Schema;
  }
  return cur;
}
const isNullType = (s: Schema | undefined) => deref(s)?.type === "null";
/** One schema's non-null alternatives and whether null is allowed, through allOf/oneOf/anyOf. */
function shape(s: Schema | undefined): {
  types: Set<string>;
  nullable: boolean;
  props: Record<string, Schema>;
  items?: Schema;
} {
  const d = deref(s);
  const out = {
    types: new Set<string>(),
    nullable: Boolean(d?.nullable),
    props: {} as Record<string, Schema>,
    items: d?.items,
  };
  if (!d) return out;
  for (const part of d.allOf ?? []) {
    const p = shape(part);
    p.types.forEach((t) => out.types.add(t));
    Object.assign(out.props, p.props);
  }
  const alts = d.oneOf ?? d.anyOf;
  if (alts) {
    if (alts.some(isNullType)) out.nullable = true;
    for (const alt of alts.filter((a) => !isNullType(a))) {
      const p = shape(alt);
      p.types.forEach((t) => out.types.add(t));
      Object.assign(out.props, p.props);
      out.items ??= p.items;
      if (p.nullable) out.nullable = true;
    }
  }
  for (const t of [d.type ?? []].flat()) {
    if (t === "null") out.nullable = true;
    else out.types.add(t === "integer" ? "number" : t);
  }
  if (d.properties) {
    out.types.add("object");
    Object.assign(out.props, d.properties);
  }
  return out;
}
function responseBody(path: string) {
  return shape(spec.paths[path]?.get.responses["200"]?.content["application/json"]?.schema);
}
function responseData(path: string, list: boolean): Schema | undefined {
  const data = responseBody(path).props.data;
  return list ? shape(data).items : data;
}

// ---- 1. static ---------------------------------------------------------------------------------

// Each input schema, with every endpoint whose `data` (or `data[]` item) it parses.
const RAW_SOURCES: [schema: string, path: string, list: boolean][] = [
  ["rawAnimeFullSchema", "/anime/{id}/full", false],
  ["rawAnimeFullSchema", "/random/anime", false],
  ["rawAnimeSchema", "/anime", true],
  ["rawAnimeSchema", "/top/anime", true],
  ["rawAnimeSchema", "/seasons/now", true],
  ["rawAnimeSchema", "/schedules", true],
  ["rawMangaFullSchema", "/manga/{id}/full", false],
  ["rawMangaFullSchema", "/random/manga", false],
  ["rawMangaSchema", "/manga", true],
  ["rawMangaSchema", "/top/manga", true],
  ["rawPaginationSchema", "/anime", false],
  ["rawCharacterSchema", "/anime/{id}/characters", true],
  ["rawCharacterSchema", "/manga/{id}/characters", true],
  ["rawRecommendationSchema", "/anime/{id}/recommendations", true],
  ["rawRecommendationSchema", "/manga/{id}/recommendations", true],
  ["rawRecentRecommendationSchema", "/recommendations/anime", true],
  ["rawReviewSchema", "/anime/{id}/reviews", true],
  ["rawReviewSchema", "/manga/{id}/reviews", true],
  ["rawEpisodeSchema", "/anime/{id}/episodes", true],
  ["rawGenreSchema", "/genres/anime", true],
  ["rawCharacterFullSchema", "/characters/{id}/full", false],
  ["rawCharacterFullSchema", "/random/characters", false],
  ["rawCharacterEntitySchema", "/characters", true],
  ["rawCharacterEntitySchema", "/top/characters", true],
  ["rawPersonFullSchema", "/people/{id}/full", false],
  ["rawPersonFullSchema", "/random/people", false],
  ["rawPersonEntitySchema", "/people", true],
  ["rawPersonEntitySchema", "/top/people", true],
  ["rawStaffSchema", "/anime/{id}/staff", true],
  ["rawStatisticsSchema", "/anime/{id}/statistics", false],
  ["rawStatisticsSchema", "/manga/{id}/statistics", false],
  ["rawProducerFullSchema", "/producers/{id}/full", false],
  ["rawProducerSchema", "/producers", true],
  ["rawMagazineSchema", "/magazines", true],
  ["rawAnimeVideosSchema", "/anime/{id}/videos", false],
  ["rawSeasonEntrySchema", "/seasons", true],
  ["rawNewsItemSchema", "/anime/{id}/news", true],
  ["rawNewsItemSchema", "/news", true],
  ["rawStackSchema", "/stacks", true],
  ["rawStackFullSchema", "/stacks/{id}", false],
  ["rawStackSchema", "/anime/{id}/stacks", true],
];

const failures: string[] = [];
const notes: string[] = [];
const formatFile = join(root, "src", "lib", "format.ts");
// The types to compare are z.input<typeof schema>: what each schema accepts, nulls included. A
// virtual module (never written to disk) spells them out for the compiler.
const typesFile = join(root, "scripts", "check-spec.types.ts");
const schemaNames = [...new Set(RAW_SOURCES.map(([name]) => name))];
const typesSource =
  `import type { z } from "zod";\nimport type * as F from "../src/lib/format.ts";\n` +
  schemaNames.map((n) => `export type ${n} = z.input<typeof F.${n}>;`).join("\n");
const options: ts.CompilerOptions = {
  allowImportingTsExtensions: true,
  noEmit: true,
  strict: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
};
const host = ts.createCompilerHost(options);
const { getSourceFile, fileExists, readFile } = host;
host.getSourceFile = (name, lang, ...rest) =>
  name === typesFile
    ? ts.createSourceFile(name, typesSource, lang)
    : getSourceFile.call(host, name, lang, ...rest);
host.fileExists = (name) => name === typesFile || fileExists.call(host, name);
host.readFile = (name) => (name === typesFile ? typesSource : readFile.call(host, name));
const program = ts.createProgram([typesFile], options, host);
const checker = program.getTypeChecker();
const exported = new Set(
  checker
    .getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(formatFile)!)!)
    .map((s) => s.getName()),
);
const aliases = new Map<string, ts.TypeAliasDeclaration>();
ts.forEachChild(program.getSourceFile(typesFile)!, (n) => {
  if (ts.isTypeAliasDeclaration(n)) aliases.set(n.name.text, n);
});

/** A TS property type's kinds (string/number/boolean/object/array/null) and its element or
 *  object type to recurse into. */
function kindsOf(t: ts.Type): { kinds: Set<string>; inner?: ts.Type } {
  const kinds = new Set<string>();
  let inner: ts.Type | undefined;
  for (const u of t.isUnion() ? t.types : [t]) {
    const f = u.flags;
    if (f & ts.TypeFlags.Undefined) continue;
    if (f & ts.TypeFlags.Null) kinds.add("null");
    else if (f & ts.TypeFlags.StringLike) kinds.add("string");
    else if (f & ts.TypeFlags.NumberLike) kinds.add("number");
    else if (f & ts.TypeFlags.BooleanLike) kinds.add("boolean");
    else if (checker.isArrayType(u)) {
      kinds.add("array");
      inner = checker.getTypeArguments(u as ts.TypeReference)[0];
    } else if (f & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) {
      // A z.looseObject()'s input is an intersection with its `[k: string]: unknown` catchall.
      kinds.add("object");
      inner = u;
    }
  }
  return { kinds, inner };
}

function compareType(t: ts.Type, s: Schema | undefined, path: string, where: string): void {
  const props = shape(s).props;
  for (const p of checker.getPropertiesOfType(t)) {
    const field = `${path}.${p.getName()}`;
    const sp = props[p.getName()];
    if (!sp) {
      notes.push(`${where}: ${field} — not in this endpoint's spec`);
      continue;
    }
    const spec = shape(sp);
    const { kinds, inner } = kindsOf(checker.getTypeOfSymbol(p));
    for (const k of kinds) {
      if (k !== "null" && spec.types.size && !spec.types.has(k)) {
        failures.push(
          `${where}: ${field} is ${[...kinds].join("|")}, spec says ${[...spec.types].join("|")}`,
        );
      }
    }
    if (spec.nullable && !kinds.has("null")) {
      failures.push(`${where}: ${field} — spec marks it nullable, the input schema rejects null`);
    }
    const isObject = (x: ts.Type | undefined) =>
      x && x.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) && !checker.isArrayType(x);
    if (isObject(inner)) {
      compareType(
        inner!,
        kinds.has("array") ? spec.items : sp,
        kinds.has("array") ? `${field}[]` : field,
        where,
      );
    }
  }
}

for (const [name, path, list] of RAW_SOURCES) {
  const decl = aliases.get(name);
  if (!exported.has(name) || !decl)
    failures.push(`RAW_SOURCES names ${name}, which src/lib/format.ts doesn't export`);
  else if (!spec.paths[path])
    failures.push(`RAW_SOURCES names ${path}, which the spec doesn't have`);
  else {
    const pagination = name === "rawPaginationSchema";
    const data = pagination ? responseBody(path).props.pagination : responseData(path, list);
    if (pagination && !data) failures.push(`the spec's ${path} response has no pagination`);
    else compareType(checker.getTypeFromTypeNode(decl.type), data, name, path);
  }
}

// ---- 2. behavioural ----------------------------------------------------------------------------

let nullMode = false;
let nullFields = 0;
/** A value for schema `s` (named `key`), every property filled; nullable ones null in nullMode. */
function sample(s: Schema | undefined, key: string, depth = 0): unknown {
  const d = shape(s);
  if (depth > 12) return undefined;
  if (nullMode && d.nullable) {
    nullFields += 1;
    return null;
  }
  const raw = deref(s);
  if (d.types.has("object")) {
    return Object.fromEntries(
      Object.entries(d.props).map(([k, v]) => [k, sample(v, k, depth + 1)]),
    );
  }
  if (d.types.has("array")) return [sample(d.items, key, depth + 1)];
  if (d.types.has("string")) {
    const value =
      raw?.enum?.find((e) => e !== null) ?? raw?.oneOf?.map(deref).find((x) => x?.enum)?.enum?.[0];
    if (value !== undefined) return value;
    if (raw?.format === "date-time") return "2024-01-02T00:00:00+00:00";
    if (raw?.format === "date") return "2024-01-02";
    return raw?.format === "uri" || /url$/i.test(key) ? "https://example.com/x" : "x";
  }
  if (d.types.has("number")) {
    if (/year/i.test(key)) return 2024;
    return Math.min(
      Math.max(raw?.type === "integer" ? 1 : 7.5, raw?.minimum ?? 1),
      raw?.maximum ?? 1e9,
    );
  }
  if (d.types.has("boolean")) return true;
  return undefined;
}

const routes = Object.keys(spec.paths)
  .map((p) => ({
    path: p,
    re: new RegExp(`^${p.replace(/\{[^}]+\}/g, "[^/]+")}$`),
    literals: p.split("/").filter((x) => x && !x.startsWith("{")).length,
  }))
  .sort((a, b) => b.literals - a.literals);
const unmatched = new Set<string>();
// Pass 3 (edge values) swaps one leaf of one route's body; `fetched` records which routes a call
// used, so pass 3 knows whose leaves to try.
let override: { route: string; path: (string | number)[]; value: unknown } | undefined;
const fetched = new Set<string>();
globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname.replace(/^\/v1/, "");
  const route = routes.find((r) => r.re.test(path));
  if (!route) {
    unmatched.add(path);
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  }
  fetched.add(route.path);
  const schema = spec.paths[route.path]!.get.responses["200"]!.content["application/json"]!.schema;
  const body = sample(schema, "");
  if (override?.route === route.path) setLeaf(body, override.path, override.value);
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

/** Paths to every number and string leaf of `value`. */
function leaves(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (typeof value === "number" || typeof value === "string") return [at];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, [...at, i]));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => leaves(v, [...at, k]));
  }
  return [];
}
function setLeaf(target: unknown, path: (string | number)[], value: unknown): void {
  let cur = target as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) cur = cur[k] as Record<string | number, unknown>;
  cur[path.at(-1)!] = value;
}

// Tools that need more than an `id`; personal-list and login tools talk to the official MAL API,
// which has no spec here.
const ARGS: Record<string, object> = { search_characters: { q: "x" }, search_people: { q: "x" } };
const NOT_TENRAI = /^(get_my_|update_my_|delete_my_|login_mal$|submit_mal_redirect$)/;

for (const mode of [false, true]) {
  nullMode = mode;
  const config = loadConfig({
    TENRAI_BASE_URL: "http://tenrai.test/v1",
    HTTP_RETRIES: "0",
    TENRAI_MIN_INTERVAL_MS: "0",
    MAL_TOKEN_STORE: join(tmpdir(), `mal-mcp-check-spec-${randomUUID()}.json`),
  });
  const server = buildServer(config, createLogger("silent"));
  const client = new Client({ name: "check-spec", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  for (const tool of (await client.listTools()).tools) {
    if (NOT_TENRAI.test(tool.name)) continue;
    const required = (tool.inputSchema as { required?: string[] }).required ?? [];
    const args = { ...(required.includes("id") ? { id: 1 } : {}), ...ARGS[tool.name] };
    const r = await client.callTool({ name: tool.name, arguments: args });
    const text = (r.content as { text?: string }[])[0]?.text ?? "";
    const notice = (r.structuredContent as { notice?: string } | undefined)?.notice;
    const label = `${tool.name} (${mode ? "nullable fields null" : "fully populated"})`;
    if (r.isError) failures.push(`${label}: error — ${text}`);
    else if (notice) failures.push(`${label}: ${notice}`);
  }
  await client.close();
  await server.close();
}
// ---- 3. edge values ----------------------------------------------------------------------------
// No upstream value may surface as `internal`: that would mean an input schema lets through a
// value the output schema rejects (the parity the compiler can't see: ints, ranges, formats), so
// a quirk of Tenrai's turns into "a bug in mal-mcp, please report it" with no fallback. For every
// tool, every number/string leaf of every body it reads is swapped, one at a time, for an edge
// value; the result may be a normal answer, bad_response or a noted drop — never internal.
const EDGE_NUMBERS = [-1, 0, 1.5, 1e12];
const EDGE_STRINGS = ["", "not a url or date"];
let edgeCalls = 0;
let floorCalls = 0;
const toolRoutes = new Map<string, { args: Record<string, unknown>; routes: string[] }>();
// A response whose own list is not `data` itself (the stack is an object holding its entries).
// shortcut: kept by hand — the spec can't tell an own list from a nested one (entries vs genres);
// add a route here when a new responseList sits anywhere but `data`.
const OWN_LIST: Record<string, string[]> = { "/stacks/{id}": ["data", "entries"] };
{
  nullMode = false;
  const config = loadConfig({
    TENRAI_BASE_URL: "http://tenrai.test/v1",
    HTTP_RETRIES: "0",
    TENRAI_MIN_INTERVAL_MS: "0",
    CACHE_TTL_MS: "0", // every call must reach the (swapped) body
    MAL_TOKEN_STORE: join(tmpdir(), `mal-mcp-check-spec-${randomUUID()}.json`),
  });
  const server = buildServer(config, createLogger("silent"));
  const client = new Client({ name: "check-spec", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const internal = new Set<string>();
  for (const tool of (await client.listTools()).tools) {
    if (NOT_TENRAI.test(tool.name)) continue;
    const required = (tool.inputSchema as { required?: string[] }).required ?? [];
    const args = { ...(required.includes("id") ? { id: 1 } : {}), ...ARGS[tool.name] };
    override = undefined; // the baseline call: no edge value left over from the previous tool
    fetched.clear();
    await client.callTool({ name: tool.name, arguments: args });
    toolRoutes.set(tool.name, { args, routes: [...fetched] });
    for (const route of [...fetched]) {
      const schema = spec.paths[route]!.get.responses["200"]!.content["application/json"]!.schema;
      for (const path of leaves(sample(schema, ""))) {
        if (path[0] === "pagination") continue; // page info, not data a shaper reads
        const original = path.reduce<unknown>(
          (o, k) => (o as Record<string | number, unknown>)[k],
          sample(schema, ""),
        );
        for (const value of typeof original === "number" ? EDGE_NUMBERS : EDGE_STRINGS) {
          override = { route, path, value };
          edgeCalls += 1;
          const r = await client.callTool({ name: tool.name, arguments: args });
          const problem = (r._meta as Record<string, { type?: string }> | undefined)?.[
            "io.github.Grinv.mal-mcp/problem"
          ];
          if (problem?.type?.endsWith("#internal")) {
            internal.add(`${tool.name}: ${route} ${path.join(".")} = ${JSON.stringify(value)}`);
          }
        }
      }
    }
  }
  // Floor: a response whose own list has elements, none usable, has nothing to answer with and
  // must be bad_response (lib/upstream.ts responseList), never an empty answer. Catches an envelope
  // built with the nested lenientArray instead. Its own list is `data`, or the one under it.
  for (const [tool, { args, routes: used }] of toolRoutes) {
    for (const route of used) {
      const schema = spec.paths[route]!.get.responses["200"]!.content["application/json"]!.schema;
      const path = OWN_LIST[route] ?? ["data"];
      const list = path.reduce<unknown>(
        (o, k) => (o as Record<string, unknown>)?.[k],
        sample(schema, ""),
      );
      if (!Array.isArray(list) || list.length === 0) continue;
      override = { route, path, value: list.map(() => 42) };
      floorCalls += 1;
      const r = await client.callTool({ name: tool, arguments: args });
      const problem = (r._meta as Record<string, { type?: string }> | undefined)?.[
        "io.github.Grinv.mal-mcp/problem"
      ];
      if (!problem?.type?.endsWith("#bad_response")) {
        failures.push(
          `${tool}: ${route} with every ${path.join(".")} element malformed gave ${problem?.type ?? "an answer"}, not bad_response`,
        );
      }
    }
  }
  override = undefined;
  await client.close();
  await server.close();
  for (const i of internal) failures.push(`upstream value reported as internal — ${i}`);
}

for (const path of unmatched)
  failures.push(`a tool requested ${path}, which the spec doesn't have`);

if (notes.length) {
  console.log(`Declared but not sent by that endpoint (expected unless a shaper reads it there):`);
  for (const n of [...new Set(notes)].sort()) console.log(`  ${n}`);
}
console.log(
  `\nBehavioural pass: ${nullFields} nullable fields exercised; ${edgeCalls} edge-value calls; ${floorCalls} floor calls.`,
);
if (failures.length) {
  console.error(`\n${failures.length} problem(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("No problems.");
