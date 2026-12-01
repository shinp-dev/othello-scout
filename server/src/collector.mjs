import { HttpError, integer, sql } from "./io.mjs";
import { sources, QuestTargetUnavailable } from "./quest.mjs";

const minute = 60000;
const guard = "EXISTS (SELECT 1 FROM collector_state WHERE source=? AND lease=?)";
const jstDay = time => new Date(time + 9 * 60 * minute).toISOString().slice(0, 10);
const firstPosition = rank => ({ nextRank: rank, players: [], games: [] });
const stageOf = p => p.games.length ? "game" : p.players.length ? "history" : "ranking";
const maxRequests = 40;
const maxRunMs = 47000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function settings(db, source, input) {
  if (!input || typeof input !== "object") throw new HttpError(400, "設定が必要です");
  const from = integer(input.rankFrom, 1, 10000, "開始順位");
  const to = integer(input.rankTo, from, 10000, "終了順位");
  const interval = integer(input.interval, 1, 1440, "実行間隔");
  const batchSize = input.batchSize === undefined ? null : integer(input.batchSize, 1, 20, "1回の処理数");
  const roundSize = input.roundSize === undefined ? null : integer(input.roundSize, 1, 600, "1回の収集工程数");
  const modes = input.modes;
  if (!Array.isArray(modes) || !modes.length || modes.length > 2 ||
      modes.some(m => m !== 1 && m !== 5) || new Set(modes).size !== modes.length) {
    throw new HttpError(400, "1分または5分を選択してください");
  }
  // Compare against the old settings inside the transaction, before updating the row.
  await db.batch([
    sql(db, `UPDATE collector_cursors SET position=json_set(position,
      '$.nextRank', CASE WHEN json_extract(position,'$.nextRank') BETWEEN ? AND ?
        THEN json_extract(position,'$.nextRank') ELSE ? END,
      '$.players', json((SELECT json_group_array(json(value)) FROM json_each(position,'$.players')
        WHERE json_extract(value,'$.rank') BETWEEN ? AND ?)),
      '$.games', json(CASE WHEN json_extract(position,'$.players[0].rank') BETWEEN ? AND ?
        THEN json_extract(position,'$.games') ELSE '[]' END))
      WHERE source=? AND EXISTS (SELECT 1 FROM collector_settings WHERE source=? AND (rank_from<>? OR rank_to<>?))`,
      from, to, from, from, to, from, to, source, source, from, to),
    sql(db, `UPDATE collector_state SET lease=NULL, next_at=0,round_id=NULL,round_remaining=0,
      round_total=0,round_saved=0,round_trigger=NULL,round_started_at=NULL,queue_after=0,
      batch_ceiling=CASE WHEN ?<>(SELECT batch_size FROM collector_settings WHERE source=?) THEN 20 ELSE batch_ceiling END,
      batch_streak=CASE WHEN ?<>(SELECT batch_size FROM collector_settings WHERE source=?) THEN 0 ELSE batch_streak END
      WHERE source=?`, batchSize, source, batchSize, source, source),
    sql(db, `UPDATE collector_settings SET rank_from=?, rank_to=?, one_min=?, five_min=?, interval_min=?,
      batch_size=COALESCE(?,batch_size),round_size=COALESCE(?,round_size) WHERE source=?`, from, to, Number(modes.includes(1)), Number(modes.includes(5)), interval, batchSize, roundSize, source)
  ]);
}

export async function setEnabled(db, source, enabled) {
  await db.batch([
    sql(db, `UPDATE collector_state SET lease=NULL,next_at=0,round_id=NULL,round_remaining=0,
      round_total=0,round_saved=0,round_trigger=NULL,round_started_at=NULL,queue_after=0 WHERE source=?
      AND (EXISTS (SELECT 1 FROM collector_settings WHERE source=? AND enabled<>?) OR (?=0 AND round_remaining>0))`,
      source, source, Number(enabled), Number(enabled)),
    sql(db, "UPDATE collector_settings SET enabled=? WHERE source=? AND enabled<>?", Number(enabled), source, Number(enabled))
  ]);
}

const playerKey = id => id.toLowerCase();
const targetError = e => e instanceof QuestTargetUnavailable || ([404,410].includes(e.status) && !e.retryAt);
function skipPlayer(position) {
  position.games = [];
  position.players.shift();
}

function validatePlayerId(player) {
  const id = typeof player === "string" ? player.trim() : "";
  if (!/^[A-Za-z0-9_.:@-]{1,80}$/.test(id))
    throw new HttpError(400, "ユーザーIDを確認してください");
  return id;
}

