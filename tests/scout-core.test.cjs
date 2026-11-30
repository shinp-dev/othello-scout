const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
const script=html.split('<script>')[1].split('</script>')[0];
new Function(script);
const coreText=script.slice(script.lastIndexOf('function core()'),script.lastIndexOf(');'));
const C=new Function('return ('+coreText+')()')();
const games=C.sample();
assert.equal(games.length,240);
assert.equal(games.filter(g=>g.mode===1).length,120);
assert.equal(new Set(games.map(g=>g.id)).size,240);
for(const g of games){
  const {b,p}=C.position(g.moves);
  assert.equal(C.legal(b,p).length,0);
  assert.equal(C.legal(b,-p).length,0);
  assert.equal(Math.sign(b.reduce((a,v)=>a+v,0)),g.result);
}
const t=C.tree(games);
let comparisons=0;
for(const g of games.slice(0,30))for(let n=0;n<g.moves.length;n++){
  const prefix=g.moves.slice(0,n);
  assert.deepEqual(C.stats(games,t,prefix),C.stats(games,null,prefix));
  comparisons++;
}
for(const mode of [1,5])for(let r=2000;r<2600;r+=100){
  const gs=games.filter(g=>g.mode===mode&&((g.br>=r&&g.br<r+100)||(g.wr>=r&&g.wr<r+100)));
  const tree=C.tree(gs);
  for(const g of gs.slice(0,3))for(let n=0;n<20;n++){assert.deepEqual(C.stats(gs,tree,g.moves.slice(0,n)),C.stats(gs,null,g.moves.slice(0,n)));comparisons++;}
}
console.log('PASS: 240 legal terminal games, '+comparisons+' direct/cache comparisons.');
