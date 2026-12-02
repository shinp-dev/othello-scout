import { base64url, createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { HttpError, parseJson, readText, utf8 } from "./io.mjs";

const googleAuthorization = "https://accounts.google.com/o/oauth2/v2/auth";
const googleToken = "https://oauth2.googleapis.com/token";
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const flowCookie = "__Host-scout_google_flow";
const sessionCookie = "__Host-scout_admin";
const flowLifetime = 300;
const sessionLifetime = 4 * 60 * 60;
const randomToken = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
const googleIssuer = ["https://accounts.google.com", "accounts.google.com"];

export function googleConfig(value) {
  if (value === undefined) return null;
  try {
    const { clientId, clientSecret, email, origin, sessionKey } = JSON.parse(value);
    if (typeof clientId !== "string" || !/^[a-z0-9-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
        typeof clientSecret !== "string" || !clientSecret.trim() ||
        typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        typeof sessionKey !== "string" || !/^[a-f0-9]{64}$/i.test(sessionKey) ||
        new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) {
      throw new Error("invalid configuration");
    }
    return {
      clientId, clientSecret, email: email.toLowerCase(), origin,
      callback: origin + "/admin/auth/google/callback",
      key: Uint8Array.from(sessionKey.match(/../g), pair => parseInt(pair, 16))
    };
  } catch {
    throw new HttpError(503, "Googleログインの設定を確認してください");
  }
}

function cookie(name, value, age) {
  return name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + age;
}

function redirect(location, ...cookies) {
  const headers = new Headers({ Location: location });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

function readCookie(req, name) {
  const pair = (req.headers.get("Cookie") || "").split(/;\s*/).find(value => value.startsWith(name + "="));
  return pair?.slice(name.length + 1);
}

const audience = (config, purpose) => "othello-scout:" + purpose + ":" + config.clientId;

function sign(config, purpose, payload, lifetime) {
  return new SignJWT(payload).setProtectedHeader({ alg: "HS256" })
    .setIssuer(config.origin).setAudience(audience(config, purpose))
    .setIssuedAt().setExpirationTime(lifetime + "s").sign(config.key);
}

async function verifyCookie(req, config, purpose, name) {
  const token = readCookie(req, name);
  if (!token || token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, config.key, {
      algorithms: ["HS256"], issuer: config.origin,
      audience: audience(config, purpose), requiredClaims: ["exp", "iat"]
    });
    return payload;
  } catch {
    return null;
  }
}

export async function googleSession(req, config) {
  const session = await verifyCookie(req, config, "session", sessionCookie);
  return session?.email === config.email && typeof session.sub === "string" && session.sub.length > 0;
}

export async function beginGoogleLogin(config) {
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier))));
  const flow = await sign(config, "flow", { state, nonce, verifier }, flowLifetime);
  const url = new URL(googleAuthorization);
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.callback, response_type: "code",
    scope: "openid email", prompt: "select_account", state, nonce,
    code_challenge: challenge, code_challenge_method: "S256"
  }).toString();
  return redirect(url.href, cookie(flowCookie, flow, flowLifetime));
}

export async function completeGoogleLogin(req, url, config, tokenFetch = fetch, keys = googleKeys) {
  const clearFlow = cookie(flowCookie, "", 0);
  const flow = await verifyCookie(req, config, "flow", flowCookie);
  const code = url.searchParams.get("code");
  if (!flow || !code || !flow.state || !flow.nonce || !flow.verifier ||
      url.searchParams.get("state") !== flow.state || url.searchParams.has("error")) {
    return redirect("/admin/login?error=login", clearFlow);
  }

  try {
    const response = await tokenFetch(googleToken, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: config.clientId, client_secret: config.clientSecret,
        redirect_uri: config.callback, code_verifier: flow.verifier, grant_type: "authorization_code"
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      return redirect("/admin/login?error=login", clearFlow);
    }
    const { id_token: token } = parseJson(await readText(response, 24 * 1024));
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"], issuer: googleIssuer, audience: config.clientId,
      requiredClaims: ["exp", "iat", "sub", "nonce", "email", "email_verified"]
    });
    if (payload.nonce !== flow.nonce || typeof payload.sub !== "string" || !payload.sub ||
        ((payload.azp !== undefined || Array.isArray(payload.aud) && payload.aud.length > 1) &&
          payload.azp !== config.clientId)) {
      return redirect("/admin/login?error=login", clearFlow);
    }
    if (payload.email_verified !== true ||
        typeof payload.email !== "string" || payload.email.toLowerCase() !== config.email) {
      return redirect("/admin/login?error=account", clearFlow);
    }
    const session = await sign(config, "session", { sub: payload.sub, email: config.email }, sessionLifetime);
    return redirect("/admin", clearFlow, cookie(sessionCookie, session, sessionLifetime));
  } catch {
    return redirect("/admin/login?error=login", clearFlow);
  }
}

export function endGoogleLogin() {
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie(sessionCookie, "", 0) } });
}
