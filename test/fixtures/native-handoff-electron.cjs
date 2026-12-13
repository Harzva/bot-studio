'use strict';
// Test-only dependency, never loaded by the default application bootstrap.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const http=require('node:http'),{execFile}=require('node:child_process');
const {createNativeHandoffOwnerAction,createCodexNativeHandoffPreparer}=require('../../src/native-handoff-host');
const {createClaudeNativeHandoffPreparer}=require('../../src/claude-native-handoff-probe');
const {serviceFixture}=require('./native-handoff-workspace.cjs');
const {allocateManagedNativeHome,reopenManagedNativeHome}=require('../../src/native-managed-retirement');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');

function install({app}) {
 const profile=app.getPath('userData'), proof=path.join(path.dirname(profile),'native-app-proof.json');
 const matched={unpackaged:!app.isPackaged,ownProfile:process.env.OPENBOT_USERDATA===profile,
   fixtureName:/^phase3-electron-native-roundtrip-\d+$/.test(path.basename(path.dirname(profile))),
   fixtureHome:path.dirname(profile)===path.dirname(process.env.HOME)};
 if(matched.fixtureName&&matched.fixtureHome)fs.writeFileSync(proof+'.install',JSON.stringify(matched)+'\n',{mode:0o600});
 assert.equal(app.isPackaged,false);
 assert.equal(process.env.OPENBOT_USERDATA,profile);
 assert.match(path.basename(path.dirname(profile)),/^phase3-electron-native-roundtrip-\d+$/);
 assert.equal(path.dirname(profile),path.dirname(process.env.HOME));
 let init;
 const close=[];
 app.once('before-quit',()=>{for(const fn of close.splice(0))Promise.resolve().then(fn).catch(()=>{});});
 return input => (init ??= setup({proof,close})).then(f=>f(input));
}

