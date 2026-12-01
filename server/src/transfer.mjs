import { HttpError, integer, param, parseJson, readText, sql, utf8 } from "./io.mjs";

export const limits = { file: 32 * 1024 * 1024, part: 64 * 1024, lines: 256 };
const zero = "0".repeat(64);
const hex = /^[0-9a-f]{64}$/;

export async function digest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function exportRaw(db, url) {
  const after = param(url, "after", 0);
  const limit = integer(param(url, "limit", 20), 1, 50, "limit");
  const { head } = await db.prepare("SELECT COALESCE(MAX(seq),0) head FROM raw_games").first();
  const through = param(url, "head", head);
  if (after > through || through > head) throw new HttpError(409, "出力範囲を確認してください");
  const rows = (await sql(db, `SELECT seq,source,source_game_id,mode,player,rank,fetched_at,raw_json
    FROM raw_games WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?`, after, through, limit + 1).all()).results;
  const result = rows.slice(0, limit);
  const next = result.at(-1)?.seq ?? after;
  return new Response(result.map(r => JSON.stringify(r) + "\n").join(""), { headers: {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Content-Disposition": 'attachment; filename="scout-raw-' + after + "-" + next + '.ndjson"',
    "X-Export-Head": String(through), "X-Next-After": String(next), "X-Has-More": String(rows.length > limit)
  } });
}

function metadata(db, id) {
  return sql(db, "SELECT id,name,size,received,records,parts,chain,published_at FROM uploads WHERE id=?", id).first();
}

export async function beginUpload(db, body) {
  if (!body || typeof body.id !== "string" || !hex.test(body.id) || typeof body.name !== "string" ||
      !body.name.trim() || body.name.length > 100 || /[\x00-\x1f\x7f/\\]/.test(body.name)) {
    throw new HttpError(400, "ファイル名またはマニフェストIDが正しくありません");
  }
  integer(body.size, 1, limits.file, "ファイルサイズ");
  await sql(db, `INSERT INTO uploads(id,name,size,chain,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO NOTHING`, body.id, body.name, body.size, zero, Date.now()).run();
  const upload = await metadata(db, body.id);
  if (upload.size !== body.size) throw new HttpError(409, "既存ファイルとサイズが一致しません");
  return upload;
}

function validateRows(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  integer(lines.length, 1, limits.lines, "分割内の行数");
  for (const [i, line] of lines.entries()) {
    const g = parseJson(line);
    if (!g || typeof g.source !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(g.source) ||
        typeof g.id !== "string" || !g.id.trim() || g.id.length > 128 ||
        ![1, 5].includes(g.mode) || !Array.isArray(g.moves) || g.moves.length > 128 ||
        !g.moves.every(m => Number.isInteger(m) && m >= -1 && m <= 63)) {
      throw new HttpError(400, "分割内の " + (i + 1) + " 行目の棋譜形式を確認してください");
    }
  }
  return lines.length;
}

export async function putPart(db, id, offset, req) {
  const upload = await metadata(db, id);
  if (!upload) throw new HttpError(404, "アップロードがありません");
  const text = await readText(req, limits.part);
  const size = utf8.encode(text).byteLength;
  const checksum = await digest(text);
  if (req.headers.get("X-Part-SHA256") !== checksum) throw new HttpError(400, "チェックサムが一致しません");
  if (!size || offset + size > upload.size || (offset + size < upload.size && !text.endsWith("\n"))) {
    throw new HttpError(400, "分割の長さまたは改行位置が正しくありません");
  }
  const records = validateRows(text);
  if (offset === upload.received && !upload.published_at) {
    const chain = await digest(upload.chain + ":" + checksum);
    await db.batch([
      sql(db, `INSERT INTO upload_parts(upload_id,offset,size,digest,body) SELECT ?,?,?,?,?
        WHERE EXISTS(SELECT 1 FROM uploads WHERE id=? AND received=? AND published_at IS NULL)
        ON CONFLICT(upload_id,offset) DO NOTHING`, id, offset, size, checksum, text, id, offset),
      sql(db, `UPDATE uploads SET received=received+?,records=records+?,parts=parts+1,chain=?
        WHERE id=? AND received=? AND published_at IS NULL AND EXISTS
        (SELECT 1 FROM upload_parts WHERE upload_id=? AND offset=? AND digest=?)`,
      size, records, chain, id, offset, id, offset, checksum)
    ]);
  }
  const match = await sql(db, "SELECT digest FROM upload_parts WHERE upload_id=? AND offset=?", id, offset).first();
  if (match?.digest !== checksum) throw new HttpError(409, "分割の位置または内容が既存データと異なります");
  return metadata(db, id);
}

export async function publish(db, id) {
  await sql(db, `UPDATE uploads SET published_at=? WHERE id=? AND published_at IS NULL
    AND received=size AND chain=id AND parts>0 AND records>0`, Date.now(), id).run();
  const upload = await metadata(db, id);
  if (!upload) throw new HttpError(404, "アップロードがありません");
  if (!upload.published_at) throw new HttpError(409, "ファイルが未完了か、マニフェストと一致しません");
  return upload;
}

export async function readPublishedPart(db, id, offset) {
  const part = await sql(db, `SELECT p.body,p.size,p.digest,u.size AS total FROM upload_parts p
    JOIN uploads u ON u.id=p.upload_id WHERE p.upload_id=? AND p.offset=? AND u.published_at IS NOT NULL`,
  id, offset).first();
  if (!part) throw new HttpError(404, "確定済みの分割がありません");
  return new Response(part.body, { headers: {
    "Content-Type": "application/x-ndjson; charset=utf-8", "Content-Disposition": 'attachment; filename="scout-processed-' + offset + '.ndjson"',
    "X-Part-SHA256": part.digest, "X-Next-Offset": String(offset + part.size), "X-Has-More": String(offset + part.size < part.total)
  } });
}
