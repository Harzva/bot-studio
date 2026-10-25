'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),os=require('os');
const {CloudOnboarding,targetOf,remotePortOf,tunnelKey,safeNodeUrl,sshArgs,decode,runProcess}=require('../src/cloud-onboarding');
const {Config}=require('../src/config');
const root=path.resolve(__dirname,'..'), secret='OWNED_MODEL_KEY_DO_NOT_RETURN', token='OWNED_NODE_TOKEN_DO_NOT_RETURN_123456';
const facts={hostId:'a'.repeat(64),hostname:'owned-ubuntu',root:true};
const inspection={ok:true,ready:true,facts,checks:[{name:'owned',ok:true}]};
const material={bots:{version:3,bots:[{id:'worker',name:'研究 Bot',model:'owned-model',harness:'pi',toolsEnabled:true}]},config:{profiles:[{id:'owned',apiKey:secret,baseUrl:'https://example.com/v1',model:'owned-model'}]}};
function fixture(options={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-cloud-unit-'));const config=new Config(dir),calls=[];
 const run=async(program,args,opts={})=>{calls.push({program,args,input:opts.input});return {code:0,stdout:JSON.stringify(inspection)};};
 const manager=new CloudOnboarding({root,dir,config,getMaterial:()=>JSON.parse(JSON.stringify(material)),onConnect:async()=>({ok:true}),run,...options});
 return {manager,config,calls,dir,cleanup:async()=>{await manager.close();fs.rmSync(dir,{recursive:true,force:true});}};
}
async function planned(f){const i=await f.manager.inspect({target:'owned-server'});return f.manager.prepare({inspectionId:i.id,copyModels:true,botIds:['worker']});}

test('SSH target rejects options, shell syntax, ports and control characters; strict host checks retained',()=>{
 for(const value of ['-oProxyCommand=x','a;touch x','a\nb','a$(id)','root@host:22','a..b','a b','a/b',''])assert.throws(()=>targetOf(value));
 for(const value of ['my-server','ubuntu@192.0.2.10','root@cloud.example.com'])assert.equal(targetOf(value),value);
 const args=sshArgs('my-server','python3 -c fixed');assert(args.includes('StrictHostKeyChecking=yes'));assert(args.includes('BatchMode=yes'));assert(args.includes('ClearAllForwardings=yes'));assert(!args.some(v=>/StrictHostKeyChecking=no/.test(v)));
});
test('remote Node ports are strict integers and reject invalid input before SSH',async()=>{
 const f=fixture();try{
  assert.equal(remotePortOf(undefined),4718);
  for(const port of [1,4718,17418,65535])assert.equal(remotePortOf(port),port);
  assert.notEqual(tunnelKey('shared-ssh',4718),tunnelKey('shared-ssh',17418));
  assert.equal(tunnelKey('shared-ssh'),tunnelKey('shared-ssh',4718));
  for(const port of [0,-1,65536,1.5,NaN,Infinity,null,true,'17418','4718;touch /tmp/forbidden','1\n2',{},[]]){
   assert.throws(()=>remotePortOf(port),e=>e.code==='INVALID_NODE_PORT');
   await assert.rejects(f.manager.startTunnel({target:'shared-ssh',remotePort:port}),e=>e.code==='INVALID_NODE_PORT');
  }
  assert.equal(f.calls.length,0);
 }finally{await f.cleanup();}
});

test('same SSH target retains independent remote ports and reuses only the matching endpoint',async()=>{
 const net=require('node:net'),{EventEmitter}=require('node:events'),spawned=[],servers=[];
 const machine='a'.repeat(64),f=fixture({run:async()=>({code:0,stdout:JSON.stringify({ok:true,machine})}),
  spawnImpl:(program,args,options)=>{
   assert.equal(program,'/usr/bin/ssh');assert.equal(options.shell,false);
   const forward=args[args.indexOf('-L')+1],match=/^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(forward);assert(match);
   const server=net.createServer(socket=>socket.end());servers.push(server);
   const child=new EventEmitter();child.stderr=new EventEmitter();child.exitCode=null;child.killed=false;
   child.kill=()=>{child.killed=true;child.exitCode=0;server.close();child.emit('exit',0);};
   server.listen(Number(match[1]),'127.0.0.1');spawned.push({remotePort:Number(match[2]),target:args.at(-1),child});return child;
  }});
 try{
  const a=await f.manager.startTunnel('shared-ssh',machine),b=await f.manager.startTunnel({target:'shared-ssh',remotePort:17418},machine);
  assert.equal(a.remotePort,4718);assert.equal(b.remotePort,17418);assert.notEqual(a.url,b.url);
  assert.deepEqual(spawned.map(s=>[s.target,s.remotePort]),[['shared-ssh',4718],['shared-ssh',17418]]);
  assert.equal(f.manager.tunnels.size,2);assert(spawned.every(s=>!s.child.killed));
  assert.equal((await f.manager.startTunnel({target:'shared-ssh',remotePort:4718},machine)).url,a.url);
  assert.equal((await f.manager.startTunnel({target:'shared-ssh',remotePort:17418},machine)).url,b.url);
  assert.equal(spawned.length,2);assert.deepEqual(f.manager.status().tunnels.map(t=>t.remotePort).sort((a,b)=>a-b),[4718,17418]);
 }finally{await f.cleanup();await Promise.all(servers.map(server=>new Promise(resolve=>server.listening?server.close(resolve):resolve())));}
});
test('wizard accepts private/HTTPS origins and rejects public HTTP lookalikes',()=>{
 for(const url of ['https://node.example.com','http://127.0.0.1:14718','http://10.0.0.1:4718','http://100.96.0.3:4718','http://[::1]:4718','http://server.local:4718'])assert.equal(safeNodeUrl(url),url);
 for(const url of ['http://10.evil.example','http://127.evil.example','http://100.127.evil.example','http://203.0.113.10:4718','https://a:b@node.example.com','https://node.example.com?token=bad'])assert.throws(()=>safeNodeUrl(url));
});
test('preflight is read-only, review requires explicit credentials-copy consent, and public plan contains no key',async()=>{
 const f=fixture();try{const inspected=await f.manager.inspect({target:'owned-server'});assert(f.calls[0].args.at(-1).includes('facts'));assert(!f.calls[0].input);
 assert.throws(()=>f.manager.prepare({inspectionId:inspected.id,botIds:['worker']}),/明确同意/);
 const plan=f.manager.prepare({inspectionId:inspected.id,botIds:['worker'],copyModels:true});assert(!JSON.stringify(plan).includes(secret));assert.equal(plan.bots[0].name,'研究 Bot');assert(plan.changes.some(v=>v.includes('127.0.0.1:4718')));
 }finally{await f.cleanup();}
});
test('model change invalidates a deployment plan before upload, without consuming the new configuration',async()=>{
 const f=fixture();try{const plan=await planned(f);f.manager.getMaterial=()=>({...material,changed:true});await assert.rejects(f.manager.deploy({planId:plan.id}),e=>e.code==='PLAN_CHANGED');assert.equal(f.calls.length,1);assert.equal(f.manager.plans.get(plan.id).consumed,false);
 }finally{await f.cleanup();}
});
test('changed server identity blocks upload, consumes the one-shot plan, and never retries',async()=>{
 const f=fixture();try{const plan=await planned(f);f.manager.run=async()=>({code:0,stdout:JSON.stringify({...inspection,facts:{...facts,hostId:'b'.repeat(64)}})});await assert.rejects(f.manager.deploy({planId:plan.id}),e=>e.code==='HOST_CHANGED');await assert.rejects(f.manager.deploy({planId:plan.id}),e=>e.code==='PLAN_EXPIRED');assert.equal(f.manager.saved.jobs[0].status,'failed');
 }finally{await f.cleanup();}
});
test('reviewed installation uploads once, pins the checked machine, and keeps keys out of progress and public results',async()=>{
 const progress=[],transfers=[],described={ok:true,available:true,host:{id:'host_a',name:'owned node'},bots:[{id:'worker',name:'worker',available:true,toolsEnabled:true}]};
 const f=fixture({onProgress:value=>progress.push(value),clientFactory:()=>({ping:async()=>({ok:true}),executionDescribe:async()=>described})});
 try{const plan=await planned(f);f.manager.payload=async()=>({temp:fs.mkdtempSync(path.join(os.tmpdir(),'openbot-owned-payload-')),bytes:Buffer.from('owned archive'),files:{},release:'0.9.2-owned',archiveSha256:'c'.repeat(64)});
 f.manager.run=async(_p,args,opts={})=>{const command=args.at(-1);if(command.includes('set -C')){transfers.push(opts.input);return {code:0,stdout:''};}if(opts.input){const payload=JSON.parse(opts.input);assert.equal(payload.config.profiles[0].apiKey,secret);opts.onLine(JSON.stringify({event:'progress',phase:'configure',token}));return {code:0,stdout:JSON.stringify({ok:true,token})};}return {code:0,stdout:JSON.stringify(inspection)};};
 f.manager.startTunnel=async(target,machine)=>{assert.equal(target,'owned-server');assert.equal(machine,facts.hostId);return {ok:true,url:'http://127.0.0.1:27118'};};
 const result=await f.manager.deploy({planId:plan.id});assert.equal(transfers.length,1);assert.equal(result.deployed,true);assert(!JSON.stringify([result,progress,f.manager.saved]).includes(secret));assert(!JSON.stringify([result,progress,f.manager.saved]).includes(token));assert.equal(f.manager.saved.jobs[0].status,'done');assert.equal(f.manager.active,null);await assert.rejects(f.manager.deploy({planId:plan.id}),e=>e.code==='PLAN_EXPIRED');
 }finally{await f.cleanup();}
});
test('deployment cancellation interrupts the single operation and cannot start a second concurrent deployment',async()=>{
 const f=fixture();try{const plan=await planned(f);let entered;const started=new Promise(r=>entered=r);f.manager.run=async(_program,_args,{signal}={})=>{entered();return new Promise((resolve,reject)=>{signal?.addEventListener('abort',()=>reject(Object.assign(Error('stopped'),{code:'ABORTED'})),{once:true});if(!signal)resolve({code:0,stdout:'{}'});});};
 const running=f.manager.deploy({planId:plan.id});await started;await assert.rejects(f.manager.inspect({target:'another'}),e=>e.code==='CLOUD_BUSY');await f.manager.cancel();await assert.rejects(running);assert.equal(f.manager.saved.jobs[0].status,'interrupted');
 const state=JSON.parse(fs.readFileSync(path.join(f.dir,'cloud-onboarding.json')));assert.equal(state.jobs[0].status,'interrupted');assert(!JSON.stringify(state).includes(secret));
 }finally{await f.cleanup();}
});
test('restart marks running deployment interrupted and never invokes SSH automatically',async()=>{
 const f=fixture();try{f.manager.saved.jobs=[{id:'old',status:'running',phase:'image'}];f.manager.save();const next=new CloudOnboarding({root,dir:f.dir,config:f.config,run:()=>{throw Error('must not execute');}});assert.equal(next.saved.jobs[0].status,'interrupted');await next.close();
 }finally{await f.cleanup();}
});
test('connection review redacts node token and host replacement is rejected before saving credentials',async()=>{
 let host='host_a',connected=0;
 const f=fixture({clientFactory:()=>({ping:async()=>({ok:true}),executionDescribe:async()=>({ok:true,available:true,host:{id:host,name:'owned node'},bots:[{id:'worker',name:'worker',available:true,toolsEnabled:true}]})}),onConnect:async()=>{connected++;return {ok:true};}});
 try{const review=await f.manager.review({url:'http://127.0.0.1:27118',token});assert(!JSON.stringify(review).includes(token));host='host_b';await assert.rejects(f.manager.finish({reviewId:review.id,botIds:['worker']}),e=>e.code==='HOST_CHANGED');assert.equal(connected,0);assert.equal(f.config.nodeConfig().token,'');
 }finally{await f.cleanup();}
});
test('connection binds only selected available bots and does not pass remote histories or provider keys to desktop',async()=>{
 let input;
 const f=fixture({clientFactory:()=>({ping:async()=>({ok:true}),executionDescribe:async()=>({ok:true,available:true,host:{id:'host_a',name:'owned node'},bots:[{id:'worker',name:'worker',available:true,toolsEnabled:true},{id:'disabled',name:'disabled',available:false,toolsEnabled:false}]})}),onConnect:async value=>{input=value;return {ok:true};}});
 try{const review=await f.manager.review({url:'http://127.0.0.1:27118',token});await assert.rejects(f.manager.finish({reviewId:review.id,botIds:['disabled']}));const result=await f.manager.finish({reviewId:review.id,botIds:['worker']});assert(result.connected);assert.equal(input.bots.length,1);assert.equal(input.token,token);assert(!JSON.stringify(result).includes(token));await assert.rejects(f.manager.finish({reviewId:review.id,botIds:['worker']}));
 }finally{await f.cleanup();}
});
test('saved SSH machine identity must match before restoring a tunnel or sending a node token',async()=>{
 const f=fixture();try{f.manager.saved.tunnel={url:'http://127.0.0.1:27118',target:'owned-server',machine:'a'.repeat(64)};f.config.setNode({url:'http://127.0.0.1:27118',token});let spawned=0;f.manager.spawnImpl=()=>{spawned++;throw Error('must not spawn');};f.manager.run=async()=>({code:0,stdout:JSON.stringify({ok:true,machine:'b'.repeat(64)})});await f.manager.restore();assert.equal(spawned,0);assert.throws(()=>f.manager.guard(f.config.nodeConfig().url));assert.equal(f.config.nodeConfig().token,token);
 }finally{await f.cleanup();}
});
test('SSH diagnostics never return raw stderr and process execution is bounded and shell-free',async()=>{
 assert.throws(()=>decode({code:255,stderr:'Permission denied '+secret,stdout:''}),e=>!e.message.includes(secret)&&e.code==='SSH_AUTH');
 const r=await runProcess(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{input:'owned input'});assert.equal(r.stdout,'owned input');
 const c=new AbortController();const p=runProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{signal:c.signal});c.abort();await assert.rejects(p,e=>e.code==='ABORTED');
 await assert.rejects(runProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:40}),e=>e.code==='CLOUD_TIMEOUT');
 await assert.rejects(runProcess(process.execPath,['-e','process.stdout.write("x".repeat(2*1024*1024));setInterval(()=>{},1000)']),e=>e.code==='OUTPUT_LIMIT');
});
test('existing SSH hosts retain separate tunnels and guard checks the requested host only',async()=>{
 const f=fixture({canReplaceTunnel:()=>false});let killed=[];
 try{
  const a={target:'node-a',url:'http://127.0.0.1:27118',live:true,machine:'a'.repeat(64),child:{kill(){killed.push('a');}}};
  const b={target:'node-b',url:'http://127.0.0.1:27119',live:true,machine:'b'.repeat(64),child:{kill(){killed.push('b');}}};
  f.manager.tunnels.set(a.target,a);f.manager.tunnels.set(b.target,b);f.manager.tunnel=b;
  f.manager.saved.tunnels=[a,b].map(({target,url,machine})=>({target,url,machine}));
  assert.equal((await f.manager.startTunnel('node-a',a.machine)).url,a.url);
  assert.equal((await f.manager.startTunnel('node-b',b.machine)).url,b.url);
  assert.deepEqual(killed,[]);assert.equal(f.calls.length,0);
  b.live=false;f.manager.guard(a.url);assert.throws(()=>f.manager.guard(b.url),e=>e.code==='TUNNEL_DISCONNECTED');
  await assert.rejects(f.manager.startTunnel('node-a','c'.repeat(64)),e=>e.code==='HOST_CHANGED');
 }finally{await f.cleanup();}assert.deepEqual(killed.sort(),['a','b']);
});
test('packaged installer resources are byte-identical to canonical source and exclude compiled Python files',()=>{
 for(const [source,name] of [['package.json','npm-package.json'],['package-lock.json','npm-lock.json']])assert(fs.readFileSync(path.join(root,source)).equals(fs.readFileSync(path.join(root,'cloud-resources',name))));
 for(const area of ['node','desktop'])for(const name of fs.readdirSync(path.join(root,'deploy',area))){if(name==='__pycache__')continue;assert(fs.readFileSync(path.join(root,'deploy',area,name)).equals(fs.readFileSync(path.join(root,'cloud-resources',area,name))),area+'/'+name);}
 assert(!fs.existsSync(path.join(root,'cloud-resources/desktop/__pycache__')));
});
test('node source payload carries the original lock and native shared desktop assets, never desktop data',async()=>{
 const f=fixture();let payload;try{f.manager.run=runProcess;payload=await f.manager.payload();assert(payload.bytes.length>0);const names=Object.keys(payload.files);for(const name of ['package-lock.json','src/tools.js','node/index.js','deploy/node/run-native.sh','deploy/node/openbot-node-native.service','deploy/desktop/openbot-desktops.service','desktop-runtime/shared-host.js','desktop-runtime/config.js'])assert(names.includes(name));assert(!names.some(n=>/^(config|bots|secrets)\.json$|node_modules|userData/.test(n)));assert(!payload.bytes.includes(Buffer.from(secret)));const lock=JSON.parse(fs.readFileSync(path.join(payload.temp,'source/package-lock.json')));assert.equal(lock.version,require('../package.json').version);
 const listed=await runProcess('/usr/bin/tar',['-tzf',path.join(payload.temp,'source.tgz')]);assert.equal(listed.code,0);const archived=listed.stdout.trim().split('\n').filter(n=>!n.endsWith('/')).map(n=>n.replace(/^\.\//,''));assert.deepEqual(archived.sort(),names.sort());assert(!archived.some(n=>n.split('/').some(p=>p.startsWith('._'))),'AppleDouble metadata must never enter the install manifest');
 }finally{if(payload)fs.rmSync(payload.temp,{recursive:true,force:true});await f.cleanup();}
});

// The selection and connection limits share the existing 50-profile capacity.
test('shared host plan accepts many Bots without per-Bot machines and rejects over-limit selections',async()=>{
 const rows=Array.from({length:50},(_,i)=>({...material.bots.bots[0],id:'bot_'+i}));
 const f=fixture({getMaterial:ids=>({bots:{version:3,bots:rows.filter(b=>ids.includes(b.id))},config:material.config})});
 try{const i=await f.manager.inspect({target:'owned-server'});const ids=rows.map(b=>b.id);const plan=f.manager.prepare({inspectionId:i.id,botIds:ids,copyModels:true});assert.equal(plan.bots.length,50);assert(plan.changes.some(v=>v.includes('共享')));assert(!plan.changes.some(v=>/镜像|容器/.test(v)));assert.throws(()=>f.manager.prepare({inspectionId:i.id,botIds:[...ids,'extra'],copyModels:true}),e=>e.code==='BOT_SELECTION_REQUIRED');}
 finally{await f.cleanup();}
});

test('both source fingerprints include the shared desktop runtime and config dependency',()=>{
 const {fingerprint}=require('../src/build-fingerprint');
 for(const scope of ['desktop','node']){const value=fingerprint(root,scope);assert(value.files['desktop-runtime/shared-host.js']);assert(value.files['desktop-runtime/config.js']);assert(value.files['desktop-runtime/linux-desktop.js']);}
});

test('reused local tunnel ports cannot send a saved host token to another SSH target',async()=>{
 const f=fixture();let clients=0;
 try{
  const url='http://127.0.0.1:27118';
  f.config.upsertNode({id:'a',hostId:'host_a',url,token:'only_for_A'});
  f.manager.saved.tunnels=[{nodeId:'a',hostId:'host_a',target:'ssh-a',url,machine:'a'.repeat(64)}];
  f.manager.tunnels.set('ssh-b',{target:'ssh-b',url,machine:'b'.repeat(64),hostId:'host_b',live:true,child:{kill(){}}});
  f.manager.clientFactory=()=>{clients++;throw Error('must not send credential');};
  assert.throws(()=>f.manager.guard(url,'a'),e=>e.code==='TUNNEL_DISCONNECTED');
  await assert.rejects(f.manager.review({url,token:''}),e=>e.code==='TUNNEL_DISCONNECTED');
  await assert.rejects(f.manager.review({url:url+'/node',token:''}),e=>e.code==='TUNNEL_DISCONNECTED');
  assert.equal(clients,0);
 }finally{await f.cleanup();}
});

test('fresh reviewed tunnel may replace its own old port but never another machine',async()=>{
 const f=fixture();
 try{
  const old='http://127.0.0.1:27118',next='http://127.0.0.1:27119';
  f.config.upsertNode({id:'a',hostId:'host_a',url:next,token:'only_for_A'});
  f.manager.saved.tunnels=[{nodeId:'a',hostId:'host_a',target:'ssh-a',url:old,machine:'a'.repeat(64)}];
  const live={target:'ssh-a',url:next,machine:'a'.repeat(64),hostId:'host_a',live:true,child:{kill(){}}};
  f.manager.tunnels.set('ssh-a',live);assert.doesNotThrow(()=>f.manager.guard(next,'a'));
  live.machine='b'.repeat(64);assert.throws(()=>f.manager.guard(next,'a'),e=>e.code==='TUNNEL_DISCONNECTED');
 }finally{await f.cleanup();}
});

test('saved token and reviewed tunnel identity include remote port on the same SSH machine',async()=>{
 const machine='a'.repeat(64),calls=[],f=fixture();
 try{
  const a={target:'shared-ssh',remotePort:4718,url:'http://127.0.0.1:27118',machine,hostId:'host_a',live:true,child:{kill(){}}};
  const b={target:'shared-ssh',remotePort:17418,url:'http://127.0.0.1:27119',machine,hostId:'host_b',live:true,child:{kill(){}}};
  for(const [id,tunnel]of [['a',a],['b',b]]){
   f.config.upsertNode({id,hostId:tunnel.hostId,url:tunnel.url,token:'only_for_'+id});
   f.manager.tunnels.set(tunnelKey(tunnel.target,tunnel.remotePort),tunnel);
  }
  f.manager.clientFactory=options=>{calls.push({url:options.url,token:options.token});const tunnel=options.url===a.url?a:b;
   return {ping:async()=>({ok:true}),executionDescribe:async()=>({ok:true,available:true,host:{id:tunnel.hostId},bots:[{id:'worker',available:true,toolsEnabled:true}]})};};
  f.manager.onConnect=async value=>({ok:true,nodeId:value.hostId==='host_a'?'a':'b'});
  for(const [id,tunnel]of [['a',a],['b',b]]){
   const review=await f.manager.review({url:tunnel.url,token:''});
   assert.equal(calls.at(-1).token,'only_for_'+id);assert.equal(f.manager.reviews.get(review.id).tunnelRemotePort,tunnel.remotePort);
   await f.manager.finish({reviewId:review.id,botIds:['worker']});
  }
  assert.deepEqual(f.manager.saved.tunnels.map(t=>[t.nodeId,t.target,t.remotePort]),[['a','shared-ssh',4718],['b','shared-ssh',17418]]);
  assert.doesNotThrow(()=>f.manager.guard(a.url,'a'));assert.doesNotThrow(()=>f.manager.guard(b.url,'b'));
  const reviewed=await f.manager.review({url:a.url,token:''}),before=calls.length;a.remotePort=27418;
  assert.throws(()=>f.manager.guard(a.url,'a'),e=>e.code==='TUNNEL_DISCONNECTED');
  await assert.rejects(f.manager.review({url:a.url,token:''}),e=>e.code==='TUNNEL_DISCONNECTED');
  await assert.rejects(f.manager.finish({reviewId:reviewed.id,botIds:['worker']}),e=>e.code==='TUNNEL_DISCONNECTED');
  assert.equal(calls.length,before,'different remote port is rejected before creating an authenticated client');
  assert.doesNotThrow(()=>f.manager.guard(b.url,'b'));
 }finally{await f.cleanup();}
});

test('restore migrates a legacy tunnel to 4718 and preserves separate ports on the same SSH target',async()=>{
 for(const legacy of [true,false]){
  const f=fixture(),calls=[],machine='a'.repeat(64);
  try{
   const records=[{nodeId:'a',hostId:'host_a',target:'shared-ssh',url:'http://127.0.0.1:27118',machine}];
   if(!legacy)records.push({nodeId:'b',hostId:'host_b',target:'shared-ssh',remotePort:17418,url:'http://127.0.0.1:27119',machine});
   for(const record of records)f.config.upsertNode({id:record.nodeId,hostId:record.hostId,url:record.url,token:'only_for_'+record.nodeId});
   if(legacy)f.manager.saved.tunnel=records[0];else f.manager.saved.tunnels=records;
   f.manager.startTunnel=async(request,expectedMachine)=>{calls.push(request);assert.equal(expectedMachine,machine);return {ok:true,...request,url:'http://127.0.0.1:'+(request.remotePort===4718?37118:37119)};};
   await f.manager.restore();
   assert.deepEqual(calls,records.map(record=>({target:'shared-ssh',remotePort:record.remotePort||4718})));
   assert.equal(f.manager.saved.tunnel,undefined);assert.equal(f.manager.saved.tunnels[0].remotePort,4718);
   if(!legacy)assert.equal(f.manager.saved.tunnels[1].remotePort,17418);
   for(const record of f.manager.saved.tunnels){assert.equal(f.config.nodeConfig({},record.nodeId).url,record.url);assert.equal(f.config.nodeConfig({},record.nodeId).token,'only_for_'+record.nodeId);}
   const saved=JSON.parse(fs.readFileSync(f.manager.file));assert.deepEqual(saved.tunnels,f.manager.saved.tunnels);
  }finally{await f.cleanup();}
 }
});