async function setup({proof,close}){
 const previous=fs.existsSync(proof)?JSON.parse(fs.readFileSync(proof,'utf8')):null;
 let f, requests=previous?.providerRequests ?? 0, exposesHistory=previous?.priorHistoryAtTarget ?? false, codexValidated=false;
 const snapshot=previous??{sourceThreadId:null,originalOwner:null,nativeRoundTrip:false,providerRequests:0,cancelNoWrite:false};
 const write=()=>fs.writeFileSync(proof+'.tmp',JSON.stringify(snapshot)+'\n',{mode:0o600});
 const publish=()=>{write();fs.renameSync(proof+'.tmp',proof);};
 const deny='http://127.0.0.1:1';
 const targetFile=path.join(path.dirname(proof),'native-app-approved-target');
 const pinGuard=({execution})=>{
   assert.equal(fs.realpathSync(execution.cwd),f.rootPath);
   return ()=>assert.equal(fs.realpathSync(execution.cwd),f.rootPath);
 };
 const managed={};
 const claudeHome=()=>managed.claude?.binding.home??path.join(f.home,'isolated-claude');
 const codexHome=()=>managed.codex?.binding.home??path.join(f.home,'isolated-codex');
 const sessionsWritten=()=>{
  const now=[path.join(claudeHome(),'projects'),path.join(codexHome(),'sessions')];
  return now.some(dir=>fs.existsSync(dir)&&fs.readdirSync(dir,{recursive:true}).some(name=>name.endsWith('.jsonl')));
 };
 const provider=http.createServer(async(req,res)=>{
  try{
   assert.equal(req.method,'POST'); assert.equal(new URL(req.url,'http://localhost').pathname,'/v1/messages');
   const parts=[];let size=0;
   for await(const buf of req){size+=buf.length;if(size>1024*1024){req.destroy();return;}parts.push(buf);}
   const body=JSON.parse(Buffer.concat(parts));requests++;
   const history=JSON.stringify(body.messages);
   exposesHistory=['Desktop synthetic input','Desktop synthetic answer','Desktop explicit follow-up'].every(text=>history.includes(text));
   const message={id:'msg_desktop_fixture',type:'message',role:'assistant',model:'claude-sonnet-4-6',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
   res.writeHead(200,{'content-type':'text/event-stream'});
   for(const [type,event] of [
     ['message_start',{message}],['content_block_start',{index:0,content_block:{type:'text',text:''}}],
     ['content_block_delta',{index:0,delta:{type:'text_delta',text:'DESKTOP_CLAUDE_LOOPBACK'}}],['content_block_stop',{index:0}],
     ['message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}}],['message_stop',{}],
   ])res.write('event: '+type+'\ndata: '+JSON.stringify({type,...event})+'\n\n');
   res.end();
  }catch{if(!res.headersSent)res.writeHead(500);res.end();}
 });
 await new Promise((resolve,reject)=>{provider.on('error',reject);provider.listen(0,'127.0.0.1',resolve);});
 provider.unref();
 close.push(()=>{provider.closeAllConnections();provider.close();});
 const env=()=>({HOME:f.home,PATH:process.env.PATH,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost'});
 const claudePin=createClaudeNativeHandoffPreparer({resolvePinnedOptions:input=>({
   bin:process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,sdkFile:process.env.BOTSTUDIO_CLAUDE_PROBE_SDK,
   nodeBin:process.env.BOTSTUDIO_DESKTOP_FIXTURE_NODE,isolatedHome:f.home,
   claudeHome:claudeHome(),managedPublication:managed.claude,beforeExecute:pinGuard(input),
 })});
 const codexPin=createCodexNativeHandoffPreparer({resolvePinnedOptions:input=>({
   bin:process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,env:{...env(),CODEX_HOME:codexHome()},managedPublication:managed.codex,beforeExecute:pinGuard(input),
 })});
 f=await serviceFixture({after:fn=>close.push(fn)},{
  claudeTarget:true,fixtureHome:path.join(fs.realpathSync(os.tmpdir()),'desktop-native-workspace'),
  serviceOptions:{nativeHandoffPreparer:async input=>{
   if(input.transaction.nativeTarget==='claude'){
    const checked=await claudePin(input);
    if(snapshot.nativeRoundTrip&&!snapshot.cancelAfterWriteOnSource){
     const candidates=fs.readdirSync(claudeHome(),{recursive:true,withFileTypes:true})
       .filter(entry=>entry.isFile()&&entry.name===checked.nativeSessionId+'.jsonl');
     assert.equal(candidates.length,1);
     snapshot.cancelAfterWriteOnSource=input.sourceThread.id;
     snapshot.abandonedNativeFixtureId=checked.nativeSessionId;
     snapshot.abandonedNativeTx=input.transaction.id;
     snapshot.abandonedPrefix=hash(fs.readFileSync(path.join(candidates[0].parentPath,candidates[0].name)));
     publish();
     throw Object.assign(Error('Synthetic interruption before canceled fixture'),{code:'UW_NATIVE_FIXTURE_INTERRUPTED'});
    }
    return checked;
   }
   assert.deepEqual(input.messages.map(x=>[x.role,x.text]),[
    ['user','Desktop synthetic input'],['assistant','Desktop synthetic answer'],['user','Desktop explicit follow-up'],['assistant','DESKTOP_CLAUDE_LOOPBACK'],
   ]);
   const checked=await codexPin(input);
   codexValidated=checked.verified===true;
   const nativeFiles=()=>fs.readdirSync(codexHome(),{recursive:true,withFileTypes:true})
     .filter(entry=>entry.isFile()&&entry.name.endsWith('.jsonl')&&entry.name.includes(checked.nativeSessionId));
   const files=nativeFiles();
   assert.equal(files.length,1);
   const stat=fs.statSync(path.join(files[0].parentPath,files[0].name));
   if(!snapshot.writeInterrupted){
     snapshot.writeInterrupted=true;
     snapshot.nativeOwnedInode=stat.ino;
     snapshot.nativeOwnedId=checked.nativeSessionId;
     snapshot.fileWrittenBeforeDatabaseCommit=true;
     fs.writeFileSync(path.join(path.dirname(proof),'native-app-restart-pending'),input.transaction.id+'\n',{mode:0o600});
     publish();
     throw Object.assign(Error('Synthetic interruption after verified publication'),{code:'UW_NATIVE_FIXTURE_INTERRUPTED'});
   }
   snapshot.retryReusedWrittenTarget=stat.ino===snapshot.nativeOwnedInode&&checked.nativeSessionId===snapshot.nativeOwnedId;
   return checked;
  }},
  execute:async input=>{
   input.beforeExecute();
   if(input.descriptor.adapterId!=='claude'){
    const receipt={transport:'appserver',sessionId:'desktop-source-fixture',sessionMode:'start',environmentIdentity:'isolated-app',
      adapterState:{capabilities:{loadSession:true}}};
    await input.onSession(receipt);input.onDispatch();
    return {...receipt,text:'Desktop synthetic answer'};
   }
   const sessionId=input.previousNativeLink.nativeSessionId;
   assert.equal(sessionId,input.thread.nativeContinuation.nativeThreadId);
   assert.equal(input.cwd,input.thread.nativeContinuation.cwd);
   assert.doesNotMatch(JSON.stringify(input.messages),/Desktop synthetic answer/);
   const receipt={transport:'cli',sessionId,sessionMode:'loaded',sessionEvidence:'claude-cli-resume',resumed:true,cwd:input.cwd};
   await input.onSession(receipt);input.onDispatch();
   const response=await new Promise((resolve,reject)=>{
    const child=execFile(process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,['--print','--output-format','json','--resume',sessionId,
      '--no-session-persistence','--setting-sources','','--tools','','--model','claude-sonnet-4-6','Desktop explicit follow-up'],{
      cwd:input.cwd,env:{...env(),CLAUDE_CONFIG_DIR:claudeHome(),CI:'true',
       ANTHROPIC_BASE_URL:'http://127.0.0.1:'+provider.address().port,ANTHROPIC_API_KEY:'sk-ant-synthetic-local-only',
       DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
       CLAUDE_CODE_MAX_RETRIES:'0'},timeout:12000},(error,stdout)=>{
        if(error)return reject(error);try{resolve(JSON.parse(stdout));}catch(e){reject(e);}
      });
    child.stdin.end();
   });
   assert.equal(response.session_id,sessionId);
   assert.equal(response.result,'DESKTOP_CLAUDE_LOOPBACK');
   return {...receipt,text:response.result};
  }
 });
 if(process.env.BOTSTUDIO_DESKTOP_MANAGED_FIXTURE==='1'){
  for(const kind of ['claude','codex']){
   const file=path.join(f.home,'managed-'+kind+'.binding');
   if(fs.existsSync(file))managed[kind]=reopenManagedNativeHome(JSON.parse(fs.readFileSync(file,'utf8')));
   else{
    managed[kind]=allocateManagedNativeHome(f.home);
    fs.writeFileSync(file,JSON.stringify(managed[kind].binding),{mode:0o600,flag:'wx'});
   }
  }
 }
 for(const dir of [claudeHome(),codexHome()])fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const scope={spaceId:'personal',scopeRevision:1};
 let source;
 const owner=f.bot('b1');
 if(previous){
  source=f.service.thread('personal',previous.sourceThreadId);
  assert.equal(owner.id,previous.originalOwner);
  const transactionId=fs.readFileSync(path.join(path.dirname(proof),'native-app-restart-pending'),'utf8').trim();
  const recovered=await f.service.recoverHandoff({spaceId:'personal',transactionId,autoCommit:true});
  snapshot.restartAwaitedExplicitAction=recovered.action==='waiting_for_explicit_native_commit';
  if(snapshot.writeInterrupted){
    snapshot.postWriteRestartDidNotCommit=recovered.action==='waiting_for_explicit_native_commit'&&
       !f.service.thread('personal',recovered.transaction.targetThreadId).nativeHandoffLinkId;
  } else {
    snapshot.restartDidNotWrite=!sessionsWritten();
  }
  publish();
 } else {
  const project=f.command('createProject','desktop-project',{name:'Desktop isolation'}).entity;
  const root=f.service.bindRoot({...scope,projectId:project.id,operationId:'desktop-root'},f.rootPath).entity;
  source=f.createThread('desktop-source','b1',{primaryProjectId:project.id,rootId:root.id,executionChoice:'codex-appserver',
    botRef:undefined,participatingBotRef:owner});
  assert.equal((await f.execute(source,'desktop-first-turn','Desktop synthetic input')).status,'done');
 }
 const action=createNativeHandoffOwnerAction({service:f.service,
  managedPublicationFor:({target})=>managed[target],
  authorizeThread:({spaceId,sourceThread})=>{
  if(spaceId!=='personal'||sourceThread.id!==source.id||(sourceThread.participatingBotRef||sourceThread.botRef).id!==owner.id)return null;
  const configured=fs.readFileSync(targetFile,'utf8').trim();
  if(!['claude','codex'].includes(configured))return null;
  return {executionChoice:configured==='claude'?'claude-cli':'codex-appserver',nativeTarget:configured};
 }});
 snapshot.sourceThreadId=source.id;snapshot.originalOwner=owner.id;publish();
 return async input=>{
  const result=await action(input);
  if(input.action==='cancel'){
   if(snapshot.cancelAfterWriteOnSource){
     const thread=f.service.thread('personal',snapshot.cancelAfterWriteOnSource);
     assert.equal(thread.handoffTransactionId,null);
     const drive=f.service.handoffs.resolveNativeLogicalDriver({spaceId:'personal',logicalThreadId:source.id,ownerBotRef:owner});
     snapshot.afterWriteCancelKeptOriginalDriver=drive.physicalThreadId===thread.id;
     const live=fs.readdirSync(path.join(claudeHome(),'projects'),{recursive:true,withFileTypes:true})
       .some(entry=>entry.isFile()&&entry.name===snapshot.abandonedNativeFixtureId+'.jsonl');
     if(managed.claude){
      snapshot.afterWriteCancelQuarantined=!live&&result.transaction.nativeArtifacts==='quarantined'&&
        hash(managed.claude.readRetired(snapshot.abandonedNativeTx))===snapshot.abandonedPrefix;
     }else snapshot.afterWriteCancelNoBlindDeletion=live;
   }else snapshot.cancelNoWrite=!sessionsWritten();
  }
  if(input.action==='send'){
   await f.service.active.get(result.runId)?.promise;
   snapshot.providerRequests=requests;
   snapshot.priorHistoryAtTarget=exposesHistory;
   snapshot.explicitMessageDone=f.service.read('personal','Run',result.runId).status==='done';
  }
  if(input.action==='commit'&&codexValidated){
   const drive=f.service.handoffs.resolveNativeLogicalDriver({spaceId:'personal',logicalThreadId:source.id,ownerBotRef:owner});
   snapshot.nativeRoundTrip=drive.logicalThreadId===source.id&&drive.physicalThreadId===result.transaction.targetThreadId;
  }
  publish();
  return result;
 };
}

module.exports={install};
