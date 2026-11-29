# Tool errors

A failed tool call follows the MCP spec: an `isError: true` result whose text
content explains the failure to the model, so it can correct itself. The same
failure is also attached for the client application as an
[RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details object in
the result's `_meta["io.github.Grinv.mal-mcp/problem"]`, never in
`structuredContent`, which MCP reserves for data matching the tool's
`outputSchema`.

```json
{
  "type": "https://github.com/Grinv/mal-mcp/blob/main/docs/errors.md#not_found",
  "title": "No matching resource was found",
  "detail": "No matching resource was found (404). The upstream said: \"Anime with ID 999999999 not found.\"",
  "retryable": false,
  "upstream_status": 404
}
```

- `type`: stable URI of the problem type, one of the sections below.
- `title`: fixed summary of the type.
- `detail`: this occurrence, as the model reads it (the result's text).
- `retryable`: whether the failure is transient, so the same call may succeed
  later. The server first retries a transient upstream failure itself, up to
  `HTTP_RETRIES` times (none when it is 0).
- `upstream_status`: the Tenrai/MyAnimeList HTTP status, when there was one.
  RFC 9457's own `status` member (the status of _this_ HTTP response) is not
  used, because MCP results have none.

The text never includes an error's raw upstream body or internal message: only
the upstream's own structured reason (redacted), this server's advice, and,
when it applies, a note that the official-API fallback failed too, that it
couldn't be used because MyAnimeList doesn't recognize `MAL_CLIENT_ID` (a
`400 "Invalid client id"`; a 403 is not read as that), or a tip that setting
`MAL_CLIENT_ID` would enable it.

Scope: every failure raised while a tool runs carries a problem. Arguments
that fail a tool's input schema are rejected by the MCP SDK before the tool
runs. That `isError` result carries the SDK's own text, which lists what is
wrong so the model can fix the call, and no problem object.

Outages: `rate_limited`, `server_error`, `network`, `timeout` and
`bad_response` mean the upstream couldn't answer, whatever `retryable` says.
Only for these may a read tool still answer: Tenrai's outage triggers the
official-API fallback when `MAL_CLIENT_ID` is set (see
[api-references.md](api-references.md)), and a cached read serves its last
copy if that expired no more than a day ago. Every other failure is the
upstream's real answer (a 404, a rejected token, a bad request) and is always
reported. The problem below is what you get when neither applies.

## Degraded results

A successful result says so when its data is degraded, in the data itself,
where the model reads it: an optional `notice` field on every tool's output
(in `structuredContent` and its text mirror), e.g. `"Tenrai was unavailable,
so this is a cached copy fetched 12 minutes ago."`. The client application
gets the same facts typed in `_meta`:

| `_meta` key                        | Value                | When                                                         |
| ---------------------------------- | -------------------- | ------------------------------------------------------------ |
| `io.github.Grinv.mal-mcp/fallback` | `true`               | the data came from the official-API fallback                 |
| `io.github.Grinv.mal-mcp/stale`    | `{"age_seconds": N}` | a cached copy stood in for an outage; N since it was fetched |
| `io.github.Grinv.mal-mcp/partial`  | `{"dropped": N}`     | N malformed upstream entries were left out                   |

A fallback answer is never cached. A cached result with dropped entries says
so on every hit, not just the first.

## unauthorized

MyAnimeList rejected the authorization: the access token is missing, expired or
revoked. When the stored refresh token itself was refused, `detail` says so:
only `login_mal` helps then. When MyAnimeList doesn't recognize
`MAL_CLIENT_ID` itself, `detail` says that instead: fix the Client ID —
logging in again would fail the same way, and a stored login is kept.
When the stored refresh token was issued under a different `MAL_CLIENT_ID`,
`detail` says that: set the Client ID it was issued for (the login is kept),
or run `login_mal` with this one. When other mal-mcp processes kept renewing
the shared login during the call, it is `retryable`: their newest login was
kept. Otherwise run `login_mal`, or (only before any token file exists) set
`MAL_CLIENT_ID` + `MAL_REFRESH_TOKEN`. See [auth.md](auth.md).

## forbidden

The token is valid but lacks access to this resource.

## not_found

No such anime, manga, character, person or list entry. Check the id.

## not_modified

The upstream answered a conditional request with 304 (content unchanged).

## rate_limited

The upstream is throttling requests (HTTP 429). Retry in a few seconds.

## server_error

The upstream failed (HTTP 5xx). Retry later.

## network

The upstream could not be reached. Check connectivity. (A client cancelling
the call is [cancelled](#cancelled), not this.)

## timeout

The upstream did not answer within `HTTP_TIMEOUT_MS` (headers and body).

## cancelled

The client cancelled the call (or disconnected). The MCP SDK sends no response
to a cancelled call, so this problem is never seen; it exists so a cancelled
call is never retried, sent to the official-API fallback, or covered by a
cached copy. Its pending Tenrai reads are aborted — a read other calls are
still waiting on (a cached read in flight) only once the last of them cancels
— and its place in the rate-limit queue is given up unused. A cancel never
abandons a request that changes state (a token refresh, a login exchange, a
list update): aborting one could lose state the server already committed (MAL
rotates the refresh token on every refresh). A timeout still ends any request,
so token requests wait 60 s rather than the usual `HTTP_TIMEOUT_MS`. A state-changing request whose call was cancelled before it was sent
(including a retry) isn't sent at all.

## bad_request

The upstream rejected the request as invalid (HTTP 400/405/422); `detail`
carries its reason when it sent one. Also used for a login step out of order
(e.g. `submit_mal_redirect` with no login in progress).

## bad_response

The upstream answered with a success status but a body that can't be used:
invalid JSON (e.g. a CDN or maintenance page), no data at all, or data that
doesn't match its expected shape (e.g. Tenrai changed a field's type, or sent a
negative count). Every response is checked where it comes in, before this
server touches it, so this is always the upstream's doing; a single malformed
entry in a list is left out instead (see [Degraded results](#degraded-results)),
and an unparseable display date is just omitted. A complete reply like that
won't change on an immediate retry, so `retryable` is false, but the API itself
wasn't reached, so it counts as an outage (see above). The full diagnostics,
naming the request path and the fields that failed, are in the server log
(stderr).

## unknown

Any other upstream status. The full diagnostics are in the server log
(stderr).

## internal

A bug in mal-mcp. The full error (stack and cause chain) is in the server log
on stderr; please report it. This includes a result that fails the tool's own
`outputSchema`: upstream data was already checked on arrival, so such a result
was built wrong here, and is never passed off as an upstream failure.

It is returned as a tool result with `isError`, not as a JSON-RPC error: it
originates while the tool runs, which the MCP spec says SHOULD be reported in
the result so the model sees the call failed. The reference TypeScript SDK
does the same.

## not_configured

The tool needs credentials that aren't set up: a MyAnimeList login for the
personal-list tools, or `MAL_CLIENT_ID` for `login_mal`. `detail` says why and
what to do: set `MAL_CLIENT_ID` first if it's missing; otherwise run
`login_mal` — for a first login, after MyAnimeList refused the saved refresh
token, or when the token file can't be read. See [auth.md](auth.md).

## invalid_arguments

Arguments that pass the input schema but can't work together, e.g.
`update_my_anime_status` with no field to update besides `anime_id`.
