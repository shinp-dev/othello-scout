import { beforeEach, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { getPlatformProxy } from "wrangler";
import { handle } from "../src/app.mjs";
import { tick, setEnabled, settings, status } from "../src/collector.mjs";
import { enqueueRound, launchRound } from "../src/rounds.mjs";
import { digest } from "../src/transfer.mjs";
import { HttpError } from "../src/io.mjs";
import { QuestTargetUnavailable } from "../src/quest.mjs";

const migration = await readFile(new URL("../migrations/0001_raw_collector.sql", import.meta.url), "utf8");
const batchMigration = await readFile(new URL("../migrations/0002_collector_batch.sql", import.meta.url), "utf8");
const roundMigration = await readFile(new URL("../migrations/0003_collector_rounds.sql", import.meta.url), "utf8");
const ngMigration = await readFile(new URL("../migrations/0004_collector_ng.sql", import.meta.url), "utf8");
const ngManualMigration = await readFile(new URL("../migrations/0005_collector_ng_manual.sql", import.meta.url), "utf8");
const authMigration = await readFile(new URL("../migrations/0006_admin_password_login.sql", import.meta.url), "utf8");
const assets = { html: "admin page", login: "login page", css: "css", js: "script" };
const token = "a".repeat(42);
const verifier = createHmac("sha256", token).update("othello-scout/admin/v1").digest("hex");
let platform, db, time, adapter, registry, messages, queue, sessionCookie, canLogin;
const clock = () => time;
const raw = '{ "id":"g", "gtype":"reversi", "finished":true, "position":{"moves":[{"m":"f5","t":40}]} }';
const cfg = { rankFrom: 2, rankTo: 2, modes: [5], interval: 5 };
const run = (kind = "manual") => tick(db, "quest", kind, registry, clock, async () => {});
function api(path, { method = "GET", body, headers = {}, secret = verifier, pepper = "ab".repeat(32) } = {}) {
  const cookie = headers.Authorization ? "" : sessionCookie;
  return handle(new Request("https://scout.test" + path, {
    method, body, headers: { Cookie: cookie, "X-Scout-Request": "admin", ...headers }
  }), { DB: db, ADMIN_VERIFIER: secret, ADMIN_PASSWORD_PEPPER: pepper,
    ADMIN_LOGIN_LIMITER: { limit: async () => ({ success: canLogin }) }, COLLECT_QUEUE: queue }, assets);
}
const login = (password, options = {}) => api("/admin/auth/login", {
  method: "POST", body: JSON.stringify({ id: "admin", password }), ...options
});
beforeEach(async () => {
  platform = await getPlatformProxy({ configPath: "wrangler.jsonc", persist: false, remoteBindings: false, envFiles: [] });
  db = platform.env.DB;
  await db.batch((migration + batchMigration + roundMigration + ngMigration + ngManualMigration + authMigration)
    .split(";").map(q => q.trim()).filter(Boolean).map(q => db.prepare(q)));
  await db.prepare("UPDATE collector_settings SET batch_size=1").run();
  time = Date.parse("2026-12-01T01:00:00Z");
  adapter = { pageSize: 20, ranking: async () => ({ total: 2, players: [{ id: "one", rank: 1 }, { id: "two", rank: 2 }] }),
    history: async (_mode, id) => { assert.equal(id, "two"); return ["g", "g"]; }, game: async () => raw };
  registry = new Map([["quest", adapter]]);
  messages = [];
  queue = { send: async (body, options) => messages.push({body, options}) };
  canLogin = true;
  sessionCookie = "";
  const session = await login(token);
  assert.equal(session.status, 204);
  sessionCookie = session.headers.get("Set-Cookie").split(";")[0];
});
afterEach(async () => { if (platform) await platform.dispose(); });

test("range filter, pause/resume, raw duplicates, exact payload, stable export under append", async () => {
  await settings(db, "quest", cfg);
  assert.equal((await run("cron")).outcome, "waiting");
  assert.equal((await run()).stage, "ranking");
  time += 10000; await setEnabled(db, "quest", true);
  assert.equal((await run("cron")).stage, "history");
  await setEnabled(db, "quest", false);
  time += 300000;
  assert.equal((await run("cron")).outcome, "waiting");
  assert.equal((await run()).saved, 1);
  const page = await api("/api/raw/export?after=0&limit=1");
  assert.equal(page.headers.get("X-Export-Head"), "1");
  assert.equal(JSON.parse(await page.text()).raw_json, raw);
  time += 10001;
  assert.equal((await run()).saved, 1);
  assert.equal(await (await api("/api/raw/export?head=1&after=1")).text(), "");
  const full = await api("/api/raw/export?limit=1");
  assert.equal(full.headers.get("X-Has-More"), "true");
  const second = await api("/api/raw/export?head=2&after=1&limit=1");
  assert.equal(JSON.parse(await second.text()).source_game_id, "g");
  assert.equal((await api("/api/raw/export?head=3")).status, 409);
  const stats = await status(db, "quest", time);
  assert.equal(stats.total, 2); assert.equal(stats.today, 2);
  assert.equal((await status(db, "quest", time + 86400000)).today, 0);
});

test("concurrent manual/cron, stale completion after a settings change and lease takeover", async () => {
  const { promise: started, resolve: entered } = Promise.withResolvers();
  const { promise: released, resolve: release } = Promise.withResolvers();
  adapter.ranking = async () => { entered(); await released; return { total: 1, players: [{ id: "stale", rank: 1 }] }; };
  await setEnabled(db, "quest", true);
  const slow = run("cron"); await started;
  assert.equal((await run()).outcome, "waiting");
  await settings(db, "quest", cfg);
  time += 121000;
  adapter.ranking = async () => ({ total: 2, players: [{ id: "two", rank: 2 }] });
  assert.equal((await run()).outcome, "ok");
  release(); assert.equal((await slow).outcome, "superseded");
  const s = await status(db, "quest", time);
  assert.equal(s.cursors[0].rank, 2); assert.equal(s.logs.length, 1);
});

test("both clocks alternate; interval and rank changes preserve in-range cursors", async () => {
  await run(); time += 10000; await run();
  const before = await status(db, "quest", time);
  assert.deepEqual(before.cursors.map(c => [c.mode, c.stage]), [[1, "history"], [5, "history"]]);
  await settings(db, "quest", { rankFrom: 1, rankTo: 500, modes: [1], interval: 15 });
  assert.deepEqual((await status(db, "quest", time)).cursors, before.cursors);
  await settings(db, "quest", cfg);
  const narrowed = (await status(db, "quest", time)).cursors;
  assert.deepEqual(narrowed.map(c => [c.mode,c.stage,c.rank]), [[1,"history",2],[5,"history",2]]);
});

test("429 and Retry-After persist across manual/start/stop/settings, and quota gates manual runs", async () => {
  const retry = time + 2 * 86400000;
  adapter.ranking = async () => { throw new HttpError(429, "Quest HTTP 429", retry); };
  assert.equal((await run()).retryAt, retry);
  await setEnabled(db, "quest", true); await setEnabled(db, "quest", false); await settings(db, "quest", cfg);
  time += 86400000; assert.equal((await run()).outcome, "waiting");
  assert.equal((await status(db, "quest", time)).cursors.length, 0);
  time = retry;
  await db.prepare("UPDATE collector_state SET quota_day=?,steps=1440").bind(new Date(time).toISOString().slice(0,10)).run();
  assert.equal((await run()).outcome, "waiting");
});

test("unfinished games advance; a failed D1 append rolls back cursor, count and log", async () => {
  await settings(db, "quest", cfg);
  await run(); time += 10000; await run(); time += 10000;
  adapter.game = async () => null;
  assert.equal((await run()).outcome, "skipped"); time += 10000;
  adapter.game = async () => "invalid json"; // SQLite rejects it inside the same D1 batch.
  await assert.rejects(run());
  const s = await status(db, "quest", time);
  assert.equal(s.total, 0); assert.equal(s.cursors[0].gamesLeft, 1); assert.equal(s.logs.length, 3);
  time += 121000; adapter.game = async () => raw; assert.equal((await run()).saved, 1);
});

test("20-step round commits multiple raw rows, rotates both modes and aligns the next cron minute", async () => {
  await settings(db, "quest", { rankFrom: 1, rankTo: 2, modes: [1,5], interval: 1, batchSize: 20 });
  adapter.history = async () => Array.from({ length: 30 }, () => "g");
  time += 7000;
  await setEnabled(db, "quest", true);
  const result = await run("cron");
  assert.equal(result.processed, 20);
  assert.equal(result.saved, 16);
  const s = await status(db, "quest", time);
  assert.equal(s.total, 16);
  assert.deepEqual(s.cursors.map(c => c.gamesLeft), [22,22]);
  assert.equal(s.nextAt, Math.floor(time / 60000) * 60000 + 60000);
  assert.equal(s.effectiveBatchSize, 20);
  const rawRows = await db.prepare("SELECT raw_json FROM raw_games").all();
  assert.equal(rawRows.results.length, 16);
  assert.ok(rawRows.results.every(r => r.raw_json === raw));
  time = s.nextAt + 7000;
  assert.equal((await run("cron")).saved, 20);
});

test("partial round commits before upstream throttling; expired leases reduce the effective maximum", async () => {
  await settings(db, "quest", { ...cfg, batchSize: 20 });
  let calls = 0;
  adapter.game = async () => {
    if (++calls === 2) throw new HttpError(429, "Quest HTTP 429");
    return raw;
  };
  const result = await run();
  assert.equal(result.outcome, "error");
  assert.equal(result.saved, 1);
  assert.equal(result.processed, 3);
  const s = await status(db, "quest", time);
  assert.equal(s.total, 1);
  assert.equal(s.cursors[0].gamesLeft, 1);
  assert.ok(s.retryAt >= time + 86400000);
  time = s.retryAt;
  await db.prepare("UPDATE collector_state SET lease='interrupted',lease_until=?,batch_ceiling=20").bind(time-1).run();
  adapter.history = async () => Array.from({ length:30 }, () => "g");
  adapter.game = async () => raw;
  const retry = await run();
  assert.ok(retry.processed <= 10);
  assert.equal((await status(db, "quest", time)).effectiveBatchSize, 10);
});

test("narrowing ranking range keeps pending games for an included player", async () => {
  await settings(db, "quest", { ...cfg, rankFrom:1,rankTo:2 });
  adapter.history = async () => ["g","h"];
  await run(); time += 10000; await run();
  await settings(db, "quest", { ...cfg, rankFrom:1,rankTo:1 });
  const s = await status(db, "quest", time);
  assert.deepEqual(s.cursors.map(c => [c.rank,c.stage,c.gamesLeft]), [[1,"game",2]]);
  time += 10000; assert.equal((await run()).saved,1);
});

test("30-minute round spans separately acknowledged chunks and waits for its next start", async () => {
  await settings(db, "quest", { rankFrom:1,rankTo:2,modes:[1,5],interval:30,batchSize:20,roundSize:60 });
  adapter.history = async () => Array.from({length:30}, () => "g");
  await setEnabled(db,"quest",true);
  const start = await launchRound(db,"quest","cron",queue,clock);
  assert.equal(start.outcome,"queued");
  assert.equal(messages.length,1);
  assert.equal((await launchRound(db,"quest","cron",queue,clock)).outcome,"waiting");
  const due = time + 30*60000;
  let saved = 0;
  for (let index=0;index<3;index++) {
    const message=messages.shift();
    assert.equal(message.body.roundId,start.roundId);
    const result = await tick(db,"quest","cron",registry,clock,async()=>{},message.body.roundId);
    assert.equal(result.processed,20);
    saved += result.saved;
    assert.equal(result.remaining,60-(index+1)*20);
    if (result.remaining>0) {
      await enqueueRound(db,"quest",queue,start.roundId,time);
      assert.equal(messages[0].options.delaySeconds,10);
      time += 10000;
    }
  }
  const done=await status(db,"quest",time);
  assert.equal(done.roundActive,false);
  assert.equal(done.roundSaved,saved);
  assert.equal(done.total,saved);
  assert.equal(done.roundRemaining,0);
  assert.equal(done.nextRoundAt,due);
  time += 10000;
  assert.equal((await launchRound(db,"quest","cron",queue,clock)).outcome,"waiting");
  time=due;
  const next=await launchRound(db,"quest","cron",queue,clock);
  assert.equal(next.outcome,"queued");
  assert.notEqual(next.roundId,start.roundId);
  assert.equal((await tick(db,"quest","cron",registry,clock,async()=>{},start.roundId)).outcome,"waiting");
});

test("manual round is queued while stopped and a stop cancels stale messages", async () => {
  await settings(db,"quest",{...cfg,roundSize:60,batchSize:20});
  const response=await api("/api/collector/run",{method:"POST"});
  const started=await response.json();
  assert.equal(started.outcome,"queued");
  assert.equal((await status(db,"quest")).roundActive,true);
  await setEnabled(db,"quest",false);
  assert.equal((await status(db,"quest")).roundActive,false);
  assert.equal((await tick(db,"quest","cron",registry,Date.now,async()=>{},started.roundId)).outcome,"waiting");
});

test("Cron recovers a lost queue notification without starting another round", async () => {
  await settings(db,"quest",{...cfg,roundSize:600,interval:30});
  await setEnabled(db,"quest",true);
  await assert.rejects(launchRound(db,"quest","cron",{send:async()=>{throw Error("lost");}},clock));
  const before=await status(db,"quest",time);
  assert.equal(before.roundRemaining,600);
  time+=60000;
  assert.equal((await launchRound(db,"quest","cron",queue,clock)).outcome,"waiting");
  time+=60000;
  const restored=await launchRound(db,"quest","cron",queue,clock);
  assert.equal(restored.outcome,"queued");
  assert.equal(restored.remaining,600);
  assert.equal((await status(db,"quest",time)).nextRoundAt,before.nextRoundAt);
});

test("form login protects HTML and settings, while the existing Bearer token keeps processor access", async () => {
  for (const path of ["/admin/app.js", "/api/status", "/api/raw/export", "/api/uploads"]) {
    assert.equal((await api(path, { headers: { Authorization: "Bearer bad" } })).status, 401);
  }
  const basic = await api("/admin", { headers: { Authorization: "Basic " + btoa("admin:" + token) } });
  assert.equal(basic.status, 303);
  assert.equal(basic.headers.get("Location"), "/admin/login");
  assert.equal(basic.headers.get("WWW-Authenticate"), null);
  assert.equal(await (await api("/admin/login", { headers: { Cookie: "" } })).text(), "login page");
  assert.equal((await login(token, { pepper: "" })).status, 503);
  assert.equal((await api("/health", { secret: "" })).status, 200);
  const page = await api("/admin");
  assert.equal(await page.text(), "admin page"); assert.match(page.headers.get("Cache-Control"), /no-store/);
  assert.equal(page.headers.get("Strict-Transport-Security"), "max-age=31536000");
  const insecure = await handle(new Request("http://scout.test/admin/?q=1"), {}, assets, registry);
  assert.equal(insecure.status, 308);
  assert.equal(insecure.headers.get("Location"), "https://scout.test/admin/?q=1");
  assert.equal(insecure.headers.get("WWW-Authenticate"), null);
  assert.equal((await handle(new Request("http://localhost:8787/health"), {}, assets, registry)).status, 200);
  for (const headers of [{ Origin: "https://other.test" }, { "X-Scout-Request": "" }]) {
    assert.equal((await api("/api/collector/start", { method: "POST", headers })).status, 403);
  }
  assert.equal((await api("/api/settings", { method: "PUT", body: JSON.stringify({ ...cfg, modes: [] }) })).status, 400);
  assert.equal((await api("/api/collector/start", { method: "POST" })).status, 200);
  assert.equal((await (await api("/api/status")).json()).enabled, true);
  const bearer = { Authorization: "Bearer " + token };
  assert.equal((await api("/api/status", { headers: bearer })).status, 401);
  assert.equal((await api("/api/raw/export", { headers: bearer })).status, 200);
  assert.equal((await api("/api/collector/stop", { method: "POST", headers: bearer })).status, 401);
});

test("password change checks the current password, revokes sessions and preserves the processor credential", async () => {
  const oldCookie = sessionCookie;
  const additional = await login(token);
  assert.match(additional.headers.get("Set-Cookie"), /Secure; HttpOnly; SameSite=Lax/);
  const secondCookie = additional.headers.get("Set-Cookie").split(";")[0];
  const replacement = "a new test-only passphrase";
  const change = (currentPassword, newPassword = replacement, confirmation = newPassword, headers = {}) =>
    api("/admin/auth/password", { method: "POST", body: JSON.stringify({currentPassword, newPassword, confirmation}), headers });
  assert.equal((await change(token, "short")).status, 400);
  assert.equal((await change(token, replacement, "different")).status, 400);
  assert.equal((await change("wrong current password")).status, 403);
  assert.equal((await change(token, replacement, replacement, { Origin: "https://other.test" })).status, 403);
  assert.equal((await change(token, replacement, replacement, { Cookie: "" })).status, 401);
  const result = await change(token);
  assert.equal(result.status, 204);
  assert.match(result.headers.get("Set-Cookie"), /Max-Age=0/);
  for (const Cookie of [oldCookie, secondCookie]) {
    assert.equal((await api("/api/status", { headers: { Cookie } })).status, 401);
  }
  assert.equal((await login(token)).status, 401);
  const next = await login(replacement);
  assert.equal(next.status, 204);
  const Cookie = next.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await api("/api/status", { headers: { Cookie } })).status, 200);
  assert.equal((await api("/api/raw/export", { headers: { Authorization: "Bearer " + token } })).status, 200);
  assert.equal((await api("/admin/auth/logout", { method: "POST", headers: { Cookie } })).status, 204);
  assert.equal((await api("/api/status", { headers: { Cookie } })).status, 401);
  canLogin = false;
  assert.equal((await login(replacement)).status, 429);
});

