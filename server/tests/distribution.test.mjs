import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {getPlatformProxy} from "wrangler";
import {handle} from "../src/app.mjs";
import {digest} from "../src/transfer.mjs";
import {createHmac} from "node:crypto";
const token="test-distribution-secret";
const verifier=createHmac("sha256",token).update("othello-scout/admin/v1").digest("hex");
const assets={};
test("immutable delta, scoped index, pending invisibility, retries, correction, conflict and concurrent PC",async()=>{
  const p=await getPlatformProxy({configPath:"wrangler.jsonc",persist:false,remoteBindings:false,envFiles:[]});
  try{
    const env={...p.env,ADMIN_VERIFIER:verifier};
    for(const [db,sqlFile] of [[env.DB,"migrations/0001_raw_collector.sql"],[env.DIST,"distribution-migrations/0001_distribution.sql"]]){
      const migration=await readFile(sqlFile,"utf8");
      await db.batch(migration.split(";").map(q=>q.trim()).filter(Boolean).map(q=>db.prepare(q)));
    }
    await env.DB.prepare("INSERT INTO raw_games(seq,source,source_game_id,mode,player,rank,fetched_at,raw_json) VALUES (10,'quest','x',5,'p',1,1,'{}')").run();
    const base="/api/distribution";
    const api=(path,method="GET",body,admin=true,extra={})=>handle(new Request("https://test.invalid"+base+path,{method,body:body===undefined?undefined:typeof body==="string"?body:JSON.stringify(body),headers:{...(admin?{Authorization:"Bearer "+token,"X-Scout-Request":"admin"}:{}),...extra}}),env,assets);
    const val=async(...args)=>{const res=await api(...args);const json=await res.json();assert.equal(res.status,200,JSON.stringify(json));return json};
    const dataset=(await val("/status")).dataset;
    async function row(id, br=null,prev=null,deleted=false){
      const record=deleted?null:JSON.stringify({schema:1,source:"quest",id,mode:5,date:"2026-12-01T00:00:00.0000000Z",black:"a",white:"b",br,moves:[37]});
      return {source:"quest",id,record,hash:await digest(record??("!quest:"+id)),previous_hash:prev};
    }
    async function prepare(rows,from,through){
      const parts=rows.map(r=>JSON.stringify(r)+"\n"),hashes=await Promise.all(parts.map(digest));
      let hash="0".repeat(64);for(const h of hashes)hash=await digest(hash+":"+h);
      const body={dataset,hash,size:parts.reduce((n,s)=>n+new TextEncoder().encode(s).length,0),from,through};
      const u=await val("/uploads","POST",body);
      return {u,body,parts,hashes};
    }
    async function put(f,i,offset){return val("/uploads/"+f.u.id+"/part?offset="+offset,"PUT",f.parts[i],true,{"X-Part-SHA256":f.hashes[i]});}
    // Actual parallel requests from two PCs racing to acquire the same raw batch.
    const race=[await row("race-a"),await row("race-b")];
    const raceBodies=await Promise.all(race.map(async r=>{
      const text=JSON.stringify(r)+"\n",h=await digest(text);
      return {dataset,hash:await digest("0".repeat(64)+":"+h),size:new TextEncoder().encode(text).length,from:0,through:3};
    }));
    const raced=await Promise.all(raceBodies.map(body=>api("/uploads","POST",body)));
    assert.deepEqual(raced.map(r=>r.status).sort(),[200,409]);
    const won=await raced.find(r=>r.status===200).json();
    await val("/uploads/"+won.id+"/abandon","POST");
    const a=await row("a"),b=await row("b");
    const f=await prepare([a,b],0,3);
    assert.equal((await api("/lookup","POST",{dataset,keys:[["quest","a"]]},false)).status,401);
    const sends=await Promise.all([0,1].map(()=>api("/uploads/"+f.u.id+"/part?offset=0","PUT",f.parts[0],true,{"X-Part-SHA256":f.hashes[0]})));
    assert(sends.some(r=>r.status===200));assert(sends.every(r=>r.status===200||r.status===409));
    await put(f,0,0); // retry after concurrent transfer
    assert.equal((await val("/status")).active.received,f.parts[0].length);
    assert.equal((await val("/manifest","GET",undefined,false)).files.length,0);
    assert.equal((await val("/lookup","POST",{dataset,keys:[["quest","a"]]})).length,0);
    assert.equal((await api("/files/"+f.u.id+"/part?offset=0","GET",undefined,false)).status,404);
    assert.equal((await api("/uploads/"+f.u.id+"/publish","POST")).status,409);
    assert.equal((await api("/uploads","POST",{...f.body,hash:"a".repeat(64)})).status,409);
    assert.equal((await val("/uploads","POST",f.body)).received,f.parts[0].length);
    await put(f,1,f.parts[0].length);
    await val("/uploads/"+f.u.id+"/publish","POST");await val("/uploads/"+f.u.id+"/publish","POST");
    assert.equal((await val("/status")).validCount,2);
    assert.equal((await val("/uploads","POST",f.body)).state,"published");
    const dl=await api("/files/"+f.u.id+"/part?offset=0","GET",undefined,false);assert.equal(await dl.text(),f.parts[0]);
    const merged=await row("a",2000,a.hash),tomb=await row("b",null,b.hash,true);
    const g=await prepare([merged,tomb],3,5);await put(g,0,0);
    assert.equal((await val("/record?source=quest&id=a")).hash,a.hash);
    await put(g,1,g.parts[0].length);await val("/uploads/"+g.u.id+"/publish","POST");
    const s=await val("/status");assert.equal(s.validCount,1);assert.equal(s.rawThrough,5);assert.equal(s.files.length,2);
    const idx=await val("/lookup","POST",{dataset,keys:[["quest","a"],["quest","b"]]});
    assert.equal(idx.find(r=>r.game_id==="a").hash,merged.hash);assert.equal(idx.find(r=>r.game_id==="b").deleted,1);
    assert.equal((await val("/record?source=quest&id=a")).hash,merged.hash);
    const h=await prepare([await row("c")],5,7);await put(h,0,0);await val("/uploads/"+h.u.id+"/abandon","POST");
    assert.equal((await val("/lookup","POST",{dataset,keys:[["quest","c"]]})).length,0);
    const h2=await prepare([await row("c")],5,7);assert.notEqual(h2.u.id,h.u.id);await put(h2,0,0);await val("/uploads/"+h2.u.id+"/publish","POST");
    await val("/checkpoint","POST",{dataset,from:7,through:10});
    assert.equal((await val("/status")).rawThrough,10);
    assert.equal((await val("/manifest","GET",undefined,false)).files.length,3);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) count FROM raw_games").first()).count,1);
  }finally{await p.dispose();}
});
