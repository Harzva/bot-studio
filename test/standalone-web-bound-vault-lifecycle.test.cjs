'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto'),{DatabaseSync}=require('node:sqlite');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {InMemoryTransport}=require('@modelcontextprotocol/sdk/inMemory.js');
const {openStandaloneWebNativeService}=require('../src/standalone-web-native-service');
const {createBoundVaultHistoryTurn}=require('../src/bound-vault-history-turn');
const {fields}=require('../src/unified-workspace-service');

test('isolated Web host admits an owner-selected turn, and actual settlement/cancel closes a read-only Vault lease',{timeout:8000},async t=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'web-owner-vault-test-')));
 const webWorkspaceDir=path.join(dir,'native-workspace'),projectDir=path.join(dir,'fictional-project');
 for(const d of [webWorkspaceDir,projectDir])fs.mkdirSync(d,{mode:0o700});
 const current=new Map(),approved=new Set(),opened=new Map(),clients=[];
 const scope={spaceId:'personal',scopeRevision:1};
 let lane,svc,leaseHost,waiter;
 const calls=[];
 const runtime=kind=>({profileId:kind+'-history-fixture',ready:()=>true,
  identity:()=>('a'.repeat(63)+(kind==='codex'?'1':'2')),prepare(){throw new Error('No handoff expected');},
  async execute(input){
   input.beforeExecute();
   assert.deepEqual(input.tools,[]);
   assert.equal(input.openbotMcp,undefined);
   const active=svc.active.get(input.runId);
   assert.ok(active?.executorBoundaryEntered);
   assert.equal(active.controller.signal,input.signal);
   calls.push(active.operationId);
   const complete=async text=>{
    await input.onSession({sessionId:null,transport:'cli',sessionMode:'oneshot'});
    input.onDispatch();
    return {text,sessionId:null,transport:'cli',sessionMode:'oneshot'};
   };
   if(!approved.delete(active.operationId))return complete('fixture-no-lease');
   const root=svc.root(input.spaceId,active.root.id), owner=input.thread.participatingBotRef;
   const turn=Object.freeze({schema:'openbot.bound-history-read/1',...scope,threadId:input.thread.id,
    botRefId:owner.id,projectId:input.thread.primaryProjectId,rootId:root.id,locatorRevision:root.locatorRevision,
    filesystemIdentity:root.filesystemIdentity,controlEpoch:active.controlEpoch,executionId:input.runId});
   current.set(input.runId,{active,turn,guard:input.beforeExecute});
   let lease;
   try {
    const [cc,ss]=InMemoryTransport.createLinkedPair();
    lease=await leaseHost.mount(leaseHost.approve({turn,historyRead:true,signal:input.signal}),{transport:ss});
    const client=new Client({name:'isolated-host-internal-fixture',version:'1.0.0'});
    clients.push(client);
    await client.connect(cc);
    const ask=()=>client.callTool({name:'search_sessions',arguments:{query:'fixture narrative'}});
    const read=()=>client.callTool({name:'read_session_anchor',arguments:{threadId:imported.id,messageId:anchor}});
    let release;
    const barrier=new Promise(r=>{release=r;if(input.signal.aborted)r();else input.signal.addEventListener('abort',r,{once:true});});
    const v={ask,read,release,lease,signal:input.signal};
    opened.set(input.runId,v);waiter?.(v);
    await barrier;
    if(input.signal.aborted)throw Object.assign(new Error('Cancelled fixture'),{code:'ABORTED'});
    return await complete('fixture-approved');
   } finally {
    current.delete(input.runId);
    if(lease)await lease.close();
   }
  }});
 const opts={webStateDir:dir,webWorkspaceDir,getSnapshot:()=>({primaryBotId:'owner',bots:[{id:'owner',name:'Test bot'}]}),
   runtimes:{codex:runtime('codex'),claude:runtime('claude')}};
 function start(){
  lane=openStandaloneWebNativeService(opts);svc=lane.service;
  leaseHost=createBoundVaultHistoryTurn(svc,{resolveActiveTurn:id=>{
   const x=current.get(id);
   if(!x||svc.active.get(id)!==x.active||x.active.controller.signal.aborted)return null;
   x.guard();return x.turn;
  }});
 }
 start();
 t.after(async()=>{for(const x of opened.values())x.release();for(const c of clients)await c.close();await lane.close();fs.rmSync(dir,{recursive:true,force:true});});
 await svc.files.ready();svc.state(scope);
 const owner=svc.botReference('personal','owner');
 const command=(action,operationId,extra={})=>svc.command({...scope,action,operationId,...extra});
 const project=command('createProject','fixture-project',{name:'Fictional'}).entity;
 const root=svc.bindRoot({...scope,projectId:project.id,operationId:'fixture-root'},projectDir).entity;
 const seed=id=>command('createThread',id,{title:id,executionChoice:'claude-cli',primaryProjectId:project.id,
   rootId:root.id,participatingBotRef:owner}).entity;
 const thread=seed('fixture-conversation'), h=seed('fixture-history');
 const imported=svc.put('personal','fixture-mark-history',{...fields(h), importedSession:{
  schema:'botstudio.local-vault-session/1',sourceConversationId:'synthetic-only'}},h);
 const anchor='vault-history-'+createHash('sha256').update('isolated-web-fixture').digest('hex').slice(0,40);
 const dbPath=path.join(webWorkspaceDir,'imported-history-v1.sqlite'),db=new DatabaseSync(dbPath);
 db.exec(`PRAGMA user_version=2;
  CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL,snapshot TEXT NOT NULL,coverage TEXT NOT NULL,item_count INTEGER NOT NULL);
  CREATE TABLE history_items(thread_id TEXT NOT NULL,position INTEGER NOT NULL,role TEXT NOT NULL,body TEXT NOT NULL,timestamp TEXT,truncated INTEGER NOT NULL,message_id TEXT NOT NULL UNIQUE,PRIMARY KEY (thread_id,position));
  CREATE VIRTUAL TABLE history_fts USING fts5(body,content='history_items',tokenize='trigram case_sensitive 1');`);
 db.prepare('INSERT INTO history_threads VALUES (?, ?, ?, ?, ?)').run(imported.id,'synthetic-only','snapshot-v2','projected',1);
 db.prepare('INSERT INTO history_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(imported.id,0,'user','fixture narrative: checked scope',null,0,anchor);
 db.exec("INSERT INTO history_fts(history_fts) VALUES ('rebuild')");db.close();fs.chmodSync(dbPath,0o600);
 const send=id=>command('sendThread',id,{threadId:thread.id,text:'Isolated request only'});
 const report=m=>JSON.parse(m.content[0].text);
 const first=await send('ordinary-turn');
 await svc.active.get(first.runId)?.promise;
 assert.equal(opened.size,0);
 const acceptedRuns=[];
 for(const mode of ['complete','cancel','shutdown']){
  const gate=new Promise(r=>{waiter=r;});
  approved.add(mode+'-approved');
  const admission=await send(mode+'-approved');
  const active=svc.active.get(admission.runId);
  const lease=await Promise.race([gate,active.promise.then(()=>assert.fail('Adapter returned before the history fixture mounted'))]);
  assert.equal((await lease.ask()).isError,undefined);
  assert.deepEqual(report(await lease.ask()).results.map(x=>x.threadId),[imported.id]);
  assert.equal(report(await lease.read()).text,'fixture narrative: checked scope');
  let closing;
  if(mode==='shutdown'){
   closing=lane.close();
   assert.equal(lease.signal.aborted,true);
  } else if(mode==='cancel') {
   command('cancelRun','fixture-owner-cancel',{runId:admission.runId});
   assert.equal(lease.signal.aborted,true);
  } else lease.release();
  await active.promise;
  await assert.rejects(lease.ask());
  assert.equal(current.has(admission.runId),false);
  acceptedRuns.push([admission.runId,mode]);
  if(closing)await closing;
  else {
   const result=svc.read('personal','Run',admission.runId);
   assert.equal(result.status,mode==='complete'?'done':'canceled');
   if(mode==='cancel'){
    const receipt=svc.repository.getOperation({spaceId:'personal',operationId:result.cancelReceipt.operationId});
    assert.equal(receipt.operationMetadata.commandId,'fixture-owner-cancel');
   }
  }
 }
 assert.equal(opened.size,3);
 assert.equal(svc.closed,true);
 start();
 assert.equal(svc.active.size,0);
 assert.equal(current.size,0);
 for(const [runId,mode] of acceptedRuns){
  const run=svc.read('personal','Run',runId);
  assert.equal(run.status,mode==='complete'?'done':'canceled');
 }
 assert.deepEqual(calls,['ordinary-turn','complete-approved','cancel-approved','shutdown-approved']);
 console.log('WEB_BOUND_VAULT_LIFECYCLE',{explicitHostOnly:true,scopedSearchAndAnchor:true,normalCancelAndShutdownClose:true,reopenDispatches:0,providerRequests:0});
});
