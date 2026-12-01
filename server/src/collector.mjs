import { HttpError, integer, sql } from "./io.mjs";
import { sources } from "./quest.mjs";

const minute = 60000;
const guard = "EXISTS (SELECT 1 FROM collector_state WHERE source=? AND lease=?)";
const jstDay = time => new Date(time + 9 * 60 * minute).toISOString().slice(0, 10);
const firstPosition = rank => ({ nextRank: rank, players: [], games: [] });
const stageOf = p => p.games.length ? "game" : p.players.length ? "history" : "ranking";

export async function settings(db, source, input) {
  if (!input || typeof input !== "object") throw new HttpError(400, "設定が必要です");
  const from = integer(input.rankFrom, 1, 10000, "開始順位");
  const to = integer(input.rankTo, from, 10000, "終了順位");
  const interval = integer(input.interval, 1, 1440, "実行間隔");
  const modes = input.modes;
  if (!Array.isArray(modes) || !modes.length || modes.length > 2 ||
      modes.some(m => m !== 1 && m !== 5) || new Set(modes).size !== modes.length) {
    throw new HttpError(400, "1分または5分を選択してください");
  }
  // Compare against the old settings inside the transaction, before updating the row.
  await db.batch([
    sql(db, `DELETE FROM collector_cursors WHERE source=? AND EXISTS (
      SELECT 1 FROM collector_settings WHERE source=? AND (rank_from<>? OR rank_to<>?))`, source, source, from, to),
    sql(db, "UPDATE collector_state SET lease=NULL, next_at=0 WHERE source=?", source),
    sql(db, `UPDATE collector_settings SET rank_from=?, rank_to=?, one_min=?, five_min=?, interval_min=?
      WHERE source=?`, from, to, Number(modes.includes(1)), Number(modes.includes(5)), interval, source)
  ]);
}

export async function setEnabled(db, source, enabled) {
  await db.batch([
    sql(db, `UPDATE collector_state SET lease=NULL, next_at=0 WHERE source=?
      AND EXISTS (SELECT 1 FROM collector_settings WHERE source=? AND enabled<>?)`, source, source, Number(enabled)),
    sql(db, "UPDATE collector_settings SET enabled=? WHERE source=? AND enabled<>?", Number(enabled), source, Number(enabled))
  ]);
}

async function advance(adapter, cfg, mode, position) {
  const stage = stageOf(position);
  let raw = null;
  let detail;
  let outcome = "ok";
  const target = position.players[0];
  if (stage === "ranking") {
    const page = Math.floor((position.nextRank - 1) / adapter.pageSize);
    const { players, total } = await adapter.ranking(mode, page);
    position.players = players.filter(p => p.rank >= position.nextRank && p.rank <= cfg.rank_to);
    const next = (page + 1) * adapter.pageSize + 1;
    position.nextRank = next <= Math.min(total, cfg.rank_to) ? next : cfg.rank_from;
    detail = "ページ " + (page + 1) + "・対象 " + position.players.length + " 人";
  } else if (stage === "history") {
    try { position.games = await adapter.history(mode, target.id); }
    catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e;
      outcome = "skipped";
    }
    detail = target.rank + "位 " + target.id + "・" + position.games.length + " 局";
    if (!position.games.length) position.players.shift();
  } else {
    const id = position.games[0];
    try {
      const body = await adapter.game(mode, id);
      if (body !== null) raw = { id, player: target.id, rank: target.rank, body };
      detail = id + (raw ? " 保存" : " 未終了");
    } catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e;
      detail = id + " HTTP " + e.status;
    }
    if (!raw) outcome = "skipped";
    position.games.shift();
    if (!position.games.length) position.players.shift();
  }
  return { stage, raw, detail, outcome };
}

function log(db, source, token, now, trigger, mode, stage, outcome, detail) {
  return sql(db, `INSERT INTO collector_logs(source,at,trigger_kind,mode,stage,outcome,detail)
    SELECT ?,?,?,?,?,?,? WHERE ${guard}`, source, now, trigger, mode, stage, outcome, detail, source, token);
}

