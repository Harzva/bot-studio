'use strict';

// Test-only executable. All routes and target effects here are synthetic and
// never registered by the normal Web launcher.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto');
const {UnifiedWorkspaceService}=require('../../src/unified-workspace-service');
const {createProjectTaskAlternateAuthority}=require('../../src/project-task-alternate-authority');
const {createWebServer}=require('../../web-replica/server');

async function main(){
 const [, ,root,stage]=process.argv;
 const temp=fs.realpathSync(os.tmpdir());
 if(!process.send||!path.isAbsolute(root)||fs.realpathSync(root)!==root||path.dirname(root)!==temp||
    !path.basename(root).startsWith('botstudio-alt-crash-')||!['before','after','reopen','browser'].includes(stage))throw Error('Isolated test workspace required');
 const spaceId='personal',scopeRevision=1,scope={spaceId,scopeRevision};
 const resultDir=path.join(root,'independent-target');
 const effectFile=path.join(resultDir,'durable-effect.json');
 const requestFile=path.join(root,'fixture-request.json');
 const projectDir=path.join(root,'project');
 const owner={id:'isolated-alternate-bot',name:'Isolated alternate bot'};
 let sourceCalls=0,targetCalls=0;
 const service=new UnifiedWorkspaceService({dir:path.join(root,'workspace'),
  getSnapshot:()=>({primaryBotId:owner.id,bots:[owner],spaces:[],legacyTasks:[]}),
  bindThreadExecution:()=>({executorId:'agent:claude',transport:'cli'}),
  resolveThreadExecution:()=>({name:'Fixture Agent',toolsEnabled:false}),
  getLegacyMessages:()=>[],getBot:({botId})=>botId===owner.id?owner:null,
  describeExecution:()=>({adapterId:'claude',transport:'cli',hostId:'local',configIdentity:'fixture',
   requestedModel:'fixture',resolvedModel:'fixture',spec:{cli:{}}}),
  execute:async input=>{
   sourceCalls++;
   input.onDispatch({trusted:true,adapterId:'claude',evidenceRef:'crash-web-preflight',
    boundary:'before-business-write',attemptPersisted:true,persistedBeforeBusinessBytes:true,businessBytesWritten:false,
    partialWrite:false,backpressure:false,writeThrew:false,firstAck:'not-started',modelRequestCount:0,
    toolEffectCount:0,sideEffectHooksEntered:false});
  },fileOptions:{watch:false}});
 await service.files.ready();
 service.state(scope);
 let request;
 if(stage==='reopen')request=Object.freeze(JSON.parse(fs.readFileSync(requestFile,'utf8')));
 else{
  for(const dir of [resultDir,projectDir])fs.mkdirSync(dir,{mode:0o700});
  const cmd=(action,operationId,extra)=>service.command({...scope,action,operationId,...extra});
  const botRef=service.botReference(spaceId,owner.id);
  const project=cmd('createProject','crash-demo-project',{name:'Synthetic project'}).entity;
  const binding=service.bindRoot({...scope,projectId:project.id,operationId:'crash-demo-root'},projectDir).entity;
  const task=cmd('createTask','crash-demo-task',{ownerBotRef:botRef,primaryProjectId:project.id,goal:'Synthetic effect only'}).entity;
  const thread=cmd('botStartThread','crash-demo-thread',{botRef,taskId:task.id,primaryProjectId:project.id,rootId:binding.id}).entity;
  const run=await cmd('sendThread','crash-demo-src',{threadId:thread.id,text:task.goal});
  await service.active.get(run.runId)?.promise;
  await new Promise(setImmediate);
  const original=service.read(spaceId,'Run',run.runId);
  assert.equal(original.status,'failed');
  request=Object.freeze({...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver'});
  fs.writeFileSync(requestFile,JSON.stringify(request),{mode:0o600,flag:'wx'});
 }
 const authority=createProjectTaskAlternateAuthority({service,timeoutMs:8000,resolveTarget:()=>({
  allowed:true,revision:1,choice:'codex-appserver',engine:'codex',profileId:'fixture-native-target',identity:'f'.repeat(64)}),
  targetPort:{isolatedFixtureOnly:true,async dispatch(key){
   targetCalls++;
   if(stage==='reopen')throw Error('No dispatch is allowed after reopening');
   if(stage==='after'||stage==='browser'){
    const fd=fs.openSync(effectFile,'wx',0o600);
    try{
     fs.writeFileSync(fd,JSON.stringify({...key,status:'committed',
      effectDigest:createHash('sha256').update('one synthetic target effect').digest('hex')}));
     fs.fsyncSync(fd);
    }finally{fs.closeSync(fd);}
   }
   if(stage==='browser')return;
   process.send({event:'boundary',stage,targetCalls});
   await new Promise(()=>{});
  },async lookup(key){
   if(!fs.existsSync(effectFile))return null;
   const row=JSON.parse(fs.readFileSync(effectFile,'utf8'));
   return row.attemptId===key.attemptId?row:null;
  }}});
 let confirmedKey,uiDeclined=false;
 if(stage!=='reopen'){
  authority.reserve(authority.approveReservation({...request,alternateReserve:true}));
  confirmedKey=authority.approveDispatch({...request,alternateDispatch:true});
 }
 const app=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'web-profile'),
  stateDir:path.join(root,'web-state'),runtimeRoot:root,desktopDataDir:path.join(root,'no-desktop'),isolated:true});
 const endpoint='/api/v1/fixture/alternate';
 app.router.on('GET',endpoint,({req,res})=>{
  if(req.headers['x-openbot-delegation-token']!==undefined||req.headers['x-openbot-codex-thread-id']!==undefined)
   return app.security.sendError(res,403,'CLI_SCOPE_DENIED','Owner only');
  const state=authority.status(request);
  app.security.sendJson(res,200,{...state,...(uiDeclined?{status:'declined'}:{}),sourceCalls,targetCalls,profileHash:app.governor.profileHash});
 });
 app.router.on('POST',endpoint+'/confirm',async({req,res,body})=>{
  if(req.headers['x-openbot-delegation-token']!==undefined||req.headers['x-openbot-codex-thread-id']!==undefined)
   return app.security.sendError(res,403,'CLI_SCOPE_DENIED','Owner only');
  if(!body||Array.isArray(body)||Object.keys(body).length!==1||body.confirmed!==true)
   return app.security.sendError(res,400,'INVALID_CONFIRMATION','Explicit confirmation required');
  try{app.security.sendJson(res,200,await authority.execute(confirmedKey));}
  catch(error){app.security.sendError(res,409,error.code||'UNCONFIRMED','No fresh confirmation');}
 });
 app.router.on('POST',endpoint+'/reconcile',async({req,res,body})=>{
  if(req.headers['x-openbot-delegation-token']!==undefined||req.headers['x-openbot-codex-thread-id']!==undefined)
   return app.security.sendError(res,403,'CLI_SCOPE_DENIED','Owner only');
  if(!body||Array.isArray(body)||Object.keys(body).length!==1||body.check!==true)
   return app.security.sendError(res,400,'INVALID_CONFIRMATION','Explicit receipt check required');
  try{app.security.sendJson(res,200,await authority.reconcile(request));}
  catch(error){app.security.sendError(res,409,error.code||'UNCONFIRMED','Receipt unavailable');}
 });
 if(stage==='browser'){
  const ui='/api/v1/fixture/alternate-ui';
  const serve=(res,mime,bytes)=>{res.writeHead(200,{'Content-Type':mime,'Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'"});res.end(bytes);};
  app.router.on('GET',ui,({res})=>serve(res,'text/html; charset=utf-8',
    '<!doctype html><meta charset=utf-8><title>备用接力验收</title><p id="status">检查中</p><button id="approve" disabled>确认备用接力</button><button id="decline" disabled>拒绝</button><a id="leave" href="'+ui+'/away">离开</a><script src="'+ui+'/client"></script>'));
  app.router.on('GET',ui+'/away',({res})=>serve(res,'text/html; charset=utf-8','<!doctype html><title>离开</title><p>没有派发</p>'));
  app.router.on('GET',ui+'/client',({res})=>serve(res,'application/javascript; charset=utf-8',
    fs.readFileSync(path.join(__dirname,'alternate-recovery-browser-client.js'))));
  app.router.on('POST',endpoint+'/decline',({req,res,body})=>{
   if(req.headers['x-openbot-delegation-token']!==undefined||req.headers['x-openbot-codex-thread-id']!==undefined)
    return app.security.sendError(res,403,'CLI_SCOPE_DENIED','Owner only');
   if(!body||Object.keys(body).length!==1||body.declined!==true)return app.security.sendError(res,400,'INVALID_CONFIRMATION','Explicit denial required');
   if(authority.status(request).status!=='reserved-not-dispatched'||!authority.revoke(confirmedKey))
    return app.security.sendError(res,409,'UNCONFIRMED','No fresh confirmation');
   uiDeclined=true;
   app.security.sendJson(res,200,{ok:true});
  });
 }
 const bound=await app.listen();
 process.send({event:'ready',url:bound.baseUrl,profileHash:bound.profileHash});
 process.on('SIGTERM',async()=>{try{await app.close();await service.close();}finally{process.exit(0);}});
}
main().catch(error=>{process.send?.({event:'fixture-error',message:String(error.message)});process.exitCode=1;process.disconnect?.();});
