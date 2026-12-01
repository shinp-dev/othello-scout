import { HttpError, integer, param, parseJson, readText, sql, utf8 } from "./io.mjs";
import { digest, limits } from "./transfer.mjs";
const zero = "0".repeat(64), hex = /^[a-f0-9]{64}$/, keySource = /^[a-z][a-z0-9_-]{0,31}$/, keyId = /^[A-Za-z0-9_-]{1,100}$/;
const json = body => Response.json(body);
const dbState = db => db.prepare("SELECT * FROM dataset WHERE singleton=1").first();
const file = (db,id) => sql(db,"SELECT * FROM uploads WHERE id=?",id).first();
const published = db => db.prepare("SELECT id,hash,name,size,records,parts,sequence,created_at,published_at FROM uploads WHERE state='published' ORDER BY sequence").all();
const identity = (s,id) => typeof s==="string" && keySource.test(s) && typeof id==="string" && keyId.test(id);
const check = (ok, message, code=400) => { if (!ok) throw new HttpError(code,message); };
const zipped = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
const unzipped = async data => new Response(new Blob([Uint8Array.from(data)]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
export async function distributionStatus(db) {
  const state=await dbState(db), files=(await published(db)).results;
  return { dataset:state.id, sequence:state.sequence, rawThrough:state.raw_through, validCount:state.valid_count,
    organizedAt:state.organized_at, updatedAt:state.updated_at, files,
    bytes:files.reduce((a,f)=>a+f.size,0), active:state.active ? await file(db,state.active):null };
}
async function manifest(db) {
  // The sequence is read first; filter immutable files to that sequence.
  const d=await dbState(db);
  const files=(await sql(db,"SELECT id,hash,name,size,records,parts,sequence,created_at,published_at FROM uploads WHERE state='published' AND sequence<=? ORDER BY sequence",d.sequence).all()).results;
  return json({dataset:d.id,version:2,sequence:d.sequence,files:files.map(f=>({...f,format:"ndjson",state:"published",hash_algorithm:"sha256-part-chain"}))});
}
async function verifyDataset(db,body) {
  const d=await dbState(db);
  check(body?.dataset===d.id,"データセットが変更されました。再実行してください",409);
  return d;
}
function range(body,d) {
  integer(body.from,0,Number.MAX_SAFE_INTEGER,"from"); integer(body.through,body.from,Number.MAX_SAFE_INTEGER,"through");
  check(body.from===d.raw_through,"整理位置が変更されました。再実行してください",409);
  check(body.through-body.from<=5000,"一度に整理する範囲は5000件までです");
}
async function checkHead(raw,through) {
  const {head}=await raw.prepare("SELECT COALESCE(MAX(seq),0) head FROM raw_games").first();
  check(through<=head,"生棋譜の範囲が不正です");
}
async function begin(db,raw,body) {
  const d=await verifyDataset(db,body);
  check(typeof body.hash==="string"&&hex.test(body.hash),"ファイルのハッシュが不正です");
  integer(body.size,1,limits.file,"size");
  const existing=await sql(db,"SELECT * FROM uploads WHERE hash=? AND state IN ('active','published')",body.hash).first();
  if(existing) {check(existing.size===body.size&&existing.raw_from===body.from&&existing.raw_through===body.through,"登録済みファイルと範囲が異なります",409);return json(existing);}
  range(body,d); await checkHead(raw,body.through);
  check(!d.active,"別の整理ファイルが処理中です。再実行してください",409);
  const id=crypto.randomUUID().replace(/-/g,""), name=(d.sequence===0?"base-":"delta-")+String(d.sequence+1).padStart(6,"0")+".ndjson";
  await db.batch([
    sql(db,"UPDATE dataset SET active=? WHERE singleton=1 AND active IS NULL AND raw_through=?",id,body.from),
    sql(db,`INSERT INTO uploads(id,hash,name,size,chain,raw_from,raw_through,state,created_at)
      SELECT ?,?,?,?,?,?,?,'active',? WHERE EXISTS(SELECT 1 FROM dataset WHERE active=?)`,
      id,body.hash,name,body.size,zero,body.from,body.through,Date.now(),id)
  ]);
  const created=await file(db,id); check(created,"別のPCが処理を開始しました",409); return json(created);
}
const indexSql=`SELECT e.source,e.game_id,e.hash,e.file_id,e.part_offset,e.ordinal,e.deleted,u.sequence
 FROM json_each(?) j JOIN effective_catalog e ON e.source=json_extract(j.value,'$[0]') AND e.game_id=json_extract(j.value,'$[1]')
 JOIN uploads u ON u.id=e.file_id WHERE e.hash IS NOT NULL`;
async function lookup(db,keys) {
  return (await sql(db,indexSql,JSON.stringify(keys)).all()).results;
}
async function indexLookup(db,body) {
  await verifyDataset(db,body);
  check(Array.isArray(body.keys)&&body.keys.length<=256&&body.keys.every(k=>Array.isArray(k)&&identity(k[0],k[1])),"対局ID一覧が不正です");
  return json(await lookup(db,body.keys));
}
async function indexPage(db,url) {
  const d=await dbState(db);
  check(url.searchParams.get("dataset")===d.id,"データセットが変更されました",409);
  check(param(url,"sequence",d.sequence)===d.sequence,"索引が更新されました。最初から取得してください",409);
  const source=url.searchParams.get("source")||"",id=url.searchParams.get("id")||"";
  const rows=(await sql(db,`SELECT e.source,e.game_id,e.hash,e.file_id,e.part_offset,e.ordinal,e.deleted,u.sequence
    FROM effective_catalog e JOIN uploads u ON u.id=e.file_id
    WHERE (e.source,e.game_id)>(?,?) AND e.hash IS NOT NULL ORDER BY e.source,e.game_id LIMIT 500`,source,id).all()).results;
  check((await dbState(db)).sequence===d.sequence,"索引が更新されました。最初から取得してください",409);
  return new Response(await zipped(rows.map(r=>JSON.stringify(r)+"\n").join("")),{headers:{"Content-Type":"application/gzip","X-Sequence":String(d.sequence),"X-Has-More":String(rows.length===500)}});
}
async function validate(text) {
  check(text.endsWith("\n"),"分割は改行で終了してください");
  const lines=text.slice(0,-1).split("\n");
  integer(lines.length,1,limits.lines,"分割行数");
  const seen=new Set();
  const parsed=lines.map((line,i)=>{
    const r=parseJson(line);
    check(r&&identity(r.source,r.id)&&typeof r.hash==="string"&&hex.test(r.hash)&&
      (r.previous_hash===null || typeof r.previous_hash==="string"&&hex.test(r.previous_hash)),"差分レコードの形式が不正です");
    const k=r.source+":"+r.id;check(!seen.has(k),"同じファイル内の対局ID重複");seen.add(k);
    if(r.record!==null) {
      check(typeof r.record==="string","recordの形式が不正です");
      const g=parseJson(r.record);
      check(g?.schema===1&&g.source===r.source&&g.id===r.id&&[1,5].includes(g.mode)&&
        typeof g.date==="string"&&typeof g.black==="string"&&typeof g.white==="string"&&
        Array.isArray(g.moves)&&g.moves[0]===37&&g.moves.length<=128&&g.moves.every(m=>Number.isInteger(m)&&m>=-1&&m<=63),"整理済み棋譜形式が不正です");
    }
    return {...r,ordinal:i,deleted:r.record===null?1:0};
  });
  // Hash the exact UTF-8 canonical record string; no JS/C# reserialization ambiguity.
  await Promise.all(parsed.map(async r=>check(await digest(r.record??("!"+r.source+":"+r.id))===r.hash,"棋譜ハッシュが一致しません")));
  return parsed;
}
async function stage(db,id,offset,req) {
  const u=await file(db,id);check(u,"ファイルがありません",404);
  const text=await readText(req,limits.part),size=utf8.encode(text).length,sha=await digest(text);
  check(sha===req.headers.get("X-Part-SHA256"),"分割ハッシュが一致しません");
  const old=await sql(db,"SELECT digest FROM upload_parts WHERE upload_id=? AND offset=?",id,offset).first();
  if(old){check(old.digest===sha,"分割内容が異なります",409);return json(u);}
  check(u.state==="active"&&offset===u.received&&size>0&&offset+size<=u.size,"受信位置が変更されました",409);
  const records=await validate(text);
  const keys=records.map(r=>[r.source,r.id]);
  // Detect earlier parts of this same active file, even though they are hidden.
  const staged=await sql(db,`SELECT 1 FROM json_each(?) j JOIN catalog c ON c.source=json_extract(j.value,'$[0]') AND c.game_id=json_extract(j.value,'$[1]') WHERE c.file_id=? LIMIT 1`,JSON.stringify(keys),id).first();
  check(!staged,"同じファイルに対局IDが重複しています",409);
  const current=new Map((await lookup(db,keys)).map(r=>[r.source+":"+r.game_id,r]));
  let change=0;
  const entries=records.map(r=>{
    const p=current.get(r.source+":"+r.id);
    check((p?.hash??null)===r.previous_hash,"対局が他のPCで更新されました。最初から整理してください",409);
    check(p?.hash!==r.hash,"変更のない対局です",409);
    change+=(r.deleted?0:1)-(p&&!p.deleted?1:0);
    return [r.source,r.id,r.hash,r.ordinal,r.deleted,p?.hash??null,p?.file_id??null,p?.part_offset??null,p?.ordinal??null,p?.deleted??null];
  });
  const chain=await digest(u.chain+":"+sha),body=await zipped(text);
  const guard="EXISTS(SELECT 1 FROM uploads WHERE id=? AND state='active' AND received=?) AND EXISTS(SELECT 1 FROM dataset WHERE active=?)";
  await db.batch([
    sql(db,`INSERT INTO upload_parts(upload_id,offset,size,digest,body) SELECT ?,?,?,?,? WHERE ${guard}`,id,offset,size,sha,body.buffer,id,offset,id),
    sql(db,`INSERT INTO catalog(source,game_id,hash,file_id,part_offset,ordinal,deleted,prev_hash,prev_file_id,prev_offset,prev_ordinal,prev_deleted)
      SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),?,?,json_extract(value,'$[3]'),json_extract(value,'$[4]'),
      json_extract(value,'$[5]'),json_extract(value,'$[6]'),json_extract(value,'$[7]'),json_extract(value,'$[8]'),json_extract(value,'$[9]')
      FROM json_each(?) WHERE ${guard} ON CONFLICT(source,game_id) DO UPDATE SET
      hash=excluded.hash,file_id=excluded.file_id,part_offset=excluded.part_offset,ordinal=excluded.ordinal,deleted=excluded.deleted,
      prev_hash=excluded.prev_hash,prev_file_id=excluded.prev_file_id,prev_offset=excluded.prev_offset,prev_ordinal=excluded.prev_ordinal,prev_deleted=excluded.prev_deleted`,
      id,offset,JSON.stringify(entries),id,offset,id),
    sql(db,`UPDATE uploads SET received=received+?,records=records+?,parts=parts+1,chain=?,valid_delta=valid_delta+?
      WHERE id=? AND received=? AND state='active' AND EXISTS(SELECT 1 FROM dataset WHERE active=?)`,size,records.length,chain,change,id,offset,id)
  ]);
  const done=await sql(db,"SELECT digest FROM upload_parts WHERE upload_id=? AND offset=?",id,offset).first();
  check(done?.digest===sha,"受信位置が変更されました",409);
  return json(await file(db,id));
}
async function publish(db,id) {
  const u=await file(db,id);check(u,"ファイルがありません",404);
  if(u.state==="published")return json(u);
  check(u.state==="active"&&u.received===u.size&&u.chain===u.hash&&u.records>0,"ファイルが未完了です",409);
  const now=Date.now();
  await db.batch([
    sql(db,`UPDATE uploads SET state='published',sequence=(SELECT sequence+1 FROM dataset),published_at=?
      WHERE id=? AND state='active' AND received=size AND chain=hash AND EXISTS(SELECT 1 FROM dataset WHERE active=? AND raw_through=uploads.raw_from)`,now,id,id),
    sql(db,`UPDATE dataset SET active=NULL,sequence=sequence+1,valid_count=valid_count+?,
      raw_through=?,organized_at=?,updated_at=? WHERE active=? AND EXISTS(SELECT 1 FROM uploads WHERE id=? AND state='published')`,
      u.valid_delta,u.raw_through,now,now,id,id)
  ]);
  const complete=await file(db,id);check(complete.state==="published","整理位置が変更されました",409);return json(complete);
}
async function checkpoint(db,raw,body) {
  const d=await verifyDataset(db,body);
  integer(body.from,0,Number.MAX_SAFE_INTEGER,"from");integer(body.through,body.from,Number.MAX_SAFE_INTEGER,"through");
  if(body.through<=d.raw_through)return json(d);
  range(body,d);await checkHead(raw,body.through);
  const r=await sql(db,"UPDATE dataset SET raw_through=?,organized_at=? WHERE raw_through=? AND active IS NULL",body.through,Date.now(),body.from).run();
  check(r.meta.changes===1,"別のPCが整理中です",409);return json(await dbState(db));
}
async function abandon(db,id) {
  await db.batch([sql(db,"UPDATE uploads SET state='abandoned' WHERE id=? AND state='active'",id),sql(db,"UPDATE dataset SET active=NULL WHERE active=?",id)]);
  return json({ok:true});
}
async function readPart(db,id,offset) {
  const p=await sql(db,`SELECT p.body,p.size,p.digest,u.size total FROM upload_parts p JOIN uploads u ON u.id=p.upload_id
    WHERE p.upload_id=? AND p.offset=? AND u.state='published'`,id,offset).first();
  check(p,"公開済み分割がありません",404);
  const text=await unzipped(p.body);
  return new Response(text,{headers:{"Content-Type":"application/x-ndjson; charset=utf-8","X-Part-SHA256":p.digest,"X-Next-Offset":String(offset+p.size),"X-Has-More":String(offset+p.size<p.total)}});
}
async function record(db,url) {
  const source=url.searchParams.get("source"),id=url.searchParams.get("id");
  check(identity(source,id),"対局IDを確認してください");
  const r=(await lookup(db,[[source,id]]))[0];check(r,"対局がありません",404);
  const p=await readPart(db,r.file_id,r.part_offset);
  const line=(await p.text()).split("\n")[r.ordinal];
  return json(parseJson(line));
}
export async function distributionRoute(req,env,url,publicOnly=false) {
  const db=env.DIST,path=url.pathname,method=req.method;
  if(method==="GET"&&path==="/api/distribution/manifest")return manifest(db);
  const part=/^\/api\/distribution\/files\/([a-f0-9]{32})\/part$/.exec(path);
  if(method==="GET"&&part)return readPart(db,part[1],param(url,"offset",0));
  if(publicOnly)return null;
  if(method==="GET"&&path==="/api/distribution/status")return json(await distributionStatus(db));
  if(method==="GET"&&path==="/api/distribution/index")return indexPage(db,url);
  if(method==="GET"&&path==="/api/distribution/record")return record(db,url);
  if(method==="POST"&&path==="/api/distribution/lookup")return indexLookup(db,parseJson(await readText(req,65536)));
  if(method==="POST"&&path==="/api/distribution/uploads")return begin(db,env.DB,parseJson(await readText(req,2048)));
  if(method==="POST"&&path==="/api/distribution/checkpoint")return checkpoint(db,env.DB,parseJson(await readText(req,2048)));
  const m=/^\/api\/distribution\/uploads\/([a-f0-9]{32})\/(part|publish|abandon)$/.exec(path);
  if(m&&method==="PUT"&&m[2]==="part")return stage(db,m[1],param(url,"offset",0),req);
  if(m&&method==="POST"&&m[2]==="publish")return publish(db,m[1]);
  if(m&&method==="POST"&&m[2]==="abandon")return abandon(db,m[1]);
  return null;
}