export async function addNg(db, source, player) {
  const id = validatePlayerId(player);
  const result = await sql(db, `INSERT INTO collector_ng(source,player_key,player,stage,reason,created_at)
    VALUES(?,?,?,'manual','管理者による除外',?) ON CONFLICT(source,player_key) DO NOTHING`,
  source, playerKey(id), id, Date.now()).run();
  return result.meta.changes === 1;
}

export async function removeNg(db, source, player) {
  const result = await sql(db, "DELETE FROM collector_ng WHERE source=? AND player_key=?",
    source, playerKey(validatePlayerId(player))).run();
  return result.meta.changes === 1;
}

async function advance(adapter, cfg, mode, position, ng, loadNg) {
  const stage = stageOf(position);
  let raw = null;
  let detail;
  let outcome = "ok";
  const target = position.players[0];
  if (target && ng.has(playerKey(target.id))) {
    skipPlayer(position);
    return { stage, raw: null, detail: "NG除外 " + target.id, outcome: "skipped" };
  }
  function exclude(e, gameId = null) {
    ng.add(playerKey(target.id));
    skipPlayer(position);
    const reason = e instanceof QuestTargetUnavailable ? e.message : "Quest HTTP " + e.status;
    return { stage, raw: null, detail: "NG登録 " + target.id + "・" + reason,
      outcome: "skipped", ngEntry: { player: target.id, key: playerKey(target.id), mode, stage, gameId, reason } };
  }
  if (stage === "ranking") {
    const page = Math.floor((position.nextRank - 1) / adapter.pageSize);
    const { players, total } = await adapter.ranking(mode, page);
    const inRange = players.filter(p => p.rank >= position.nextRank && p.rank <= cfg.rank_to);
    await loadNg(inRange);
    position.players = inRange.filter(p => !ng.has(playerKey(p.id)));
    const next = (page + 1) * adapter.pageSize + 1;
    position.nextRank = next <= Math.min(total, cfg.rank_to) ? next : cfg.rank_from;
    detail = "ページ " + (page + 1) + "・対象 " + position.players.length + " 人" + (inRange.length > position.players.length ? "・NG除外 " + (inRange.length-position.players.length) + " 人" : "");
  } else if (stage === "history") {
    try { position.games = await adapter.history(mode, target.id); }
    catch (e) {
      if (targetError(e)) return exclude(e);
      throw e;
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
      if (targetError(e)) return exclude(e, id);
      throw e;
    }
    if (!raw) outcome = "skipped";
    position.games.shift();
    if (!position.games.length) position.players.shift();
  }
  return { stage, raw, detail, outcome };
}

function logs(db, source, token, trigger, entries) {
  return sql(db, `INSERT INTO collector_logs(source,at,trigger_kind,mode,stage,outcome,detail)
    SELECT ?,json_extract(value,'$.at'),?,json_extract(value,'$.mode'),
    json_extract(value,'$.stage'),json_extract(value,'$.outcome'),json_extract(value,'$.detail')
    FROM json_each(?) WHERE ${guard}`, source, trigger, JSON.stringify(entries), source, token);
}

