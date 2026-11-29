# AGENTS.md

Single source of truth for working on this repository — for **any** model or
agent. `CLAUDE.md` only links here (`@AGENTS.md`); keep all shared guidance in
this file, not in CLAUDE.md. (For end-user/runtime docs, see [README.md](README.md).)

## Project shape

A TypeScript MCP server. Hybrid backend: read tools call the free Tenrai API
(no auth; an unofficial MyAnimeList mirror). Personal-list
tools call the official MyAnimeList API (user token). Eleven read tools
(search/top/seasonal/recommendations/details/anime statistics) additionally
fall back to the official API via just a Client ID — see `ReadFallback` in
`clients/readFallback.ts` and the rationale/scope in
[docs/api-references.md](docs/api-references.md) before changing a client. [docs/auth.md](docs/auth.md) lays out what each
credential tier (none / Client ID / OAuth token) unlocks — read that before
changing auth-gating logic or docs that describe it.

Upstream API docs (rate limits, endpoints, OAuth, audit notes) are collected in
[docs/api-references.md](docs/api-references.md) — check there before changing a
client.

```
src/
  index.ts        # bin entry — calls start()
  server.ts       # buildServer() + start(); registers everything
  config.ts       # env → validated Config (zod)
  version.ts      # VERSION/USER_AGENT string, kept in sync with package.json (version.test.ts)
  lib/            # http, rateLimit, cache, tokenStore, oauthLogin, errors, logger,
                  # result, format(+formatOfficial for the fallback's response shaping):
                  # each holds the raw*/official* INPUT schemas its client reads responses
                  # through (HttpClient.getJson's `schema`) and the typed shapers built
                  # on their z.output; upstream.ts (opt/lenientArray/responseList/lenientDate: every
                  # leniency toward upstream data, stated once);
                  # format.schemas.ts: the OUTPUT schemas — each tool's outputSchema, and
                  # (as z.input) the type its shaper builds, PLUS clients/mal.ts's
                  # trimList()/deleteMy*ListItem() outputs (myListSchema,
                  # deleteAnimeItemSchema, deleteMangaItemSchema — shaped/client-synthesized
                  # output, not raw upstream passthrough, so they live here rather than in
                  # mal.ts)
  clients/        # tenrai.ts (reads) + tenraiEnums.ts (every enum-shaped query param Tenrai
                  # accepts, as `as const` arrays — the single source of truth read.ts's
                  # z.enum(...) calls build from) + tenraiParams.ts (TenraiClient's param
                  # interfaces, split out once tenrai.ts grew too large to scan) +
                  # readFallback.ts (retry policy), mal.ts (personal-list CRUD — MyUserInfoSchema/
                  # MalListResponseSchema/ListStatusUpdateResponseSchema stay here as
                  # z.looseObject(), see below) + malEnums.ts (mal.ts's own enum arrays, same
                  # reasoning/pattern as tenraiEnums.ts, shared with tools/mylist.ts) +
                  # malAuth.ts (MalAuthManager: OAuth token refresh + the login_mal/
                  # submit_mal_redirect PKCE flow, composed into MalClient — split out because
                  # token lifecycle and personal-list CRUD are genuinely different concerns, not
                  # because of anime/manga: unlike tenrai.ts's split, there's no anime/manga axis
                  # here worth separating further, since #getMyList/#updateStatus/#deleteItem are
                  # correctly DRY, resource-parameterized helpers, not a merged-domain mistake),
                  # officialReads.ts (Client-ID-only public reads, the fallback's data source),
                  # httpClients.ts (shared HttpClient factory for the official API, +
                  # withThrottle(), the rate-limit wiring shared with tenrai.ts too, +
                  # formBody() form-encoder shared by mal.ts and malAuth.ts)
  tools/          # read.ts, mylist.ts, login.ts (login_mal), guard.ts, spec.ts (defineTool/
                  # registerTools + ToolSpec — the per-tool registration abstraction all three
                  # register*Tools() callers flow through)
  prompts.ts      # registerPrompts(server, tenrai) — clients get threaded in as needed,
                  # e.g. for completable() autocomplete on recommend_similar's title
  __tests__/      # node:test (*.test.ts) + helpers.ts
scripts/          # dev tooling, .ts run directly by node (typechecked with src/):
                  # run-tests.ts, check-api.ts, sync-version.ts,
                  # sync-manifest.ts (manifest.json prompts from the server's own
                  # render; `npm run sync:manifest`),
                  # preversion-check.ts (npm version gate — see .agents/skills/release/SKILL.md),
                  # check-changelog-coverage.ts (see docs-consistency-check skill),
                  # check-chainable-optional-fields.ts (see tool-description-check skill),
                  # check-spec.ts (format.ts's input schemas and every read tool vs the
                  # Tenrai spec),
                  # decode-stack.ts (maps a user's logged stack to source lines — see
                  # "Reading a reported stack"),
                  # audit-bundle.ts (npm audit of the bundled packages; CI)
.agents/skills/   # reusable agent workflows for this repo (e.g. live-audit/) —
                  # plain Markdown with a YAML frontmatter name/description,
                  # not tied to any one tool's orchestration features, per
                  # this file's agent-agnostic policy; same skill name/layout
                  # as this project's sibling MCP servers (tmdb-mcp,
                  # steam-games-mcp, anilist-mcp-server) — sync improvements
                  # both ways rather than letting them drift. Codex CLI and
                  # Gemini CLI read `.agents/skills` directly and Claude Code
                  # via the `.claude/skills` symlink, so every skill is picked
                  # up without duplicating content per client path.
```

