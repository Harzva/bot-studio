'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {loadCredentialBrokerRuntime}=require('../src/credential-broker-runtime');
const {NodeRuntime}=require('../node/runtime');
const {AuthorizationStore}=require('../src/app-authorization-store');
const {ExternalExecutor}=require('../src/external-executor');
const {Store}=require('../src/store');
const {createNodeServer}=require('../node/server');
const TOKEN='d'.repeat(64),TOKEN2='f'.repeat(64),EPOCH='e'.repeat(64),CAP='c'.repeat(64),CID='ac_'+ 'a'.repeat(32);
const secret='synthetic_runtime_private_canary';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function temporary(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obcr-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
const getBot=id=>['alpha','beta'].includes(id)?{id}:null;
function writeConfig(file,extra={}){fs.writeFileSync(file,JSON.stringify({version:1,runtimeAddress:'http://127.0.0.1:14719',deviceToken:TOKEN,...extra}),{mode:0o600});}
const safe=code=>e=>e.code===code&&!String(e.stack).includes(secret)&&!String(e.stack).includes(TOKEN)&&!String(e.stack).includes(TOKEN2);
const spyClient=(records=[])=>({forBot(botId){records.push(['pin',botId]);return {async listForBot(input){records.push(['list',botId,input]);return {ok:true,epoch:EPOCH,connections:[]};},async call(input){records.push(['call',botId,input]);return {ok:true,result:{login:'synthetic'}};}};}});

test('strict private runtime configuration rejects malformed/unsafe files without exposing secrets',async t=>{
  const dir=temporary(t),file=path.join(dir,'broker.json');assert.equal(loadCredentialBrokerRuntime({env:{}}),null);
  for(const candidate of [path.join(dir,'missing'),'relative',''])assert.throws(()=>loadCredentialBrokerRuntime({configFile:candidate,getBot,env:{}}),safe('BROKER_CONFIGURATION'));
  for(const value of [{deviceToken:secret},{deviceToken:undefined},{runtimeAddress:'http://10.203.0.1:14719'},{runtimeAddress:'http://127.1:14719'},
    {runtimeAddress:'http://localhost:14719'},{runtimeAddress:'http://127.0.0.1:0'},{runtimeAddress:'http://127.0.0.1:14719/path'},{version:2},{adminToken:secret}]){
    writeConfig(file,value);assert.throws(()=>loadCredentialBrokerRuntime({configFile:file,getBot,env:{}}),safe('BROKER_CONFIGURATION'));
  }
  writeConfig(file);fs.chmodSync(file,0o644);assert.throws(()=>loadCredentialBrokerRuntime({configFile:file,getBot,env:{}}),safe('BROKER_CONFIGURATION'));fs.chmodSync(file,0o600);
  const link=path.join(dir,'link');fs.symlinkSync(file,link);assert.throws(()=>loadCredentialBrokerRuntime({configFile:link,getBot,env:{}}),safe('BROKER_CONFIGURATION'));
  const hard=path.join(dir,'hard');fs.linkSync(file,hard);assert.throws(()=>loadCredentialBrokerRuntime({configFile:file,getBot,env:{}}),safe('BROKER_CONFIGURATION'));fs.unlinkSync(hard);
  for(const text of ['x'.repeat(8193),`{"version":1,"version":1,"runtimeAddress":"http://127.0.0.1:14719","deviceToken":"${TOKEN}"}`,`{"version":1,"runtimeAddress":"http://127.0.0.1:14719","deviceToken":"${TOKEN}","device\\u0054oken":"${TOKEN2}"}`]){
    fs.writeFileSync(file,text);assert.throws(()=>loadCredentialBrokerRuntime({configFile:file,getBot,env:{}}),safe('BROKER_CONFIGURATION'));
  }
  writeConfig(file);assert.throws(()=>loadCredentialBrokerRuntime({client:spyClient(),configFile:file,getBot,env:{}}),safe('BROKER_CONFIGURATION'));const selected=loadCredentialBrokerRuntime({getBot,env:{OPENBOT_CREDENTIAL_BROKER_CONFIG:file}});assert.equal(selected.status().mode,'broker');assert.equal(selected.status().ready,false);await selected.close();
});

test('adapter pins only existing trusted Bot identities and denies every owner/raw import method',async()=>{
  const records=[],adapter=loadCredentialBrokerRuntime({client:spyClient(records),getBot,env:{}});
  const result=await adapter.listForBot({botId:'alpha',runId:'untrusted'});assert.equal(result.epoch,EPOCH);
  await adapter.call({botId:'alpha',connectionId:CID,action:'github.profile.read',params:{},runId:'untrusted',deviceToken:secret,endpoint:'http://private.invalid'});
  assert.deepEqual(records.filter(x=>x[0]==='pin').map(x=>x[1]),['alpha','alpha']);
  for(const record of records.filter(x=>['list','call'].includes(x[0]))){assert(record[2].signal instanceof AbortSignal);assert(!Object.hasOwn(record[2],'botId'));assert(!Object.hasOwn(record[2],'runId'));assert(!JSON.stringify(record[2]).includes(secret));}
  const before=records.length;for(const botId of ['missing','../alpha','__proto__'])await assert.rejects(async()=>adapter.call({botId,connectionId:CID,action:'github.profile.read'}),safe('BROKER_DENIED'));assert.equal(records.length,before);
  for(const method of ['listConnections','audit','pruneAudit','importConnection','beginAuthorization','pollAuthorization','cancelAuthorization','grant','revokeGrant','disconnect','cleanupConnection']){
    assert.throws(()=>adapter[method]({accessToken:secret}),safe('BROKER_OWNER_REQUIRED'));
  }
  assert.throws(()=>adapter.call({botId:'alpha',actor:'owner',connectionId:CID,action:'github.profile.read'}),safe('BROKER_OWNER_REQUIRED'));
  assert.deepEqual(adapter.status(),{ok:true,mode:'broker',ready:false,ownerAdministrationRequired:true,closed:false});assert(!JSON.stringify(adapter).includes(secret));
  await adapter.close();assert.throws(()=>adapter.listForBot({botId:'alpha'}),safe('BROKER_CLOSED'));
});

test('abort/close reject late results and shutdown waits for actual adapter operations',async()=>{
  const entered=deferred(),release=deferred();let received,settled=false;
  const adapter=loadCredentialBrokerRuntime({getBot,env:{},client:{forBot(){return {async call({signal}){received=signal;entered.resolve();await release.promise;return {ok:true};}};}}});
  const caller=new AbortController(),pending=adapter.call({botId:'alpha',connectionId:CID,action:'github.profile.read',signal:caller.signal});
  await entered.promise;caller.abort();assert(received.aborted);
  const rejecting=assert.rejects(pending,safe('BROKER_CLOSED')),closing=adapter.close().then(()=>{settled=true;});await tick();assert.equal(settled,false);release.resolve();await rejecting;await closing;assert(settled);
  const start=deferred(),gate=deferred();const cancellable=loadCredentialBrokerRuntime({getBot,env:{},client:{forBot(){return {async listForBot(){start.resolve();await gate.promise;return {ok:true};}};}}});
  const controller=new AbortController(),list=cancellable.listForBot({botId:'alpha',signal:controller.signal}),denied=assert.rejects(list,safe('BROKER_ABORTED'));
  await start.promise;controller.abort();gate.resolve();await denied;await cancellable.close();
});

test('device-only config reads fresh tokens, pins loopback address and never uses admin routes or fallback',async t=>{
  const dir=temporary(t),file=path.join(dir,'runtime.json'),requests=[];let expected=TOKEN,down=false;
  const remote=http.createServer((req,res)=>{let raw='';req.on('data',x=>raw+=x);req.on('end',()=>{
    assert.equal(req.headers.authorization,'Bearer '+expected);const body=JSON.parse(raw);requests.push([req.url,body.botId]);res.writeHead(down?503:200,{'content-type':'application/json'});
    res.end(JSON.stringify(down?{ok:false,code:'BROKER_UNAVAILABLE'}:req.url==='/v1/connections.list'?{ok:true,epoch:EPOCH,connections:[{id:CID,actions:['github.profile.read']}]}:req.url==='/v1/capability'?{ok:true,epoch:EPOCH,capability:CAP}:{ok:true,result:{login:'synthetic'}}));
  });});await new Promise(r=>remote.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>remote.close(r)));
  const runtimeAddress='http://127.0.0.1:'+remote.address().port;writeConfig(file,{runtimeAddress});const adapter=loadCredentialBrokerRuntime({configFile:file,getBot,env:{}});t.after(()=>adapter.close());
  assert.equal(adapter.status().ready,false);assert.equal(requests.length,0);await adapter.listForBot({botId:'alpha'});
  expected=TOKEN2;writeConfig(file,{runtimeAddress,deviceToken:TOKEN2});assert.equal((await adapter.call({botId:'alpha',connectionId:CID,action:'github.profile.read'})).result.login,'synthetic');
  assert.deepEqual(requests.map(x=>x[0]),['/v1/connections.list','/v1/connections.list','/v1/capability','/v1/call']);assert(requests.every(x=>x[1]==='alpha'));
  down=true;await assert.rejects(adapter.listForBot({botId:'alpha'}),safe('BROKER_UNAVAILABLE'));const before=requests.length;
  writeConfig(file,{runtimeAddress:'http://127.0.0.1:1',deviceToken:TOKEN2});await assert.rejects(adapter.listForBot({botId:'alpha'}),safe('BROKER_DENIED'));assert.equal(requests.length,before);
  assert(!JSON.stringify(adapter.status()).includes(TOKEN2));
});