export async function tick(db, source, trigger = "cron", registry = sources, clock = Date.now, delay = wait, roundId = null) {
  const now = clock();
  const utc = new Date(now).toISOString().slice(0, 10);
  const token = crypto.randomUUID();
  const row = await sql(db, `UPDATE collector_state SET lease=?, lease_until=?, manual_after=?,
    batch_ceiling=CASE WHEN lease IS NOT NULL THEN MAX(1,batch_ceiling/2) ELSE batch_ceiling END,
    batch_streak=CASE WHEN lease IS NOT NULL THEN 0 ELSE batch_streak END,
    quota_day=?, steps=CASE WHEN quota_day=? THEN steps+1 ELSE 1 END
    WHERE source=? AND lease_until<=? AND retry_at<=? AND manual_after<=?
    AND (quota_day IS NULL OR quota_day<>? OR steps<1440)
    AND ((? IS NULL AND round_remaining=0 AND (?='manual' OR (next_at<=? AND EXISTS
      (SELECT 1 FROM collector_settings WHERE source=? AND enabled=1))))
      OR (? IS NOT NULL AND round_id=? AND round_remaining>0 AND (round_trigger='manual' OR EXISTS
      (SELECT 1 FROM collector_settings WHERE source=? AND enabled=1))))
    RETURNING last_mode,failures,batch_ceiling,batch_streak,next_at,round_remaining,round_trigger`,
    token, now + 2 * minute, now + 10000, utc, utc, source,
    now, now, now, utc, roundId, trigger, now, source, roundId, roundId, source).first();
  if (!row) return { outcome: "waiting" };

  const [configuration, cursors] = await db.batch([
    sql(db, "SELECT * FROM collector_settings WHERE source=?", source),
    sql(db, "SELECT mode,position FROM collector_cursors WHERE source=?", source)
  ]);
  const cfg = configuration.results[0];
  const positions = new Map(cursors.results.map(c => [c.mode, JSON.parse(c.position)]));
  // Only look up player keys already in the cursors or the current ranking page.
  // Avoid scanning the full persistent exclusion table on every collection batch.
  const ng = new Set();
  const checked = new Set();
  async function loadNg(players) {
    const keys = [...new Set(players.map(p => playerKey(p.id)).filter(k => !checked.has(k)))];
    if (!keys.length) return;
    const rows = await sql(db, `SELECT player_key FROM collector_ng WHERE source=?
      AND player_key IN (SELECT value FROM json_each(?))`,source,JSON.stringify(keys)).all();
    for (const row of rows.results) ng.add(row.player_key);
    for (const key of keys) checked.add(key);
  }
  await loadNg([...positions.values()].flatMap(p => p.players));
  const touched = new Set();
  const results = [];
  let lastMode = row.last_mode;
  let requests = 0;
  let failure = null;
  const maximum = Math.min(cfg.batch_size, row.batch_ceiling, roundId === null ? cfg.batch_size : row.round_remaining);
  for (let i = 0; i < maximum; i++) {
    const mode = cfg.five_min && (!cfg.one_min || lastMode !== 5) ? 5 : 1;
    const position = positions.get(mode) ?? firstPosition(cfg.rank_from);
    const stage = stageOf(position);
    const cost = stage === "ranking" ? 6 : ng.has(playerKey(position.players[0].id)) ? 0 : 1; // Guest ranking includes handshake, polls and disconnect.
    if (requests + cost > maxRequests || (i > 0 && clock() - now >= maxRunMs)) break;
    if (i > 0) {
      await delay(750);
      if (!await sql(db, "SELECT 1 FROM collector_state WHERE source=? AND lease=?", source, token).first())
        return { outcome: "superseded" };
    }
    requests += cost;
    try {
      const step = await advance(registry.get(source), cfg, mode, position, ng, loadNg);
      results.push({ ...step, mode, at: clock() });
      positions.set(mode, position);
      touched.add(mode);
      lastMode = mode;
    } catch (err) {
      const blocked = err.status === 403 || err.status === 429;
      const minutes = blocked ? 1440 : Math.min(60, 2 ** Math.min(row.failures, 6));
      const retryAt = Math.max(clock() + minutes * minute, err.retryAt || 0);
      failure = { stage, mode, at: clock(), detail: String(err.message || "取得失敗").slice(0, 190), retryAt };
      break;
    }
  }

  const end = clock();
  const today = jstDay(end);
  const statements = [];
  const logEntries = [];
  const rawEntries = [];
  const ngEntries = [];
  let saved = 0, todaySaved = 0;
  for (const { raw, mode, stage, outcome, detail, at, ngEntry } of results) {
    if (ngEntry) ngEntries.push({ ...ngEntry, at });
    if (raw) {
      rawEntries.push({ ...raw, mode, at });
      saved++;
      if (jstDay(at) === today) todaySaved++;
    }
    logEntries.push({ at, mode, stage, outcome, detail });
  }
  if (rawEntries.length) statements.push(sql(db, `INSERT INTO raw_games(source,source_game_id,mode,player,rank,fetched_at,raw_json)
    SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.mode'),json_extract(value,'$.player'),
    json_extract(value,'$.rank'),json_extract(value,'$.at'),json_extract(value,'$.body')
    FROM json_each(?) WHERE ${guard}`, source, JSON.stringify(rawEntries), source, token));
  if (ngEntries.length) statements.push(sql(db, `INSERT INTO collector_ng(source,player_key,player,mode,stage,game_id,reason,created_at)
    SELECT ?,json_extract(value,'$.key'),json_extract(value,'$.player'),json_extract(value,'$.mode'),
      json_extract(value,'$.stage'),json_extract(value,'$.gameId'),json_extract(value,'$.reason'),json_extract(value,'$.at')
      FROM json_each(?) WHERE ${guard} ON CONFLICT(source,player_key) DO NOTHING`,
    source, JSON.stringify(ngEntries), source, token));
  for (const mode of touched) statements.push(sql(db, `INSERT INTO collector_cursors(source,mode,position) SELECT ?,?,? WHERE ${guard}
    ON CONFLICT(source,mode) DO UPDATE SET position=excluded.position`, source, mode, JSON.stringify(positions.get(mode)), source, token));
  if (failure) logEntries.push({ ...failure, outcome: "error" });
  statements.push(logs(db, source, token, roundId === null ? trigger : row.round_trigger, logEntries));
  // Align to the triggering minute so a five-minute setting does not become six minutes.
  const remaining = roundId === null ? 0 : row.round_remaining - results.length;
  const nextAt = roundId === null ? (Math.floor(now / minute) + cfg.interval_min) * minute : row.next_at;
  const streak = failure || row.batch_ceiling >= cfg.batch_size ? 0 : row.batch_streak + 1;
  const recover = streak >= 20;
  statements.push(
    trimLogs(db),
    sql(db, `UPDATE collector_state SET lease=NULL, lease_until=0, retry_at=?, failures=?,
      next_at=?, last_at=?, last_mode=?, total=total+?, batch_ceiling=?, batch_streak=?,
      round_remaining=?, round_saved=round_saved+?, queue_after=0,
      day_total=CASE WHEN count_day=? THEN day_total ELSE 0 END+?, count_day=?
      WHERE source=? AND lease=?`, failure?.retryAt ?? 0, failure ? row.failures + 1 : 0,
    nextAt, end, lastMode, saved, row.batch_ceiling + Number(recover), recover ? 0 : streak,
    remaining, roundId === null ? 0 : saved,
    today, todaySaved, today, source, token)
  );
  const committed = await db.batch(statements);
  if (!committed.at(-1).meta.changes) return { outcome: "superseded" };
  if (failure) return { outcome: "error", ...failure, saved, processed: results.length, remaining };
  const last = results.at(-1);
  return { outcome: results.some(r => r.outcome === "ok") ? "ok" : "skipped", stage: last.stage, mode: last.mode,
    detail: results.length === 1 ? last.detail : results.length + " 工程・" + saved + " 局保存", saved, processed: results.length, remaining };
}