test("two-part immutable upload, validation, concurrent replay, resume, and atomic publication", async () => {
  const a = '{"source":"quest","id":"一","mode":5,"moves":[37,43,-1]}\r\n';
  const b = '{"source":"quest","id":"two","mode":1,"moves":[20]}';
  const size = n => Buffer.byteLength(n);
  const aHash = await digest(a), bHash = await digest(b);
  const id = await digest(await digest("0".repeat(64) + ":" + aHash) + ":" + bHash);
  const base = "/api/uploads/" + id;
  const start = () => api("/api/uploads", { method: "POST", body: JSON.stringify({ name: "test.ndjson", size: size(a+b), id }) });
  const put = async (offset, body, sha) => api(base + "/part?offset=" + offset, {
    method: "PUT", body, headers: { "X-Part-SHA256": sha ?? await digest(body) }
  });
  const publish = () => api(base + "/publish", { method: "POST" });
  assert.equal((await start()).status, 200);
  assert.equal((await put(size(a), b)).status, 409);
  assert.equal((await put(0, a, "incorrect")).status, 400);
  assert.equal((await put(0, '{"oops":1}\n')).status, 400);
  const replay = await Promise.all([put(0, a), put(0, a)]);
  assert.deepEqual(replay.map(r => r.status), [200, 200]);
  assert.equal((await (await start()).json()).received, size(a));
  assert.equal((await publish()).status, 409);
  assert.equal((await api(base + "/part")).status, 404);
  assert.equal((await put(0, a.replace("一", "二"))).status, 409);
  assert.equal((await put(size(a), b)).status, 200);
  assert.equal((await (await publish()).json()).records, 2);
  assert.equal((await publish()).status, 200);
  assert.equal(await (await api(base + "/part")).text(), a);
  assert.equal(await (await api(base + "/part?offset=" + size(a))).text(), b);
  assert.equal((await status(db, "quest", time)).total, 0);
});

