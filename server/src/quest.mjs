import { HttpError, readText } from "./io.mjs";

const web = "https://questgames.net";
// The official spectator page uses Socket.IO 0.9 on this HTTP port, including for guests.
const rankingSocket = "http://questgames.net:3002/socket.io/1/";
const rankingEvent = "25764636";
const types = { 1: "reversi1", 5: "reversi" };
const playerId = /^[A-Za-z0-9_.:@-]{1,80}$/;
const gameId = /^[A-Za-z0-9_-]{1,100}$/;
export const pageSize = 20;

// A verified target-specific response, distinct from unknown schema errors or throttling.
export class QuestTargetUnavailable extends Error {
  constructor(message) { super(message); this.name = "QuestTargetUnavailable"; }
}

function valid(condition, label) {
  if (!condition) throw new Error("Quest応答を確認してください (" + label + ")");
}

function retryAt(header) {
  if (!header) return 0;
  const time = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(time) ? Math.min(time, 8640000000000000) : 0;
}

// Socket.IO may combine several packets, each prefixed by its UTF-16 length.
function packets(wire) {
  if (!wire.startsWith("\ufffd")) return [wire];
  const frames = [];
  let pos = 0;
  while (pos < wire.length) {
    const end = wire.indexOf("\ufffd", pos + 1);
    const digits = wire.slice(pos + 1, end);
    valid(wire[pos] === "\ufffd" && end > pos && /^\d{1,6}$/.test(digits), "packet");
    const next = end + 1 + Number(digits);
    valid(next <= wire.length, "packet length");
    frames.push(wire.slice(end + 1, next));
    pos = next;
  }
  return frames;
}

export function rankingPage(data, mode, page) {
  valid(data?.gtype === types[mode] && String(data.page) === String(page) &&
    data.start === page * pageSize && Number.isSafeInteger(data.total) && data.total >= 0 &&
    Array.isArray(data.users) && data.users.length === Math.min(pageSize, Math.max(0, data.total - data.start)),
    "ranking page");
  const players = data.users.map((user, index) => {
    valid(typeof user?.id === "string" && playerId.test(user.id), "ranking player");
    return { id: user.id, rank: data.start + index + 1 };
  });
  return { players, total: data.total };
}

export function questSource(request = fetch) {
  async function read(url, signal, limit, options = {}) {
    const response = await request(url, {
      method: "GET", redirect: "manual", signal,
      headers: { Accept: "application/json, text/plain", "User-Agent": "OthelloScout/1.0" }, ...options
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status, "Quest HTTP " + response.status, retryAt(response.headers.get("retry-after")));
    }
    return readText(response, limit);
  }
  return {
    pageSize,
    async ranking(mode, page) {
      const signal = AbortSignal.timeout(15000);
      const handshake = (await read(rankingSocket, signal, 1024)).trim().split(":");
      valid(handshake.length === 4 && /^[\w-]{1,100}$/.test(handshake[0]) &&
        handshake[3].split(",").includes("xhr-polling"), "ranking handshake");
      const url = rankingSocket + "xhr-polling/" + handshake[0];
      const post = body => read(url, signal, 128, {
        method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body
      });
      try {
        valid(packets(await read(url, signal, 8192)).includes("1::"), "ranking connection");
        const event = { name: rankingEvent, args: [{ gtype: types[mode], page: String(page) }] };
        valid((await post("5:::" + JSON.stringify(event))).trim() === "1", "ranking request");
        for (let poll = 0; poll < 2; poll++) {
          for (const frame of packets(await read(url, signal, 16384))) {
            if (!frame.startsWith("5:::")) continue;
            const reply = JSON.parse(frame.slice(4));
            if (reply.name === rankingEvent) return rankingPage(reply.args?.[0], mode, page);
          }
        }
        throw new Error("Questの順位表が返りませんでした");
      } finally {
        if (!signal.aborted) await post("0::").catch(() => {});
      }
    },
    async history(mode, player) {
      valid(playerId.test(player), "player ID");
      const body = await read(web + "/games/" + types[mode] + "/" + encodeURIComponent(player) + ".json",
        AbortSignal.timeout(12000), 128 * 1024);
      const h = JSON.parse(body);
      valid(h?.gtype === types[mode] && typeof h.userId === "string" &&
        h.userId.toLowerCase() === player.toLowerCase() && Array.isArray(h.games) && h.games.length <= 100, "history");
      return h.games.map(g => {
        valid(typeof g?.id === "string" && gameId.test(g.id), "history game ID");
        return g.id;
      });
    },
    async game(mode, id) {
      valid(gameId.test(id), "game ID");
      const body = await read(web + "/game/" + id + ".json", AbortSignal.timeout(12000), 32 * 1024);
      const g = JSON.parse(body);
      if (g?.error === "Game not found" && Object.keys(g).length === 1) throw new QuestTargetUnavailable("Quest: Game not found");
      valid(g?.id === id && g.gtype === types[mode] && typeof g.finished === "boolean", "game");
      if (!g.finished) return null;
      valid(Array.isArray(g.position?.moves), "finished game");
      return body;
    }
  };
}

export const sources = new Map([["quest", questSource()]]);
