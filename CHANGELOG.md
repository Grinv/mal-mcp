# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Return the romaji episode title (`title_romanji`) from `get_anime_episodes`.

## [0.12.0] - 2026-11-30

### Changed

- Install with no runtime dependencies: the server and `zod` are bundled into `dist/index.js`, so `npx` fetches only the package itself ([dd81f5c](https://github.com/Grinv/mal-mcp/commit/dd81f5c)).
- Bump `@modelcontextprotocol/server` to 2.4.0 ([dd81f5c](https://github.com/Grinv/mal-mcp/commit/dd81f5c)).
- List the three prompts in the `.mcpb` manifest, so a host shows them before the server starts ([ed0602f](https://github.com/Grinv/mal-mcp/commit/ed0602f)).
- Accept `score` up to 10 in `search_anime`/`search_manga` (was 9.99), matching Tenrai ([7c12f50](https://github.com/Grinv/mal-mcp/commit/7c12f50)).
- `hidden_gems` asks Tenrai for highly-rated, little-known titles directly instead of sifting the all-time top 25 ([bfff271](https://github.com/Grinv/mal-mcp/commit/bfff271)).
- `recommend_similar` fetches the picks' scores and genres in one `search_anime` call instead of one `get_anime` per pick ([bfff271](https://github.com/Grinv/mal-mcp/commit/bfff271)).
- Quote only an upstream's own stated reason in error texts, never a raw response body ([68df052](https://github.com/Grinv/mal-mcp/commit/68df052)).
- Report an internal error as a stable "internal error", with its stack in the log ([68df052](https://github.com/Grinv/mal-mcp/commit/68df052)).
- Leave a malformed entry inside a result's own lists (a genre, credit, relation) out and count it in `notice`, instead of failing the lookup ([2108111](https://github.com/Grinv/mal-mcp/commit/2108111)).
- Mark `update_my_anime_status`/`update_my_manga_status` as destructive (a sent field overwrites the stored one), and `login_mal` as not ([a7d0d4e](https://github.com/Grinv/mal-mcp/commit/a7d0d4e)).
- Read a token file that can't be read or parsed as no login: the env tokens start the state, and the next save replaces the file ([e2bf972](https://github.com/Grinv/mal-mcp/commit/e2bf972)).

### Added

- Add start-year filters (`year`, `min_year`/`max_year`) to the anime/manga search and top tools, and `min_scored_by`/`max_scored_by` to search ([60bce71](https://github.com/Grinv/mal-mcp/commit/60bce71)).
- Add trend orderings to anime/manga search and seasonal lists (`score_change_30d`, `score_spread`, `members_gained_7d`) and more sort fields elsewhere ([60bce71](https://github.com/Grinv/mal-mcp/commit/60bce71)).
- Add `min_score`/`max_score` and `min_members`/`max_members` to `get_top_anime`/`get_top_manga` ([bfff271](https://github.com/Grinv/mal-mcp/commit/bfff271)).
- Add `ids` to `search_anime`/`search_manga`, to fetch several known titles in one call ([bfff271](https://github.com/Grinv/mal-mcp/commit/bfff271)).
- Add `today`/`tomorrow` to `get_anime_schedule`'s `day` ([60bce71](https://github.com/Grinv/mal-mcp/commit/60bce71)).
- Add `filler`/`recap` filters to `get_anime_episodes`, and `limit` to `get_anime_news`/`get_manga_news` ([60bce71](https://github.com/Grinv/mal-mcp/commit/60bce71)).
- Say when a result is degraded (fallback, cached copy, dropped entries) in a `notice` field. See [docs/errors.md](docs/errors.md#degraded-results) ([2810491](https://github.com/Grinv/mal-mcp/commit/2810491)).
- Attach every tool error as an RFC 9457 problem in `_meta["io.github.Grinv.mal-mcp/problem"]`. See [docs/errors.md](docs/errors.md) ([68df052](https://github.com/Grinv/mal-mcp/commit/68df052)).

### Security

- Mask every credential the server holds (Client ID, tokens, PKCE verifier and code) by its value in logs and error texts, in any encoding ([ff82402](https://github.com/Grinv/mal-mcp/commit/ff82402), [c8f951d](https://github.com/Grinv/mal-mcp/commit/c8f951d), [baebef5](https://github.com/Grinv/mal-mcp/commit/baebef5)).

### Fixed

- Use a login another server process (another MCP client) saved from the next call on, and never save a token refresh over it ([b31335d](https://github.com/Grinv/mal-mcp/commit/b31335d), [06dc709](https://github.com/Grinv/mal-mcp/commit/06dc709), [848fc58](https://github.com/Grinv/mal-mcp/commit/848fc58)).
- Recognize MyAnimeList's answer for a dead refresh token: stop re-sending it, also after a restart, and say to run `login_mal` ([281d593](https://github.com/Grinv/mal-mcp/commit/281d593), [7c6df3a](https://github.com/Grinv/mal-mcp/commit/7c6df3a), [ff82402](https://github.com/Grinv/mal-mcp/commit/ff82402)).
- Keep a valid login when MyAnimeList rejects `MAL_CLIENT_ID` or garbles a token reply; say to fix `MAL_CLIENT_ID`, not to log in again ([7c6df3a](https://github.com/Grinv/mal-mcp/commit/7c6df3a), [70fd433](https://github.com/Grinv/mal-mcp/commit/70fd433)).
- Log when a refused refresh token ends the login, and whether the token file was cleared ([e5f2c8d](https://github.com/Grinv/mal-mcp/commit/e5f2c8d), [a594166](https://github.com/Grinv/mal-mcp/commit/a594166)).
- Keep a refresh token issued under a different `MAL_CLIENT_ID`, and say so, instead of discarding it as expired ([e5f2c8d](https://github.com/Grinv/mal-mcp/commit/e5f2c8d)).
- Keep a newer `login_mal` when an older attempt finishes after it; the older one reports that it wasn't used ([93e3c78](https://github.com/Grinv/mal-mcp/commit/93e3c78), [c628402](https://github.com/Grinv/mal-mcp/commit/c628402)).
- Make a personal-list call that starts during a token refresh wait for the new token instead of resending the rejected one ([f49a33d](https://github.com/Grinv/mal-mcp/commit/f49a33d)).
- Treat a token response without a refresh token or an expiry as unreadable, rather than saving a login that can't be renewed ([d46d91f](https://github.com/Grinv/mal-mcp/commit/d46d91f)).
- Say why the personal-list tools can't run (no `MAL_CLIENT_ID`, no login, a refused saved login, an unreadable token file) ([7d2d1a6](https://github.com/Grinv/mal-mcp/commit/7d2d1a6)).
- Say to set `MAL_CLIENT_ID` when `login_mal` runs without it, instead of to run `login_mal` ([68df052](https://github.com/Grinv/mal-mcp/commit/68df052)).
- Explain a bad `submit_mal_redirect` paste (access denied, no `code`, blank, an earlier attempt's redirect) instead of an internal error ([6bb4d36](https://github.com/Grinv/mal-mcp/commit/6bb4d36)).
- Mask an authorization code pasted bare into `submit_mal_redirect` in logs, as one in a redirect URL already was ([93e3c78](https://github.com/Grinv/mal-mcp/commit/93e3c78)).
- Don't send a personal-list update whose call was cancelled before it (or its retry) went out ([70fd433](https://github.com/Grinv/mal-mcp/commit/70fd433)).
- Stop a cancelled call's Tenrai requests, retries and rate-limit wait; a cancelled personal-list call stops waiting for a token refresh ([e3c478e](https://github.com/Grinv/mal-mcp/commit/e3c478e), [0570700](https://github.com/Grinv/mal-mcp/commit/0570700)).
- Exclude R+ and Rx anime from `sfw: true` results on the official-API fallback, as Tenrai does ([fe89c11](https://github.com/Grinv/mal-mcp/commit/fe89c11)).
- Leave out a field an upstream sends as an empty string (the fallback's missing English title or background) instead of showing `""` ([1c3cd66](https://github.com/Grinv/mal-mcp/commit/1c3cd66)).
- Say "Not scheduled once per week" for an irregular broadcast on the official-API fallback, as Tenrai does, instead of "Others at …" ([1c3cd66](https://github.com/Grinv/mal-mcp/commit/1c3cd66)).
- Reject `score` together with `min_score`/`max_score` in `search_anime`/`search_manga` with a clear message instead of Tenrai's 400 ([577e8db](https://github.com/Grinv/mal-mcp/commit/577e8db)).
- Correct tool descriptions that no longer matched Tenrai: `sort`'s default and scope per tool, `get_upcoming_season`'s range, unknown news tags ([577e8db](https://github.com/Grinv/mal-mcp/commit/577e8db), [a7d0d4e](https://github.com/Grinv/mal-mcp/commit/a7d0d4e)).
- Say in `update_my_anime_status`/`update_my_manga_status` that `completed` makes MyAnimeList fill in the full progress counts ([e8cec69](https://github.com/Grinv/mal-mcp/commit/e8cec69)).
- Name the Redirect URI to register in `login_mal`'s description ([a7d0d4e](https://github.com/Grinv/mal-mcp/commit/a7d0d4e)).
- Require `stack_type` on interest stacks, which says whether each entry chains into `get_anime` or `get_manga` ([a7d0d4e](https://github.com/Grinv/mal-mcp/commit/a7d0d4e)).
- Return `get_anime_episodes`' episodes again: Tenrai's null episode image made every episode fail and the list come back empty ([d92d8db](https://github.com/Grinv/mal-mcp/commit/d92d8db)).
- Fall back to the official MAL API (or a recent cached copy) when Tenrai's data no longer matches its expected shape, instead of an internal error ([520a20d](https://github.com/Grinv/mal-mcp/commit/520a20d), [2108111](https://github.com/Grinv/mal-mcp/commit/2108111)).
- Fall back the same way when every entry of a Tenrai list is malformed, instead of answering an empty list ([eabaa22](https://github.com/Grinv/mal-mcp/commit/eabaa22)).
- Report a personal-list page with no data as an upstream error instead of an empty list ([6bb4d36](https://github.com/Grinv/mal-mcp/commit/6bb4d36)).
- Show sub-minute episode durations from the official MAL API as seconds instead of "0 min per ep" ([6bb4d36](https://github.com/Grinv/mal-mcp/commit/6bb4d36)).
- Stop serving a cached entry after Tenrai said it no longer exists; an old copy stands in only while Tenrai can't answer, for at most a day ([68df052](https://github.com/Grinv/mal-mcp/commit/68df052)).

## [0.11.0] - 2026-10-22

### Changed

- **Breaking:** raise the minimum Node version to 22.18 (was 20.11); Node 20 reached end of life in April 2026 ([0e2cf84](https://github.com/Grinv/mal-mcp/commit/0e2cf84)).
- Raise `get_my_anime_list`/`get_my_manga_list` `limit` to 1000 ([dcf0aad](https://github.com/Grinv/mal-mcp/commit/dcf0aad)).
- Keep the members-descending order of seasonal anime when falling back to the official API ([dcf0aad](https://github.com/Grinv/mal-mcp/commit/dcf0aad)).
- **Breaking:** take `unapproved` as `"true"`/`"false"`/`"only"`, like the other tri-state filters ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c), [510693d](https://github.com/Grinv/mal-mcp/commit/510693d)).
- Raise `limit` to 100 and `page` to 20000 on every list tool, matching Tenrai's current ceilings ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).
- Make `q` optional in `search_anime`/`search_manga` so they can browse by filters alone ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).
- Bump `@modelcontextprotocol/server` to 2.3.1 and `zod` to 4.6.7 ([579de43](https://github.com/Grinv/mal-mcp/commit/579de43)).
- Reject an empty `q` in `get_producers`, `get_magazines` and `get_news`, like every other `q` ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).
- Skip title autocompletion in `recommend_similar` until 3 characters are typed (2 for non-Latin titles) ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5), [ca5e46f](https://github.com/Grinv/mal-mcp/commit/ca5e46f)).

### Added

- Add `YYYY`/`YYYY-MM` dates to the anime/manga list filters ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).
- Add `sfw`/`sfw_strict` to `get_news`, `get_anime_genres` and `get_manga_genres` ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).
- Declare the Node requirement in the `.mcpb` manifest, so a host can pick a suitable runtime up front ([915b885](https://github.com/Grinv/mal-mcp/commit/915b885)).
- Add `page` to `get_anime_reviews`/`get_manga_reviews`, so a caller can tell whether more reviews exist ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).

### Fixed

- Fix a second server process (another MCP client) logging the user out when both share the token file and MAL rotates the refresh token ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a), [ca5e46f](https://github.com/Grinv/mal-mcp/commit/ca5e46f)).
- Use credentials set in the env after a rejected refresh left an empty token file, and stop replaying a rejected refresh token ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a)).
- Keep a successful login or token refresh working when the token file can't be written; `submit_mal_redirect` warns that it won't survive a restart ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a), [ca5e46f](https://github.com/Grinv/mal-mcp/commit/ca5e46f)).
- Fix the login callback page claiming success before the code was exchanged, and a redirect delivered twice failing a login that worked ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a)).
- Fix the browser opening a truncated authorize URL on Windows ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a)).
- Fix `login_mal` promising auto-capture while another local server on `[::1]` would receive the redirect ([b2df12a](https://github.com/Grinv/mal-mcp/commit/b2df12a)).
- Fix read tools failing with a raw TypeError, and skipping the fallback, on a 200 response without data ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).
- Make the official-API fallback return the same `type`, `rating` and `aired`/`published` text as Tenrai ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5), [ca5e46f](https://github.com/Grinv/mal-mcp/commit/ca5e46f)).
- Fix interest-stack lists including challenge stacks when `official` is `"only"` ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5), [ca5e46f](https://github.com/Grinv/mal-mcp/commit/ca5e46f)).
- Fix recommendations coming back short when an early entry was malformed ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).
- Fix a failed 1-2 character search suggesting to set `MAL_CLIENT_ID` when it was already set ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).
- Fix the startup log saying "not yet authorized" to a user who already ran `login_mal` ([c792698](https://github.com/Grinv/mal-mcp/commit/c792698)).
- Fix the `get_random_*` descriptions promising full details; they return core details only ([a841bf5](https://github.com/Grinv/mal-mcp/commit/a841bf5)).
- Reject a `q` longer than 300 characters up front instead of after a failed upstream call ([f96d407](https://github.com/Grinv/mal-mcp/commit/f96d407)).
- Skip the official-API fallback for a 1-2 character search, which the official API rejects ([f96d407](https://github.com/Grinv/mal-mcp/commit/f96d407)).
- Fix `get_my_anime_list`/`get_my_manga_list` silently omitting the user's own NSFW-flagged entries ([dcf0aad](https://github.com/Grinv/mal-mcp/commit/dcf0aad)).
- Fix the official-API fallback dropping NSFW-flagged search and seasonal results when `sfw` is not set ([dcf0aad](https://github.com/Grinv/mal-mcp/commit/dcf0aad)).
- Fix `letter` in `search_anime`/`search_manga`, which always failed because it can't be combined with `q` ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).
- Fix review and stack filter descriptions that claimed spoiler/preliminary entries are included by default ([efad85c](https://github.com/Grinv/mal-mcp/commit/efad85c)).

## [0.10.0] - 2026-08-24

### Added

- Add four tools for MyAnimeList Interest Stacks, user-curated lists carrying each curator's own score and note ([1b891d3](https://github.com/Grinv/mal-mcp/commit/1b891d3)).
- Add `start_date`/`finish_date` to `update_my_manga_status`, matching the anime tool ([f1f1eda](https://github.com/Grinv/mal-mcp/commit/f1f1eda)).
- Add `moreinfo` to `get_manga` and `favorites` to manga character entries ([06cbc3c](https://github.com/Grinv/mal-mcp/commit/06cbc3c)).
- Add the episode and video metadata Tenrai returns but this server dropped ([06cbc3c](https://github.com/Grinv/mal-mcp/commit/06cbc3c)).

### Changed

- Cap `get_person`'s staff credits at 200, with `full_credits: true` to return every entry ([9bc56f6](https://github.com/Grinv/mal-mcp/commit/9bc56f6), [baecb97](https://github.com/Grinv/mal-mcp/commit/baecb97)).
- Fall back to the official MAL API on a Tenrai `429` or an unparseable `200`, not only on 5xx/timeout/network errors ([740dee1](https://github.com/Grinv/mal-mcp/commit/740dee1)).
- Disclose that `themes`/`demographics` always come back empty during a detail fallback ([baecb97](https://github.com/Grinv/mal-mcp/commit/baecb97), [06cbc3c](https://github.com/Grinv/mal-mcp/commit/06cbc3c)).
- Point `USER_AGENT` at the repository instead of a bare `https://github.com/` ([b36c04e](https://github.com/Grinv/mal-mcp/commit/b36c04e)).
- Correct README's fallback framing and PRIVACY.md's caching description, both of which described behavior the code never had ([91138af](https://github.com/Grinv/mal-mcp/commit/91138af)).

### Fixed

- Apply `HTTP_TIMEOUT_MS` to the response body, not just the headers, so a stalled stream can no longer hang a tool call forever ([1cba7ad](https://github.com/Grinv/mal-mcp/commit/1cba7ad)).
- Stop caching the thinner response the official-API fallback returns ([9a97095](https://github.com/Grinv/mal-mcp/commit/9a97095)).
- Report the original Tenrai failure when the fallback fails too, instead of the fallback's own misleading error ([b181d0c](https://github.com/Grinv/mal-mcp/commit/b181d0c)).
- Make `relations` followable by keeping each entry's id and type ([aea91a1](https://github.com/Grinv/mal-mcp/commit/aea91a1)).
- Keep every `seasonal_overview` argument instead of silently dropping a partial one ([432021f](https://github.com/Grinv/mal-mcp/commit/432021f)).
- Report a rejected refresh token as `unauthorized` and discard it, rather than replaying it on every call ([cb7cf4d](https://github.com/Grinv/mal-mcp/commit/cb7cf4d)).
- Skip a redundant token exchange when a parallel request already refreshed ([31c64e2](https://github.com/Grinv/mal-mcp/commit/31c64e2)).
- Release the `login_mal` callback listener when a login is abandoned ([31c64e2](https://github.com/Grinv/mal-mcp/commit/31c64e2)).
- Raise an upstream error, not a `TypeError`, when a `200` carries no data ([b6659f7](https://github.com/Grinv/mal-mcp/commit/b6659f7)).
- Log how many results the official API's client-side `sfw` filter removed ([b6659f7](https://github.com/Grinv/mal-mcp/commit/b6659f7)).
- Mark a truncated review with an ellipsis ([1b109b3](https://github.com/Grinv/mal-mcp/commit/1b109b3)).

### Security

- Keep the token store at `0600` even when a stale temp file from a killed process is in the way ([7e41e66](https://github.com/Grinv/mal-mcp/commit/7e41e66)).

## [0.9.1] - 2026-07-31

### Changed

- Clarify the personal-list tool descriptions: the `anime_id`/`manga_id` vs `id` naming, where to obtain the id, and the manga `sort` values ([225fcb1](https://github.com/Grinv/mal-mcp/commit/225fcb1)).
- Disclose that `get_random_character`/`get_random_person` are Tenrai-only (no official-API fallback), matching their anime/manga random siblings ([8fb3e8a](https://github.com/Grinv/mal-mcp/commit/8fb3e8a)).

### Fixed

- Correct `get_anime_news`'s `sfw` description: it filters the news list down, not to zero, rather than emptying it for an NSFW anime ([26b612c](https://github.com/Grinv/mal-mcp/commit/26b612c)).

### Security

- Use a random, validated OAuth `state` for `login_mal` instead of a fixed constant, and reject a redirect whose state doesn't match ([4ea7687](https://github.com/Grinv/mal-mcp/commit/4ea7687)).
- Write the on-disk token store atomically, guaranteeing `0600` on rewrite and preventing a truncated file on a mid-write crash ([8161338](https://github.com/Grinv/mal-mcp/commit/8161338)).
- Redact the PKCE `code_verifier` and the `X-MAL-CLIENT-ID` header, and route non-`ApiError` failures through the same redaction ([036e815](https://github.com/Grinv/mal-mcp/commit/036e815)).

## [0.9.0] - 2026-07-30

### Added

- Add `get_manga_news` for per-manga news, matching the existing `get_anime_news` ([95f5a61](https://github.com/Grinv/mal-mcp/commit/95f5a61)).
- Add `sfw`/`sfw_strict` to `get_anime`/`get_manga`, their recommendation tools, `get_anime_news`, and character/person lookups ([691bca9](https://github.com/Grinv/mal-mcp/commit/691bca9)).
- Add `get_producer`, a single producer/studio's detail (`about`, external links) — `get_producers` never had a by-id counterpart ([77f2a55](https://github.com/Grinv/mal-mcp/commit/77f2a55)).
- Add `get_anime_videos`, every promo/episode-preview/music video for an anime, not just the one main trailer ([77f2a55](https://github.com/Grinv/mal-mcp/commit/77f2a55)).
- Add `get_recent_anime_recommendations`/`get_recent_manga_recommendations`, a site-wide feed of recommendation pairs ([77f2a55](https://github.com/Grinv/mal-mcp/commit/77f2a55)).
- Add `get_news`, a site-wide MyAnimeList news feed ([77f2a55](https://github.com/Grinv/mal-mcp/commit/77f2a55)).
- Surface `external`, `explicit_genres`, and `title_synonyms` on `get_anime`/`get_manga` (plus `moreinfo`, anime only) ([3bf96c8](https://github.com/Grinv/mal-mcp/commit/3bf96c8)).
- Add `get_magazines`, for manga serialization magazines/publishers, giving `search_manga`'s `magazines` filter an ID lookup ([e80346d](https://github.com/Grinv/mal-mcp/commit/e80346d)).
- Add `sort`/`preliminary`/`spoilers`/`sentiment`/`page` filters to `get_anime_reviews`/`get_manga_reviews` ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Surface `is_spoiler`/`is_preliminary`/`reactions` and episode/chapter progress on each review from those two tools ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add several new search filters to `search_anime`/`search_manga`: rating, score range, exclude-genres, letter, producers/magazines, dates, unapproved ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Let `type` accept multiple values at once on `search_anime`/`search_manga`/`get_top_anime`/`get_top_manga`, not just one ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add `rating` to `get_top_anime` ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add `filter`/`rating`/`unapproved`/`continuing`/`kids`/`order_by`/`sort` to `get_seasonal_anime`/`get_upcoming_season` ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add `kids`/`unapproved`/`page` to `get_anime_schedule` ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add `letter` to `search_characters`/`search_people`/`get_producers` ([488e8a5](https://github.com/Grinv/mal-mcp/commit/488e8a5)).
- Add `sfw_strict` alongside `sfw` on `search_anime`/`search_manga` and other list tools, to also exclude Ecchi-tagged shows ([e0b8b38](https://github.com/Grinv/mal-mcp/commit/e0b8b38)).
- Add `sfw`/`sfw_strict` to `get_top_anime`, `get_top_manga`, `get_random_anime`, and `get_random_manga` ([e0b8b38](https://github.com/Grinv/mal-mcp/commit/e0b8b38)).
- Add a privacy policy (`PRIVACY.md`) covering data handling and what the personal-list tools can read/change on your account ([d380b9a](https://github.com/Grinv/mal-mcp/commit/d380b9a)).
- Add a security policy (`SECURITY.md`) covering tool tiers, token storage, and credential redaction ([ffa2868](https://github.com/Grinv/mal-mcp/commit/ffa2868)).
- Add a custom icon for the MCPB submission: an original kawaii creature head in MyAnimeList's brand blue ([bf9d6ec](https://github.com/Grinv/mal-mcp/commit/bf9d6ec), [cfecd36](https://github.com/Grinv/mal-mcp/commit/cfecd36), [83eafd3](https://github.com/Grinv/mal-mcp/commit/83eafd3)).

### Changed

- Replace the read backend with Tenrai, a free, unofficial MyAnimeList mirror, after reliability problems with the previous one ([e2540ef](https://github.com/Grinv/mal-mcp/commit/e2540ef)).
- Rename the `JIKAN_BASE_URL`/`JIKAN_MIN_INTERVAL_MS` env vars to `TENRAI_BASE_URL`/`TENRAI_MIN_INTERVAL_MS` ([e2540ef](https://github.com/Grinv/mal-mcp/commit/e2540ef)).
- Raise every search/top/list tool's `limit` cap from 25 to 50, matching Tenrai's own per-page ceiling ([451aa4e](https://github.com/Grinv/mal-mcp/commit/451aa4e)).
- Raise runtime floor to Node ≥ 20.11 (was ≥ 20.3) ([cfd8cca](https://github.com/Grinv/mal-mcp/commit/cfd8cca)).
- Distinguish the `page` parameter description from the unbounded variant used by ranking tools ([09f65f1](https://github.com/Grinv/mal-mcp/commit/09f65f1)).

### Removed

- Remove `get_user_profile`/`get_user_favorites` — Tenrai has no `/users` endpoint, and the official API can't look up an arbitrary username ([e2540ef](https://github.com/Grinv/mal-mcp/commit/e2540ef)).

### Fixed

- Make `get_anime_reviews`/`get_manga_reviews`'s `limit` actually limit the results — Tenrai silently ignores its own `limit` param ([451aa4e](https://github.com/Grinv/mal-mcp/commit/451aa4e)).
- Accept `get_anime_schedule`'s extra day buckets and a few more real `search_anime`/`search_manga` sort fields the schemas previously rejected ([be9219f](https://github.com/Grinv/mal-mcp/commit/be9219f)).
- Reject `page` above 1000 on every tool except the four `get_top_*` ranking tools, matching Tenrai's real per-endpoint ceiling ([4e8febe](https://github.com/Grinv/mal-mcp/commit/4e8febe), [7622dee](https://github.com/Grinv/mal-mcp/commit/7622dee)).
- Make `get_anime_reviews`/`get_manga_reviews` backfill from later in the page instead of under-returning `limit` when an early review fails validation ([bb04202](https://github.com/Grinv/mal-mcp/commit/bb04202)).
- Stop `get_producer` from failing entirely when a producer's `established` date isn't a clean timestamp — that field is now just omitted instead ([a7d92cf](https://github.com/Grinv/mal-mcp/commit/a7d92cf)).
- Make README's and manifest.json's `docs/` links absolute so they still resolve from an installed extension, not just on GitHub ([2c51eec](https://github.com/Grinv/mal-mcp/commit/2c51eec)).
- Fix a 404'ing Privacy Policy link on npm (`PRIVACY.md` was missing from the published files) and shrink the `.mcpb` bundle to runtime-only files ([4580a74](https://github.com/Grinv/mal-mcp/commit/4580a74), [8e513f6](https://github.com/Grinv/mal-mcp/commit/8e513f6)).
- Fix the same 404 for the README's Security link (`SECURITY.md` was likewise missing from the published npm files) ([2c827bb](https://github.com/Grinv/mal-mcp/commit/2c827bb)).
- Reject a shaped response missing `mal_id` for characters, people, producers, genres, recommendations, staff, and personal-list items ([900aa45](https://github.com/Grinv/mal-mcp/commit/900aa45)).
- Reject a `get_seasons_list` entry missing `year`, instead of silently shipping one the caller can't pass to `get_seasonal_anime` ([acdf72d](https://github.com/Grinv/mal-mcp/commit/acdf72d)).
- Drop a single malformed entry (e.g. missing `mal_id`) from a list instead of failing the whole call ([354f6c8](https://github.com/Grinv/mal-mcp/commit/354f6c8), [ec4b032](https://github.com/Grinv/mal-mcp/commit/ec4b032)).
- Reject `MAL_OAUTH_PORT` values outside the valid TCP port range (1-65535) ([ab25e99](https://github.com/Grinv/mal-mcp/commit/ab25e99)).

### Security

- Redact `access_token`/`refresh_token`/`client_secret`/`client_id` in JSON-shaped (`"key":"value"`) log text, not just `key=value` ([59297f4](https://github.com/Grinv/mal-mcp/commit/59297f4)).

## [0.8.0] - 2026-07-29

### Added

- Let a 2026-07-28-era MCP client cache `tools/list`, `prompts/list`, and `server/discover` for an hour instead of treating them as immediately stale ([14fc657](https://github.com/Grinv/mal-mcp/commit/14fc657)).

### Changed

- Pin `@modelcontextprotocol/server`/`client` to the stable `2.0.0` release ([0341418](https://github.com/Grinv/mal-mcp/commit/0341418)).
- List all four of `get_top_manga`'s `filter` values in its description, not just two ([1458de2](https://github.com/Grinv/mal-mcp/commit/1458de2)).
- Cross-reference `get_seasonal_anime`/`get_upcoming_season` in both directions, not just one ([1458de2](https://github.com/Grinv/mal-mcp/commit/1458de2)).
- Clarify that only `get_character`'s `voice_actors` carry a `mal_id`; `get_anime_characters`'s are names only ([1458de2](https://github.com/Grinv/mal-mcp/commit/1458de2)).
- Cover the same-machine-but-busy-port case in `login_mal`'s description, not just remote/local ([1458de2](https://github.com/Grinv/mal-mcp/commit/1458de2)).
- State `get_my_anime_list`'s sort direction for `list_score`, `list_updated_at`, and `anime_title` ([1458de2](https://github.com/Grinv/mal-mcp/commit/1458de2)).
- Disclose that `broadcast` comes back empty during `search_anime`/`get_top_anime`/`get_seasonal_anime`/`get_upcoming_season`'s official-API fallback, matching the existing `themes`/`demographics` caveat ([b6cfc98](https://github.com/Grinv/mal-mcp/commit/b6cfc98)).

### Fixed

- Reject unknown/misspelled tool parameters instead of silently accepting them — on a mutation tool, this previously let a typo'd field ride along with a real one and apply unintentionally ([b078608](https://github.com/Grinv/mal-mcp/commit/b078608)).
- Surface `broadcast` (JST air time) in every anime summary, not just `get_anime`'s detailed view — `get_anime_schedule`'s own description promised it but the field was silently dropped ([bd42963](https://github.com/Grinv/mal-mcp/commit/bd42963)).
- Validate `search_anime`/`search_manga`'s `genres` parameter against its documented comma-separated-digits format instead of accepting any string and failing confusingly against the upstream API ([943f127](https://github.com/Grinv/mal-mcp/commit/943f127)).
- Reject calendar-invalid `start_date`/`finish_date` values (e.g. `2024-02-30`) instead of only checking the `YYYY-MM-DD` shape ([bf8f2cf](https://github.com/Grinv/mal-mcp/commit/bf8f2cf)).
- Reject whitespace-only search queries and usernames instead of sending them to the upstream API ([bf8f2cf](https://github.com/Grinv/mal-mcp/commit/bf8f2cf)).
- Advertise `get_anime_reviews`/`get_manga_reviews`'s default `limit` of 5 and `get_anime_schedule`'s default of 25 in the tool's own schema, so clients that read it directly (not just the description) see the default ([bf8f2cf](https://github.com/Grinv/mal-mcp/commit/bf8f2cf)).

## [0.7.3] - 2026-07-27

### Fixed

- Fix `get_anime_episodes` crashing with an unhelpful error, and skipping retry/fallback, when Jikan reports its own failure inside an HTTP 200 response ([4d253e9](https://github.com/Grinv/mal-mcp/commit/4d253e9)).
- Disclose that `delete_my_anime_list_item`/`delete_my_manga_list_item` report success even when the entry was never on the list ([684cd1a](https://github.com/Grinv/mal-mcp/commit/684cd1a)).
- Disclose that `search_anime`/`search_manga`'s official-API fallback can return unrelated results instead of empty for a no-match query ([684cd1a](https://github.com/Grinv/mal-mcp/commit/684cd1a)).
- Soften `get_person`'s description of voice-role ordering — the upstream API's own order isn't necessarily by prominence ([684cd1a](https://github.com/Grinv/mal-mcp/commit/684cd1a)).

## [0.7.2] - 2026-07-23

### Fixed

- Send an `Accept-Encoding: gzip, deflate, br` header on Jikan requests, working around an upstream bug (jikan-me/jikan#596) that 504s some routes without it ([91dd067](https://github.com/Grinv/mal-mcp/commit/91dd067)).
- Disclose that `get_manga_statistics` has no official-API fallback, unlike `get_anime_statistics` ([02a5f72](https://github.com/Grinv/mal-mcp/commit/02a5f72)).

## [0.7.1] - 2026-07-22

Everything below is one commit: [8474b7f](https://github.com/Grinv/mal-mcp/commit/8474b7f).

### Fixed

- Fix `get_anime_statistics`'s official-API fallback throwing a raw validation error instead of a result — the official API sends watch-status counts as numeric strings, which were passed through unconverted.
- `update_my_anime_status`/`update_my_manga_status` now reject a call with only `anime_id`/`manga_id` and no other field, instead of silently creating a `watching`/`reading` entry with MAL's defaults.

## [0.7.0] - 2026-07-22

Everything below is one commit: [4187549](https://github.com/Grinv/mal-mcp/commit/4187549).

### Added

- Add machine-readable `outputSchema`/`structuredContent` to every tool's response, alongside the existing text content, so clients can consume results without re-parsing JSON from text.
- The `recommend_similar` prompt now offers live title autocomplete as you type.

### Changed

- The `recommend_similar` prompt's `title` argument is now optional — if omitted, it asks which anime you mean instead of failing the call (some clients, e.g. Claude Code, don't prompt the user for a missing required argument).

### Removed

- Remove the MCP logging capability and `notifications/message` push; server logs are now stderr-only. Clients that called `logging/setLevel` or listened for log notifications will no longer receive them — check the server's stderr instead.

### Fixed

- Drop a single malformed item from a list response (search/top/seasonal/characters/people/producers/news/etc.) instead of failing the whole call, for both the Jikan and official-API-fallback backends.
- Fix `recommend_similar`'s prompt steps, which called `get_anime` optional despite requiring the score/genres only it provides.
- Disclose that `search_anime`/`search_manga`'s official-API fallback also enforces `sfw` client-side (matching the existing seasonal-fallback caveat) — a filtered page can come back shorter than `limit`.

## [0.6.0] - 2026-07-20

Everything below is one commit: [906cf76](https://github.com/Grinv/mal-mcp/commit/906cf76).

### Added

- `get_anime_recommendations`/`get_manga_recommendations` fall back to the official MAL API's own `recommendations` field (via `MAL_CLIENT_ID`, no OAuth needed) when Jikan fails, joining the existing search/top/seasonal fallback.
- `get_anime`/`get_manga` gain the same official-API fallback; it omits `producers`/`licensors`/`streaming`/`opening_themes`/`ending_themes`/`trailer`/`favorites`, which have no official-API equivalent.
- `get_anime_statistics` also falls back (watch-status counts only, no score distribution — the official API has no histogram field); `get_manga_statistics` has no official-API equivalent at all and stays Jikan-only.

### Changed

- Cross-reference `get_my_user_info`/`get_user_profile` and disclose that `get_my_user_info` has no manga statistics at all (the official API has no such field).

## [0.5.0] - 2026-07-18

Everything below is one commit: [e06eb9b](https://github.com/Grinv/mal-mcp/commit/e06eb9b).

### Added

- Add a `hidden_gems` prompt — surfaces highly-rated anime/manga that aren't widely known, alongside `recommend_similar`/`seasonal_overview`.

### Fixed

- Fix the `.mcpb` bundle's advertised tool list (`manifest.json`), which was missing 22 of the 45 tools since the v0.2.0/v0.3.0 expansions.
- Validate `get_my_user_info`/`get_my_anime_list`/`get_my_manga_list`/`update_my_anime_status`/`update_my_manga_status` responses against the expected shape, surfacing a clear error instead of forwarding a malformed upstream response as-is.

### Changed

- Disclose undisclosed caps/truncation (recommendations capped at 25, `get_person`'s voice roles capped at 50, reviews truncated to 1200 chars), the `search_anime`/`search_manga` fallback's dropped filters, `get_seasonal_anime`'s partial year/season behavior, and cross-reference `get_top_anime`/`get_top_manga` and `get_anime_characters` from tools they could be confused with.

## [0.4.1] - 2026-07-18

### Fixed

- Remove `get_anime_reviews`' dangling reference to a nonexistent `get_top_reviews` tool ([2041bb1](https://github.com/Grinv/mal-mcp/commit/2041bb1)).

### Changed

- Sharpen several tool descriptions — disclose hidden defaults (review/schedule limits, JST air times), add `get_manga`'s field list, and disambiguate `get_top_anime`/`get_top_manga`, `get_random_person`, `get_top_people`/`get_top_characters` and the five mylist tools from their siblings ([2041bb1](https://github.com/Grinv/mal-mcp/commit/2041bb1)).

## [0.4.0] - 2026-07-17

### Added

- `search_anime`/`search_manga`/`get_top_anime`/`get_top_manga`/`get_seasonal_anime`/`get_upcoming_season` fall back to the official MAL API (via `MAL_CLIENT_ID`, no OAuth needed) when Jikan's live pass-through fails, honoring `sfw` exclusion during the fallback; unchanged with no Client ID configured ([75af91f](https://github.com/Grinv/mal-mcp/commit/75af91f)).

### Changed

- Raise runtime floor to Node ≥ 20.3 (was ≥ 18) ([45b8954](https://github.com/Grinv/mal-mcp/commit/45b8954), [75af91f](https://github.com/Grinv/mal-mcp/commit/75af91f)).
- Surface the redacted upstream error detail (and, for the six fallback-eligible tools, a tip to set `MAL_CLIENT_ID`) in 5xx/network/timeout tool errors instead of a generic message ([75af91f](https://github.com/Grinv/mal-mcp/commit/75af91f)).

### Fixed

- Prevent `RateLimiter` from assuming `Date.now()` is always far from the `0` epoch, which could misfire near epoch ([45b8954](https://github.com/Grinv/mal-mcp/commit/45b8954)).

## [0.3.0] - 2026-07-09

### Added

- Add `login_mal`/`submit_mal_redirect` — one-click PKCE OAuth login, replacing the manual OAuth/`curl` dance ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- `login_mal` completes automatically via a localhost callback; on remote/headless hosts, paste the URL into `submit_mal_redirect` ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Evaluate auth capability live, so a token obtained mid-session unlocks the personal-list tools immediately ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- `get_my_anime_list`/`get_my_manga_list` now also return `priority`, `tags`, `comments` and rewatch/reread fields ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- `get_anime`/`get_manga` detail views now include `duration`, `broadcast`, `trailer`, theme songs and `licensors` ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Declare the MCP `logging` capability, mirroring stderr log lines to the client as `notifications/message` ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Publish to the official MCP Registry as `io.github.Grinv/mal-mcp` (npm + `.mcpb`) ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).

### Changed

- **BREAKING:** Drop `MAL_CLIENT_SECRET` — register the MAL app as type `other` instead of `web`; PKCE replaces the secret's role ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Personal-list setup is now just `MAL_CLIENT_ID` + `login_mal` ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Minify `dist/index.js` with no sourcemap (~620 KB) ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Dedupe concurrent `TtlCache` fetches for the same key into a single in-flight request ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).

### Fixed

- Prevent `dist/index.js` from crashing standalone (`ERR_MODULE_NOT_FOUND`) by inlining runtime deps instead of leaving them external ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).
- Prevent blank optional `.mcpb` fields from leaking as the literal `${user_config.x}` string instead of empty ([3fd2bbf](https://github.com/Grinv/mal-mcp/commit/3fd2bbf)).

## [0.2.0] - 2026-06-30

### Changed

- Enforce Jikan's sliding-window rate limits (3 req/s, 60 req/min) instead of only a minimum interval ([e64ea45](https://github.com/Grinv/mal-mcp/commit/e64ea45)).
- Surface Jikan's structured error `message` instead of a raw body slice; map status `304`/`405` to explicit error codes ([e64ea45](https://github.com/Grinv/mal-mcp/commit/e64ea45)).
- Serialize tool results' text mirror as compact JSON, reducing tokens ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- Surface a Jikan `score` of `0` ("no score yet") as absent instead of a literal `0` ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- State where to obtain `mal_id` in every id-based read tool's description ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).

### Added

- Add read tools (Jikan): genres, `get_anime_episodes`, and manga parity with anime (characters/recommendations/reviews) ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- Add character & people tools: `search_characters`/`get_character`, `search_people`/`get_person`, `get_anime_staff` ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- Add discovery & stats tools: `get_random_anime`/`get_random_manga`, `get_upcoming_season`, anime/manga statistics ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- Add `get_producers`, `get_top_people`/`get_top_characters` ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- Add `get_seasons_list`, `get_random_character`/`get_random_person`, `get_anime_news` ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).
- `update_my_anime_status`/`update_my_manga_status` now accept `priority`, `tags`, and rewatch/reread counts ([2944223](https://github.com/Grinv/mal-mcp/commit/2944223)).

## [0.1.2] - 2026-06-28

### Fixed

- Fix 0.1.1's failed npm publish (`E422`) by adding `repository` to `package.json`, which npm provenance requires ([73b4214](https://github.com/Grinv/mal-mcp/commit/73b4214)).

## [0.1.1] - 2026-06-28

No user-facing changes — docs and release-process updates only.

## [0.1.0] - 2026-06-28

### Added

- Initial release of the MyAnimeList MCP server ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add read tools backed by the public Jikan API (no credentials required): search, details, characters, recommendations, reviews, top/seasonal lists, schedule, user profile ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add personal-list tools backed by the official MyAnimeList API (require a user token): read/update/delete anime and manga list entries ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add prompts: `recommend_similar`, `seasonal_overview` ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add silent OAuth token refresh with on-disk persistence of the rotated refresh token ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add in-memory TTL caching, polite Jikan rate limiting, and retries with backoff ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).
- Add `.mcpb` bundle packaging and `server.json` metadata for the MCP Registry ([494d2c8](https://github.com/Grinv/mal-mcp/commit/494d2c8)).

[Unreleased]: https://github.com/Grinv/mal-mcp/compare/v0.12.0...HEAD
[0.12.0]: https://github.com/Grinv/mal-mcp/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Grinv/mal-mcp/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Grinv/mal-mcp/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/Grinv/mal-mcp/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/Grinv/mal-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Grinv/mal-mcp/compare/v0.7.3...v0.8.0
[0.7.3]: https://github.com/Grinv/mal-mcp/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/Grinv/mal-mcp/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/Grinv/mal-mcp/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Grinv/mal-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Grinv/mal-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Grinv/mal-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Grinv/mal-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Grinv/mal-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Grinv/mal-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Grinv/mal-mcp/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/Grinv/mal-mcp/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Grinv/mal-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Grinv/mal-mcp/releases/tag/v0.1.0