test('explicit bad Node mode fails before local stores; broker Node never opens a local authorization store or accepts inherited CLI import',async t=>{
  const dir=temporary(t),badHome=path.join(dir,'bad-home');let reads=0,legacyCalls=0;
  const original=AuthorizationStore.prototype.read;AuthorizationStore.prototype.read=function(){reads++;return original.call(this);};
  let runtime,node;
  try{
    for(const extra of [{credentialBrokerConfigFile:path.join(dir,'missing')},{credentialBrokerClient:null}])assert.throws(()=>new NodeRuntime({home:badHome,startChannels:false,...extra}),safe('BROKER_CONFIGURATION'));
    assert(!fs.existsSync(badHome));assert.equal(reads,0);
    const home=path.join(dir,'node');fs.mkdirSync(path.join(home,'app-authorizations'),{recursive:true,mode:0o700});const local=path.join(home,'app-authorizations','authorizations.json');fs.writeFileSync(local,secret,{mode:0o600});
    runtime=new NodeRuntime({home,startChannels:false,keysPassphrase:'synthetic-node-passphrase',credentialBrokerClient:spyClient(),appAuthorizationProviders:{github:{async identify(){legacyCalls++;return {id:'1',login:'synthetic'};}}}});
    runtime.replaceState({bots:[{id:'alpha',name:'Synthetic',toolsEnabled:false}],primaryBotId:'alpha',shared:{files:[],skills:[]}});
    assert.equal(runtime.connections.status().mode,'broker');assert.equal(reads,0);await runtime.connections.listForBot({botId:'alpha'});assert.equal(reads,0);assert.equal(fs.readFileSync(local,'utf8'),secret);
    node=createNodeServer({runtime,rateLimit:0});const bound=await node.listen(0,'127.0.0.1');
    const env={...process.env};for(const name of Object.keys(env))if(name.startsWith('OPENBOT_')||name==='NODE_OPTIONS')delete env[name];
    Object.assign(env,{OPENBOT_NODE_URL:'http://127.0.0.1:'+bound.port,OPENBOT_NODE_TOKEN:runtime.token,OPENBOT_HOME:path.join(dir,'unused-cli-home')});
    const result=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[path.resolve(__dirname,'../node/app-authorizations-cli.js'),'token','github'],{env,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);child.once('error',reject);child.once('close',code=>resolve({code,stdout,stderr}));child.stdin.end(secret+'\n');});
    assert.equal(result.code,1);assert(!JSON.stringify(result).includes(secret));assert(!JSON.stringify(result).includes(runtime.token));assert.equal(reads,0);assert.equal(legacyCalls,0);assert.equal(fs.readFileSync(local,'utf8'),secret);assert(!fs.existsSync(env.OPENBOT_HOME));
  }finally{await node?.close();if(!node)await runtime?.stop();AuthorizationStore.prototype.read=original;}
});

