'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const runtimeRequire=require('./device-network-package-loader').runtimeRequire();
const {createHumanTeamServer}=runtimeRequire('../src/human-team-server');
const {createDeviceNetworkClient,createLocalNodeExecutor}=runtimeRequire('../src/device-network-client');
const {operation}=runtimeRequire('../src/device-network-protocol');
const {NodeClient}=runtimeRequire('../src/remote');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-network-'));
  const principals=new Map(['a1','a2','b1'].map(k=>[k,{issuer:'https://identity.example',id:k[0],sessionId:k,email:k[0]+'@example.com',emailVerified:true,name:k[0]}]));
  let server;
  const start=async()=>server=await createHumanTeamServer({dir:path.join(dir,'hub'),companyData:false,verify:async headers=>principals.get(headers.get('authorization')?.replace('Bearer ',''))||null});
  await start();
  const request=token=>async(action,input,options={})=>{
    const r=await fetch(server.url+'/api/openbot-network/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(input),signal:options.signal});
    const result=await r.json();if(!r.ok)throw Object.assign(new Error(result.code),{code:result.code,status:r.status});return result;
  };
  const peer=(id,token,execute)=>createDeviceNetworkClient({dir:path.join(dir,id),request:request(token),name:id,platform:'linux',execute});
  t.after(async()=>{await server.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,request,peer,principals,restart:async()=>{await server.close();await start();},url:()=>server.url};
}
test('same account across different sessions sees devices, other accounts cannot discover or revoke them',async t=>{
  const f=await fixture(t),a=f.peer('laptop','a1'),b=f.peer('nas','a2'),other=f.peer('other','b1');
  await a.register();await b.register();await other.register();
  assert.equal((await a.list()).devices.length,2);assert.equal((await b.list()).devices.length,2);assert.equal((await other.list()).devices.length,1);
  assert.ok((await a.list()).devices.every(d=>!('secretHash'in d)&&!('session'in d)&&d.online));
  await assert.rejects(other.revoke(b.id),{code:'HT_NETWORK_NOT_FOUND'});
  await a.revoke(b.id);await assert.rejects(b.register(),{code:'HT_NETWORK_DEVICE_REVOKED'});
  const replacement=f.peer('forged-replacement','a2');await assert.rejects(replacement.register(),{code:'HT_NETWORK_DEVICE_REVOKED'});
  assert.equal((await a.list()).devices.find(d=>d.id===b.id).revoked,true);
  await f.restart();await assert.rejects(b.register(),{code:'HT_NETWORK_DEVICE_REVOKED'});
  await assert.rejects(replacement.register(),{code:'HT_NETWORK_DEVICE_REVOKED'});
  assert.ok((await a.list()).devices.every(d=>d.online===false));
});
test('real HTTP reverse channel drives NodeClient, keeps local Node token on worker, and denies administration APIs',async t=>{
  const f=await fixture(t);let calls=0;
  const token=crypto.randomBytes(32).toString('hex');
  const node=http.createServer((req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);calls++;
    res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,hostId:'nas-test',echo:token}));
  });await new Promise(r=>node.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>node.close(r)));
  const a=f.peer('laptop','a1'),b=f.peer('nas','a2',createLocalNodeExecutor({url:'http://127.0.0.1:'+node.address().port,token}));
  await a.register();await b.register();
  const client=new NodeClient({url:'https://openbot-device.invalid',token:'placeholder',fetch:a.fetchFor(b.id),timeout:3000});
  let done=false;const response=client.executionDescribe().finally(()=>done=true);
  while(!done){await b.tick();await pause(10);}
  assert.deepEqual(await response,{ok:true,hostId:'nas-test',echo:'[redacted]'});assert.equal(calls,1);
  for(const p of ['/api/v1/keys','/api/v1/execution/../keys','https://evil.example/api/v1/execution/describe','/api/v1/execution/%64escribe','/api/v1/execution/describe?url=http://evil'])assert.throws(()=>operation({method:'GET',path:p}),{code:'HT_NETWORK_OPERATION_FORBIDDEN'});
  assert.ok(!fs.readFileSync(path.join(f.dir,'hub/device-network/devices.json'),'utf8').includes(token));
});
test('durable dispatch receipts prevent duplicate execution and replay after restart; conflicting requests fail',async t=>{
  const f=await fixture(t),a=f.peer('laptop','a1'),b=f.peer('nas','a2',async()=>{});
  await a.register();await b.register();
  const auth=JSON.parse(fs.readFileSync(path.join(f.dir,'laptop/device.json'))),worker=JSON.parse(fs.readFileSync(path.join(f.dir,'nas/device.json')));
  const request={...auth,requestId:crypto.randomUUID(),targetId:b.id,operation:{method:'POST',path:'/api/v1/execution/tasks',body:{prompt:'test'}}};
  await f.request('a1')('request',request);
  const [one,two]=await Promise.all([f.request('a2')('poll',worker),f.request('a2')('poll',worker)]);
  assert.equal([one,two].filter(r=>r.job).length,1);
  await f.request('a1')('request',request);assert.equal((await f.request('a2')('poll',worker)).job,null);
  await assert.rejects(f.request('a1')('request',{...request,operation:{...request.operation,body:{prompt:'changed'}}}),{code:'HT_NETWORK_REQUEST_CONFLICT'});
  await f.restart();await b.register();await f.request('a1')('request',request);
  assert.equal((await f.request('a2')('poll',worker)).job,null);
  assert.equal((await f.request('a1')('result',{...auth,requestId:request.requestId})).status,'unknown');
});
test('revoked source identity is rechecked before dispatch; worker secret cannot be guessed from device list',async t=>{
  const f=await fixture(t),a=f.peer('laptop','a1'),b=f.peer('nas','a2',async()=>{});
  await a.register();await b.register();
  const auth=JSON.parse(fs.readFileSync(path.join(f.dir,'laptop/device.json'))),worker=JSON.parse(fs.readFileSync(path.join(f.dir,'nas/device.json')));
  await f.request('a1')('request',{...auth,requestId:crypto.randomUUID(),targetId:b.id,operation:{method:'GET',path:'/api/v1/execution/describe'}});
  await assert.rejects(f.request('a2')('poll',{...worker,secret:'0'.repeat(64)}),{code:'HT_NETWORK_DEVICE_REVOKED'});
  f.principals.delete('a1');assert.equal((await f.request('a2')('poll',worker)).job,null);
});
test('controller-only devices reject work, logout marks offline, local forwarding cannot follow a supplied remote URL',async t=>{
  const f=await fixture(t),a=f.peer('laptop','a1'),b=f.peer('phone','a2');await a.register();await b.register();
  const auth=JSON.parse(fs.readFileSync(path.join(f.dir,'laptop/device.json')));
  await assert.rejects(f.request('a1')('request',{...auth,requestId:crypto.randomUUID(),targetId:b.id,operation:{method:'GET',path:'/api/v1/execution/describe'}}),{code:'HT_NETWORK_DEVICE_OFFLINE'});
  await b.offline();assert.equal((await a.list()).devices.find(d=>d.id===b.id).online,false);
  for(const url of ['http://localhost:4718','http://127.1:4718','http://192.168.1.1:4718','https://evil.example','http://127.0.0.1:4718/path'])assert.throws(()=>createLocalNodeExecutor({url,token:'secret'}),{code:'HT_NETWORK_INVALID_LOCAL_NODE'});
  const r=await fetch(f.url()+'/api/openbot-network/list',{method:'POST',headers:{authorization:'Bearer a1','content-type':'application/json',origin:'https://evil.example'},body:'{}'});assert.equal(r.status,403);
});