test("one confirmed missing game registers player globally and skips their queued games in both modes", async () => {
  await settings(db, "quest", {...cfg,rankFrom:1,rankTo:2,modes:[1,5]});
  adapter.ranking = async mode => ({total:2,players:[{id:mode===1?"ONE":"one",rank:1},{id:"two",rank:2}]});
  const calls=[];
  adapter.history = async (mode,player)=>{calls.push(["history",mode,player]);return ["g","h"];};
  adapter.game = async (mode,id)=>{calls.push(["game",mode,id]);throw new QuestTargetUnavailable("Quest: Game not found");};
  const next=async()=>{const r=await run();time+=10000;return r;};
  await next();await next();await next();await next();
  const blocked=await next();
  assert.equal(blocked.outcome,"skipped");
  assert.equal((await next()).outcome,"skipped"); // other clock already queued the same player, no request
  assert.equal(calls.filter(c=>c[0]==="game").length,1);
  let s=await status(db,"quest",time);
  assert.equal(s.ngCount,1);assert.equal(s.ngPlayers[0].player,"one");
  assert.equal(s.ngPlayers[0].game_id,"g");assert.equal(s.retryAt,0);
  assert.deepEqual(s.cursors.map(c=>[c.rank,c.stage,c.gamesLeft]),[[2,"history",0],[2,"history",0]]);
  adapter.game=async()=>raw;
  assert.equal((await next()).outcome,"ok");
  assert.equal(calls.at(-1)[2],"two");
  // Admin can remove the exclusion (case-insensitive), never without authorization.
  const denied=await api("/api/collector/ng",{method:"DELETE",body:JSON.stringify({player:"ONE"}),headers:{Authorization:"Bearer wrong"}});
  assert.equal(denied.status,401);
  assert.equal((await api("/api/collector/ng",{method:"DELETE",body:JSON.stringify({player:"ONE"})})).status,200);
  assert.equal((await status(db,"quest",time)).ngCount,0);
});

