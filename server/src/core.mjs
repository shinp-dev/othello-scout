export const modes={1:"reversi1",5:"reversi"};
const validId=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(x);
export const playerId=x=>typeof x==="string"&&/^[A-Za-z0-9_]{1,80}$/.test(x)?x.toLowerCase():null;
const dirs=[[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
export function initial(){let b=new Int8Array(64);b[27]=b[36]=-1;b[28]=b[35]=1;return b}
function flips(b,i,p){if(i<0||i>=64||b[i])return [];let out=[];for(const [dx,dy] of dirs){let x=i%8+dx,y=(i>>3)+dy,a=[];while(x>=0&&x<8&&y>=0&&y<8&&b[y*8+x]===-p){a.push(y*8+x);x+=dx;y+=dy}if(a.length&&x>=0&&x<8&&y>=0&&y<8&&b[y*8+x]===p)out.push(...a)}return out}
function hasMove(b,p){for(let i=0;i<64;i++)if(flips(b,i,p).length)return true;return false}
export function replay(raw){if(!Array.isArray(raw)||raw.length>120)return null;let b=initial(),p=1,moves=[];for(const entry of raw){const m=entry?.m;if(m==="-"){if(hasMove(b,p)||!hasMove(b,-p))return null;moves.push(-1);p=-p;continue}if(typeof m!=="string"||!/^[a-h][1-8]$/i.test(m))return null;const i=(Number(m[1])-1)*8+m.toLowerCase().charCodeAt(0)-97;let f=flips(b,i,p);if(!f.length){if(hasMove(b,p)||!hasMove(b,-p))return null;moves.push(-1);p=-p;f=flips(b,i,p);if(!f.length)return null}b[i]=p;for(const j of f)b[j]=p;moves.push(i);p=-p}const terminal=!hasMove(b,p)&&!hasMove(b,-p);return {moves,terminal,result:terminal?Math.sign(b.reduce((s,v)=>s+v,0)):null}}
export function normalizeGame(g,id,mode,now,minRate=2000){
 if(!g||g.id!==id||!validId(id)||!g.finished)return {retry:true,reason:"not_finished_or_mismatch"};
 if(g.gtype!==modes[mode]||g.position?.startPos&&String(g.position.startPos).trim()||g.xot||g.position?.xot)return {reason:"non_standard_or_mode"};
 const ps=g.players;if(!Array.isArray(ps)||ps.length!==2)return {reason:"bad_players"};
 const black=playerId(ps[0].id||ps[0].name),white=playerId(ps[1].id||ps[1].name);
 if(!black||!white||black===white||!ps.every(p=>typeof p.oldR==="number"&&Number.isFinite(p.oldR)&&p.oldR>=0&&p.oldR<10000))return {reason:"bad_rating_or_id"};
 const br=Math.round(ps[0].oldR),wr=Math.round(ps[1].oldR);
 if(Math.max(ps[0].oldR,ps[1].oldR)<minRate)return {reason:"below_rating"};
 const ts=typeof g.created==="string"?Date.parse(g.created):NaN;
 if(!Number.isFinite(ts))return {reason:"bad_date"};
 const r=replay(g.position?.moves);if(!r||!r.moves.length)return {reason:"illegal_or_empty"};
 let result=r.result,source=r.terminal?"board":"unknown";
 // Do not invent outcomes: a nonterminal game with missing result stays null.
 if(!r.terminal&&ps.every(p=>typeof p.newR==="number"&&Number.isFinite(p.newR))){
   const a=ps[0].newR-ps[0].oldR,b=ps[1].newR-ps[1].oldR;
   if(a*b<0){result=Math.sign(a);source="rating_delta_inferred"}
 }
 return {game:{id,mode,date:new Date(ts).toISOString(),black,white,br,wr,result,result_source:source,moves:r.moves,collected_at:now}};
}
export function historyIds(raw){const a=Array.isArray(raw)?raw:raw?.games;if(!Array.isArray(a))throw Error("unknown history schema");return [...new Set(a.filter(g=>validId(g?.id)).map(g=>g.id))].slice(0,100)}
export function rankingRows(raw,limit=100,min=2000){
 const a=Array.isArray(raw)?raw:raw?.players??raw?.rankings??raw?.ranking;
 if(!Array.isArray(a)||!a.length||a.length>10000)throw Error("unknown or empty ranking schema");
 const byId=new Map();
 for(const [i,v] of a.entries()){
  const player=playerId(v?.id||v?.name||v?.player),rating=v?.rating??v?.rate??v?.r,rank=v?.rank??i+1;
  if(!player||typeof rating!=="number"||!Number.isFinite(rating)||rating<0||rating>=10000||!Number.isInteger(rank)||rank<1)throw Error("invalid ranking row");
  if(rating>=min&&(!byId.has(player)||byId.get(player).rank>rank))byId.set(player,{player,rating:Math.round(rating),rank});
 }
 return [...byId.values()].sort((a,b)=>a.rank-b.rank||b.rating-a.rating).slice(0,limit);
}
export function nextPage(rows,after,limit,head){const more=rows.length>limit;const games=rows.slice(0,limit).map(r=>({seq:r.seq,id:r.id,mode:r.mode,date:r.date,black:r.black,white:r.white,br:r.br,wr:r.wr,result:r.result,result_source:r.result_source,moves:JSON.parse(r.moves)}));return {version:1,head,next:games.at(-1)?.seq??after,has_more:more,games}}
