// OAuth token lifecycle for the official MyAnimeList API: silent refresh (single-flight, so
// concurrent 401s don't each spend the same rotating refresh token) and the interactive
// login_mal/submit_mal_redirect PKCE flow. Split out of mal.ts, which composes an instance of
// this alongside its own personal-list CRUD operations — this class owns nothing about anime
// or manga, just "how do we get/keep a valid access token."
import { z } from "zod";
import { HttpClient } from "../lib/http.ts";
import { formBody } from "./httpClients.ts";
import { ApiError, secret, withHint } from "../lib/errors.ts";
import { callSignal, cancelledError, raceAbort } from "../lib/cancel.ts";
import { TokenStore, type TokenState } from "../lib/tokenStore.ts";
import {
  buildAuthorizeUrl,
  extractCode,
  extractState,
  generateState,
  generateVerifier,
  listenForCode,
  openBrowser,
} from "../lib/oauthLogin.ts";
import type { Logger } from "../lib/logger.ts";
import type { Config } from "../config.ts";

const REFRESH_SKEW_MS = 60_000;

// How long an unfinished interactive login stays open. Generous enough for a real person to find
// the browser tab, approve, and be redirected back; short enough that an abandoned attempt gives
// the port and the PKCE verifier back the same session rather than at process exit.
const LOGIN_TTL_MS = 10 * 60_000;

// What to save against: a login replaces any file; anything else passes its own read of the file
// just before (undefined: no file), so one read decides and there is no gap before the save.
type PersistOptions = { login: true } | { login?: false; stored: ReturnType<TokenStore["load"]> };

const NO_TOKENS: TokenState = { accessToken: "", refreshToken: "", expiresAt: 0 };

const UNUSABLE_STORE = "this build can't read the file there, and only login_mal replaces it";

// MAL always sends all three (live, logins and refreshes): one missing is a bad_response, never a
// pair that can't be refreshed or reads as expired (docs/policies.md "Unreadable response").
const TokenResponseSchema = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});