test("persisted NG player is filtered from subsequent ranking pages and history 404 registers once",async()=>{
  await settings(db,"quest",{...cfg,rankFrom:1,rankTo:2});
  adapter.history=async()=>{throw new HttpError(404,"not found");};
  const next=async()=>{const r=await run();time+=10000;return r;};
  await next();assert.equal((await next()).outcome,"skipped");
  let s=await status(db,"quest",time);assert.equal(s.ngCount,1);assert.equal(s.ngPlayers[0].stage,"history");
  // Complete the remaining player; next ranking page must exclude the first even after a fresh invocation.
  let calls=[];adapter.history=async(_mode,player)=>{calls.push(player);return [];};
  await next();await next();await next();assert.deepEqual(calls,["two","two"]);
  s=await status(db,"quest",time);assert.equal(s.ngCount,1);assert.equal(s.retryAt,0);
});

test("unknown response, server outage, throttling and explicit Retry-After never create NG entries",async()=>{
  await settings(db,"quest",cfg);
  await run();time+=10000;await run();time+=10000;
  for(const err of [new Error("Quest応答を確認してください (game)"),new HttpError(503,"outage"),new HttpError(429,"rate limit"),new HttpError(404,"retry requested",time+864000000)]){
    adapter.game=async()=>{throw err;};
    const result=await run();assert.equal(result.outcome,"error");
    const s=await status(db,"quest",time);assert.equal(s.ngCount,0);assert.equal(s.cursors[0].gamesLeft,2);
    time=result.retryAt+10000;
  }
});

