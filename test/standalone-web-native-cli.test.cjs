'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createHash}=require('node:crypto');
const {Store}=require('../src/store');
const {allocateManagedNativeHome}=require('../src/native-managed-retirement');
const {captureStandaloneNativeGrant}=require('../src/standalone-web-native-authority');
const {openConfiguredNativeLane}=require('../web-replica/server/native-lane-bootstrap');
test('real standalone Web CLI loads an explicit private native lane without a Desktop process or real model dispatch',{
 skip:!process.env.BOTSTUDIO_CLAUDE_PROBE_BIN||!process.env.BOTSTUDIO_CLAUDE_PROBE_SDK||!process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,timeout:18000,
},async t=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-web-cli-')));
 const stateDir=path.join(dir,'state','web-native-test'),dataDir=path.join(dir,'profiles','web-native-test');
 const home=path.join(stateDir,'native-lane'),cwd=path.join(home,'web-native-project');
 const paths=[dataDir,path.join(stateDir,'native-workspace'),cwd,path.join(home,'runtime-home')];
 for(const p of paths)fs.mkdirSync(p,{recursive:true,mode:0o700});
 let runtime,live;
 const listener=http.createServer((_req,res)=>res.writeHead(500).end());
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 const port=listener.address().port;
 await new Promise(r=>listener.close(r));
 const endpoint='http://127.0.0.1:'+port+'/v1';
 const env={HOME:path.join(home,'runtime-home'),PATH:process.env.PATH,
   BOTSTUDIO_WEB_RUNTIME_ROOT:dir,BOTSTUDIO_WEB_NATIVE_LANE:'1',
   BOTSTUDIO_WEB_CLAUDE_KEY:'synthetic-cli-preview-only',BOTSTUDIO_WEB_CODEX_KEY:'synthetic-cli-preview-only'};
 const bot={id:'fictional-web-bot',name:'Fictional Web Bot',avatar:'orbit',model:'fixture-no-provider',harness:'legacy',
   toolsEnabled:false,messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
 assert.ok(new Store(dataDir).save({bots:[bot],activeId:bot.id,primaryBotId:bot.id,configOpen:false,botMode:'all',view:'chat'}).ok);
 t.after(async()=>{
  await runtime?.close();
  if(live&&live.exitCode===null&&live.signalCode===null){
   const stopped=new Promise(resolve=>live.once('exit',resolve));
   live.kill('SIGTERM');
   const timer=setTimeout(()=>{if(live.exitCode===null&&live.signalCode===null)live.kill('SIGKILL');},2500);
   await stopped;clearTimeout(timer);
  }
  fs.rmSync(dir,{recursive:true,force:true});
 });
 assert.equal(openConfiguredNativeLane({enabled:false}),null);
 const managedClaude=allocateManagedNativeHome(home),managedCodex=allocateManagedNativeHome(home);
 fs.writeFileSync(path.join(managedCodex.binding.home,'config.toml'),
  'model_provider="web_fake"\n[model_providers.web_fake]\nname="Preview only"\nbase_url="'+endpoint+'"\nwire_api="responses"\nrequires_openai_auth=false\n',{mode:0o600});
 const manifest={schema:'botstudio.web-native-lane/1',botId:bot.id,allowLiveProviders:false,
  claude:{bin:process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,nodeBin:process.execPath,sdkFile:process.env.BOTSTUDIO_CLAUDE_PROBE_SDK,
   binding:managedClaude.binding,profileId:'claude-preview',model:'claude-sonnet-4-6',endpoint},
  codex:{bin:process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,binding:managedCodex.binding,profileId:'codex-preview',model:'gpt-5.4',
   modelProvider:'web_fake',endpoint}};
 fs.writeFileSync(path.join(home,'owner-manifest.json'),JSON.stringify(manifest),{mode:0o600});
 assert.throws(()=>openConfiguredNativeLane({stateDir,dataDir,enabled:true,isolated:true,host:'0.0.0.0'}),{code:'UW_WEB_NATIVE_LANE_CONFIG_REQUIRED'});
 runtime=openConfiguredNativeLane({stateDir,dataDir,enabled:true,isolated:true,environment:env});
 const scope={spaceId:'personal',scopeRevision:1},ws=runtime.service;
 await ws.files.ready();ws.state(scope);
 const owner=ws.botReference('personal',bot.id);
 const project=ws.command({...scope,action:'createProject',name:'Isolated Web fixture',operationId:'new-project'}).entity;
 const root=ws.bindRoot({...scope,projectId:project.id,operationId:'scope-root'},cwd).entity;
 const thread=ws.command({...scope,action:'createThread',title:'Synthetic only',operationId:'source-thread',
  primaryProjectId:project.id,rootId:root.id,executionChoice:'codex-appserver',participatingBotRef:owner}).entity;
 ws.transcripts.append({spaceId:'personal',threadId:thread.id,operationId:'synthetic-message',messages:[
  {id:'synthetic-user-format',role:'user',text:'Only a synthetic preview',ts:Date.now()}
 ]});
 const grant=captureStandaloneNativeGrant(ws,{spaceId:'personal',logicalThreadId:thread.id,targetChoices:{claude:'claude-cli',codex:'codex-appserver'}});
 runtime.policy.write({grant,target:'claude'},{expectedRevision:0});
 assert.equal(runtime.readiness(),true);
 await runtime.close();runtime=null;
 const runner=path.resolve(__dirname,'../web-replica/bin/botstudio-web.js');
 live=spawn(process.execPath,[runner,'--host','127.0.0.1','--port',String(port),'--profile','web-native-test','--no-open'],{env,stdio:['ignore','pipe','pipe']});
 const address=await new Promise((resolve,reject)=>{
  let buffer='';
  live.stdout.on('data',chunk=>{buffer+=chunk;const line=buffer.match(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE/);if(line)resolve(line[1]);});
  live.once('error',reject);live.once('exit',code=>reject(Error('Fixture Web exited '+code)));
 });
 const secret=JSON.parse(fs.readFileSync(path.join(stateDir,'web-secret.json'),'utf8')).secret;
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const unauth=await fetch(address+'/api/v1/workspace/native-handoff/status');
 assert.ok([401,403].includes(unauth.status));
 const ok=await fetch(address+'/api/v1/workspace/native-handoff/status',{headers}).then(x=>x.json());
 assert.equal(ok.enabled,true);
 const resp=await fetch(address+'/api/v1/workspace/native-handoff',{method:'POST',headers,
  body:JSON.stringify({action:'preview',spaceId:'personal',sourceThreadId:thread.id,operationId:'cli-approved-preview'})}).then(x=>x.json());
 assert.equal(resp.preview.target,'claude');assert.equal(resp.preview.report.retainedMessages,1);
 assert.equal(fs.existsSync(path.join(manifest.claude.binding.home,'projects')),false);
 assert.equal(fs.existsSync(path.join(manifest.codex.binding.home,'sessions')),false);
 console.log('WEB_STANDALONE_CLI_RECEIPT',JSON.stringify({independentProcess:true,approvedOwner:true,readOnlyPreview:true,noDesktop:true,noNativeMutation:true}));
 await t.test('previous Web routes leave a candidate handoff draft untouched and cannot replay it',{
  skip:!process.env.BOTSTUDIO_WEB_PREVIOUS_RELEASE||!process.env.BOTSTUDIO_WEB_PREVIOUS_HASHES,
 },async()=>{
  const oldRepo=path.join(dir,'previous-web-rehearsal');
  const evidence=process.env.BOTSTUDIO_WEB_PREVIOUS_RELEASE;
  const release=JSON.parse(fs.readFileSync(path.join(evidence,'release.json'),'utf8'));
  const baseline=JSON.parse(fs.readFileSync(process.env.BOTSTUDIO_WEB_PREVIOUS_HASHES,'utf8')).files;
  const mustRestore=['web-replica/public/core/transport.js','web-replica/public/views/workspace-panel.js',
   'web-replica/server/routes/spaces-tasks.js','web-replica/shared/contract.js'];
  const absent=['web-replica/public/core/native-handoff-preview.js','web-replica/public/native-handoff.html',
   'web-replica/public/styles/native-handoff.css'];
  assert.deepEqual(Object.keys(release.files).sort(),[...mustRestore,...absent].sort());
  fs.mkdirSync(oldRepo,{mode:0o700});
  const stagedRepo=path.resolve(__dirname,'..');
  fs.cpSync(path.join(stagedRepo,'web-replica'),path.join(oldRepo,'web-replica'),{recursive:true});
  for(const rel of ['src','renderer','node_modules','package.json']){
   fs.symlinkSync(path.join(stagedRepo,rel),path.join(oldRepo,rel));
  }
  for(const rel of mustRestore){
   const prev=path.join(evidence,'previous',rel), bytes=fs.readFileSync(prev);
   assert.equal(createHash('sha256').update(bytes).digest('hex'),baseline[rel]);
   fs.writeFileSync(path.join(oldRepo,rel),bytes);
  }
  for(const rel of absent)fs.unlinkSync(path.join(oldRepo,rel));
  async function stop() {
   const closed=once(live,'exit');
   live.kill('SIGTERM');
   assert.equal((await closed)[0],0);
  }
  async function launch(file,environment) {
   live=spawn(process.execPath,[file,'--host','127.0.0.1','--port','0','--profile','web-native-test','--no-open'],
    {env:environment,stdio:['ignore','pipe','pipe']});
   let captured='';
   return Promise.race([
    new Promise(resolve=>live.stdout.on('data',chunk=>{
     captured+=chunk;
     const m=captured.match(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE/);
     if(m)resolve(m[1]);
    })),
    once(live,'exit').then(([code])=>{throw Error('Rollback fixture Web exited '+code);}),
   ]);
  }
  function call(url,data) {
   return fetch(url+'/api/v1/workspace/native-handoff',{method:'POST',headers,body:JSON.stringify(data),
    signal:AbortSignal.timeout(3000)});
  }
  const prepare={action:'prepare',spaceId:'personal',sourceThreadId:thread.id,
   operationId:'rollback-static-request',previewDigest:resp.preview.digest};
  const resolve={action:'resolve',spaceId:'personal',sourceThreadId:thread.id,operationId:prepare.operationId};
  const lost=await call(address,prepare);
  assert.equal(lost.status,200);
  await lost.body.cancel(); // Deliberately discard candidate response body.
  const recordedDraft=await call(address,resolve).then(r=>r.json());
  assert.ok(recordedDraft.transaction?.id);
  assert.notEqual(recordedDraft.transaction.status,'committed');
  await stop();

  // Read only this temporary Vault, never a formal user or desktop profile.
  function readCandidateReceipt() {
   const check=openConfiguredNativeLane({stateDir,dataDir,enabled:true,isolated:true,environment:env});
   const service=check.service;
   const tx=service.read('personal','HandoffTransaction',recordedDraft.transaction.id);
   const attempts=service.repository.listEntities({spaceId:'personal',type:'HandoffTransaction',includeArchived:true});
   return check.close().then(()=>({target:tx.targetThreadId,stage:tx.status,count:attempts.length}));
  }
  const beforeOld=await readCandidateReceipt();
  assert.ok(beforeOld.target);
  assert.equal(beforeOld.count,1);

  const {BOTSTUDIO_WEB_NATIVE_LANE:unused,...oldEnv}=env;
  const prior=await launch(path.join(oldRepo,'web-replica/bin/botstudio-web.js'),oldEnv);
  assert.equal((await fetch(prior+'/api/v1/tasks',{headers})).status,200);
  assert.equal((await call(prior,prepare)).status,404);
  assert.equal((await call(prior,resolve)).status,404);
  await stop();
  assert.deepEqual(await readCandidateReceipt(),beforeOld);

  const restored=await launch(runner,env);
  const recovered=await call(restored,resolve).then(r=>r.json());
  assert.deepEqual(recovered.transaction,recordedDraft.transaction);
  const same=await call(restored,prepare).then(r=>r.json());
  assert.equal(same.transaction?.id,recordedDraft.transaction.id);
  await stop();
  assert.deepEqual(await readCandidateReceipt(),beforeOld);
  assert.equal(fs.existsSync(path.join(manifest.claude.binding.home,'projects')),false);
  console.log('WEB_PREVIOUS_ROUTE_ROLLBACK_RECEIPT',JSON.stringify({previousBytesVerified:true,sameProfile:true,
   candidateReceiptDiscarded:true,oldCannotDispatchNative:true,stableDraftAndTarget:true,noModelRequest:true}));
 });

});

