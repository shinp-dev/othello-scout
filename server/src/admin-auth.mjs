import { HttpError, sql, utf8 } from "./io.mjs";

const sessionName = "__Host-scout_admin_session";
const sessionSeconds = 4 * 60 * 60;
// The Worker is on the Free CPU budget. A separate secret peppers the salted hash.
const passwordIterations = 10_000;
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
const unhex = value => Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
const randomHex = bytes => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const hmac = (key, usages) => crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, usages);
const tokenHash = async token => hex(await crypto.subtle.digest("SHA-256", utf8.encode(token)));
const validSecret = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validPassword = value => typeof value === "string" && value.length > 0 && value.length <= 512;

function requirePepper(env) {
  if (!validSecret(env.ADMIN_PASSWORD_PEPPER)) throw new HttpError(503, "管理画面の認証設定を確認してください");
  return unhex(env.ADMIN_PASSWORD_PEPPER);
}

function cookie(value, maxAge) {
  return sessionName + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + maxAge;
}

export async function matchesProcessorSecret(password, verifier) {
  if (!validSecret(verifier) || !validPassword(password)) return false;
  const key = await hmac(utf8.encode(password), ["verify"]);
  return crypto.subtle.verify("HMAC", key, unhex(verifier), utf8.encode("othello-scout/admin/v1"));
}

async function passwordBits(password, salt) {
  const key = await crypto.subtle.importKey("raw", utf8.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", salt: unhex(salt), iterations: passwordIterations, hash: "SHA-256" }, key, 256);
}

async function matchesPassword(password, stored, pepper) {
  const key = await hmac(pepper, ["verify"]);
  return crypto.subtle.verify("HMAC", key, unhex(stored.password_hash), await passwordBits(password, stored.salt));
}

async function makePassword(password, pepper) {
  const salt = randomHex(16);
  const key = await hmac(pepper, ["sign"]);
  const hash = hex(await crypto.subtle.sign("HMAC", key, await passwordBits(password, salt)));
  return { salt, hash };
}

async function limitAttempts(req, env, action) {
  const network = req.headers.get("CF-Connecting-IP") || "local";
  const { success } = await env.ADMIN_LOGIN_LIMITER.limit({ key: action + ":" + network });
  if (!success) throw new HttpError(429, "試行回数が多すぎます。1分ほど待ってからやり直してください。");
}

export async function adminSession(req, db) {
  const pair = (req.headers.get("Cookie") || "").split(/;\s*/).find(value => value.startsWith(sessionName + "="));
  const token = pair?.slice(sessionName.length + 1);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return sql(db, `SELECT s.token_hash, s.generation
    FROM admin_sessions s JOIN admin_password p ON p.id=1 AND p.generation=s.generation
    WHERE s.token_hash=? AND s.expires_at>?`, await tokenHash(token), Date.now()).first();
}

export async function logIn(req, env, body) {
  const pepper = requirePepper(env);
  await limitAttempts(req, env, "login");
  const password = body?.password;
  const denied = () => new HttpError(401, "IDまたはパスワードが違います。");
  if (body?.id !== "admin" || !validPassword(password)) throw denied();
  const db = env.DB;
  const stored = await db.prepare("SELECT salt,password_hash,generation FROM admin_password WHERE id=1").first();
  if (stored) {
    if (!await matchesPassword(password, stored, pepper)) throw denied();
  } else {
    if (!validSecret(env.ADMIN_VERIFIER)) throw new HttpError(503, "初回パスワードが設定されていません");
    if (!await matchesProcessorSecret(password, env.ADMIN_VERIFIER)) throw denied();
    const { salt, hash } = await makePassword(password, pepper);
    const inserted = await sql(db, `INSERT INTO admin_password (id,salt,password_hash,generation)
      VALUES (1,?,?,1) ON CONFLICT(id) DO NOTHING`, salt, hash).run();
    if (inserted.meta.changes !== 1) throw new HttpError(409, "ログインし直してください。");
  }

  const token = randomHex(32);
  const generation = stored?.generation ?? 1;
  const now = Date.now();
  const [, inserted] = await db.batch([
    sql(db, "DELETE FROM admin_sessions WHERE expires_at<=?", now),
    sql(db, `INSERT INTO admin_sessions(token_hash,generation,expires_at)
      SELECT ?,generation,? FROM admin_password WHERE id=1 AND generation=?`,
    await tokenHash(token), now + sessionSeconds * 1000, generation)
  ]);
  if (inserted.meta.changes !== 1) throw new HttpError(409, "パスワードが更新されました。ログインし直してください。");
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie(token, sessionSeconds) } });
}

export async function changePassword(req, env, session, body) {
  const current = body?.currentPassword;
  const next = body?.newPassword;
  if (!validPassword(current)) throw new HttpError(400, "現在のパスワードを入力してください。");
  const length = typeof next === "string" && next.length <= 256 ? [...next].length : 0;
  if (length < 15 || length > 128 || !next.trim()) {
    throw new HttpError(400, "新しいパスワードは15〜128文字で入力してください。");
  }
  if (next !== body.confirmation) throw new HttpError(400, "新しいパスワードと確認入力が一致しません。");
  if (next === current) throw new HttpError(400, "現在とは異なるパスワードを入力してください。");

  const pepper = requirePepper(env);
  await limitAttempts(req, env, "password");
  const db = env.DB;
  const stored = await sql(db, `SELECT salt,password_hash FROM admin_password
    WHERE id=1 AND generation=?`, session.generation).first();
  if (!stored) throw new HttpError(409, "ログインし直してください。");
  if (!await matchesPassword(current, stored, pepper)) throw new HttpError(403, "現在のパスワードが違います。");
  const { salt, hash } = await makePassword(next, pepper);
  const [updated] = await db.batch([
    sql(db, `UPDATE admin_password SET salt=?,password_hash=?,generation=generation+1
      WHERE id=1 AND generation=? AND EXISTS (
        SELECT 1 FROM admin_sessions WHERE token_hash=? AND generation=? AND expires_at>?
      )`, salt, hash, session.generation, session.token_hash, session.generation, Date.now()),
    db.prepare("DELETE FROM admin_sessions WHERE generation<>(SELECT generation FROM admin_password WHERE id=1)")
  ]);
  if (updated.meta.changes !== 1) throw new HttpError(409, "ログインし直してください。");
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie("", 0) } });
}

export async function logOut(db, session) {
  if (session) await sql(db, "DELETE FROM admin_sessions WHERE token_hash=?", session.token_hash).run();
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie("", 0) } });
}
