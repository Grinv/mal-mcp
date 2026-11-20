// Check what the Tenrai shapers expect against Tenrai's OpenAPI spec — the step to run after
// refreshing the local copy (notes/tenrai-openapi-spec.json, gitignored, so not a CI check).
// Comparing the old spec with the new one is not enough: a field that was already nullable in
// both never shows up in the diff, and that is how every episode image's `null` emptied
// get_anime_episodes. So this compares the spec with the code, two ways:
//
// 1. Static: each Raw* type in src/lib/format.ts against the response schema of every endpoint
//    it parses (RAW_SOURCES below — keep it in step when a shaper or endpoint is added). Fails
//    on a type the spec doesn't allow or a field the spec marks nullable that we type without
//    null. Fields we declare that an endpoint doesn't send are listed for reading, not failed:
//    most are expected (detail-only fields on list endpoints, anime-only fields on a shared
//    anime/manga type, name/title alternatives on a shared ref type), but a renamed field the
//    shaper still reads would show up there as silently undefined.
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
function responseData(path: string, list: boolean): Schema | undefined {
  const body = shape(spec.paths[path]?.get.responses["200"]?.content["application/json"]?.schema);
  const data = body.props.data;
  return list ? shape(data).items : data;
}

// ---- 1. static ---------------------------------------------------------------------------------

// Each Raw* type, with every endpoint whose `data` (or `data[]` item) it parses.
const RAW_SOURCES: [raw: string, path: string, list: boolean][] = [
  ["RawAnime", "/anime/{id}/full", false],
  ["RawAnime", "/anime", true],
  ["RawAnime", "/top/anime", true],
  ["RawAnime", "/seasons/now", true],
  ["RawAnime", "/schedules", true],
  ["RawManga", "/manga/{id}/full", false],
  ["RawManga", "/manga", true],
  ["RawManga", "/top/manga", true],
  ["RawCharacter", "/anime/{id}/characters", true],
  ["RawCharacter", "/manga/{id}/characters", true],
  ["RawRecommendation", "/anime/{id}/recommendations", true],
  ["RawRecommendation", "/manga/{id}/recommendations", true],
  ["RawRecentRecommendation", "/recommendations/anime", true],
  ["RawReview", "/anime/{id}/reviews", true],
  ["RawReview", "/manga/{id}/reviews", true],
  ["RawEpisode", "/anime/{id}/episodes", true],
  ["RawGenre", "/genres/anime", true],
  ["RawCharacterEntity", "/characters/{id}/full", false],
  ["RawCharacterEntity", "/characters", true],
  ["RawCharacterEntity", "/top/characters", true],
  ["RawPersonEntity", "/people/{id}/full", false],
  ["RawPersonEntity", "/people", true],
  ["RawPersonEntity", "/top/people", true],
  ["RawStaff", "/anime/{id}/staff", true],
  ["RawStatistics", "/anime/{id}/statistics", false],
  ["RawStatistics", "/manga/{id}/statistics", false],
  ["RawProducer", "/producers/{id}/full", false],
  ["RawProducer", "/producers", true],
  ["RawMagazine", "/magazines", true],
  ["RawAnimeVideos", "/anime/{id}/videos", false],
  ["RawSeasonEntry", "/seasons", true],
  ["RawNewsItem", "/anime/{id}/news", true],
  ["RawNewsItem", "/news", true],
  ["RawStack", "/stacks", true],
  ["RawStack", "/stacks/{id}", false],
  ["RawStack", "/anime/{id}/stacks", true],
];

const failures: string[] = [];
const notes: string[] = [];
const formatFile = join(root, "src", "lib", "format.ts");
const program = ts.createProgram([formatFile], {
  allowImportingTsExtensions: true,
  noEmit: true,
  strict: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
});
const checker = program.getTypeChecker();
const interfaces = new Map<string, ts.InterfaceDeclaration>();
ts.forEachChild(program.getSourceFile(formatFile)!, (n) => {
  if (ts.isInterfaceDeclaration(n)) interfaces.set(n.name.text, n);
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
    } else if (f & ts.TypeFlags.Object) {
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
      failures.push(`${where}: ${field} — spec marks it nullable, the Raw type has no null`);
    }
    const isObject = (x: ts.Type | undefined) =>
      x && x.flags & ts.TypeFlags.Object && !checker.isArrayType(x);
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

for (const [raw, path, list] of RAW_SOURCES) {
  const decl = interfaces.get(raw);
  if (!decl) failures.push(`RAW_SOURCES names ${raw}, which src/lib/format.ts doesn't declare`);
  else if (!spec.paths[path])
    failures.push(`RAW_SOURCES names ${path}, which the spec doesn't have`);
  else compareType(checker.getTypeAtLocation(decl), responseData(path, list), raw, path);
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
globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname.replace(/^\/v1/, "");
  const route = routes.find((r) => r.re.test(path));
  if (!route) {
    unmatched.add(path);
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  }
  const schema = spec.paths[route.path]!.get.responses["200"]!.content["application/json"]!.schema;
  return new Response(JSON.stringify(sample(schema, "")), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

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
for (const path of unmatched)
  failures.push(`a tool requested ${path}, which the spec doesn't have`);

if (notes.length) {
  console.log(`Declared but not sent by that endpoint (expected unless a shaper reads it there):`);
  for (const n of [...new Set(notes)].sort()) console.log(`  ${n}`);
}
console.log(`\nBehavioural pass: ${nullFields} nullable fields exercised.`);
if (failures.length) {
  console.error(`\n${failures.length} problem(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("No problems.");
