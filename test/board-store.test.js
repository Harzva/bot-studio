'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store}=require('../src/store');
const layout=require('../src/board-layout');
test('Canvas camera and free positions survive restart without accepting per-window sizes',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-canvas-store-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=new Store(dir),bots=[{id:'alpha'},{id:'beta'}];
  assert.equal(store.save({bots,view:'board',boardCanvas:{camera:{x:-240,y:55,zoom:.65},positions:{alpha:{x:80,y:-120,width:99,height:11},beta:{x:680,y:20},deleted:{x:1,y:2}}}}).ok,true);
  assert.deepEqual(new Store(dir).load().boardCanvas,{version:1,camera:{x:-240,y:55,zoom:.65},positions:{alpha:{x:80,y:-120},beta:{x:680,y:20}}});
  const safe=layout.normalize({camera:{x:1e12,y:-1e12,zoom:999},positions:{alpha:{x:NaN,y:0},beta:{x:Infinity,y:0}}},['alpha','beta']);
  assert.deepEqual(safe,{version:1,camera:{x:layout.LIMIT,y:-layout.LIMIT,zoom:layout.MAX_ZOOM},positions:{}});
  assert.equal(layout.normalize(null,['alpha']).camera,null);
});
test('Board drafts and layout survive a new Store instance and discard removed Bot drafts',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-board-store-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const s=new Store(dir),bots=[{id:'alpha'},{id:'beta'}];
  assert.equal(s.save({bots,view:'board',boardLayout:'stack',boardDrafts:{alpha:'第一份\n草稿',beta:'第二份',deleted:'不应保留'}}).ok,true);
  const value=new Store(dir).load();assert.equal(value.view,'board');assert.equal(value.boardLayout,'stack');assert.deepEqual(value.boardDrafts,{alpha:'第一份\n草稿',beta:'第二份'});
  assert.equal(s.save({...value,bots:[bots[0]]}).ok,true);assert.deepEqual(s.load().boardDrafts,{alpha:'第一份\n草稿'});
});
test('Old snapshots and malformed layout preferences fall back without changing conversations',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-board-store-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const store=new Store(dir);
  const bots=[{id:'alpha',messages:[{role:'user',text:'保留这句话'}]}];
  assert.equal(store.save({bots,view:'unsupported',boardLayout:'unsupported',boardDrafts:{alpha:{invalid:true}}}).ok,true);
  const value=store.load();assert.equal(value.view,'chat');assert.equal(value.boardLayout,'grid');assert.deepEqual(value.boardDrafts,{});assert.deepEqual(value.bots,[{...bots[0],supervisionEnabled:false}]);
});