## Commands

```sh
npm run build          # tsc --noEmit + tsdown → dist/index.js (single ESM bundle)
npm test               # node:test over src/**/*.test.ts (native type stripping, no build)
npm run test:coverage  # same, with coverage (gate: ~80%)
npm run lint           # eslint
npm run format         # prettier --write
npm run check:api      # live upstream health-check (network)
npm run check:spec     # Tenrai shapers vs notes/tenrai-openapi-spec.json (run after refreshing it)
```

## Conventions

- **Docs and in-code text are English** (README, docs, comments, tool
  descriptions, error messages).
- Runtime floor is **Node ≥ 22.18** — the first 22.x that runs `.ts` files
  directly (type stripping on by default, no warning), which is how the test
  suite runs: no build step, so relative imports name the real `.ts` file and
  tsconfig's `erasableSyntaxOnly` rules out enums, namespaces and parameter
  properties. The code also relies on `URL.parse` and `Promise.withResolvers`
  (22.x). tsdown reads its target from `engines.node`. `manifest.json`'s
  `compatibility.runtimes.node` declares the same floor for `.mcpb` hosts
  (`manifest.test.ts` keeps it equal to `engines.node`). This floor covers
  `scripts/` too, not just `src/`. CI tests the exact floor (`"22.18.0"`),
  the newest 22.x (`22`) and the newer LTS lines: a bare `22` alone would
  let code needing a later minor than the declared floor pass CI. Only
  the tested floor is declared, never an older version the code "should" run
  on: promising a version CI never runs is how the Node 20 floor drifted.
- `npm run typecheck` (also the first step of `npm run build`) covers `src/`,
  `scripts/`, `tsdown.config.ts` and `eslint.config.js` (via `checkJs`; it stays
  `.js` because ESLint loads a `.ts` config only through `jiti` or an unstable
  flag). tsconfig uses `"module": "node20"`, which implies the Node16
  resolution rules.
- Log to **stderr only** — stdout is the MCP protocol channel. Use the logger;
  it redacts credentials. MCP protocol revision 2026-07-28 deprecated
  server→client log notifications in favor of stderr (SEP-2577); `createLogger()`
  intentionally has no sink parameter — don't reintroduce client-push logging.
