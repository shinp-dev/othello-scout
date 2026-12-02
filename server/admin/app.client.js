const el = id => document.getElementById(id);
const phase = { ranking: "ランキング", history: "履歴", game: "棋譜" };
const outcomes = { ok: "完了", skipped: "対象外", error: "取得失敗" };
const fmt = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const when = n => n ? fmt.format(n) : "—";
let data;
let busy = false;
let editing = false;
let ngOffset = 0;

async function request(path, method = "GET", body, headers = {}) {
  const res = await fetch(path, { method, body, headers: { "X-Scout-Request": "admin", ...headers } });
  if (res.status === 401) {
    window.location.assign("/admin/login");
    throw Error("管理者としてログインしてください");
  }
  if (!res.ok) throw Error((await res.json()).error || "HTTP " + res.status);
  return res;
}
const send = (path, method, body) => request(path, method, body === undefined ? undefined : JSON.stringify(body), { "Content-Type": "application/json" }).then(r => r.json());
function message(text, error = false) {
  el("message").textContent = text;
  el("message").classList.toggle("error", error);
}
function ngMessage(text, error = false) {
  el("ngMessage").textContent = text;
  el("ngMessage").classList.toggle("error", error);
}
function lock(value) {
  busy = value;
  document.querySelectorAll("button").forEach(b => { b.disabled = value || (!data && b.id !== "refresh"); });
  if (!value && data?.roundActive) el("run").disabled = true;
  el("ngPrev").disabled = value || !data || ngOffset === 0;
  el("ngNext").disabled = value || !data || ngOffset + data.ngPageSize >= data.ngCount;
}
async function action(fn, reportError = message) {
  if (busy) return;
  lock(true);
  try { await fn(); }
  catch (e) { reportError(e.message, true); }
  finally { lock(false); }
}
async function refresh() {
  data = await (await request("/api/status?ngOffset=" + ngOffset)).json();
  if (ngOffset > 0 && ngOffset >= data.ngCount) {
    ngOffset = Math.max(0, Math.floor((data.ngCount - 1) / data.ngPageSize) * data.ngPageSize);
    data = await (await request("/api/status?ngOffset=" + ngOffset)).json();
  }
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
  el("ngCount").textContent = data.ngCount.toLocaleString("ja-JP") + " 人を除外中" +
    (data.ngCount > data.ngPageSize ? "（" + (ngOffset + 1) + "〜" + (ngOffset + data.ngPlayers.length) + "人目）" : "");
  el("ngPagination").hidden = data.ngCount <= data.ngPageSize;
  const ngRows = data.ngPlayers.map(r => {
    const tr = document.createElement("tr");
    const method = r.stage === "manual" ? "手動" : "自動・" + r.mode + "分 " + phase[r.stage];
    for (const value of [r.player, when(r.created_at), method, r.reason]) tr.insertCell().textContent = value;
    const button = document.createElement("button");
    button.textContent = "解除";
    button.setAttribute("aria-label", r.player + " のNG登録を解除");
    button.onclick = () => action(() => releaseNg(r.player), ngMessage);
    tr.insertCell().append(button);
    return tr;
  });
  if (!ngRows.length) {
    const tr = document.createElement("tr");
    const td = tr.insertCell();
    td.colSpan = 5;
    td.textContent = "除外中のユーザーはありません。";
    ngRows.push(tr);
  }
  el("ngRows").replaceChildren(...ngRows);
  const d=await (await request("/api/distribution/status")).json();
  el("valid").textContent=d.validCount.toLocaleString();
  el("unprocessed").textContent=Math.max(0,data.total-d.rawThrough).toLocaleString();
  el("distSize").textContent=d.files.length+"件 / "+(d.bytes/1048576).toFixed(2)+" MiB";
  el("distDates").textContent="最終整理 "+when(d.organizedAt)+" ／ 最終配布 "+when(d.updatedAt)+" ／ データセット "+d.dataset;
  el("distActive").textContent=d.active?"受信中 "+d.active.received+" / "+d.active.size+" B（同じ整理範囲を再実行すると再開します）":"";
  if(d.active){
    const abort=document.createElement("button");abort.textContent="未確定ファイルを破棄";
    abort.onclick=()=>{if(confirm("他のPCが実行していないことを確認しましたか？ 未確定ファイルだけを配布対象外にします。"))action(async()=>{await send("/api/distribution/uploads/"+d.active.id+"/abandon","POST");await refresh();});};
    el("distActive").append(" ",abort);
  }
  el("uploads").replaceChildren(...d.files.map(u=>{
    const li=document.createElement("li");li.textContent=u.name+"　"+u.records+"件・"+u.size.toLocaleString()+" B　"+when(u.published_at);
    const button=document.createElement("button");button.textContent="保存";button.onclick=()=>action(()=>downloadProcessed(u));li.append(button);return li;
  }));
}
async function releaseNg(player) {
  if (!confirm(player + " のNG登録を解除しますか？")) return false;
  const { removed } = await send("/api/collector/ng", "DELETE", { player });
  ngMessage(removed ? player + " のNG登録を解除しました。" : player + " はNGリストにありません。");
  await refresh();
  return true;
}
el("ngForm").onsubmit = e => {
  e.preventDefault();
  action(async () => {
    const input = el("ngPlayer");
    const player = input.value.trim();
    if (e.submitter?.value === "remove") {
      if (await releaseNg(player)) input.value = "";
      return;
    }
    const { added } = await send("/api/collector/ng", "POST", { player });
    ngMessage(player + (added ? " をNGリストに追加しました。" : " はすでに登録されています。"));
    input.value = "";
    ngOffset = 0;
    await refresh();
  }, ngMessage);
};
el("ngPrev").onclick = () => action(async () => {
  ngOffset = Math.max(0, ngOffset - data.ngPageSize);
  await refresh();
}, ngMessage);
el("ngNext").onclick = () => action(async () => {
  ngOffset += data.ngPageSize;
  await refresh();
}, ngMessage);
el("refresh").onclick = () => action(refresh);
el("logout").onclick = () => action(async () => {
  await request("/admin/auth/logout", "POST");
  window.location.assign("/admin/login");
});
el("passwordForm").onsubmit = e => {
  e.preventDefault();
  const message = el("passwordMessage");
  action(async () => {
    message.textContent = "";
    const current = el("currentPassword");
    const next = el("newPassword");
    const confirmation = el("confirmPassword");
    await request("/admin/auth/password", "POST", JSON.stringify({
      currentPassword: current.value, newPassword: next.value, confirmation: confirmation.value
    }), { "Content-Type": "application/json" });
    e.target.reset();
    window.location.replace("/admin/login?changed=1");
  }, text => { message.textContent = text; });
};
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
async function downloadProcessed(upload) {
  let offset = 0;
  const blobs = [];
  while (offset < upload.size) {
    const res = await request("/api/distribution/files/" + upload.id + "/part?offset=" + offset);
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