function isFresh(state: TokenState): boolean {
  return Boolean(state.accessToken) && state.expiresAt - REFRESH_SKEW_MS > Date.now();
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a token-endpoint error refuses the refresh token itself (see #doRefresh), and how:
 *  - "dead": RFC 6749's `invalid_grant`, or what MAL actually sends — `401 invalid_request`.
 *    MAL also answers any malformed request with `400 invalid_request`, which says nothing about
 *    the token, so for that code the status decides.
 *  - "other_client": MAL's same `401 invalid_request` for a live token issued under another
 *    Client ID; only its `hint` tells the two apart. The token still works with its own Client
 *    ID, so it is kept, like `invalid_client`.
 *  All captured live (fixtures/mal-live.json). */
function refusedRefreshToken(err: ApiError): "dead" | "other_client" | undefined {
  if (err.upstreamError === "invalid_grant") return "dead";
  if (err.upstreamError !== "invalid_request" || err.status !== 401) return undefined;
  // Hint or message: erring this way keeps a token, the other way wipes a live one.
  const said = `${err.upstreamHint ?? ""} ${err.upstreamReason ?? ""}`;
  return /not linked to client/i.test(said) ? "other_client" : "dead";
}

// A token request is never abandoned on a cancel (lib/http.ts), but a timeout still ends it — and
// MAL may already have issued the new pair by then, which a timeout would lose. A slow
// answer is the lesser evil, so token requests wait at least this long (or HTTP_TIMEOUT_MS, if
// set higher).
const TOKEN_TIMEOUT_MS = 60_000;

/** Why the personal-list tools are or aren't usable (MalAuthManager.loginState). */
export type LoginState =
  "ready" | "no_client_id" | "not_logged_in" | "logged_out" | "store_unusable";
export class MalAuthManager {
  readonly #oauth: HttpClient;
  readonly #tokenTimeoutMs: number;
  readonly #oauthBaseUrl: string;
  readonly #oauthPort: number;
  readonly #auth: Config["auth"];
  readonly #logger: Logger;
  readonly #store: TokenStore | undefined;
  // The tokens in use. The store file is the source of truth, shared by every server process (one
  // per MCP client): #sync() reads it before each use and takes a pair another process saved, so
  // #state is its cache, plus the only copy when nothing can be saved (no store, a failed save, a
  // file this build can't read). Env credentials only seed it when there is no file yet.
  // #state is only ever replaced, never mutated, so "replaced while a request was in flight" is
  // an identity check.
  #state: TokenState;
  // The access token the store held when we last read or wrote it: a different one there means
  // another process saved since (its refresh, or a new login).
  #storeAccessToken: string | undefined;
  // Single-flight: dedupe concurrent refreshes so parallel 401s don't each spend
  // the (rotating) refresh token and clobber each other.
  #refreshing: Promise<string> | undefined;
  // In-progress interactive login (login_mal): the PKCE verifier + redirect URI
  // awaiting a code, and the localhost listener (if one could be bound).
  #pendingLogin: { verifier: string; redirectUri: string; state: string; seq: number } | undefined;
  // Logins are numbered as they start: a slow exchange of an older one must not replace a newer
  // login that already finished.
  #loginsStarted = 0;
  #loginFinished = 0;
  #loginServer: { close: () => void } | undefined;
  #loginExpiry: ReturnType<typeof setTimeout> | undefined;
  // The code exchange in flight or done for the current login. The same redirect can arrive twice
  // (the listener plus a manual paste, or a browser reload), and a code is single-use: a second
  // exchange would fail and report an error for a login that worked.
  #exchange: { code: string; done: Promise<string | undefined> } | undefined;

  constructor(config: Config, logger: Logger, store?: TokenStore) {
    this.#auth = config.auth;
    this.#logger = logger;
    this.#store = store;
    this.#oauth = new HttpClient({
      baseUrl: config.malOauthBaseUrl,
      logger,
      timeoutMs: config.httpTimeoutMs,
      retries: config.httpRetries,
      credential: "client_id",
    });
    this.#tokenTimeoutMs = Math.max(TOKEN_TIMEOUT_MS, config.httpTimeoutMs);
    this.#oauthBaseUrl = config.malOauthBaseUrl;
    this.#oauthPort = config.oauthPort;

    secret(this.#auth.clientId, this.#auth.accessToken, this.#auth.refreshToken);
    // The env tokens only start a store that doesn't exist yet. Every refresh issues a new pair, so
    // from then on the store holds the newest login and the env an older one (MAL doesn't revoke
    // it today, but may). The store owns the tokens — also once it is empty ("logged out" after
    // a rejected refresh) or unusable (a file this build can't read): reading the env again then
    // would replay a token MAL rejected, and the next save would overwrite a file another build
    // can still read.
    const loaded = store?.load();
    const stored = loaded === "unusable" ? undefined : loaded;
    this.#storeAccessToken = stored?.accessToken;
    if (loaded === undefined) {
      this.#state = {
        accessToken: this.#auth.accessToken ?? "",
        refreshToken: this.#auth.refreshToken ?? "",
        // Unknown expiry for an env-provided token: trust it until a 401.
        expiresAt: this.#auth.accessToken ? Number.POSITIVE_INFINITY : 0,
      };
    } else {
      this.#state = stored ?? NO_TOKENS;
      if (!this.#state.accessToken && !this.#state.refreshToken) {
        if (this.#auth.refreshToken || this.#auth.accessToken) {
          logger.warn(
            `MAL_REFRESH_TOKEN/MAL_ACCESS_TOKEN are not used: ${store!.path} holds no usable ` +
              "token. Run login_mal, or stop the servers and delete that file to start from the env " +
              "tokens again.",
          );
        }
      }
    }
  }

  /** Whether the personal-list tools are usable right now, and if not, why — a fact, so the tool
   *  can say what to do about it (tools/mylist.ts). Computed live (not a static config snapshot)
   *  so a token obtained via login_mal during this session, or loaded from the token store,
   *  counts immediately. */
  loginState(): LoginState {
    const stored = this.#store?.load();
    this.#sync(stored);
    if (this.#state.accessToken || this.#canRefresh()) return "ready";
    if (!this.#auth.clientId) return "no_client_id";
    if (stored === "unusable") return "store_unusable";
    // A store file with no usable token is one a dead-token verdict emptied (#doRefresh): the
    // only save of an empty state.
    return stored ? "logged_out" : "not_logged_in";
  }

  // Can we silently refresh? A client id plus the state's own refresh token. The client secret
  // is optional (public PKCE client).
  #canRefresh(): boolean {
    return Boolean(this.#auth.clientId && this.#refreshToken());
  }

  /** The state's refresh token, never the env one: a token MAL rejected, cleared from the state,
   *  must not fall back to an env copy that is older or rejected too. The env token only seeds
   *  #state at start. */
  #refreshToken(): string | undefined {
    return this.#state.refreshToken || undefined;
  }

  #hasFreshAccessToken(): boolean {
    return isFresh(this.#state);
  }

  /** Take over the pair another server process saved since we last read or wrote the store:
   *  the newer save wins. Every save is a pair that works (a login or refresh, both issued for
   *  30 days) or an emptied store (a dead verdict, nothing to take over), so the newer save is
   *  the one to use; a pair that went stale in the file is still the newest, and gets refreshed.
   *  Returns whether #state was replaced. */
  #sync(stored: ReturnType<TokenStore["load"]>): boolean {
    if (typeof stored !== "object" || !stored.accessToken) return false;
    if (stored.accessToken === this.#storeAccessToken) return false;
    this.#state = stored;
    this.#storeAccessToken = stored.accessToken;
    return true;
  }

  #syncStore(): boolean {
    return this.#sync(this.#store?.load());
  }

  /** Save the token state; returns why it failed. Never throws: a failed write must not turn a
   *  successful refresh or login into an error (the tokens are valid and in memory). What a
   *  failure means depends on what was saved, so the caller words it. */
  #persist(opts: PersistOptions): string | undefined {
    if (!this.#store) return undefined;
    // A file this build can't read may be another build's live tokens: only a login replaces it.
    if (!opts.login && opts.stored === "unusable") return UNUSABLE_STORE;
    try {
      this.#store.save(this.#state);
      this.#storeAccessToken = this.#state.accessToken;
      return undefined;
    } catch (err) {
      return errMsg(err);
    }
  }

  /** Save a working pair. A failure is logged and returned for login to show: the tokens work
   *  for now, but won't survive a restart. */
  #savePair(opts: PersistOptions): string | undefined {
    const failure = this.#persist(opts);
    if (!failure) return undefined;
    const warning =
      `Could not save the MyAnimeList token to ${this.#store?.path} (${failure}); ` +
      "it works for now but will be lost when the server restarts.";
    this.#logger.warn(warning);
    return warning;
  }

  /** Run `fn` with a valid access token, refreshing once on 401 if possible. */
  async withAuth<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.#ensureAccessToken();
    try {
      return await fn(token);
    } catch (err) {
      if (err instanceof ApiError && err.code === "unauthorized") {
        // Another call, or another process, may already have refreshed while this request was in
        // flight (the single-flight in #refresh() only coalesces *overlapping* refreshes): retry
        // with whatever token is current before spending another round trip.
        this.#syncStore();
        const current = this.#state.accessToken;
        if (current && current !== token) return await fn(current);
        if (this.#canRefresh()) {
          this.#logger.info("access token rejected; attempting silent refresh");
          return await fn(await this.#refresh());
        }
      }
      throw err;
    }
  }

  async #ensureAccessToken(): Promise<string> {
    // A refresh in flight means the current token is on its way out (expired, or MAL just
    // answered 401 to it): wait for the new one instead of sending the old one again.
    if (this.#refreshing) return this.#refresh();
    this.#syncStore();
    if (this.#hasFreshAccessToken()) return this.#state.accessToken;
    if (this.#canRefresh()) return this.#refresh();
    if (this.#state.accessToken) return this.#state.accessToken;
    throw new ApiError({
      code: "unauthorized",
      message: "No MyAnimeList access token configured",
    });
  }

  #refresh(): Promise<string> {
    const signal = callSignal.getStore();
    // A caller that already cancelled starts nothing (a refresh rotates the token).
    if (signal?.aborted) return Promise.reject(cancelledError());
    // Coalesce concurrent refreshes into one in-flight request.
    // Shared by every waiting call, so it runs under no caller's signal (lib/cancel.ts).
    this.#refreshing ??= callSignal
      .run(undefined, () => this.#doRefresh())
      .finally(() => {
        this.#refreshing = undefined;
      });
    // The refresh itself always runs to its end (a POST; others may wait on it too), but a
    // caller that cancelled stops waiting for it.
    return raceAbort(this.#refreshing, signal);
  }

  async #doRefresh(): Promise<string> {
    // Another process sharing the store may have refreshed already; its token is as good as ours.
    if (this.#syncStore() && this.#hasFreshAccessToken()) return this.#state.accessToken;
    const refreshToken = this.#refreshToken();
    // A different #state object later means a login landed meanwhile (checked below).
    const before = this.#state;
    if (!this.#auth.clientId || !refreshToken) {
      throw new ApiError({
        code: "unauthorized",
        message: "Cannot refresh: missing client id or refresh token",
      });
    }
    // Public (secret-less) PKCE client → no client_secret in the request.
    const body = formBody({
      grant_type: "refresh_token",
      client_id: this.#auth.clientId,
      refresh_token: refreshToken,
    });
    let outcome: { res: z.output<typeof TokenResponseSchema> } | { err: ApiError };
    try {
      const res = await this.#tokenRequest(body);
      secret(res.access_token, res.refresh_token);
      outcome = { res };
    } catch (err) {
      // Not an ApiError: our own bug, which must surface whatever else happened meanwhile.
      if (!(err instanceof ApiError)) throw err;
      outcome = { err };
    }
    // A newer state replaced the one this request sent while it was in flight — a login here, or
    // a pair another process saved that a call read meanwhile — so it wins and answers, whatever
    // became of this refresh (possibly another account's; never empty: logins and #sync only
    // ever set a pair with an access token).
    if (this.#state !== before) return this.#state.accessToken;
    if ("err" in outcome) return this.#refreshFailed(outcome.err, refreshToken);
    // Compare before writing: another process may have saved a newer pair while this request was
    // in flight — its refresh of the same login (MAL accepts both), or a login, maybe another
    // account. The newer save wins (#sync) and answers this call, as an in-process login does:
    // saving ours over it would undo that login for every process. Optimistic, not atomic (fs
    // has no compare-and-swap, Node no cross-process lock); the window is this read to the save.
    const stored = this.#store?.load();
    if (this.#sync(stored)) {
      this.#logger.info(
        "another server process saved a MyAnimeList token pair during this refresh (its refresh, " +
          "or a new login); using that one",
      );
      return this.#state.accessToken;
    }
    this.#state = {
      accessToken: outcome.res.access_token,
      refreshToken: outcome.res.refresh_token,
      expiresAt: Date.now() + outcome.res.expires_in * 1000,
    };
    this.#savePair({ stored });
    this.#logger.info("refreshed MyAnimeList access token");
    return this.#state.accessToken;
  }

  /** A refresh MAL answered with an error. Only a refused refresh token is restated
   *  (refusedRefreshToken). Anything else says nothing about the token, and discarding it would
   *  log the user out: an outage (a 5xx, a dropped connection, a 200 whose body isn't a token) or
   *  `invalid_client` (a wrong MAL_CLIENT_ID — fix the env var and the stored token still
   *  works). */
  async #refreshFailed(err: ApiError, sent: string): Promise<string> {
    const refused = refusedRefreshToken(err);
    if (!refused) throw err;
    // A refresh token another process used a moment earlier may be refused (OAuth lets a server
    // revoke a used one; MAL doesn't today, checked live, but nothing promises it); and one
    // using the right Client ID may have logged in since. A pair saved meanwhile is the newer save
    // (#sync): carry on with it.
    const stored = this.#store?.load();
    if (this.#sync(stored)) return this.#state.accessToken;
    if (refused === "other_client") {
      this.#logger.warn(
        `MyAnimeList refused the refresh token for this MAL_CLIENT_ID: ${err.message}`,
      );
      throw withHint(err, "refresh_token_other_client");
    }
    // Drop the dead token so the next personal-list call fails fast with the same advice instead
    // of replaying this exchange against MAL every time (nothing re-supplies it, not even a
    // restart: the emptied store owns the tokens, see the constructor; #refreshToken reads only
    // the state). Logged: it ends the login, and where the refused login may still be found.
    // The file may hold another pair than the refused one (our save of a newer pair failed
    // earlier): not this verdict's to end — carry on with it, as a restart would (bounded: its
    // own refusal finds it in the file and ends there).
    if (typeof stored === "object" && stored.refreshToken && stored.refreshToken !== sent) {
      this.#state = stored;
      this.#logger.warn(
        `MyAnimeList rejected the refresh token (${err.message}); using the other pair in ` +
          `${this.#store?.path}`,
      );
      // Refreshed, not trusted: we already spent its refresh token, and its access token may be
      // as dead as ours (a revoked app); a refusal here gives the call the verdict's advice.
      return this.#doRefresh();
    }
    this.#state = NO_TOKENS;
    const failure = this.#persist({ stored });
    // The env tokens are named only when they are the refused login: a restart with no token file
    // seeds from them again. (An env access token goes with it: same login, and it would read as
    // ready.)
    const env =
      sent === this.#auth.refreshToken
        ? ["MAL_REFRESH_TOKEN", ...(this.#auth.accessToken ? ["MAL_ACCESS_TOKEN"] : [])].join(
            " and ",
          )
        : undefined;
    const where = !this.#store
      ? `nothing is stored${env ? `, so a restart seeds from ${env} again: remove it` : ""}`
      : stored === "unusable"
        ? `left ${this.#store.path} as it is (${UNUSABLE_STORE})`
        : failure
          ? `could not save that to ${this.#store.path} (${failure}), so a restart may send the ` +
            `refused token again: remove it from that file (if it still holds it)` +
            (env ? ` and from ${env}` : "")
          : `cleared ${this.#store.path}`;
    this.#logger.warn(
      `MyAnimeList rejected the refresh token (${err.message}); ${where}. Run login_mal.`,
    );
    // MAL's verdict reaches the agent as "The request was rejected as invalid" — no hint that
    // re-authorizing is the fix — so restate it as `unauthorized`, which carries the login_mal
    // guidance.
    throw new ApiError({
      code: "unauthorized",
      message:
        "MyAnimeList rejected the stored refresh token; it has expired or been revoked. " +
        "Run the login_mal tool to re-authorize.",
      upstreamReason: err.upstreamReason,
      hint: "refresh_token_rejected",
      cause: err,
    });
  }

  // ---- interactive login (login_mal / submit_mal_redirect) -----------------

  /** The localhost Redirect URI the MAL app must be registered with. */
  get redirectUri(): string {
    return `http://localhost:${this.#oauthPort}/callback`;
  }

  /** Whether a login can start at all: login_mal needs the MAL API app's Client ID. */
  hasClientId(): boolean {
    return Boolean(this.#auth.clientId);
  }

  /** Begin an interactive OAuth login and return the authorize URL for the user
   *  to open. Best-effort, so it works in every environment: it also starts a
   *  localhost listener (auto-completes when the browser is on the same machine)
   *  and tries to open the browser. When the browser is remote/headless, the
   *  user finishes by pasting the redirected URL into {@link submitRedirect}. */
  async startLogin(options: { open?: (url: string) => void } = {}): Promise<{
    authorizeUrl: string;
    redirectUri: string;
    listening: boolean;
  }> {
    if (!this.#auth.clientId) {
      throw new ApiError({ code: "unauthorized", message: "Set MAL_CLIENT_ID before login." });
    }
    this.#abandonPendingLogin(); // supersede any prior pending login
    this.#exchange = undefined;

    const verifier = generateVerifier();
    secret(verifier);
    const state = generateState();
    const redirectUri = this.redirectUri;
    const pending = { verifier, redirectUri, state, seq: ++this.#loginsStarted };
    this.#pendingLogin = pending;
    const authorizeUrl = buildAuthorizeUrl({
      oauthBaseUrl: this.#oauthBaseUrl,
      clientId: this.#auth.clientId,
      redirectUri,
      verifier,
      state,
    });

    let listening = false;
    try {
      this.#loginServer = await listenForCode({
        port: this.#oauthPort,
        path: "/callback",
        onCode: async (code, returnedState) => {
          try {
            return await this.#completeWithCode(code, returnedState);
          } catch (err) {
            this.#logger.warn(`login_mal callback exchange failed: ${errMsg(err)}`);
            throw err;
          }
        },
        onDenied: (error, returnedState) => {
          if (this.#pendingLogin !== pending || returnedState !== state) return;
          this.#logger.info(`login_mal: authorization denied (${error})`);
          this.#abandonPendingLogin();
        },
      });
      listening = true;
    } catch (err) {
      // Port busy / can't bind → user completes via submit_mal_redirect instead.
      this.#logger.info(`login_mal: local callback unavailable (${errMsg(err)}); use manual paste`);
    }
    // Armed with or without a listener: otherwise the verifier of a login nobody finishes stays in
    // memory until the next login_mal.
    this.#armLoginExpiry();

    (options.open ?? openBrowser)(authorizeUrl);
    return { authorizeUrl, redirectUri, listening };
  }

  /** Finish an interactive login from the redirected URL (or bare code) the user
   *  pasted back — the remote/headless path. Resolves to a warning when the token
   *  works but could not be saved. */
  async submitRedirect(redirect: string): Promise<string | undefined> {
    return this.#completeWithCode(extractCode(redirect), extractState(redirect));
  }

  #completeWithCode(code: string, returnedState: string | null): Promise<string | undefined> {
    // The listener and a manual paste can both deliver this code; share the one exchange.
    if (this.#exchange?.code === code) return this.#exchange.done;
    const pending = this.#pendingLogin;
    if (!pending) {
      return Promise.reject(
        new ApiError({
          code: "bad_request",
          message: "No login in progress; run login_mal first.",
          hint: "no_login_in_progress",
        }),
      );
    }
    // CSRF / authorization-code-injection guard: MAL echoes back the `state` we
    // sent, so a present-but-mismatched state means this isn't the redirect we
    // initiated — reject it. A bare-code paste carries no state to check; there the
    // per-login PKCE code_verifier (unknown to any third party) is the protection.
    if (returnedState !== null && returnedState !== pending.state) {
      return Promise.reject(
        new ApiError({
          code: "bad_request",
          message: "OAuth state mismatch; ignoring this redirect.",
          hint: "oauth_state_mismatch",
        }),
      );
    }
    const done = this.#exchangeCode(code, pending);
    const exchange = { code, done };
    this.#exchange = exchange;
    // A failed exchange (timeout, 5xx) mustn't be replayed to a retry of the same paste; if MAL
    // did spend the code, the retry gets MAL's own answer.
    done.catch(() => {
      if (this.#exchange === exchange) this.#exchange = undefined;
    });
    return done;
  }

  // Exchange an authorization code for tokens (public PKCE client → no secret),
  // persist them, and clear the pending-login state.
  /** POST to MAL's token endpoint (a refresh or a login code). A wrong MAL_CLIENT_ID comes back
   *  as `invalid_client`, which result.ts turns into its hint from the error's facts. */
  #tokenRequest(body: string): Promise<z.output<typeof TokenResponseSchema>> {
    return this.#oauth.requestJson("token", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      retries: 0,
      timeoutMs: this.#tokenTimeoutMs,
      schema: TokenResponseSchema,
    });
  }

  async #exchangeCode(
    code: string,
    pending: { verifier: string; redirectUri: string; seq: number },
  ): Promise<string | undefined> {
    const body = formBody({
      grant_type: "authorization_code",
      client_id: this.#auth.clientId,
      code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
    });
    const res = await this.#tokenRequest(body);
    secret(res.access_token, res.refresh_token);
    // An error, not the warning channel (that one means "logged in, but not saved").
    if (this.#loginFinished > pending.seq) {
      this.#logger.info("login_mal: a newer login finished first; this older one was not used");
      throw new ApiError({
        code: "bad_request",
        message: "A newer login_mal finished first; this older one was not used.",
        hint: "login_superseded",
      });
    }
    this.#loginFinished = pending.seq;
    this.#state = {
      accessToken: res.access_token,
      refreshToken: res.refresh_token,
      expiresAt: Date.now() + res.expires_in * 1000,
    };
    const warning = this.#savePair({ login: true });
    // A newer login_mal may have started while this exchange was in flight. The token is good
    // either way, but that login's listener and verifier are not ours to close.
    if (this.#pendingLogin === pending) this.#abandonPendingLogin();
    this.#logger.info("login_mal: obtained a MyAnimeList token");
    return warning;
  }

  /** Give up on an unfinished login after LOGIN_TTL_MS. Without this an abandoned login (the user
   *  just closes the tab) leaves the localhost listener holding port 8080 and the PKCE verifier
   *  in memory for the lifetime of the process, since nothing else ever clears either. The timer
   *  is unref'd so it never keeps the process alive on its own. */
  #armLoginExpiry(): void {
    clearTimeout(this.#loginExpiry);
    this.#loginExpiry = setTimeout(() => {
      if (!this.#pendingLogin) return;
      this.#logger.info("login_mal: no redirect received in time; closing the local callback");
      this.#abandonPendingLogin();
    }, LOGIN_TTL_MS);
    this.#loginExpiry.unref?.();
  }

  #abandonPendingLogin(): void {
    clearTimeout(this.#loginExpiry);
    this.#loginExpiry = undefined;
    this.#pendingLogin = undefined;
    this.#loginServer?.close();
    this.#loginServer = undefined;
  }
}
