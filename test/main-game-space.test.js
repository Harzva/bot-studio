'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
test('desktop game service initializes the real synchronous factory once and exposes its lifecycle handle',async t=>{
  const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'main-game-service-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const start=source.indexOf('function getGameSpaceService()'),end=source.indexOf('\nfunction getProjectCollaborationHost()',start);
  const organization={};let lookups=0;
  const context={gameSpaceServicePromise:null,gameSpaceService:null,assertExecutionOpen(){},
    getOrgWorkspaceService:async()=>{lookups++;return organization;},path,app:{getPath:()=>home},
    createGameRunner:()=>()=>{},openGameSpaceService:require('../src/game-space-service').openGameSpaceService,
    sendWorkbench(){}};
  vm.createContext(context);vm.runInContext(source.slice(start,end),context);
  const service=await context.getGameSpaceService();
  assert.equal(context.gameSpaceService,service);assert.equal(await context.getGameSpaceService(),service);
  assert.equal(lookups,1);assert.equal(service.isBusy(),false);await service.close();
});
test('game bridge rechecks shutdown after async lookup before mutation',async()=>{
  const start=source.indexOf('  // Dedicated game bridge;'),end=source.indexOf('  // Game IDs are catalog keys',start),handlers=new Map();let release,allowed=true,mutations=0;
  assert(start>0&&end>start);
  const pending=new Promise(resolve=>{release=resolve;});
  vm.runInNewContext(source.slice(start,end),{handle:(channel,fn)=>handlers.set(channel,fn),getGameSpaceService:()=>pending,assertExecutionOpen(){if(!allowed)throw new Error('shutdown');}});
  const call=handlers.get('game-space:command')(null,{});allowed=false;release({command(){mutations++;}});const result=await call;
  assert.equal(result.ok,false);assert.equal(mutations,0);assert.equal(result.message,'shutdown');
});