test('external wrappers await async list before guard and pin Bot, run and cancellation context',async t=>{
  const home=temporary(t),bot={id:'brain',name:'Synthetic',providerId:'synthetic',model:'fixture',harness:'legacy',toolsEnabled:true,messages:[],files:[],skills:[]};
  const state={bots:[bot],primaryBotId:bot.id,shared:{files:[],skills:[]}},records=[],entered=deferred(),release=deferred();let permitted=true,delivered=false,contextSignal;
  const runtime={home,state,store:new Store(home),config:{effective:()=>({apiKey:secret,baseUrl:'http://127.0.0.1:9/v1',model:'fixture'})},connections:{
    async listForBot(input){records.push(['list',input]);entered.resolve();await release.promise;return {ok:true,connections:[]};},
    async call(input){records.push(['call',input]);return {ok:true};}}};
  const executor=new ExternalExecutor({runtime});t.after(()=>executor.close());
  executor.host.runAgentTask=async options=>{contextSignal=options.context.signal;await options.context.appConnections.listForBot({botId:'spoof',signal:new AbortController().signal});delivered=true;return {stop:'done',text:'synthetic'};};
  const pending=executor.execute({id:'async-list-guard',botId:'brain',messages:[{role:'user',text:'list'}],guard:()=>{if(!permitted)throw Object.assign(new Error('policy changed'),{code:'POLICY_CHANGED'});}}),rejected=assert.rejects(pending,e=>e.code==='POLICY_CHANGED');
  await entered.promise;assert.equal(records[0][1].botId,'brain');assert.equal(records[0][1].signal,contextSignal);permitted=false;release.resolve();await rejected;assert.equal(delivered,false);
  permitted=true;executor.host.runAgentTask=async options=>{await options.context.appConnections.call({botId:'spoof',runId:'spoof',signal:new AbortController().signal,connectionId:CID,action:'github.profile.read'});assert.equal(records.at(-1)[1].signal,options.context.signal);return {stop:'done',text:'synthetic'};};
  await executor.execute({id:'trusted-call-context',botId:'brain',messages:[{role:'user',text:'call'}]});assert.equal(records.at(-1)[1].botId,'brain');assert.equal(records.at(-1)[1].runId,'trusted-call-context');
});

test('Node without explicit broker mode preserves the existing local authorization service',async t=>{
  const home=temporary(t),runtime=new NodeRuntime({home,startChannels:false,keysPassphrase:''});t.after(()=>runtime.stop());assert.equal(runtime.connections.status().enabled,false);assert.equal(runtime.connections.status().mode,undefined);
});

test('NodeRuntime.stop aborts broker requests and waits for their actual completion',async t=>{
  const home=temporary(t),entered=deferred(),release=deferred();let signal,stopped=false;
  const runtime=new NodeRuntime({home,startChannels:false,credentialBrokerClient:{forBot(){return {async call(input){signal=input.signal;entered.resolve();await release.promise;return {ok:true};}};}}});
  t.after(()=>runtime.stop());runtime.replaceState({bots:[{id:'alpha',name:'Synthetic'}],primaryBotId:'alpha',shared:{files:[],skills:[]}});
  const pending=runtime.connections.call({botId:'alpha',connectionId:CID,action:'github.profile.read'}),denied=assert.rejects(pending,safe('BROKER_CLOSED'));await entered.promise;
  const closing=runtime.stop().then(()=>{stopped=true;});await tick();assert(signal.aborted);assert.equal(stopped,false);release.resolve();await denied;await closing;assert(stopped);
});
