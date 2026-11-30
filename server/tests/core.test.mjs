import test from "node:test";
import assert from "node:assert/strict";
import {normalizeGame,historyIds,rankingRows,nextPage,replay} from "../src/core.mjs";
const fixture={id:"g1",gtype:"reversi",finished:true,created:"2026-11-01T00:00:00Z",players:[{id:"PlayerA",oldR:2200},{id:"PlayerB",oldR:2100}],position:{moves:[{m:"f5"}]}};
test("normal game, canonical account IDs, unknown result stays unknown",()=>{
 const {game}=normalizeGame(fixture,"g1",5,123);
 assert.equal(game.black,"playera");assert.equal(game.result,null);assert.deepEqual(game.moves,[37]);
 const ps=fixture.players.map((p,i)=>({...p,newR:p.oldR+(i?-3:3)}));
 assert.equal(normalizeGame({...fixture,players:ps},"g1",5,123).game.result,1);
});
test("excludes XOT, other modes, invalid moves, malformed rating and low rating",()=>{
 for(const g of [{...fixture,gtype:"reversix"},{...fixture,position:{...fixture.position,startPos:"custom"}},{...fixture,xot:true}])assert.equal(normalizeGame(g,"g1",5,0).reason,"non_standard_or_mode");
 assert.equal(normalizeGame({...fixture,position:{moves:[{m:"a1"}]}},"g1",5,0).reason,"illegal_or_empty");
 assert.equal(normalizeGame({...fixture,players:[{id:"a",oldR:1900},{id:"b",oldR:1800}]},"g1",5,0).reason,"below_rating");
 assert.equal(normalizeGame({...fixture,finished:false},"g1",5,0).retry,true);
});
test("history and ranking deduplicate and validate",()=>{
 assert.deepEqual(historyIds({games:[{id:"abc"},{id:"abc"},{id:"../bad"}]}),["abc"]);
 assert.deepEqual(rankingRows([{id:"AAA",rating:2400},{id:"aaa",rating:2300},{id:"bbb",rating:1800}]),[{player:"aaa",rating:2400,rank:1}]);
 assert.throws(()=>rankingRows([{id:"a",rating:"2100"}]));
});
test("cursor paging holds head and uses insertion sequence",()=>{
 const g=normalizeGame(fixture,"g1",5,0).game;
 const rows=[{...g,seq:2,moves:"[37]"},{...g,id:"g2",seq:7,moves:"[37]"}];
 const first=nextPage(rows,0,1,7);assert.equal(first.next,2);assert.equal(first.has_more,true);assert.equal(first.head,7);
 const last=nextPage(rows.slice(1),2,1,7);assert.equal(last.next,7);assert.equal(last.has_more,false);assert.deepEqual(last.games[0].moves,[37]);
 assert.equal(nextPage([],7,1,7).next,7);
});
test("replays real-shape completed fixture with explicit or inferred passes",()=>{
 const moves="f5 d6 c3 f4 f6 f7 c6 b6 d7 c5 e6 d8 c4 c2 b5 a5 b4 d3 e7 e8 e3 a4 b3 d2 c1 c7 f3 d1 e1 e2 g5 g3 b1 h5 f1 b2 f2 g2 a1 a2 a3 - g1 - a6 - a7 - h1 h2 h3 h4 g4 - h6 - g6 g7 h8 h7 g8 b7 a8 f8 c8".split(" ").map(m=>({m}));
 const a=replay(moves),b=replay(moves.filter(v=>v.m!=="-"));assert.ok(a.terminal);assert.deepEqual(a,b);assert.equal(a.moves.filter(m=>m===-1).length,6);
});
