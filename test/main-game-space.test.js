'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
test('game bridge rechecks shutdown after async lookup before mutation',async()=>{
  const start=source.indexOf('  // Dedicated game bridge;'),end=source.indexOf('  // Game IDs are catalog keys',start),handlers=new Map();let release,allowed=true,mutations=0;
  assert(start>0&&end>start);
  const pending=new Promise(resolve=>{release=resolve;});
  vm.runInNewContext(source.slice(start,end),{handle:(channel,fn)=>handlers.set(channel,fn),getGameSpaceService:()=>pending,assertExecutionOpen(){if(!allowed)throw new Error('shutdown');}});
  const call=handlers.get('game-space:command')(null,{});allowed=false;release({command(){mutations++;}});const result=await call;
  assert.equal(result.ok,false);assert.equal(mutations,0);assert.equal(result.message,'shutdown');
});
