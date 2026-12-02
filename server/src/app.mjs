import { HttpError, parseJson, readText, param, utf8 } from "./io.mjs";
import { addNg, removeNg, setEnabled, settings, status } from "./collector.mjs";
import { launchRound } from "./rounds.mjs";
import { distributionRoute } from "./distribution.mjs";
import { beginGoogleLogin, completeGoogleLogin, endGoogleLogin, googleConfig, googleSession } from "./google-auth.mjs";
import { beginUpload, exportRaw, limits, publish, putPart, readPublishedPart } from "./transfer.mjs";

const json = (body, status = 200, headers) => Response.json(body, { status, headers });
const security = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

async function authorized(req, verifier, allowBasic) {
  if (typeof verifier !== "string" || !/^[a-f0-9]{64}$/.test(verifier)) return false;
  const auth = req.headers.get("Authorization") || "";
  if (auth.length > 2048) return false;
  let value;
  if (allowBasic && auth.startsWith("Basic ")) {
    try {
      const credential = atob(auth.slice(6));
      if (credential.startsWith("admin:")) value = credential.slice(6);
    } catch { return false; }
  } else if (auth.startsWith("Bearer ")) value = auth.slice(7);
  if (!value) return false;
  const key = await crypto.subtle.importKey("raw", utf8.encode(value), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const expected = Uint8Array.from(verifier.match(/../g), byte => parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", key, expected, utf8.encode("othello-scout/admin/v1"));
}

function checkAdminWrite(req, url) {
  const origin = req.headers.get("Origin");
  if (req.headers.get("X-Scout-Request") !== "admin" || (origin !== null && origin !== url.origin)) {
    throw new HttpError(403, "操作元を確認してください");
  }
}

const html = body => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
const css = body => new Response(body, { headers: { "Content-Type": "text/css; charset=utf-8" } });
const redirect = location => new Response(null, { status: 303, headers: { Location: location } });

async function route(req, env, assets) {
  const url = new URL(req.url);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    url.protocol = "https:";
    return new Response(null, { status: 308, headers: { Location: url.href } });
  }
  const path = url.pathname;
  if (req.method === "GET" && path === "/health") return json({ ok: true });
  if (env.DIST && req.method === "GET" && path.startsWith("/api/distribution/")) {
    const publicResult = await distributionRoute(req, env, url, true);
    if (publicResult) return publicResult;
  }
  const get = req.method === "GET";
  const adminPage = ["/", "/admin", "/admin/"].includes(path);
  const google = googleConfig(env.GOOGLE_ADMIN_AUTH);
  if (google) {
    // Authenticate browser visits with the Google session. API clients keep their Bearer credentials.
    const session = url.origin === google.origin && await googleSession(req, google);
    if (get && path === "/admin/style.css") return css(assets.css);
    if (url.origin === google.origin) {
      if (get && path === "/admin/login") {
        if (session) return redirect("/admin");
        const error = url.searchParams.get("error");
        const message = error === "account" ? "このGoogleアカウントは管理者として登録されていません。" :
          error === "login" ? "ログインを完了できませんでした。もう一度お試しください。" : "";
        return html(assets.login.replace("<!-- login-error -->", message ? '<p role="alert" class="error">' + message + '</p>' : ""));
      }
      if (get && path === "/admin/auth/google") return beginGoogleLogin(google);
      if (get && path === "/admin/auth/google/callback") return completeGoogleLogin(req, url, google);
      if (req.method === "POST" && path === "/admin/auth/logout") {
        checkAdminWrite(req, url);
        return endGoogleLogin();
      }
    }
    if (!session && !(path.startsWith("/api/") && await authorized(req, env.ADMIN_VERIFIER, false))) {
      if (get && adminPage) return redirect(google.origin + "/admin/login");
      return json({ error: "管理者としてログインしてください" }, 401);
    }
  } else {
    if (typeof env.ADMIN_VERIFIER !== "string" || !/^[a-f0-9]{64}$/.test(env.ADMIN_VERIFIER)) throw new HttpError(503, "管理者認証の設定が必要です");
    if (!await authorized(req, env.ADMIN_VERIFIER, true)) {
      return json({ error: "管理者認証が必要です" }, 401, { "WWW-Authenticate": 'Basic realm="Othello Scout", charset="UTF-8"' });
    }
  }
  if (get) {
    if (adminPage) return html(assets.html);
    if (path === "/admin/style.css") return css(assets.css);
    if (path === "/admin/app.js") return new Response(assets.js, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
    if (path === "/api/status") return json({ ...await status(env.DB, "quest", Date.now(), param(url, "ngOffset", 0)), limits, googleLogin: !!google });
    if (path === "/api/raw/export") return exportRaw(env.DB, url);
  } else {
    checkAdminWrite(req, url);
  }
  if (env.DIST && path.startsWith("/api/distribution/")) {
    const result = await distributionRoute(req, env, url);
    if (result) return result;
  }
  if (req.method === "POST" && path === "/api/collector/start") { await setEnabled(env.DB, "quest", true); return json({ enabled: true }); }
  if (req.method === "POST" && path === "/api/collector/stop") { await setEnabled(env.DB, "quest", false); return json({ enabled: false }); }
  if (req.method === "POST" && path === "/api/collector/run") return json(await launchRound(env.DB, "quest", "manual", env.COLLECT_QUEUE));
  if (path === "/api/collector/ng" && (req.method === "POST" || req.method === "DELETE")) {
    const player = parseJson(await readText(req, 2048))?.player;
    if (req.method === "POST") return json({ added: await addNg(env.DB, "quest", player) });
    return json({ ok: true, removed: await removeNg(env.DB, "quest", player) });
  }
  if (req.method === "PUT" && path === "/api/settings") {
    await settings(env.DB, "quest", parseJson(await readText(req, 2048)));
    return json({ ok: true });
  }
  if (env.DIST && path.startsWith("/api/uploads")) throw new HttpError(410, "旧アップロード方式は終了しました。最新版の整理ツールを使用してください");
  if (req.method === "POST" && path === "/api/uploads") return json(await beginUpload(env.DB, parseJson(await readText(req, 2048))));
  const match = /^\/api\/uploads\/([a-f0-9]{64})\/(part|publish)$/.exec(path);
  if (match) {
    const [, id, action] = match;
    if (action === "publish" && req.method === "POST") return json(await publish(env.DB, id));
    if (action === "part") {
      const offset = param(url, "offset", 0);
      if (get) return readPublishedPart(env.DB, id, offset);
      if (req.method === "PUT") return json(await putPart(env.DB, id, offset, req));
    }
  }
  throw new HttpError(404, "該当する操作がありません");
}

export async function handle(req, env, assets) {
  let res;
  try { res = await route(req, env, assets); }
  catch (e) {
    if (e instanceof HttpError) res = json({ error: e.message }, e.status);
    else {
      console.error("Scout request failed", e.name);
      res = json({ error: "データベースに接続できません。時間をおいて再実行してください" }, 503);
    }
  }
  for (const [name, value] of Object.entries(security)) res.headers.set(name, value);
  if (new URL(req.url).protocol === "https:") {
    res.headers.set("Strict-Transport-Security", "max-age=31536000");
  }
  return res;
}