- Tool failures return `{ isError: true }` results (via `guard()` / `result.ts`),
  never thrown — the agent should get an actionable message. Three layers:
  - Classify: clients throw `ApiError` (upstream) with facts only — `code`,
    `status`, `upstreamReason`, a `hint` — and tool handlers throw
    `ToolError` (`not_configured`/`invalid_arguments`) with their sentence.
    errors.ts's `KIND` table decides, per code, whether to retry and whether
    it's an outage; retry, the official-API fallback and the stale cache all
    read it, never a list of their own.
  - Translate: `toProblem()` (result.ts) is the only place a failure becomes
    tool-facing text, an RFC 9457 problem. All prose lives there (titles,
    advice, hint sentences, the quoted upstream reason); an ApiError's
    `message` is for logs only (it may hold a raw response body). Anything
    else thrown is a bug: logged with its stack, shown as "internal error".
  - Output: `registerTools()` (tools/spec.ts) wraps every handler in
    `guard()`, so a handler returns its data or throws. The result's text is
    the problem's `detail` (what the model reads — it doesn't read `_meta`);
    the problem itself goes in `_meta["io.github.Grinv.mal-mcp/problem"]`
    (never `structuredContent`). Each problem type has a section in
    [docs/errors.md](docs/errors.md) (a test keeps them in step).