function trimLogs(db) {
  return db.prepare("DELETE FROM collector_logs WHERE id <= (SELECT MAX(id)-300 FROM collector_logs)");
}

const ngPageSize = 100;

export async function status(db, source, now = Date.now(), ngOffset = 0) {
  const [cfg, state, cursors, logs, uploads, ng, ngCount] = await db.batch([
    sql(db, "SELECT * FROM collector_settings WHERE source=?", source),
    sql(db, `SELECT next_at,retry_at,lease_until,last_at,last_mode,total,count_day,day_total,quota_day,steps,manual_after,
      batch_ceiling,round_total,round_remaining,round_saved,round_started_at,round_trigger FROM collector_state WHERE source=?`, source),
    sql(db, "SELECT mode,position FROM collector_cursors WHERE source=? ORDER BY mode", source),
    sql(db, "SELECT at,trigger_kind,mode,stage,outcome,detail FROM collector_logs WHERE source=? ORDER BY id DESC LIMIT 30", source),
    db.prepare("SELECT id,name,size,received,parts,records,published_at FROM uploads ORDER BY created_at DESC,id LIMIT 20"),
    sql(db, `SELECT player,mode,stage,game_id,reason,created_at FROM collector_ng
      WHERE source=? ORDER BY created_at DESC,player_key LIMIT ? OFFSET ?`, source, ngPageSize, ngOffset),
    sql(db, "SELECT COUNT(*) AS count FROM collector_ng WHERE source=?",source)
  ]);
  const s = state.results[0];
  const c = cfg.results[0];
  return {
    source, enabled: Boolean(c.enabled), rankFrom: c.rank_from, rankTo: c.rank_to,
    modes: [1, 5].filter(m => m === 1 ? c.one_min : c.five_min), interval: c.interval_min, batchSize: c.batch_size,
    effectiveBatchSize: Math.min(c.batch_size, s.batch_ceiling),
    roundSize: c.round_size, roundActive: s.round_remaining > 0, roundTotal: s.round_total,
    roundRemaining: s.round_remaining, roundSaved: s.round_saved, roundStartedAt: s.round_started_at,
    roundTrigger: s.round_trigger, nextRoundAt: s.next_at,
    total: s.total, today: s.count_day === jstDay(now) ? s.day_total : 0,
    lastAt: s.last_at, nextAt: Math.max(s.next_at, s.retry_at, s.lease_until, s.manual_after), retryAt: s.retry_at,
    stepsUtc: s.quota_day === new Date(now).toISOString().slice(0, 10) ? s.steps : 0,
    cursors: cursors.results.map(r => {
      const p = JSON.parse(r.position);
      return { mode: r.mode, stage: stageOf(p), rank: p.players[0]?.rank ?? p.nextRank, gamesLeft: p.games.length };
    }),
    logs: logs.results, uploads: uploads.results, ngPlayers: ng.results, ngCount: ngCount.results[0].count, ngPageSize
  };
}
