'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createWorkspaceServiceDomain}=require('../src/main-domains/workspace-service');
const {registerSettingsModelsIpc}=require('../src/main-domains/ipc-settings-models');
test('desktop game service initializes the real synchronous factory once and exposes its lifecycle handle',async t=>{
  const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'main-game-service-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const organization={};let lookups=0;
  const context={gameSpaceServicePromise:null,gameSpaceService:null,assertExecutionOpen(){},
    orgWorkspaceServicePromise:Promise.resolve(organization),path,app:{getPath:()=>home},
    createGameRunner:()=>()=>{},openGameSpaceService(options){
      lookups++;assert.equal(options.organization,organization);
      return require('../src/game-space-service').openGameSpaceService(options);
    },
    sendWorkbench(){}};
  Object.assign(context,createWorkspaceServiceDomain(context));
  const service=await context.getGameSpaceService();
  assert.equal(context.gameSpaceService,service);assert.equal(await context.getGameSpaceService(),service);
  assert.equal(lookups,1);assert.equal(service.isBusy(),false);await service.close();
});
test('game bridge rechecks shutdown after async lookup before mutation',async()=>{
  const handlers=new Map();let release,allowed=true,mutations=0;
  const pending=new Promise(resolve=>{release=resolve;});
  registerSettingsModelsIpc({registerMarketSourceIpc(){},registerGameMarketIpc(){},registerSkinMaterialsIpc(){},handle:(channel,fn)=>handlers.set(channel,fn),getGameSpaceService:()=>pending,assertExecutionOpen(){if(!allowed)throw new Error('shutdown');}});
  const call=handlers.get('game-space:command')(null,{});allowed=false;release({command(){mutations++;}});const result=await call;
  assert.equal(result.ok,false);assert.equal(mutations,0);assert.equal(result.message,'shutdown');
});
