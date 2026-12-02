import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { decodeJwt, generateKeyPair, SignJWT } from "jose";
import { handle } from "../src/app.mjs";
import { completeGoogleLogin, googleConfig, googleSession } from "../src/google-auth.mjs";

const origin = "https://scout.test";
const configJson = JSON.stringify({
  origin, email: "admin@example.test", clientId: "test.apps.googleusercontent.com",
  clientSecret: "test-only", sessionKey: "06".repeat(32)
});
const config = googleConfig(configJson);
const password = "processor-test";
const env = {
  GOOGLE_ADMIN_AUTH: configJson,
  ADMIN_VERIFIER: createHmac("sha256", password).update("othello-scout/admin/v1").digest("hex")
};
const assets = { login: "Google Login <!-- login-error -->", html: "Scout Admin", css: "style", js: "script" };
const api = (path, options) => handle(new Request(origin + path, options), env, assets);

test("Google sign-in replaces Basic for the dashboard and allows existing Bearer API clients", async () => {
  const headers = { Authorization: "Basic " + btoa("admin:" + password) };
  const page = await api("/admin", { headers });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("Location"), origin + "/admin/login");
  assert.match(await (await api("/admin/login")).text(), /Google Login/);
  const basicApi = await api("/api/status", { headers });
  assert.equal(basicApi.status, 401);
  assert.equal(basicApi.headers.get("WWW-Authenticate"), null);
  const bearer = { Authorization: "Bearer " + password };
  assert.equal((await api("/admin", { headers: bearer })).status, 303);
  // The caller reached the authenticated API router.
  assert.equal((await api("/api/unknown", { headers: bearer })).status, 404);
  assert.equal((await api("/health")).status, 200);
});

test("Google callback validates state, PKCE, token signature, verified allowlist and logout", async () => {
  const keys = await generateKeyPair("RS256");
  const start = await api("/admin/auth/google");
  assert.equal(start.status, 303);
  const signIn = new URL(start.headers.get("Location"));
  assert.equal(signIn.origin, "https://accounts.google.com");
  assert.equal(signIn.searchParams.get("scope"), "openid email");
  assert.equal(signIn.searchParams.get("code_challenge_method"), "S256");
  assert.equal(signIn.searchParams.get("redirect_uri"), config.callback);
  const setFlow = start.headers.getSetCookie()[0];
  assert.match(setFlow, /Secure; HttpOnly; SameSite=Lax/);
  const flow = setFlow.split(";")[0];
  const flowClaims = decodeJwt(flow.slice(flow.indexOf("=") + 1));
  async function callback({ claims = {}, aud = config.clientId, state = flowClaims.state, cookie = flow, key = keys.privateKey } = {}) {
    const token = await new SignJWT({
      email: config.email, email_verified: true, nonce: flowClaims.nonce, ...claims
    }).setProtectedHeader({ alg: "RS256" }).setIssuer("https://accounts.google.com").setAudience(aud)
      .setSubject("user-id").setIssuedAt().setExpirationTime("5m").sign(key);
    const url = new URL(config.callback + "?code=example&state=" + state);
    const req = new Request(url, { headers: { Cookie: cookie } });
    let exchanged = false;
    const result = await completeGoogleLogin(req, url, config, async (endpoint, init) => {
      exchanged = true;
      assert.equal(endpoint, "https://oauth2.googleapis.com/token");
      assert.equal(init.body.get("code_verifier"), flowClaims.verifier);
      assert.equal(init.body.get("redirect_uri"), config.callback);
      return Response.json({ id_token: token });
    }, keys.publicKey);
    return { result, exchanged };
  }
  const wrongState = await callback({ state: "wrong" });
  assert.equal(wrongState.exchanged, false);
  assert.equal(wrongState.result.headers.get("Location"), "/admin/login?error=login");
  for (const claims of [{ email: "other@example.test" }, { email_verified: false }]) {
    assert.equal((await callback({ claims })).result.headers.get("Location"), "/admin/login?error=account");
  }
  assert.equal((await callback({ aud: "another-app" })).result.headers.get("Location"), "/admin/login?error=login");
  assert.equal((await callback({ claims: { nonce: "wrong" } })).result.headers.get("Location"), "/admin/login?error=login");
  assert.equal((await callback({ aud: [config.clientId, "another-app"] })).result.headers.get("Location"), "/admin/login?error=login");
  const anotherKey = (await generateKeyPair("RS256")).privateKey;
  assert.equal((await callback({ key: anotherKey })).result.headers.get("Location"), "/admin/login?error=login");
  const { result } = await callback();
  assert.equal(result.headers.get("Location"), "/admin");
  const sessionCookie = result.headers.getSetCookie().find(s => s.startsWith("__Host-scout_admin="));
  assert.match(sessionCookie, /Secure; HttpOnly; SameSite=Lax; Max-Age=14400/);
  const headers = { Cookie: sessionCookie.split(";")[0] };
  assert.equal(await (await api("/admin", { headers })).text(), "Scout Admin");
  assert.equal(await googleSession(new Request(origin, { headers }), { ...config, email: "changed@example.test" }), false);
  assert.equal((await api("/admin/auth/logout", { method: "POST", headers })).status, 403);
  const logout = await api("/admin/auth/logout", { method: "POST", headers: { ...headers, "X-Scout-Request": "admin" } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
});