export async function tick(db, source, trigger = "cron", registry = sources, clock = Date.now) {
  const now = clock();
  const utc = new Date(now).toISOString().slice(0, 10);
  const token = crypto.randomUUID();
  const row = await sql(db, `UPDATE collector_state SET lease=?, lease_until=?, manual_after=?,
    quota_day=?, steps=CASE WHEN quota_day=? THEN steps+1 ELSE 1 END
    WHERE source=? AND lease_until<=? AND retry_at<=? AND manual_after<=?
    AND (quota_day IS NULL OR quota_day<>? OR steps<1440)
    AND (?='manual' OR (next_at<=? AND EXISTS (SELECT 1 FROM collector_settings WHERE source=? AND enabled=1)))
    RETURNING last_mode, failures`, token, now + minute, now + 10000, utc, utc, source,
    now, now, now, utc, trigger, now, source).first();
  if (!row) return { outcome: "waiting" };

  const cfg = await sql(db, "SELECT * FROM collector_settings WHERE source=?", source).first();
  const mode = cfg.five_min && (!cfg.one_min || row.last_mode !== 5) ? 5 : 1;
  const saved = await sql(db, "SELECT position FROM collector_cursors WHERE source=? AND mode=?", source, mode).first();
  const position = saved ? JSON.parse(saved.position) : firstPosition(cfg.rank_from);
  const stage = stageOf(position);
  let result;
  try {
    result = await advance(registry.get(source), cfg, mode, position);
  } catch (err) {
    const blocked = err.status === 403 || err.status === 429;
    const delay = blocked ? 1440 : Math.min(60, 2 ** Math.min(row.failures, 6));
    const retry = Math.max(clock() + delay * minute, err.retryAt || 0);
    const detail = String(err.message || "取得失敗").slice(0, 190);
    const [, changed] = await db.batch([
      log(db, source, token, now, trigger, mode, stage, "error", detail),
      sql(db, `UPDATE collector_state SET lease=NULL, lease_until=0, last_at=?, failures=failures+1,
        retry_at=? WHERE source=? AND lease=?`, now, retry, source, token),
      trimLogs(db)
    ]);
    return changed.meta.changes ? { outcome: "error", stage, detail, retryAt: retry } : { outcome: "superseded" };
  }

  const { raw, detail, outcome } = result;
  const end = clock();
  const today = jstDay(end);
  const statements = [];
  if (raw) statements.push(sql(db, `INSERT INTO raw_games(source,source_game_id,mode,player,rank,fetched_at,raw_json)
    SELECT ?,?,?,?,?,?,? WHERE ${guard}`, source, raw.id, mode, raw.player, raw.rank, end, raw.body, source, token));
  statements.push(
    sql(db, `INSERT INTO collector_cursors(source,mode,position) SELECT ?,?,? WHERE ${guard}
      ON CONFLICT(source,mode) DO UPDATE SET position=excluded.position`, source, mode, JSON.stringify(position), source, token),
    log(db, source, token, end, trigger, mode, stage, outcome, detail),
    trimLogs(db),
    sql(db, `UPDATE collector_state SET lease=NULL, lease_until=0, retry_at=0, failures=0,
      next_at=?, last_at=?, last_mode=?, total=total+?,
      day_total=CASE WHEN count_day=? THEN day_total ELSE 0 END+?, count_day=?
      WHERE source=? AND lease=?`, end + cfg.interval_min * minute, end, mode, Number(Boolean(raw)),
    today, Number(Boolean(raw)), today, source, token)
  );
  const committed = await db.batch(statements);
  return committed.at(-1).meta.changes ? { outcome, stage, mode, detail, saved: raw ? 1 : 0 } : { outcome: "superseded" };
}

function trimLogs(db) {
  return db.prepare("DELETE FROM collector_logs WHERE id <= (SELECT MAX(id)-300 FROM collector_logs)");
}

export async function status(db, source, now = Date.now()) {
  const [cfg, state, cursors, logs, uploads] = await db.batch([
    sql(db, "SELECT * FROM collector_settings WHERE source=?", source),
    sql(db, "SELECT next_at,retry_at,lease_until,last_at,last_mode,total,count_day,day_total,quota_day,steps,manual_after FROM collector_state WHERE source=?", source),
    sql(db, "SELECT mode,position FROM collector_cursors WHERE source=? ORDER BY mode", source),
    sql(db, "SELECT at,trigger_kind,mode,stage,outcome,detail FROM collector_logs WHERE source=? ORDER BY id DESC LIMIT 30", source),
    db.prepare("SELECT id,name,size,received,parts,records,published_at FROM uploads ORDER BY created_at DESC,id LIMIT 20")
  ]);
  const s = state.results[0];
  const c = cfg.results[0];
  return {
    source, enabled: Boolean(c.enabled), rankFrom: c.rank_from, rankTo: c.rank_to,
    modes: [1, 5].filter(m => m === 1 ? c.one_min : c.five_min), interval: c.interval_min,
    total: s.total, today: s.count_day === jstDay(now) ? s.day_total : 0,
    lastAt: s.last_at, nextAt: Math.max(s.next_at, s.retry_at, s.lease_until, s.manual_after), retryAt: s.retry_at,
    stepsUtc: s.quota_day === new Date(now).toISOString().slice(0, 10) ? s.steps : 0,
    cursors: cursors.results.map(r => {
      const p = JSON.parse(r.position);
      return { mode: r.mode, stage: stageOf(p), rank: p.players[0]?.rank ?? p.nextRank, gamesLeft: p.games.length };
    }),
    logs: logs.results, uploads: uploads.results
  };
}
