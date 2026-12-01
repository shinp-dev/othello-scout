const el = id => document.getElementById(id);
const phase = { ranking: "ランキング", history: "履歴", game: "棋譜" };
const outcomes = { ok: "完了", skipped: "対象外", error: "取得失敗" };
const fmt = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const when = n => n ? fmt.format(n) : "—";
let data;
let busy = false;
let editing = false;

async function request(path, method = "GET", body, headers = {}) {
  const res = await fetch(path, { method, body, headers: { "X-Scout-Request": "admin", ...headers } });
  if (!res.ok) throw Error((await res.json()).error || "HTTP " + res.status);
  return res;
}
const send = (path, method, body) => request(path, method, body === undefined ? undefined : JSON.stringify(body), { "Content-Type": "application/json" }).then(r => r.json());
function message(text, error = false) {
  el("message").textContent = text;
  el("message").classList.toggle("error", error);
}
function lock(value) {
  busy = value;
  document.querySelectorAll("button").forEach(b => { b.disabled = value || (!data && b.id !== "refresh"); });
  if (!value && data?.roundActive) el("run").disabled = true;
}
async function action(fn) {
  if (busy) return;
  lock(true);
  try { await fn(); }
  catch (e) { message(e.message, true); }
  finally { lock(false); }
}
async function refresh() {
  data = await (await request("/api/status")).json();
  const paused = data.retryAt > Date.now();
  el("state").textContent = paused && (data.enabled || data.roundActive) ? "再試行まで待機中" :
    data.roundActive ? (data.roundTrigger === "manual" ? "手動収集中" : "自動収集中") :
    data.enabled ? "次回収集まで待機中" : "自動収集は停止中";
  el("state").dataset.live = String(data.roundActive && !paused);
  el("toggle").textContent = data.enabled || data.roundActive ? "収集を停止" : "自動収集を開始";
  el("total").textContent = data.total.toLocaleString("ja-JP");
  el("today").textContent = data.today.toLocaleString("ja-JP");
  el("next").textContent = !data.enabled ? "停止中" : data.stepsUtc >= 1440 ? "翌日 9:00 以降" :
    Math.max(data.nextRoundAt, data.retryAt) > Date.now() ? when(Math.max(data.nextRoundAt, data.retryAt)) + " 以降" :
    data.roundActive ? "今回完了後" : "次の毎分トリガー";
  const cursor = data.cursors.length ? data.cursors.map(c => c.mode + "分戦 " + c.rank + "位・" + phase[c.stage] +
    (c.gamesLeft ? " 残り" + c.gamesLeft + "局" : "")).join("　／　") : "初回はランキングから取得します。";
  el("cursor").textContent = (data.roundTotal ? (data.roundActive ? "今回 " : "前回 ") +
    (data.roundTotal - data.roundRemaining) + "/" + data.roundTotal + "工程・" + data.roundSaved + "局保存　／　" : "") + cursor;
  if (!editing) {
    el("from").value = data.rankFrom; el("to").value = data.rankTo; el("interval").value = data.interval;
    el("batchSize").value = data.batchSize;
    el("roundSize").value = data.roundSize;
    el("one").checked = data.modes.includes(1); el("five").checked = data.modes.includes(5);
  }
  el("last").textContent = "最終実行 " + when(data.lastAt) + "　・　本日の内部実行 " + data.stepsUtc + " / 1,440 回（UTC）" +
    "　・　実行あたり最大 " + data.effectiveBatchSize + " 工程";
  const rows = data.logs.map(r => {
    const tr = document.createElement("tr");
    for (const value of [when(r.at), r.trigger_kind === "manual" ? "手動" : "自動", r.mode + "分", phase[r.stage], outcomes[r.outcome], r.detail]) {
      tr.insertCell().textContent = value;
    }
    return tr;
  });
  if (!rows.length) {
    const tr = document.createElement("tr"); const td = tr.insertCell(); td.colSpan = 6; td.textContent = "実行履歴はまだありません。"; rows.push(tr);
  }
  el("logs").replaceChildren(...rows);
  el("uploads").replaceChildren(...data.uploads.map(u => {
    const li = document.createElement("li");
    li.textContent = u.name + "　" + u.records + "局・" + (u.published_at ? "確定済み" : "受信中 " + u.received + "/" + u.size + " B");
    if (u.published_at) {
      const button = document.createElement("button"); button.textContent = "保存";
      button.onclick = () => action(() => downloadProcessed(u)); li.append(button);
    }
    return li;
  }));
}
el("refresh").onclick = () => action(refresh);
el("toggle").onclick = () => action(async () => {
  const enabled = !(data.enabled || data.roundActive);
  await send("/api/collector/" + (enabled ? "start" : "stop"), "POST");
  message(enabled ? "自動収集を開始しました。" : "停止しました。取得位置を保存しました。");
  await refresh();
});
el("run").onclick = () => action(async () => {
  const r = await send("/api/collector/run", "POST");
  const responses = { queued: "収集を開始しました。最大 " + r.remaining + " 工程を順次処理します。",
    waiting: "上限・再試行待ち、または別の収集中です。" };
  message(responses[r.outcome] ?? r.outcome);
  await refresh();
});
el("settings").oninput = () => { editing = true; };
el("settings").onsubmit = e => {
  e.preventDefault();
  action(async () => {
    const modes = [1, 5].filter(m => el(m === 1 ? "one" : "five").checked);
    await send("/api/settings", "PUT", { rankFrom: Number(el("from").value), rankTo: Number(el("to").value), modes,
      interval: Number(el("interval").value), batchSize: Number(el("batchSize").value), roundSize: Number(el("roundSize").value) });
    editing = false; message("収集設定を保存しました。"); await refresh();
  });
};

