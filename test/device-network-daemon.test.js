'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {openEncryptedClient,runDeviceNetworkDaemon,readPrivateFile}=require('../src/device-network-daemon');
const {parseOptions}=require('../services/device-network/cli.cjs');
const {createHumanTeamServer}=require('../src/human-team-server');
const {createDeviceNetworkClient,createLocalNodeExecutor}=require('../src/device-network-client');
const {NodeRuntime}=require('../node/runtime');
const {createNodeServer}=require('../node/server');
const {ScreenManager}=require('../src/screen');
const {BrowserScreenDriver}=require('../src/screen-driver');
const token='fixture.session-token',password='test-only-password';
const session={user:{id:'fixture-user',name:'Fixture',email:null,emailVerified:false,accountType:'employee',employeeNumber:'fixture',mustChangePassword:false},session:{id:'fixture-session',expiresAt:'2099-01-01T00:00:00Z'}};
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'daemon-'));fs.chmodSync(home,0o700);
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));return home;
}
function identityFetch(events=[]){return async(url,init={})=>{
  const route=new URL(url).pathname;events.push(route);
  if(route.endsWith('/employees/sign-in')){assert.equal(JSON.parse(init.body).password,password);return Response.json({ok:true},{headers:{'set-auth-token':token}});}
  if(route.endsWith('/get-session')){assert.equal(init.headers.authorization,'Bearer '+token);return Response.json(session);}
  throw Error('Unexpected fixture route');
};}
async function enroll(home,fetch=identityFetch()){
  const client=openEncryptedClient({home,create:true,fetch});
  await client.configure({identityURL:'https://identity.example',nodeURL:'https://hub.example'});
  await client.signInPassword({employeeNumber:'fixture',password});await client.principal();client.close();
}
function fakeClient(overrides={}){
  const state={closed:0,signOut:0,offline:0,register:0,poll:0,complete:0};
  return {state,status:async()=>({signedIn:true,nodeURL:'https://hub.example'}),principal:async()=>({issuer:'https://identity.example',id:'fixture-user'}),
    network:async(action)=>{state[action]=(state[action]||0)+1;return {ok:true,job:null};},close(){state.closed++;},signOut(){state.signOut++;},...overrides};
}
test('AES-GCM session survives reopen; only identity principal accepts the persisted credential',async t=>{
  const home=fixture(t),events=[];await enroll(home,identityFetch(events));
  const settings=fs.readFileSync(path.join(home,'account/settings.json'),'utf8');
  assert.ok(!settings.includes(token));assert.ok(!settings.includes(password));
  assert.equal(fs.statSync(path.join(home,'session.key')).mode&0o777,0o600);
  assert.equal(fs.statSync(path.join(home,'account/settings.json')).mode&0o777,0o600);
  const reopened=openEncryptedClient({home,fetch:identityFetch(events)});
  assert.equal((await reopened.principal()).id,'fixture-user');reopened.close();
  assert.equal(events.filter(v=>v.endsWith('/employees/sign-in')).length,1);
  const original=fs.readFileSync(path.join(home,'session.key'));original[0]^=1;fs.writeFileSync(path.join(home,'session.key'),original);
  assert.throws(()=>openEncryptedClient({home,fetch:identityFetch()}),{code:'HT_CLIENT_UNSAFE_STORE'});
});
test('private store rejects symlinks, permissive modes, hard links, wrong ownership and missing key',async t=>{
  const home=fixture(t);await enroll(home);
  const key=path.join(home,'session.key'),saved=fs.readFileSync(key);
  fs.chmodSync(key,0o640);assert.throws(()=>openEncryptedClient({home}),{code:'DEVICE_UNSAFE_STORE'});fs.chmodSync(key,0o600);
  const alias=path.join(home,'key-alias');fs.linkSync(key,alias);assert.throws(()=>openEncryptedClient({home}),{code:'DEVICE_UNSAFE_STORE'});fs.unlinkSync(alias);
  fs.renameSync(key,key+'.real');fs.symlinkSync(key+'.real',key);assert.throws(()=>openEncryptedClient({home}),{code:'DEVICE_UNSAFE_STORE'});fs.unlinkSync(key);fs.renameSync(key+'.real',key);
  const linked=path.join(home,'linked-home');fs.symlinkSync(home,linked);assert.throws(()=>openEncryptedClient({home:linked}),{code:'DEVICE_UNSAFE_STORE'});fs.unlinkSync(linked);
  fs.chmodSync(home,0o750);assert.throws(()=>openEncryptedClient({home}),{code:'DEVICE_UNSAFE_STORE'});fs.chmodSync(home,0o700);
  if(typeof process.getuid==='function'){
    const fstat=fs.fstatSync;
    const mock=t.mock.method(fs,'fstatSync',fd=>{const st=fstat(fd);Object.defineProperty(st,'uid',{value:process.getuid()+1});return st;});
    assert.throws(()=>readPrivateFile(key),{code:'DEVICE_UNSAFE_STORE'});mock.mock.restore();
  }
  fs.unlinkSync(key);assert.throws(()=>openEncryptedClient({home,create:true}),{code:'ENOENT'});assert.equal(fs.existsSync(key),false);
  fs.writeFileSync(key,saved,{mode:0o600});
  const settings=path.join(home,'account/settings.json');fs.chmodSync(settings,0o644);assert.throws(()=>openEncryptedClient({home}),{code:'DEVICE_UNSAFE_STORE'});
});
test('temporary identity outages back off exponentially and recover without signout',async t=>{
  const home=fixture(t),stop=new AbortController(),waits=[],events=[];let calls=0;
  const client=fakeClient({status:async()=>{if(++calls<4)throw Object.assign(Error(),{code:'HT_CLIENT_NETWORK'});return {signedIn:true,nodeURL:'https://hub.example'};}});
  await runDeviceNetworkDaemon({home,client,signal:stop.signal,backoffMs:10,maxBackoffMs:25,onEvent:e=>events.push(e),sleep:async(ms)=>{waits.push(ms);if(ms===1000)stop.abort();}});
  assert.deepEqual(waits,[10,20,25,1000]);assert.equal(events.at(-1).type,'connected');assert.equal(client.state.register,1);assert.equal(client.state.offline,1);assert.equal(client.state.signOut,0);assert.equal(client.state.closed,1);
});
test('diagnostics count consecutive failures, reset on registration and timestamp only successful heartbeats',async t=>{
  const home=fixture(t),stop=new AbortController(),events=[],waits=[];
  let clock=10,registrations=0,idle=0;
  const client=fakeClient({network:async action=>{
    if(action==='register'){
      registrations++;
      if([1,2,5,6].includes(registrations))throw Object.assign(Error('https://hub.example/?token=SECRET'),
        registrations===2?{status:503}:{code:'HT_CLIENT_NETWORK'});
    }
    return {ok:true};
  }});
  await runDeviceNetworkDaemon({home,client,signal:stop.signal,heartbeatMs:15,backoffMs:10,now:()=>clock,
    onEvent:event=>events.push(event),sleep:async ms=>{
      waits.push(ms);
      if(ms===1000){if(++idle===3)stop.abort();else clock+=15;}else clock+=10;
    }});
  assert.deepEqual(events.map(({type,consecutiveFailures,lastHeartbeatAt,errorCategory})=>
    [type,consecutiveFailures,lastHeartbeatAt,errorCategory]),[
    ['reconnecting',1,null,'network'],['reconnecting',2,null,'server'],['connected',0,30,undefined],
    ['heartbeat',0,45,undefined],['reconnecting',1,45,'network'],['reconnecting',2,45,'network'],['connected',0,80,undefined]
  ]);
  assert.deepEqual(waits,[10,20,1000,1000,10,20,1000]);
  assert.equal(registrations,7);
  assert.ok(!JSON.stringify(events).includes('SECRET'));
});
test('diagnostic errors use only allowlisted categories and never emit malicious error fields',async t=>{
  const secret='SECRET_TOKEN_MARKER',message='https://hub.example/private?token='+secret;
  for(const [properties,category,retries]of [
    [{code:'HT_CLIENT_NETWORK'},'network',true],[{status:408},'timeout',true],
    [{status:429},'rate_limited',true],[{status:502},'server',true],
    [{status:401},'authentication',false],[{status:403},'authentication',false],
    [{code:'HT_PASSWORD_CHANGE_REQUIRED'},'authentication',false],
    [{code:message,status:418},'unknown',false],[{code:'ETIMEDOUT'},'unknown',false]
  ]){
    const home=fixture(t),stop=new AbortController(),events=[];
    const error=Object.assign(Error(message),properties,{url:message,config:{token:secret},cause:Error(message)});
    const client=fakeClient({status:async()=>{throw error;}});
    const running=runDeviceNetworkDaemon({home,client,signal:stop.signal,now:()=>123,
      onEvent:event=>events.push(event),sleep:async()=>stop.abort()});
    if(retries)await running;else await assert.rejects(running,cause=>cause===error);
    assert.deepEqual(events,[{type:retries?'reconnecting':'disconnected',...(retries?{delayMs:1000}:{}),
      consecutiveFailures:1,lastHeartbeatAt:null,errorCategory:category}]);
    const output=events.map(event=>JSON.stringify({ok:true,...event})).join('\n');
    for(const forbidden of [secret,'https://','token','config','message','cause','ETIMEDOUT'])assert.ok(!output.includes(forbidden));
  }
});
test('lost completion reconnects and polls for fresh work without replaying the original operation',async t=>{
  const home=fixture(t),stop=new AbortController(),waits=[];let executions=0,delivered=false;
  const client=fakeClient();client.network=async(action,input)=>{
    client.state[action]=(client.state[action]||0)+1;
    if(action==='poll'){
      if(delivered){stop.abort();return {ok:true,job:null};}
      delivered=true;return {ok:true,job:{requestId:'request-fixture',delivery:'delivery-fixture',operation:{method:'POST',path:'/api/v1/execution/tasks',body:{prompt:'fixture'}}}};
    }
    if(action==='complete')throw Object.assign(Error(),{code:'HT_CLIENT_NETWORK'});
    assert.notEqual(action,'request');return {ok:true};
  };
  await runDeviceNetworkDaemon({home,client,signal:stop.signal,execute:async()=>{executions++;return {status:200,body:{ok:true}};},sleep:async(ms)=>waits.push(ms)});
  assert.equal(executions,1);assert.equal(client.state.complete,1);assert.equal(client.state.poll,2);assert.equal(client.state.register,2);assert.deepEqual(waits,[1000,1000]);assert.equal(client.state.signOut,0);
});
test('production idle interval drains real Hub backlog sequentially before waiting, without replay',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'daemon-backlog-')),stop=new AbortController();fs.chmodSync(home,0o700);
  const principals=new Map(['controller','worker'].map(id=>[id,{issuer:'https://identity.example',id:'fixture-user',sessionId:id,email:'fixture@example.com',emailVerified:true,name:id}]));
  const hub=await createHumanTeamServer({dir:path.join(home,'hub'),companyData:false,
    verify:async headers=>principals.get(headers.get('authorization')?.replace('Bearer ',''))||null});
  const request=token=>async(action,input,options={})=>{
    const response=await fetch(hub.url+'/api/openbot-network/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(input),signal:options.signal});
    const result=await response.json();if(!response.ok)throw Object.assign(Error(result.code),{code:result.code,status:response.status});return result;
  };
  const runtime=new NodeRuntime({home:path.join(home,'node'),startChannels:false});
  const screens=new BrowserScreenDriver({manager:new ScreenManager({dir:runtime.home,createWindow(){throw Error('test must not open browser');}})});
  const node=createNodeServer({runtime,rateLimit:0,execution:{screens}});
  const bound=await node.listen(0,'127.0.0.1');
  t.after(async()=>{stop.abort();try{await node.close();}finally{try{await hub.close();}finally{fs.rmSync(home,{recursive:true,force:true});}}});
  const controller=createDeviceNetworkClient({dir:path.join(home,'controller'),request:request('controller'),name:'PC',platform:'darwin'});
  await controller.register();
  const auth=JSON.parse(fs.readFileSync(path.join(home,'controller/device.json')));
  const operations=[{method:'POST',path:'/api/v1/execution/session/open',body:{clientId:'backlog-controller'}},
    ...['describe','screens','events?after=0'].map(route=>({method:'GET',path:'/api/v1/execution/'+route}))];
  const ids=operations.map((_,i)=>'backlog_request_'+i),paths=[],waits=[];
  let active=0,maxActive=0,polls=0,queued=false;
  const forward=createLocalNodeExecutor({url:'http://127.0.0.1:'+bound.port,token:runtime.token});
  const client=fakeClient({status:async()=>({signedIn:true,nodeURL:hub.url}),principal:async()=>principals.get('worker'),
    network:async(...args)=>{if(args[0]==='poll')polls++;return request('worker')(...args);}});
  await runDeviceNetworkDaemon({home,client,signal:stop.signal,pollMs:1000,
    execute:async(...args)=>{maxActive=Math.max(maxActive,++active);paths.push(args[0].path);try{return await forward(...args);}finally{active--; }},
    createPeer:options=>{
      const peer=createDeviceNetworkClient(options);
      return {...peer,register:async()=>{
        const result=await peer.register();
        if(!queued){queued=true;for(const [i,operation]of operations.entries())await request('controller')('request',{...auth,targetId:peer.id,requestId:ids[i],operation});
          await request('controller')('request',{...auth,targetId:peer.id,requestId:ids[0],operation:operations[0]});}
        return result;
      }};
    },
    sleep:async(ms,unused,{signal})=>{
      waits.push(ms);assert.deepEqual(paths,operations.map(op=>op.path),'all queued work must finish before the production idle wait');
      const before=polls;await require('node:timers/promises').setTimeout(ms,undefined,{signal});
      assert.equal(polls,before,'empty queue backs off instead of busy polling');stop.abort();
    }});
  assert.equal(maxActive,1);assert.deepEqual(waits,[1000]);assert.equal(paths.length,4,'duplicate Hub request is never executed twice');
  for(const requestId of ids){const result=await request('controller')('result',{...auth,requestId});assert.equal(result.status,'done');assert.equal(result.response.status,200);}
  controller.close();
});
test('shutdown aborts in-flight local execution without replay or signout',async t=>{
  const home=fixture(t),stop=new AbortController(),client=fakeClient();let executionSignal,calls=0;
  client.network=async(action)=>{
    client.state[action]=(client.state[action]||0)+1;
    if(action==='poll')return {ok:true,job:{requestId:'request-fixture',delivery:'delivery-fixture',operation:{method:'GET',path:'/api/v1/execution/describe'}}};
    return {ok:true};
  };
  await runDeviceNetworkDaemon({home,client,signal:stop.signal,execute:async(operation,{signal})=>{executionSignal=signal;calls++;stop.abort();signal.throwIfAborted();}});
  assert.equal(executionSignal.aborted,true);assert.equal(calls,1);assert.equal(client.state.offline,1);assert.equal(client.state.signOut,0);
});
test('401 and 403 identity/Hub rejection stop immediately instead of retrying',async t=>{
  for(const status of [401,403]){
    const home=fixture(t);let attempts=0,waits=0;
    const client=fakeClient({network:async action=>{if(action==='register'){attempts++;throw Object.assign(Error(),{status,code:'HT_CLIENT_AUTH_REQUIRED'});}return {ok:true};}});
    await assert.rejects(runDeviceNetworkDaemon({home,client,signal:new AbortController().signal,sleep:async()=>waits++}),{status});
    assert.equal(attempts,1);assert.equal(waits,0);assert.equal(client.state.signOut,0);assert.equal(client.state.closed,1);
  }
});
test('temporary employee password requiring change cannot register or run a device',async t=>{
  const home=fixture(t),events=[],base=identityFetch(events);
  const fetch=async(url,init)=>new URL(url).pathname.endsWith('/get-session')?Response.json({...session,user:{...session.user,mustChangePassword:true}}):base(url,init);
  let client=openEncryptedClient({home,create:true,fetch});
  await client.configure({identityURL:'https://identity.example',nodeURL:'https://hub.example'});
  await client.signInPassword({employeeNumber:'fixture',password});client.close();
  client=openEncryptedClient({home,fetch});let waits=0;
  await assert.rejects(runDeviceNetworkDaemon({home,client,signal:new AbortController().signal,sleep:async()=>waits++}),{code:'HT_PASSWORD_CHANGE_REQUIRED'});
  assert.equal(waits,0);assert.ok(!events.some(route=>route.startsWith('/api/openbot-network/')));assert.ok(!events.some(route=>route.endsWith('/sign-out')));
});
test('device credential ID remains stable across daemon restarts',async t=>{
  const home=fixture(t),ids=[];
  for(let i=0;i<2;i++){
    const stop=new AbortController(),client=fakeClient();
    await runDeviceNetworkDaemon({home,client,signal:stop.signal,onEvent:event=>ids.push(event.deviceId),sleep:async()=>stop.abort()});
  }
  assert.match(ids[0],/^[0-9a-f-]{36}$/);assert.equal(ids[0],ids[1]);
});
test('CLI accepts only employee password file, never password argv or arbitrary run endpoints',()=>{
  assert.equal(parseOptions(['--home','/fixture','--identity','https://identity.example','--hub','https://hub.example','--employee','fixture','--password-file','/private/password'],'enroll')['--employee'],'fixture');
  for(const args of [['--home','/fixture','--password',password],['--home','/fixture','--identity','https://evil.example'],['--home','/fixture','--execute-local','http://evil.example']])assert.throws(()=>parseOptions(args,'run'),/INVALID_OPTIONS/);
});
function childProcess(args,t){
  const child=spawn(process.execPath,[path.resolve(__dirname,'../services/device-network/cli.cjs'),...args],{env:process.env,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal,stdout,stderr}));});
  t.after(()=>{if(child.exitCode===null&&!child.killed)child.kill('SIGKILL');});
  return {child,done,output:()=>stdout};
}
test('real CLI enroll/run SIGTERM sends offline, retains session and reuses device ID',async t=>{
  const home=fixture(t),events=[],ids=[];
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    events.push(req.url);res.setHeader('content-type','application/json');
    if(req.url.endsWith('/employees/sign-in')){assert.equal(JSON.parse(body).password,password);res.setHeader('set-auth-token',token);res.end('{"ok":true}');}
    else if(req.url.endsWith('/get-session'))res.end(JSON.stringify(session));
    else if(req.url.endsWith('/register')){ids.push(JSON.parse(body).deviceId);res.end('{"ok":true}');}
    else if(req.url.endsWith('/offline'))res.end('{"ok":true}');
    else{res.statusCode=404;res.end('{"ok":false}');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const origin='http://127.0.0.1:'+server.address().port,passwordFile=path.join(home,'employee-password');fs.writeFileSync(passwordFile,password+'\n',{mode:0o600});
  const enrolled=await childProcess(['enroll','--home',home,'--identity',origin,'--hub',origin,'--employee','fixture','--password-file',passwordFile],t).done;
  assert.equal(enrolled.code,0,enrolled.stderr);assert.ok(!enrolled.stdout.includes(password));fs.unlinkSync(passwordFile);
  // Same-authority re-enrollment uses the normal identity signIn API even when
  // an old credential exists, without replacing the device store.
  fs.writeFileSync(passwordFile,password+'\n',{mode:0o600});
  const reenrolled=await childProcess(['enroll','--home',home,'--identity',origin,'--hub',origin,'--employee','fixture','--password-file',passwordFile],t).done;
  assert.equal(reenrolled.code,0,reenrolled.stderr);fs.unlinkSync(passwordFile);
  const credential=JSON.parse(fs.readFileSync(path.join(home,'account/settings.json'))).credential;
  for(let i=0;i<2;i++){
    const running=childProcess(['run','--home',home],t);
    await new Promise((resolve,reject)=>{const deadline=setTimeout(()=>reject(Error('daemon did not connect')),5000);const check=()=>{if(running.output().includes('"type":"connected"')){clearTimeout(deadline);resolve();}else if(running.child.exitCode!==null){clearTimeout(deadline);reject(Error('daemon exited early'));}else setTimeout(check,10);};check();});
    running.child.kill('SIGTERM');const result=await running.done;assert.equal(result.code,0,result.stderr);assert.equal(result.signal,null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home,'account/settings.json'))).credential,credential);
  }
  assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);assert.equal(events.filter(v=>v.endsWith('/offline')).length,2);assert.ok(!events.some(v=>v.endsWith('/sign-out')));
});
