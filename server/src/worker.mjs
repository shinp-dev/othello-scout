import {modes,playerId,normalizeGame,historyIds,rankingRows,nextPage} from "./core.mjs";
const BASE="https://questgames.net";
const day=()=>new Date().toISOString().slice(0,10);
const int=(v,def,min,max)=>{const n=Number(v);return v!==undefined&&v!==null&&v!==""&&Number.isSafeInteger(n)&&n>=min&&n<=max?n:def};
const q=(db,s,...a)=>db.prepare(s).bind(...a);
const json=(v,status=200,extra={})=>new Response(JSON.stringify(v),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...extra}});
const config=e=>({top:int(e.TOP_N,100,1,100),min:int(e.MIN_RATING,2000,0,9999),budget:int(e.DAILY_REQUEST_BUDGET,300,1,1440),interval:int(e.HISTORY_INTERVAL_MINUTES,360,10,10080)*60000});
function authorized(req,secret){const header=req.headers.get("Authorization")||"";if(typeof secret!=="string"||secret.length<24)return false;const expected="Bearer "+secret;return header.length===expected.length&&crypto.subtle.timingSafeEqual(new TextEncoder().encode(header),new TextEncoder().encode(expected))}
async function boundedJson(res,max=512*1024){const len=Number(res.headers.get("content-length"));if(len>max)throw Error("response too large");const reader=res.body?.getReader();if(!reader)throw Error("no body");let total=0,parts=[];try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>max)throw Error("response too large");parts.push(value)}}finally{await reader.cancel().catch(()=>{});reader.releaseLock()}const bytes=new Uint8Array(total);let at=0;for(const p of parts){bytes.set(p,at);at+=p.length}return JSON.parse(new TextDecoder().decode(bytes))}
async function reserve(env){const budget=config(env).budget,d=day();const row=await q(env.DB,"UPDATE state SET day=?,requests=CASE WHEN day=? THEN requests+1 ELSE 1 END WHERE id=1 AND pause_until<=? AND (day<>? OR requests<?) RETURNING requests",d,d,Date.now(),d,budget).first();if(!row)throw Object.assign(Error("daily budget or pause"),{stop:true})}
async function upstream(env,path){
 if(typeof path!=="string"||!path.startsWith("/")||path.startsWith("//")||path.includes("\\")||path.includes(".."))throw Error("invalid upstream path");
 const url=new URL(path,BASE);if(url.origin!==BASE||url.username||url.password)throw Error("invalid upstream host");
 await reserve(env);
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
 try{
  const r=await fetch(url,{signal:controller.signal,redirect:"error",headers:{"Accept":"application/json","User-Agent":"OthelloScout/0.3 research"},cf:{cacheTtl:0}});
  if(r.status===429||r.status===403){
   const ra=r.headers.get("retry-after");const parsed=ra&&/^\d+$/.test(ra)?Date.now()+Number(ra)*1000:Date.parse(ra||"");
   const until=Math.max(Date.now()+24*3600000,Number.isFinite(parsed)?parsed:0);
   await q(env.DB,"UPDATE state SET pause_until=?,last_error=? WHERE id=1",until,"upstream HTTP "+r.status).run();
   throw Object.assign(Error("upstream blocked; paused"),{stop:true,status:r.status})
  }
  if(!r.ok)throw Object.assign(Error("upstream HTTP "+r.status),{status:r.status});
  return await boundedJson(r);
 }finally{clearTimeout(timer)}
}
async function saveRanking(env,mode,rows){
 const db=env.DB;
 if(!rows.length)throw Error("no eligible ranking rows; old list retained");
 const stamp=mode===1?"rank1_at":"rank5_at";
 await db.batch([
  q(db,"UPDATE targets SET active=0 WHERE mode=? AND active=1",mode),
  q(db,"INSERT INTO targets(mode,player,rating,rank,active,next_at) SELECT ?,json_extract(value,'$.player'),json_extract(value,'$.rating'),json_extract(value,'$.rank'),1,0 FROM json_each(?) WHERE 1 ON CONFLICT(mode,player) DO UPDATE SET rating=excluded.rating,rank=excluded.rank,active=1",mode,JSON.stringify(rows)),
  q(db,"UPDATE state SET "+stamp+"=? WHERE id=1",Date.now())
 ]);
 return rows.length;
}
async function scanHistory(env,t){
 const db=env.DB,now=Date.now();
 // Keep a target's history retry bounded; never advance a cursor over unrecorded jobs.
 try{
  const raw=await upstream(env,"/games/"+modes[t.mode]+"/"+encodeURIComponent(t.player)+".json");
  const ids=historyIds(raw);
  await db.batch([
   q(db,"INSERT OR IGNORE INTO jobs(id,mode,next_at) SELECT value,?,? FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM games WHERE id=value) AND NOT EXISTS(SELECT 1 FROM pending WHERE id=value)",t.mode,now,JSON.stringify(ids)),
   q(db,"UPDATE targets SET last_at=?,last_count=?,next_at=? WHERE mode=? AND player=?",now,ids.length,now+config(env).interval,t.mode,t.player)
  ]);
 }catch(e){
  if(!e.stop)await q(db,"UPDATE targets SET next_at=? WHERE mode=? AND player=?",now+30*60000,t.mode,t.player).run();
  throw e
 }
}
async function processGame(env,job){
 const db=env.DB,now=Date.now();
 try{
  const raw=await upstream(env,"/game/"+encodeURIComponent(job.id)+".json");
  const r=normalizeGame(raw,job.id,job.mode,now,config(env).min);
  if(r.game){const g=r.game;await db.batch([
    q(db,"INSERT OR IGNORE INTO pending(id,mode,date,black,white,br,wr,result,result_source,moves,collected_at) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM games WHERE id=?)",g.id,g.mode,g.date,g.black,g.white,g.br,g.wr,g.result,g.result_source,JSON.stringify(g.moves),g.collected_at,g.id),
    q(db,"DELETE FROM jobs WHERE id=?",job.id)
  ])}else if(r.retry){await retryJob(db,job,r.reason)}else await q(db,"UPDATE jobs SET state='rejected',reason=? WHERE id=?",r.reason,job.id).run();
 }catch(e){if(!e.stop)await retryJob(db,job,e.status===404?"not_found":"fetch_error");throw e}
}
async function retryJob(db,job,reason){const n=job.attempts+1;await q(db,"UPDATE jobs SET attempts=?,state=?,reason=?,next_at=? WHERE id=?",n,n>=5?"rejected":"queued",reason,Date.now()+Math.min(24*60,15*2**(n-1))*60000,job.id).run()}
export async function flush(db,now=Date.now(),force=false){
 const p=await q(db,"SELECT COUNT(*) AS n, MIN(collected_at) AS oldest FROM (SELECT collected_at FROM pending ORDER BY collected_at,id LIMIT 20)").first();
 if(!p.n||(!force&&p.n<20&&p.oldest>now-3600000))return 0;
 // INSERT and deletion are one D1 transaction. Public seq is assigned only here.
 const r=await db.batch([
 q(db,"INSERT INTO games(id,mode,date,black,white,br,wr,result,result_source,moves,collected_at) SELECT id,mode,date,black,white,br,wr,result,result_source,moves,collected_at FROM pending WHERE 1 ORDER BY collected_at,id LIMIT 20 ON CONFLICT(id) DO NOTHING"),
 q(db,"DELETE FROM pending WHERE id IN(SELECT id FROM pending ORDER BY collected_at,id LIMIT 20) AND EXISTS(SELECT 1 FROM games WHERE games.id=pending.id)")
 ]);
 return r[0].meta.changes;
}
async function tick(env){
 if(env.COLLECTION_ENABLED!=="true")return;
 const db=env.DB,now=Date.now(),lease=crypto.randomUUID();
 const state=await q(db,"UPDATE state SET lease=?,lease_until=?,ticks=ticks+1,last_tick=? WHERE id=1 AND lease_until<=? RETURNING *",lease,now+90000,now,now).first();
 if(!state)return;
 try{
  await flush(db,now);
  if(state.pause_until>now)return;
  if(state.day===day()&&state.requests>=config(env).budget)return;
  // At most ONE upstream request per trigger; ranking fetches only with explicitly verified paths.
  for(const mode of [1,5]){
   const path=env["RANKING_PATH_"+mode],stamp=state["rank"+mode+"_at"];
   if(path&&now-stamp>=86400000&&now-state["rank"+mode+"_try"]>=6*3600000){await q(db,"UPDATE state SET rank"+mode+"_try=? WHERE id=1",now).run();const rows=rankingRows(await upstream(env,path),config(env).top,config(env).min);await saveRanking(env,mode,rows);return}
  }
  const target=await q(db,"SELECT mode,player FROM targets WHERE active=1 AND next_at<=? ORDER BY next_at,rank LIMIT 1",now).first();
  const job=await q(db,"SELECT id,mode,attempts FROM jobs WHERE state='queued' AND next_at<=? ORDER BY next_at,id LIMIT 1",now).first();
  // Alternate history and detail, while favoring detail two times out of three.
  const backlog=job?(await q(db,"SELECT COUNT(*) AS n FROM (SELECT id FROM jobs WHERE state='queued' LIMIT 300)").first()).n:0;
  if(target&&backlog<300&&(!job||state.ticks%3===0))await scanHistory(env,target);
  else if(job)await processGame(env,job);
  await flush(db,Date.now());
  await q(db,"UPDATE state SET last_error=NULL WHERE id=1 AND lease=?",lease).run();
 }catch(e){if(!e.stop)await q(db,"UPDATE state SET last_error=? WHERE id=1 AND lease=?",String(e.message).slice(0,180),lease).run();console.warn("collection stopped for tick",String(e.message))}
 finally{await q(db,"UPDATE state SET lease=NULL,lease_until=0 WHERE id=1 AND lease=?",lease).run()}
}
async function sync(env,u){
 const parse=(k,def)=>{const v=u.searchParams.get(k);if(v===null)return def;if(!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v)))throw Error("invalid "+k);return Number(v)};
 let after,limit,head;try{after=parse("after",0);limit=parse("limit",250);head=parse("head",null);if(limit<1||limit>500)throw Error("limit 1..500")}catch(e){return json({error:e.message},400)}
 const latest=(await q(env.DB,"SELECT COALESCE(MAX(seq),0) AS head FROM games").first()).head;
 if(head===null)head=latest;
 if(after>head||head>latest)return json({error:"cursor_out_of_range",head:latest},409);
 const rows=(await q(env.DB,"SELECT seq,id,mode,date,black,white,br,wr,result,result_source,moves FROM games WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?",after,head,limit+1).all()).results;
 // Cloudflare negotiates gzip/br automatically for JSON when the client supports it.
 return json(nextPage(rows,after,limit,head));
}
async function handle(req,env){
 const u=new URL(req.url),p=u.pathname;
 if(p==="/health"&&req.method==="GET")return json({ok:true,version:1});
 if(p.startsWith("/v1/")&&!authorized(req,env.SYNC_TOKEN))return json({error:"unauthorized"},401);
 if(p.startsWith("/admin/")&&!authorized(req,env.ADMIN_TOKEN))return json({error:"unauthorized"},401);
 if(req.method==="GET"&&p==="/v1/sync")return sync(env,u);
 if(req.method==="GET"&&p==="/admin/status"){
  const db=env.DB;const [s,g,pend,j,t]=await Promise.all([q(db,"SELECT day,requests,pause_until,last_tick,last_error,rank1_at,rank5_at FROM state WHERE id=1").first(),q(db,"SELECT mode,COUNT(*) n FROM games GROUP BY mode").all(),q(db,"SELECT COUNT(*) n FROM pending").first(),q(db,"SELECT state,COUNT(*) n FROM jobs GROUP BY state").all(),q(db,"SELECT mode,COUNT(*) n FROM targets WHERE active=1 GROUP BY mode").all()]);
  return json({enabled:env.COLLECTION_ENABLED==="true",...s,games:g.results,pending:pend.n,jobs:j.results,targets:t.results})
 }
 if(req.method==="POST"&&p==="/admin/ranking"){
  try{const body=await boundedJson(req,128*1024),mode=body.mode;if(mode!==1&&mode!==5)return json({error:"mode must be 1 or 5"},400);
  const rows=rankingRows(body.players,config(env).top,config(env).min);if(!rows.length)return json({error:"no eligible ranking rows"},400);
  return json({mode,accepted:await saveRanking(env,mode,rows)})}catch(e){console.warn("ranking import failed",e.message);return json({error:"invalid ranking or database failure"},400)}
 }
 return json({error:"not_found"},404)
}
export default {async fetch(req,env){try{return await handle(req,env)}catch(e){console.error("request error",e.message);return json({error:"temporarily_unavailable"},503,{"Retry-After":"60"})}},async scheduled(event,env,ctx){ctx.waitUntil(tick(env))}};
