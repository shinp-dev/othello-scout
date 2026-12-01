export class HttpError extends Error {
  constructor(status, message, retryAt = 0) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}

export const sql = (db, query, ...values) => db.prepare(query).bind(...values);
export const utf8 = new TextEncoder();

export async function readText(message, maxBytes) {
  if (Number(message.headers.get("content-length")) > maxBytes) {
    throw new HttpError(413, "サイズの上限を超えています");
  }
  const reader = message.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, "サイズの上限を超えています");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new HttpError(400, "UTF-8で読み込めません"); }
}

export function parseJson(text) {
  try { return JSON.parse(text); }
  catch { throw new HttpError(400, "JSONの形式が正しくありません"); }
}

export function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, name + " が範囲外です");
  }
  return value;
}

export function param(url, key, fallback) {
  const v = url.searchParams.get(key);
  if (v === null) return fallback;
  if (!/^\d+$/.test(v)) throw new HttpError(400, key + " は整数で指定してください");
  return integer(Number(v), 0, Number.MAX_SAFE_INTEGER, key);
}
