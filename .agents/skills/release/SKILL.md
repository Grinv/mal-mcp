---
name: release
description: Cut a release of mal-mcp — draft CHANGELOG entries, check docs/metadata consistency, then bump/tag/push. Use when asked to release, cut a version, or publish a new version of this package.
---

# Releasing

`package.json` is the **single source of truth** for the version. The npm
`version` lifecycle hook runs `scripts/sync-version.ts`, which propagates it to
`src/version.ts`, `manifest.json`, `server.json` (incl. the `.mcpb` release-asset
URL), **and `CHANGELOG.md`** — it renames `## [Unreleased]` to `## [<version>] -
<date>` and reopens a fresh, empty `## [Unreleased]` above it, rolling the
trailing compare-link block forward the same way; `version.test.ts` guards
that the derived files never drift, and unit-tests the CHANGELOG rename
directly (`renderChangelogRelease`). You do **not** need to rename the
heading yourself — don't hand-edit it back to `[Unreleased]` after running
`npm version`.

A `preversion` hook (`scripts/preversion-check.ts`) runs first — it's a
presence-only safety net, not a substitute for actually running the skill
below as a real judgment step. It runs two checks, in order:

- **Unpushed-tag race**: if the current `package.json` version already has a
  local git tag, it blocks unless that tag is also on `origin` — this is the
  exact race that once orphaned a version in a sibling repo (`npm version`
  run twice within minutes, the first tag/commit never pushed, silently
  buried under the second). The `git fetch` it runs is pinned to `LC_ALL=C`, so
  its "couldn't find remote ref" match holds on any locale. Push the dangling tag (`git push origin
vX.Y.Z`) or delete it if it was a mistake (`git tag -d vX.Y.Z`), then
  retry.
- **Empty changelog**: it blocks `npm version` if `CHANGELOG.md`'s
  `[Unreleased]` section is empty: run the `changelog-style` skill against
  the commits since the last tag first — it's what actually makes the
  entries short, self-describing, free of implementation detail, and linked
  to their commits; the hook only confirms _something_ is there, not that it
  follows that style. (Or re-run with `CONFIRM_EMPTY_CHANGELOG=1` if this
  release genuinely has no user-facing changes, e.g. a pure dependency
  bump.)

**When invoked as this skill**, run these as explicit steps, not optional —
don't rely on the `preversion` hook alone to catch a skipped one:

1. Invoke the `changelog-style` skill against the commits since the last tag;
   write/fix the `[Unreleased]` entries per its style rules (heading rename
   happens later, automatically — see above).
2. Run the `docs-consistency-check` skill.
3. Commit all of the above.
4. `npm version <patch|minor|major>` — preversion gate, then bumps + syncs
   every file (including the CHANGELOG rename) + commits `"release: vX.Y.Z"`
   - tags `vX.Y.Z`.
5. `git push --follow-tags` — pushing the tag triggers `.github/workflows/release.yml`.
   **Verify the tag actually reached the remote**: `git ls-remote --tags origin | grep vX.Y.Z`.
   `--follow-tags` only pushes **annotated** tags (`npm version`'s default) reachable
   from what's being pushed — if you ever re-tag by hand (e.g. `git tag -f vX.Y.Z
<commit>` to fix something before pushing), that recreates it as a lightweight
   tag, which `--follow-tags` silently skips; push it explicitly instead
   (`git push origin vX.Y.Z`) and re-verify with `git ls-remote`. (Confirmed
   live 2026-07-29: a `git tag -f` without `-a` produced exactly this silent
   no-op.)

The tag push (`v*`) runs the **Release** workflow. First the whole CI on the
tagged commit (`ci.yml` via `workflow_call`: test matrix, lint, coverage, audit);
its quality job builds `dist/` and packs the `.mcpb` as the `package` artifact.
Then the publish job, which holds the write/OIDC permissions but installs and
runs no dependency code (no `npm ci`, no build): it downloads that artifact →
tag-matches-version gate (the tag must equal `v<package.json version>`) →
`check:api` gate (15s per-request timeout; the script imports nothing) →
`npm publish` (OIDC trusted publishing,
with provenance — no token) → GitHub Release (after npm, so a failed publish
never leaves a Release for a version that isn't on npm) → wait until npm actually
serves the new version (up to 10 min; npm accepts a publish before it serves it, and
the registry's npm lookup 404s in that gap, which failed the v0.11.0 release on
its first attempt) → **publish to the official MCP Registry** (`mcp-publisher`,
GitHub OIDC; the binary is pinned to an exact version + verified SHA-256 rather
than `latest`). The workflow's CHANGELOG-extraction step fails loudly (not silently)
if it can't find a `## [<version>]` section, as a backstop if the heading rename
above is somehow bypassed. The `npm publish` step is itself pinned to an exact
verified-good npm version — no token — and is skipped without failing the job
if this version is already on npm, so a re-run after a partial failure doesn't
abort. Only an `E404` from `npm view` counts as "not published yet"; any other
`npm view` failure (network, auth, registry outage) fails the job. The `.mcpb` SHA-256 injection into `server.json` likewise fails loudly if
the injection didn't actually match a package, instead of silently leaving a
stale hash. Never hand-edit the version in the derived files; bump
`package.json` via `npm version` and let the hook sync the rest.

## MCP Registry

The server is listed at `registry.modelcontextprotocol.io` as
`io.github.Grinv/mal-mcp` (`server.json`), exposing **both** packages: the npm
package (`mal-mcp`, run via `npx`) and the `.mcpb` GitHub-release bundle.
Ownership is verified per package type:

- **npm** → the `mcpName` field in `package.json` must equal `server.json`'s `name`
  (guarded by `version.test.ts`). It ships in the published package, so it is
  set once and every release just works.
- **mcpb** → `server.json` needs the artifact's `fileSha256`. Because `.mcpb`
  (a zip) isn't byte-reproducible, the release workflow recomputes it from the
  just-packed bundle and injects it before `mcp-publisher publish` — no committed
  value is kept. The asset URL must contain "mcp" (it does).

The namespace `io.github.Grinv/*` is authorized by GitHub OIDC from this repo, so
no registry token/secret is needed. To publish manually instead:
`mcp-publisher login github && mcp-publisher publish`.

**Keep config in three places in sync.** A user-facing env var is declared in
`config.ts`'s `CREDENTIAL_ENV_VARS` (the source of truth — a `satisfies` clause
ties it to `EnvSchema`'s real keys, so a typo/rename fails `tsc --noEmit`),
`manifest.json` `user_config` (the `.mcpb` install form), and `server.json`
`packages[].environmentVariables` (the registry entry). When you add/rename/
remove a credential var, update `CREDENTIAL_ENV_VARS` plus the descriptor in
both JSON files — `version.test.ts` guards that all three agree (not just
`manifest.json` against `server.json`), so a mismatch fails a test instead of
only surfacing as a stale install form. Keep `server.json` descriptions ≤ 100
chars (registry schema cap). Purely internal tunables (timeouts, cache, rate
limits, `LOG_LEVEL`) stay env-only — they don't belong in `CREDENTIAL_ENV_VARS`
or in the install form/registry entry. `MAL_TOKEN_STORE`/`MAL_OAUTH_PORT` are
the same category (rare, advanced overrides) even though README documents them
in the main table alongside the credential vars — don't add them to
`CREDENTIAL_ENV_VARS`/`manifest.json`/`server.json` just because they're in
`config.ts`'s `EnvSchema`.