test("admin adds and releases NG IDs and can inspect a second page without changing automatic reasons", async () => {
  const path = "/api/collector/ng";
  const mutate = (method, player, headers) => api(path, { method, body: JSON.stringify({player}), headers });
  assert.equal((await mutate("POST", "two", { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await mutate("POST", "two", { "X-Scout-Request": "" })).status, 403);
  assert.equal((await mutate("POST", "bad/id")).status, 400);
  assert.deepEqual(await (await mutate("POST", "  Two  ")).json(), { added: true });
  assert.deepEqual(await (await mutate("POST", "two")).json(), { added: false });

  await settings(db, "quest", cfg);
  await run();
  const blocked = await status(db, "quest", time);
  assert.equal(blocked.cursors[0].stage, "ranking");
  assert.equal(blocked.ngCount, 1);
  assert.deepEqual([blocked.ngPlayers[0].player, blocked.ngPlayers[0].stage, blocked.ngPlayers[0].mode],
    ["Two", "manual", null]);

  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100)
    INSERT INTO collector_ng(source,player_key,player,mode,stage,reason,created_at)
    SELECT 'quest','auto-'||i,'auto-'||i,1,'history','Quest HTTP 404',i FROM n`).run();
  assert.deepEqual(await (await mutate("POST", "AUTO-1")).json(), { added: false });
  const secondPage = await (await api("/api/status?ngOffset=100")).json();
  assert.equal(secondPage.ngCount, 101);
  assert.equal(secondPage.ngPlayers.length, 1);
  assert.equal(secondPage.ngPlayers[0].reason, "Quest HTTP 404");
  assert.equal(secondPage.ngPlayers[0].stage, "history");
  assert.deepEqual(await (await mutate("DELETE", "TWO")).json(), { ok: true, removed: true });
  assert.deepEqual(await (await mutate("DELETE", "two")).json(), { ok: true, removed: false });
});
