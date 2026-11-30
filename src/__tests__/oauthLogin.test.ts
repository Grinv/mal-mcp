import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateVerifier,
  generateState,
  buildAuthorizeUrl,
  extractCode,
  extractState,
  escapeForCmd,
} from "../lib/oauthLogin.ts";
import { redact } from "../lib/errors.ts";

test("generateVerifier returns a 43-128 char unreserved string (PKCE)", () => {
  const v = generateVerifier();
  assert.ok(v.length >= 43 && v.length <= 128, `length ${v.length} out of range`);
  assert.match(v, /^[A-Za-z0-9\-._~]+$/); // base64url is a subset of unreserved
  assert.notEqual(v, generateVerifier()); // random each call
});

test("buildAuthorizeUrl uses PKCE plain with challenge == verifier", () => {
  const url = new URL(
    buildAuthorizeUrl({
      oauthBaseUrl: "https://myanimelist.net/v1/oauth2",
      clientId: "abc",
      redirectUri: "http://localhost:8080/callback",
      verifier: "VER123",
      state: "s",
    }),
  );
  assert.equal(url.pathname, "/v1/oauth2/authorize");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "abc");
  assert.equal(url.searchParams.get("code_challenge_method"), "plain");
  assert.equal(url.searchParams.get("code_challenge"), "VER123"); // plain → equals verifier
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:8080/callback");
  assert.equal(url.searchParams.get("state"), "s");
});

// Every way a code comes in is masked in logs, a bare-code paste too (docs/policies.md "Logs").
test("extractCode registers a bare code for masking", () => {
  const code = "bare-code-0123456789";
  extractCode(code);
  assert.ok(!redact(`exchange failed for ${code}`).includes(code));
});

test("extractCode handles a full redirect URL, a bare query, and a bare code", () => {
  assert.equal(extractCode("http://localhost:8080/callback?code=XYZ&state=s"), "XYZ");
  assert.equal(extractCode("?code=XYZ&state=s"), "XYZ");
  assert.equal(extractCode("XYZ"), "XYZ");
});

test("extractCode throws on an error redirect or a missing code", () => {
  assert.throws(() => extractCode("http://localhost:8080/callback?error=access_denied"), /denied/i);
  assert.throws(() => extractCode("http://localhost:8080/callback?state=s"), /no `code`/i);
});

test("generateState returns a random opaque token each call", () => {
  const s = generateState();
  assert.ok(s.length >= 16, `length ${s.length} too short`);
  assert.match(s, /^[A-Za-z0-9\-._~]+$/); // base64url is a subset of unreserved
  assert.notEqual(s, generateState()); // random each call
});

test("extractState reads state from a redirect/query, null from a bare code", () => {
  assert.equal(extractState("http://localhost:8080/callback?code=XYZ&state=abc"), "abc");
  assert.equal(extractState("?code=XYZ&state=abc"), "abc");
  assert.equal(extractState("XYZ"), null); // bare code carries no state
});

test("escapeForCmd keeps cmd.exe from cutting the authorize URL at its first &", () => {
  assert.equal(
    escapeForCmd("https://x/authorize?response_type=code&client_id=c&state=s"),
    "https://x/authorize?response_type=code^&client_id=c^&state=s",
  );
  assert.equal(escapeForCmd("a^b|c<d>e"), "a^^b^|c^<d^>e");
});
