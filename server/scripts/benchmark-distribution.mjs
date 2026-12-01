import {DatabaseSync} from "node:sqlite";
import {readFileSync,statSync} from "node:fs";
import {gzipSync} from "node:zlib";
import {createHash} from "node:crypto";
const path=process.argv[2],db=new DatabaseSync(path);
db.exec(readFileSync("distribution-migrations/0001_distribution.sql","utf8"));
db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;");
const c=db.prepare("INSERT INTO catalog(source,game_id,hash,file_id,part_offset,ordinal,deleted) VALUES (?,?,?,?,?,?,0)");
const u=db.prepare("INSERT INTO uploads(id,hash,name,size,received,records,parts,chain,raw_from,raw_through,state,sequence,created_at,published_at) VALUES (?,?,?,?,?,?,?,?,?,?,'published',?,?,?)");
const p=db.prepare("INSERT INTO upload_parts VALUES(?,?,?,?,?)");
const sha=s=>createHash("sha256").update(s).digest("hex");
let t=performance.now(),counter=0,seq=0,bytes=0,compressed=0,peak=0;
for(let from=0;from<1000000;from+=5000){
  let id=(++seq).toString(16).padStart(32,"0"),offset=0,parts=0,lines=[];
  db.exec("BEGIN"); u.run(id,sha(id),id+".ndjson",0,0,5000,0,sha(id),from,from+5000,seq,0,0);
  for(let n=from;n<from+5000;n++){
    // Deliberately diverse synthetic metadata and steps; storage sizing only, not legal-board replay.
    const gid=sha("game-"+n).slice(0,22),rng=sha("moves-"+n),moves=[37,...Array.from({length:58},(_,i)=>parseInt(rng.slice(i%31*2,i%31*2+2),16)%64)];
    const record=JSON.stringify({schema:1,source:"quest",id:gid,mode:n%2?1:5,date:new Date(1700000000000+n*10000).toISOString(),black:"p"+(n%50000),white:"q"+(n%40000),br:1600+n%900,wr:1700+n%900,br_after:1601+n%900,wr_after:1699+n%900,result:n%3-1,result_source:"board",final_status:null,moves});
    const hash=sha(record),line=JSON.stringify({source:"quest",id:gid,hash,previous_hash:null,record})+"\n";
    if(lines.length>=75){const s=lines.join(""),g=gzipSync(s);p.run(id,offset,Buffer.byteLength(s),sha(s),g);offset+=Buffer.byteLength(s);compressed+=g.length;parts++;lines=[];}
    c.run("quest",gid,hash,id,offset,lines.length);lines.push(line);counter++;
  }
  if(lines.length){const s=lines.join(""),g=gzipSync(s);p.run(id,offset,Buffer.byteLength(s),sha(s),g);offset+=Buffer.byteLength(s);compressed+=g.length;parts++;}
  db.prepare("UPDATE uploads SET size=?,received=?,parts=? WHERE id=?").run(offset,offset,parts,id);
  db.exec("COMMIT");bytes+=offset;peak=Math.max(peak,process.memoryUsage().rss);
  if(counter===100000||counter===1000000)console.log(JSON.stringify({rows:counter,seconds:((performance.now()-t)/1000).toFixed(2),dbMiB:(statSync(path).size/1048576).toFixed(2),logicalMiB:(bytes/1048576).toFixed(2),gzipMiB:(compressed/1048576).toFixed(2),peakRssMiB:(peak/1048576).toFixed(2)}));
}
console.log(db.prepare("EXPLAIN QUERY PLAN SELECT e.source,e.game_id,e.hash,e.file_id,e.part_offset,e.ordinal,e.deleted,u.sequence FROM json_each(?) j JOIN effective_catalog e ON e.source=json_extract(j.value,'$[0]') AND e.game_id=json_extract(j.value,'$[1]') JOIN uploads u ON u.id=e.file_id WHERE e.hash IS NOT NULL").all('[["quest","a"]]'));
db.close();