- Cancellation needs no plumbing: `registerTools()` also runs each call inside
  lib/cancel.ts's `callSignal` (the SDK's `ctx.mcpReq.signal`), and
  `HttpClient` reads it, so a cancelled call's requests, retry backoff and
  rate-limit queue wait all stop (`cancelled`: never retried, never an
  outage). Two rules keep that safe:
  - Only a GET is ever abandoned (RFC 9110: safe). Any other method may have
    changed state by the time we'd abort — every refresh issues a new token
    pair, so an aborted token request would lose it (and log the user out on a
    server that revokes the used token; MAL doesn't today) — so a cancel never
    abandons it. (A timeout still ends any request; token
    requests wait 60 s for that reason, malAuth.ts's `TOKEN_TIMEOUT_MS`.)
    Don't pass a call's signal to a non-GET.
  - Shared work lives while someone waits for it: TtlCache's runs go through
    lib/singleflight.ts, which reference-counts waiters and aborts a run only
    when its last waiter cancels. Coalesce new shared work the same way, never
    under one caller's signal.
- Degraded data is never silent. Wherever it happens — a stale cache serve
  (`TtlCache`), an official-API fallback (`withFallback`), a malformed entry
  dropped (lib/upstream.ts's `lenientArray`) — call `note()` (lib/notes.ts); the
  AsyncLocalStorage record `registerTools()` opens per call collects it, and
  `jsonResult()` turns it into the `notice` field the model reads (every
  outputSchema gets it from `registerTools()`) plus typed `_meta` keys for the
  client. A new way of substituting or dropping data needs its own `note()`.
- Every tool declares an `outputSchema` (SEP-2106, MCP structured content) — add
  or reuse a schema in `format.schemas.ts` (or the matching client's loose
  schema, e.g. in `clients/mal.ts`) for any new tool.
- Upstream data is checked once, where it comes in, and typed from there on.
  Every response is read through an **input** schema (`HttpClient.getJson()`'s
  `schema`): a tolerant reader, `z.looseObject()` with only the fields a
  shaper reads, built from lib/upstream.ts — null reads as absent (`opt`), a
  malformed list element is left out and noted (`lenientArray`), a cosmetic
  date that doesn't parse reads as absent (`lenientDate`). Constraints that
  are properties of the upstream data (non-negative counts, positive ids)
  belong there too. Its types (`z.output`) replace hand-written `Raw*`
  interfaces — never write one. Shapers are plain typed mappings from that
  input to `z.input<typeof outputSchema>` (type nested list entries
  explicitly, `(e): Out<typeof entrySchema> =>`, or their extra keys go
  unchecked), and `ToolSpec.handler` returns `z.input<Out>`, so the compiler
  checks a tool against what it advertises and the official-API fallback
  against Tenrai (`withFallback<T>`). Where a failure surfaces says whose it
  is: an input schema rejecting a body is the upstream's `bad_response` (an
  outage: the fallback or a cached copy may cover it); a result failing its
  outputSchema in `registerTools()`'s runtime check is ours, `internal`.
  The rules for unreadable responses, notices, cancellation, the refresh
  token and logs — each with its decided edge cases — are in "Policies and
  their edge cases" below.
  Leave a field `undefined` to omit it (`jsonResult()` sends the wire form) —
  `nonEmpty()` for a list that should vanish when empty.
- Schemas in `format.schemas.ts` are `z.strictObject()` (they describe shaped/
  summarized output — an unexpected field means the shaper and schema have
  drifted) and pure shape: no `.catch()`/`.transform()`, since degrading
  upstream data is the input schemas' job. Schemas in `clients/mal.ts`
  (`MyUserInfoSchema`, `MalListResponseSchema`, `ListStatusUpdateResponseSchema`)
  are deliberately `z.looseObject()` instead — they validate raw upstream
  responses forwarded near-verbatim (MAL may extend them later); the two that
  double as an outputSchema stay pure shape too. Don't unify the two styles.
  (`z.strictObject()`/`z.looseObject()` are zod v4's non-legacy replacements
  for the `.object({...}).strict()`/`.passthrough()` chains — `.extend()` on
  a `z.strictObject()`-derived schema keeps it strict with no need to
  re-append `.strict()`.)
- `opt()`/`.optional()` in an input schema (format.ts) is correct defensiveness —
  JSON off the wire is never guaranteed. Don't let that same `.optional()` carry
  through unexamined into the paired **output** schema in `format.schemas.ts`: if
  any tool's description promises a field is chainable ("obtain the mal_id from
  X," "pick a valid argument for Y"), that field must be required there, backed
  by a test that feeds a fully-populated fixture through the shaper. See the
  `tool-description-check` skill's "Reads — behavioral transparency" section
  for the full rationale.
- Known upstream gotcha ([typescript-sdk#2464](https://github.com/modelcontextprotocol/typescript-sdk/issues/2464)):
  the SDK's Zod-v4-to-JSON-Schema conversion mishandles three patterns — raw
  `z.date()` throws and crashes `tools/list` entirely; a `.default()` on an
  **output** schema field still lists it in the advertised `required`, which
  the SDK's own client then uses to reject a response that omitted it in
  reliance on the default; and a plain (neither `z.strictObject()` nor
  `z.looseObject()`) **output** object gets `additionalProperties: false`
  advertised even though a lenient `z.object()` actually tolerates extras at
  parse time. None of these apply here: we use `z.iso.date()` (a string
  schema) instead of `z.date()`, every `.default()` we use is on an **input**
  field, and every output schema is `z.strictObject()` or `z.looseObject()`
  per the rule above. Re-check this note before adding `z.date()` anywhere,
  or a `.default()` to any schema in `format.schemas.ts`/`clients/mal.ts`.
- Broader than the `z.date()` case above: the SDK converts every registered
  tool's `inputSchema`/`outputSchema` via zod's own JSON Schema generator
  (the zod ≥4.2.0 `schema['~standard'].jsonSchema[io](...)` bridge; the raw
  `z.toJSONSchema(schema, {...})` call in `@modelcontextprotocol/server` is
  only a fallback for zod 3.x, unused here) with `unrepresentable` left at
  zod's own default, `"throw"` — zod's documented default behavior, not an
  SDK bug, so it won't go away if typescript-sdk#2464 above ever gets fixed.
  Any of `z.date()`, `z.bigint()`, `z.int64()`, `z.symbol()`, `z.nan()`,
  `z.void()`, `z.undefined()`, `z.map()`, `z.set()`, `.transform()`, or
  `z.custom()` anywhere in a tool's `inputSchema`/`outputSchema` throws at
  _registration_ time (crashes `tools/list` for every tool, not just the
  offending one) rather than degrading gracefully. None are currently used in
  any tool schema — keep it that way (input schemas for upstream responses are
  never advertised, so their `.transform()`/`.catch()` are fine); if a genuine
  need for one comes up, model it as a string/number instead (as `z.iso.date()`
  already does for dates) rather than reaching for the "obvious" zod type.
- Write tool `description`s and per-field `.describe()` text for the calling
  model: explain when to use a tool and what each parameter means. Check new
  or edited descriptions against the `tool-description-check` skill (Glama's
  TDQS rubric) before committing.
- **Keep the same field name for the same concept across every tool that
  takes it** — grep sibling tools before naming a new field for an existing
  concept (e.g. `id` for a bare MAL numeric id across every `get_anime`/
  `get_manga`/`get_character`/`get_person`-style read tool). When an
  upstream field name genuinely can't match across a read/write pair — MAL's
  own API names the same watched-episode count `num_episodes_watched` on
  read but `num_watched_episodes` on write — call out the mismatch
  explicitly in that field's `.describe()` text (see
  `update_my_anime_status`) rather than leaving it for the caller to
  discover.
- Tests must never depend on the real on-disk token store. `connectServer()` in
  `__tests__/helpers.ts` defaults `MAL_TOKEN_STORE` to a fresh per-call temp
  path — a new test that calls `buildServer()` directly (bypassing the helper)
  must do the same, or it will pick up the maintainer's real
  `~/.config/mal-mcp/tokens.json` on any machine that has run `login_mal`.
- Keep dependencies minimal. New deps need a clear justification (supply-chain).
- **Never commit secrets.** Credentials come from env vars, the `login_mal`
  OAuth flow, or the on-disk token store (`tokenStore.ts`, `0600`) — never
  hardcoded or committed. mal-mcp is a public PKCE client: there is **no client
  secret** (see the OAuth note in [docs/api-references.md](docs/api-references.md)).
- Cross-platform: macOS, Linux and Windows. Avoid POSIX-only shell in npm
  scripts (use the Node helper scripts).
- **Commits:** author/committer `Grinv <4070730+Grinv@users.noreply.github.com>`;
  do **not** add a `Co-Authored-By` trailer.

## Policies and their edge cases

Each policy below states its rule and decides its edge cases, so a change or a
review checks code against a written decision instead of re-deciding it (two
review rounds once asked for opposite `floor` behaviour). Every row has a test
in `src/__tests__/policies.test.ts` or a test named in the row; a new edge
case is a new row and a new test, decided here first. Decide by what the
upstream really sends (`src/__tests__/fixtures/mal-live.json`, captured live
with dummy credentials; `npm run check:spec` for Tenrai), never by a spec or
RFC alone: MAL's dead-refresh-token code is not the RFC's.

**Unreadable response — `bad_response`** (an outage: retried? no; fallback and
stale copy: yes)

| Case                                                                                                | Outcome                                                                              |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| body is not JSON                                                                                    | `bad_response`                                                                       |
| a field the upstream always sends is absent (`data`, a `fields=` field)                             | `bad_response` — never "empty" (`opt()` only for real omissions)                     |
| a list with elements, none usable (one element included)                                            | `bad_response` (`responseList`, every response's own list; check:spec's floor pass)  |
| an empty list `[]`                                                                                  | a valid empty answer                                                                 |
| some elements malformed                                                                             | kept ones answered; drops per "Notices"                                              |
| a nested list with every element malformed                                                          | its entry kept without it, drops noted (`lenientArray`, no floor)                    |
| a value the input schema rejects (Tenrai changed a type, `-1` count)                                | `bad_response` — never `internal` (check:spec's edge pass)                           |
| a token response (login or refresh) without `refresh_token` or `expires_in` (MAL always sends both) | `bad_response`; the stored pair is kept (mal.test.ts's "a token response missing …") |
| our shaper/schema out of step                                                                       | a compile error; at runtime `internal` (spec.test.ts)                                |

**Notices — what the agent is told** (`notice` + `_meta`; lib/notes.ts; the
fallback, stale and replay rows are tested in readFallback and cache tests)

| Case                                                                                              | Outcome                                      |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| a malformed element the shaper would show is dropped                                              | noted                                        |
| dropped past a fixed cap the shaper cuts (25 recommendations, 50 voice roles, the review `limit`) | not noted; logged                            |
| dropped past the 200-credit cap of a person (cap depends on `full_credits`)                       | noted — recorded `shortcut:`                 |
| entries nested in an element that is itself dropped                                               | not counted (each element has its own notes) |
| answered by the official-API fallback                                                             | noted, and not cached                        |
| a cached copy stands in for an outage (≤ 1 day past expiry)                                       | noted with its age                           |
| a cached result that was degraded when fetched                                                    | its notes replayed on every hit              |

**Cancellation** (lib/cancel.ts; cancel tests in http, cache, rateLimit,
singleflight and mal test files)

| Case                                                                                 | Outcome                                                                      |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| a GET in flight, in the rate-limit queue, or in retry backoff                        | stopped; a queued turn is given up unused                                    |
| a non-GET (token exchange/refresh, list update)                                      | never abandoned on a cancel; a timeout still ends it (token requests ≥ 60 s) |
| a cached read others wait on too                                                     | aborted only when its last waiter cancels                                    |
| a token refresh others may wait on                                                   | never aborted; a cancelled waiter stops waiting                              |
| a caller already cancelled before a refresh                                          | starts no refresh                                                            |
| a non-GET whose call was cancelled before an attempt was sent (the first or a retry) | that attempt is not sent (it would change the user's data for nobody)        |
| `cancelled` itself                                                                   | never retried, never covered by the fallback or a cached copy                |

**Refresh token verdict** (malAuth.ts `isDeadRefreshToken`; the last row is
mal.test.ts's "keeps the new login")

| MAL answers                                                                                      | Outcome                                                                                              |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `invalid_grant` (RFC 6749)                                                                       | dead: cleared once, `refresh_token_rejected` hint                                                    |
| `401 invalid_request` (MAL's real reply)                                                         | dead, as above                                                                                       |
| `400 invalid_request` (any malformed request)                                                    | not dead: kept                                                                                       |
| `401 invalid_client` (a wrong `MAL_CLIENT_ID`)                                                   | not dead: kept; the agent is told to fix `MAL_CLIENT_ID` (`client_id_rejected`), not to log in again |
| `401 invalid_request`, `hint` "Token is not linked to client" (read from the `hint` field alone) | not dead (issued under another Client ID): kept; `refresh_token_other_client`                        |
| 5xx, network, `bad_response` (a timeout is the same outage path)                                 | not dead: kept                                                                                       |
| a login or refresh finished while it was in flight                                               | the newer state wins, whatever became of this one: succeeded, refused, or failed (see Token state)   |

**Hints — derived from facts** (result.ts `HINTS`; a hint is attached by
`withHint()` or implied by an error's facts, never hand-built per endpoint)

| Facts                                                                                                                                                  | Hint the agent reads                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| MAL rejects the Client ID: token endpoint `invalid_client` or API `400 "Invalid client id"`, from a request that carried one (`credential: client_id`) | `client_id_rejected`, instead of the "run login_mal" advice                                |
| the same on the official-API fallback                                                                                                                  | Tenrai's error and advice, with `fallback_client_id_rejected` (not `fallback_also_failed`) |
| a `403` (MAL sends it with no Client ID, and for other reasons)                                                                                        | not a rejected Client ID: `fallback_also_failed` on the fallback                           |
| the fallback fails any other way                                                                                                                       | Tenrai's error, with `fallback_also_failed`                                                |
| Tenrai's outage with no `MAL_CLIENT_ID` set                                                                                                            | `client_id_would_help`                                                                     |
| a dead refresh token                                                                                                                                   | `refresh_token_rejected`, instead of the general advice                                    |
| a refresh token issued under another Client ID                                                                                                         | `refresh_token_other_client`, instead of the general advice                                |
| the retry refused too, while yet another pair arrived                                                                                                  | `refresh_contended` (retryable), instead of the general advice                             |
| the same reply from a request that carried no Client ID                                                                                                | no Client ID hint                                                                          |

**Token state** (malAuth.ts `#state`: the one source of truth for the tokens)

| Case                                                                                                                                                                                                        | Outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| start, no token store file                                                                                                                                                                                  | `#state` seeded from `MAL_ACCESS_TOKEN`/`MAL_REFRESH_TOKEN` (env only starts a store: after a refresh the store holds the newest pair, the env an older one)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| start, a store file that can't be read or parsed (another build's, a permission error)                                                                                                                      | it still wins (`load()` → `"unusable"`, warned): the env doesn't shadow it, and only a new login overwrites it — it may be another build's live tokens                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| start, a store file — with tokens, or emptied by a dead verdict ("logged out")                                                                                                                              | the store wins; an emptied one with env tokens set logs how to use them (delete the file, or run `login_mal`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| refreshing                                                                                                                                                                                                  | with the state's refresh token only — never the env copy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| a stored pair with no refresh token (older builds saved such logins)                                                                                                                                        | can't refresh; once its access token expires, log in again (the env token is not reused)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| a dead-token verdict                                                                                                                                                                                        | the state's tokens cleared and persisted; nothing re-supplies them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| restart after a dead verdict                                                                                                                                                                                | the emptied store holds: the dead token is not sent again, `loginState()` is `logged_out`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| the state replaced while a refresh was in flight                                                                                                                                                            | the newer state wins; its access token answers, no second refresh                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| another process saved a newer pair to the shared store                                                                                                                                                      | adopted before refreshing, and after a refused refresh token (dead, or another Client ID's)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| another process saved a newer pair while our refresh was in flight (its refresh of the same login, a new login — maybe another account — or an older build's, even one whose access token reads as expired) | never overwritten (logged): the store is re-read just before saving (optimistic, not atomic — `fs` has no compare-and-swap, and Node no cross-process lock; the window is that read to the save). That pair serves later calls; this call answers with the token it just got, so nothing here can fail the call or log anyone out. mal.test.ts's "a refresh doesn't save over …"                                                                                                                                                                                                               |
| two processes refreshing at once                                                                                                                                                                            | on real MAL both succeed: a used refresh token is not revoked (checked live 2026-11-30). The first to save wins; the other keeps that pair for later calls (row above), and both answer. If MAL ever revoked it: the second's refusal adopts the first's pair once saved (one extra request, both answered — mal.test.ts's "two processes refreshing at once both answer"); a refusal that beats that save reads as a dead token, that one call fails (`refresh_token_rejected`) and the store is briefly emptied until the first's save restores it ("a refusal that beats the other's save") |
| a store file this build can't read, met by any save but a login's (a refresh, a dead verdict)                                                                                                               | left as it is, warned (one read decides and saves). After a refresh the new pair works until restart; after a dead verdict the state is cleared all the same, and the log names the file as left alone, not as holding the refused token. mal.test.ts's "… a file this build can't read …"                                                                                                                                                                                                                                                                                                     |
| pairs other processes save while our refused refresh and its one retry are in flight                                                                                                                        | each taken over and kept, never wiped; past the retry the call stops, retryable (`refresh_contended`), and the next call uses the kept pair — no loop: the refresh is shared                                                                                                                                                                                                                                                                                                                                                                                                                   |

**Login state — what the agent is told** (malAuth.ts `loginState()`, a fact;
each reason's sentence is in tools/mylist.ts)

| Personal-list tools can't run because                       | The agent is told                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| no `MAL_CLIENT_ID`                                          | register a MAL app, set `MAL_CLIENT_ID`, run `login_mal`     |
| `MAL_CLIENT_ID` set, no token file yet                      | run `login_mal` (never to register an app)                   |
| the token file is emptied (a dead-token verdict emptied it) | the saved login can't be renewed: run `login_mal`            |
| the token file can't be read or parsed                      | it can't be read (the log says why): `login_mal` replaces it |

**Logs** (stderr; the logger redacts)

| Case                                                                                          | Outcome                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| invalid JSON                                                                                  | path, size and "HTML" or not — never the text                                                                                                                                            |
| an error body (its `message`, or OAuth's `hint`)                                              | at most 500 chars each, redacted before the cut (half a credential is no longer its value)                                                                                               |
| a credential this process holds (Client ID, env/stored/issued tokens, PKCE verifier and code) | masked by value wherever it appears, in any encoding (`secret()` registers it where it comes in); text is never masked by guessing from key names                                        |
| `bad_response`                                                                                | logged where it happens (HttpClient), once — so also when covered                                                                                                                        |
| a dead-token verdict (the login ends)                                                         | warned, with MAL's error code, reason and `hint`; the file cleared, or, if that save failed, where the refused login may remain (the file; the env tokens only when they are that login) |
| `unknown` status                                                                              | logged by `toProblem()`                                                                                                                                                                  |
| anything else thrown (our bug)                                                                | `internal`, logged with stack and cause chain                                                                                                                                            |
| malformed elements dropped                                                                    | count and path, shown or not                                                                                                                                                             |

## Reading a reported stack

An internal error is logged (stderr) with its stack, from a minified bundle
whose frames read `dist/index.js:<line>:<col>`. The build is reproducible and
`--sourcemap` doesn't move the code (checked: two builds give the same
sha256, and the sourcemap build differs only by its trailing comment), so map
it back from the release tag the user ran:

```sh
git checkout vX.Y.Z && npm ci && npx tsdown --sourcemap
node scripts/decode-stack.ts dist/index.js.map < stderr.log
```

No sourcemap ships: the `.mcpb` excludes it anyway, and it would double the
npm tarball. This holds because the release builds in CI from the tag
(`release.yml` runs `ci.yml`, whose quality job does `npm ci` and
`npm run build` and hands `dist/` to the publish job), not from a local tree.
Never publish a hand-built `dist/`.

## Testing the live/published server

For a full audit of the currently published (or just-fixed) package —
build/test/lint plus hammering the live MCP tools with edge cases,
cross-checked against source — follow
[.agents/skills/live-audit/SKILL.md](.agents/skills/live-audit/SKILL.md).
It covers the safety rules for testing mutation tools against a real
authenticated MAL account, the dual-backend (Tenrai / official-API-fallback)
awareness needed when reporting a finding, and known bug classes worth
checking don't recur.

## Before opening a PR

Run `npm run build && npm test && npm run lint && npm run format:check`.
Update `CHANGELOG.md` (Unreleased section) — see the `changelog-style` skill for
entry style.

## Releasing

`package.json` is the single source of truth for the version; `npm version`
bumps + syncs every derived file + tags the release. See the `release` skill
for the full steps (including the `preversion` gate on `CHANGELOG.md` and
unpushed tags) and MCP Registry details.

## Reuse / shared architecture

This server follows a reusable shape: a generic carcass (`src/lib/` + build
tooling, tests infra, CI) and a thin domain layer (`config.ts`, `clients/`,
domain `tools/`, `prompts.ts`, `check-api.ts`). New MCP servers (e.g. TMDB,
Steam) start from the **`mcp-server-template`** repository, which extracts that
carcass; only the domain layer is rewritten. Extract `lib/` into a shared npm
package only once cross-server duplication actually hurts (YAGNI) — not before.