test('existing Node runtime accepts a task through reverse connection and preserves its own session and deduplication',async t=>{
  let node,loop,stopped=true;
  t.after(async()=>{stopped=true;await loop;await node?.close();});
  const {NodeRuntime}=runtimeRequire('../node/runtime');
  const {createNodeServer}=runtimeRequire('../node/server');
  const {ScreenManager}=runtimeRequire('../src/screen');
  const {BrowserScreenDriver}=runtimeRequire('../src/screen-driver');
  const f=await fixture(t),home=path.join(f.dir,'local-node');
  const runtime=new NodeRuntime({home,startChannels:false});
  runtime.replaceState({bots:[{id:'alpha',name:'Alpha',model:'owned-model',harness:'legacy',toolsEnabled:true,executionLocation:'node',providerId:'owned',messages:[],files:[],skills:[],channels:{},memory:{journal:[]}}],shared:{files:[],skills:[]},primaryBotId:'alpha'});
  runtime.config.upsertProfile({id:'owned',name:'Test',apiKey:'controlled-fixture-model-key',baseUrl:'http://127.0.0.1:1/v1',model:'owned-model'});
  const manager=new ScreenManager({dir:home,createWindow(){throw Error('Fixture must not open a window');}});
  let executed=0;
  node=createNodeServer({runtime,rateLimit:0,execution:{screens:new BrowserScreenDriver({manager}),runAgentTask:async()=>{executed++;return {text:'controlled remote task result'};}}});
  const bound=await node.listen(0,'127.0.0.1');
  const a=f.peer('controller','a1'),b=f.peer('server','a2',createLocalNodeExecutor({url:'http://127.0.0.1:'+bound.port,token:runtime.token}));await a.register();await b.register();
  stopped=false;loop=(async()=>{while(!stopped){await b.tick();await pause(5);}})();
  const {createDeviceNetworkDesktop}=runtimeRequire('../src/device-network-desktop');
  const {accountDeviceNodeClient}=runtimeRequire('../src/device-network-node');
  const desktop=createDeviceNetworkDesktop({dir:path.join(f.dir,'desktop-adapter'),client:{principal:async()=>f.principals.get('a1'),status:async()=>({nodeURL:f.url()}),network:f.request('a1')}});
  const descriptor=await desktop.descriptor(b.id);
  assert.equal(descriptor.bots[0].id,'alpha');
  const client=accountDeviceNodeClient(descriptor,async()=>({deviceFetch:(...args)=>desktop.fetch(...args)}));
  const info=await client.executionDescribe();assert.equal(info.ok,true);assert.equal(info.available,true);
  const session=await client.executionOpen('network-controller');assert.equal(session.ok,true);
  const input={sessionId:session.sessionId,requestId:'network-task-1',botId:'alpha',instruction:'Return the controlled fixture result',mode:'browser'};
  const submitted=await client.executionSubmit(input);assert.equal(submitted.ok,true,JSON.stringify(submitted));
  const duplicate=await client.executionSubmit(input);assert.equal(duplicate.task.id,submitted.task.id);assert.equal(duplicate.deduplicated,true);
  for(let i=0;i<100&&!executed;i++)await pause(10);assert.equal(executed,1);
  const task=await client.executionTask(submitted.task.id);assert.equal(task.ok,true);assert.equal(task.task.requestId,input.requestId);
  const rejected=await client.executionSubmit({...input,requestId:'bad-session-1',sessionId:'wrong'});assert.equal(rejected.ok,false);
  assert.ok(!JSON.stringify(info).includes(runtime.token));
  await client.executionClose(session.sessionId);
  f.principals.set('a1',{...f.principals.get('a1'),id:'new-user',email:'new@example.com'});desktop.reset();
  const changed=await client.executionDescribe();assert.equal(changed.ok,false);
  assert.equal(accountDeviceNodeClient({url:'https://normal.example'},()=>{}),null);
  assert.throws(()=>accountDeviceNodeClient({url:'http://openbot-device.invalid/d/wrong'},()=>{}),{code:'HT_NETWORK_INVALID_TARGET'});
  desktop.close();
});