test('configured Web prompt lease resolves the approved BotInstanceRef and pins the Codex model and provider', {timeout: 20000}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-web-lease-')));
  const stateDir = path.join(dir, 'state'), dataDir = path.join(dir, 'profile');
  const home = path.join(stateDir, 'native-lane'), cwd = path.join(home, 'web-native-project');
  for (const p of [dataDir, path.join(stateDir, 'native-workspace'), cwd, path.join(home, 'runtime-home')]) {
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  }
  let lane;
  t.after(async () => { await lane?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bot = { id: 'fixture-owner', name: 'Synthetic', model: 'fixture', messages: [], files: [], skills: [] };
  assert.ok(new Store(dataDir).save({ bots: [bot], primaryBotId: bot.id, activeId: bot.id }).ok);
  const bin = path.join(home, 'codex'), log = path.join(home, 'methods.jsonl');
  const fixture = path.resolve(__dirname, 'fixtures/codex-app-server.cjs');
  const codex = allocateManagedNativeHome(home), claude = allocateManagedNativeHome(home);
  fs.writeFileSync(path.join(codex.binding.home, 'config.toml'), '# Inert fixture only\n', { mode: 0o600 });
  const endpoint = 'http://127.0.0.1:1/v1';
  const environment = { BOTSTUDIO_WEB_CODEX_KEY: 'synthetic-only', BOTSTUDIO_WEB_CLAUDE_KEY: 'unused' };
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const methods = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).method) : [];
  for (const [model, modelProvider] of [['wrong-model', 'openai'], ['verified-model', 'wrong-provider'], ['verified-model', 'openai']]) {
    const mode = model === 'wrong-model' ? 'wrong-model' : 'normal';
    fs.writeFileSync(bin, '#!/usr/bin/env node\nprocess.env.FAKE_LOG=' + JSON.stringify(log) +
      ';\nprocess.env.FAKE_MODE=' + JSON.stringify(mode) + ';\nrequire(' + JSON.stringify(fixture) + ');\n', { mode: 0o700 });
    const manifest = { schema: 'botstudio.web-native-lane/1', botId: bot.id, allowLiveProviders: false,
      claude: { bin, sdkFile: fixture, nodeBin: process.execPath, binding: claude.binding, profileId: 'unused', model: 'unused', endpoint },
      codex: { bin, binding: codex.binding, profileId: 'fixture', model, modelProvider, endpoint } };
    fs.writeFileSync(path.join(home, 'owner-manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    lane = openConfiguredNativeLane({ stateDir, dataDir, enabled: true, isolated: true, environment });
    const ws = lane.service;
    await ws.files.ready();
    ws.state(scope);
    const command = (action, fields) => ws.command({ ...scope, action, operationId: require('node:crypto').randomUUID(), ...fields });
    const project = command('createProject', { name: 'Isolated' }).entity;
    const root = ws.bindRoot({ ...scope, projectId: project.id, operationId: require('node:crypto').randomUUID() }, cwd).entity;
    const thread = command('createThread', { title: 'Synthetic', primaryProjectId: project.id, rootId: root.id,
      executionChoice: 'codex-appserver', participatingBotRef: ws.botReference('personal', bot.id) }).entity;
    const grant = captureStandaloneNativeGrant(ws, { spaceId: 'personal', logicalThreadId: thread.id,
      targetChoices: { codex: 'codex-appserver' } });
    assert.notEqual(grant.ownerBotId, bot.id);
    const approve = value => lane.policy.write(value, { expectedRevision: lane.policy.read().revision });
    const send = async () => {
      const { runId } = await command('sendThread', { threadId: thread.id, text: 'Synthetic local request' });
      await ws.active.get(runId)?.promise;
      await new Promise(setImmediate);
      return ws.read('personal', 'Run', runId);
    };
    approve({ grant: { ...grant, ownerBotId: bot.id }, target: 'codex' });
    assert.equal(lane.readiness(), false);
    assert.equal((await send()).status, 'failed');
    assert.equal(methods().includes('turn/start'), false);
    approve({ grant, target: 'codex' });
    assert.equal(lane.readiness(), true);
    const run = await send();
    const accepted = model === 'verified-model' && modelProvider === 'openai';
    assert.equal(run.status, accepted ? 'done' : 'failed', JSON.stringify(run.error));
    assert.equal(methods().filter(m => m === 'turn/start').length, accepted ? 1 : 0);
    if (!accepted) assert.equal(run.error.code, 'CODEX_MODEL_SOURCE_MISMATCH');
    else {
      assert.equal(run.nativeConfiguredModel, model);
      assert.equal(lane.releaseIdle(), true);
    }
    await lane.close();
    lane = null;
  }
});
