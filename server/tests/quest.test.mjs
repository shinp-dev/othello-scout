import { test } from "node:test";
import assert from "node:assert/strict";
import { questSource, rankingPage, sources, QuestTargetUnavailable } from "../src/quest.mjs";

test("verified guest ranking request, framed response and page boundaries in both modes", async () => {
  for (const [mode, gtype] of [[1,"reversi1"], [5,"reversi"]]) {
    const users = [{ id: "example", rating: 2050 }, { id: "next", rating: 2020 }];
    const page = { gtype, page: "1", start: 20, total: 22, users };
    const frame = '5:::' + JSON.stringify({ name: "25764636", args: [page] });
    const replies = ["abc:60:60:websocket,xhr-polling", "1::", "1", "\ufffd3\ufffd2::\ufffd" + frame.length + "\ufffd" + frame, "1"];
    const calls = [];
    const source = questSource(async (url, options) => { calls.push({url,options}); return new Response(replies.shift()); });
    const ranks = await source.ranking(mode, 1);
    assert.deepEqual(ranks.players.map(p => p.rank), [21,22]);
    assert.equal(calls[0].url, "http://questgames.net:3002/socket.io/1/");
    assert.ok(calls.slice(1).every(c => c.url === calls[0].url + "xhr-polling/abc"));
    assert.deepEqual(JSON.parse(calls[2].options.body.slice(4)).args, [{ gtype, page: "1" }]);
    assert.equal(calls.at(-1).options.body, "0::");
    assert.throws(() => rankingPage({ ...page, start: 0 }, mode, 1));
    assert.throws(() => rankingPage({ ...page, users: [{id:"x/y"}] }, mode, 1));
  }
});

test("only confirmed HTTPS history and game contracts are accepted; body preserved verbatim", async () => {
  const requests = [];
  const raw = '{ "id":"example", "gtype":"reversi1", "finished":true, "position":{"moves":[]} }';
  const replies = [JSON.stringify({ gtype:"reversi1",userId:"Player",games:[{id:"example"},{id:"example"}] }), raw,
    JSON.stringify({ id:"example",gtype:"reversi1",finished:false }), raw];
  const source = questSource(async (url, options) => { requests.push(url); assert.equal(options.redirect,"manual"); return new Response(replies.shift()); });
  assert.deepEqual(await source.history(1, "player"), ["example","example"]);
  assert.equal(await source.game(1, "example"), raw);
  assert.equal(await source.game(1, "example"), null);
  await assert.rejects(source.game(5,"example"));
  await assert.rejects(source.history(1,"x/y"));
  assert.equal(requests[0], "https://questgames.net/games/reversi1/player.json");
  assert.equal(requests[1], "https://questgames.net/game/example.json");
  assert.deepEqual([...sources.keys()], ["quest"]);
});

test("upstream redirects, excessive bodies, and Retry-After are surfaced", async () => {
  for (const status of [302,403,404,429]) {
    const source = questSource(async () => new Response(null, { status, headers: { "Retry-After":"600" } }));
    await assert.rejects(source.game(5,"g"), e => e.status === status && e.retryAt > Date.now());
  }
  const large = questSource(async () => new Response("x".repeat(32769)));
  await assert.rejects(large.game(5,"g"), e => e.status === 413);
});

test("observed HTTP 200 Game not found is target-specific, other unknown errors remain failures",async()=>{
  const missing=questSource(async()=>new Response(JSON.stringify({error:"Game not found"})));
  await assert.rejects(missing.game(1,"g"),e=>e instanceof QuestTargetUnavailable);
  const unknown=questSource(async()=>new Response(JSON.stringify({error:"Overloaded"})));
  await assert.rejects(unknown.game(1,"g"),e=>!(e instanceof QuestTargetUnavailable));
});