function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
el("export").onsubmit = e => {
  e.preventDefault();
  action(async () => {
    const after = el("after").value;
    const query = new URLSearchParams({ after, limit: el("limit").value });
    if (el("head").value) query.set("head", el("head").value);
    const res = await request("/api/raw/export?" + query);
    const head = res.headers.get("X-Export-Head"), next = res.headers.get("X-Next-After");
    const blob = await res.blob();
    if (blob.size) save(blob, "scout-raw-" + after + "-" + next + "-of-" + head + ".ndjson");
    el("after").value = next; el("head").value = head;
    el("exportInfo").textContent = res.headers.get("X-Has-More") === "true" ? next + " 番まで出力しました。次の分割に進めます。" :
      head + " 番まで出力済みです。新着分を出力するときは上限欄を空にしてください。";
  });
};

const encoder = new TextEncoder();
async function hash(bytes) {
  const result = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(result, n => n.toString(16).padStart(2, "0")).join("");
}
async function fileParts(file, limits) {
  if (!file || file.size < 1 || file.size > limits.file) throw Error("1バイトから32 MiBのNDJSONファイルを選んでください。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let start = 0, chain = "0".repeat(64);
  const parts = [];
  while (start < bytes.length) {
    const bound = Math.min(bytes.length, start + limits.part);
    let end = start, lines = 0;
    for (let i = start; i < bound; i++) {
      if (bytes[i] === 10) { end = i + 1; if (++lines === limits.lines) break; }
    }
    if (bound === bytes.length && lines < limits.lines) end = bound;
    if (end === start) throw Error("64 KiBを超える行があります。");
    const checksum = await hash(bytes.subarray(start, end));
    chain = await hash(encoder.encode(chain + ":" + checksum));
    parts.push({ start, end, checksum }); start = end;
  }
  return { id: chain, parts };
}
el("upload").onsubmit = e => {
  e.preventDefault();
  action(async () => {
    const file = el("file").files[0];
    el("uploadInfo").textContent = "ファイルを確認しています…";
    try {
      const { id, parts } = await fileParts(file, data.limits);
      const upload = await send("/api/uploads", "POST", { id, name: file.name, size: file.size });
      const base = "/api/uploads/" + id;
      for (const p of parts) {
        if (p.end <= upload.received) continue;
        el("uploadInfo").textContent = p.start.toLocaleString() + " / " + file.size.toLocaleString() + " B 受信済み";
        await request(base + "/part?offset=" + p.start, "PUT", file.slice(p.start, p.end), {
          "Content-Type": "application/x-ndjson", "X-Part-SHA256": p.checksum
        });
      }
      const done = await send(base + "/publish", "POST");
      el("uploadInfo").textContent = done.records + " 局を登録しました。";
    } catch (err) { el("uploadInfo").textContent = "登録を中断しました。"; throw err; }
    finally { await refresh(); }
  });
};
async function downloadProcessed(upload) {
  let offset = 0;
  const blobs = [];
  while (offset < upload.size) {
    const res = await request("/api/uploads/" + upload.id + "/part?offset=" + offset);
    const blob = await res.blob();
    const next = Number(res.headers.get("X-Next-Offset"));
    if (next !== offset + blob.size || next <= offset || next > upload.size ||
        await hash(await blob.arrayBuffer()) !== res.headers.get("X-Part-SHA256")) throw Error("保存データを検証できません。");
    blobs.push(blob); offset = next;
  }
  save(new Blob(blobs, { type: "application/x-ndjson" }), upload.name.replace(/\.[^.]+$/, "") + ".ndjson");
}
action(refresh);
setInterval(() => {
  if (data && !busy && !editing && document.visibilityState === "visible") action(refresh);
}, 15000);
