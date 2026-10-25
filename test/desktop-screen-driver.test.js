'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { DesktopScreenDriver, ACCEPTANCE_VERSION, parseAction } = require('../src/desktop-screen-driver');
const { DesktopRuntimeClient } = require('../src/desktop-runtime-client');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { DesktopRuntime } = require('../desktop-runtime/runtime');
const { createDesktopServer } = require('../desktop-runtime/server');
const image = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(image); image.writeUInt32BE(1280,16); image.writeUInt32BE(820,20);
const dataUrl = 'data:image/png;base64,' + image.toString('base64');
const deferred = () => { let resolve; const promise = new Promise(r => resolve=r); return { promise, resolve }; };

async function fixture(t, { bots=['alpha'], sharedRuntime=false, accepted=true, clientFactory, backendFactory } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/ob-desk-'));
  fs.chmodSync(dir, 0o700);
  const servers=[], runtimes={}, backends={}, mapping={};
  for (const botId of bots) {
    const backend = backendFactory?.(botId) || {
      available:true, calls:[], fileMap:new Map(),
      async start() { this.started=true; },
      async capture() { return {dataUrl,width:1280,height:820}; },
      async act(action,{signal,state}) { state.dispatched=true; this.calls.push(action); },
      async launch(app,{state}) { state.dispatched=true; this.calls.push({app}); },
      async reset() { this.resets=(this.resets||0)+1; },
      async close() { this.started=false; this.closes=(this.closes||0)+1; },
      async files() { return [...this.fileMap].map(([name,b])=>({name,size:b.length,modifiedAt:1})); },
      async read(name) { const data=this.fileMap.get(name); if(!data) throw Object.assign(new Error('missing'),{code:'NOT_FOUND'}); return {name,size:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex'),dataBase64:data.toString('base64')}; },
      async write(name,data,{state}) { if(this.fileMap.has(name)) throw Object.assign(new Error('exists'),{code:'EEXIST'}); state.dispatched=true; this.fileMap.set(name,data); return {name,size:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')}; }
    };
    const runtime = new DesktopRuntime({botId,backend,runtimeId:sharedRuntime?'runtime_shared':'runtime_'+botId});
    const socketPath=path.join(dir,botId+'.sock');
    const server=createDesktopServer({runtime,socketPath}); await server.listen();
    servers.push(server); runtimes[botId]=runtime; backends[botId]=backend; mapping[botId]={socketPath};
  }
  const driver=new DesktopScreenDriver({runtimes:mapping,dir,acceptanceVersion:accepted?ACCEPTANCE_VERSION:undefined,clientFactory});
  const host=new LocalExecutionHost({dir,screenDrivers:[driver],runAgentTask:()=>{}});
  t.after(async()=>{ try { await driver.shutdown(); } finally { await Promise.all(servers.map(s=>s.stop())); fs.rmSync(dir,{recursive:true,force:true}); } });
  return {dir,driver,host,backends,runtimes,mapping};
}
const frameOpts = (frame, actor='agent', more={}) => ({actor,generation:frame.generation,inputRevision:frame.inputRevision,...more});
async function open(driver, botId='alpha') { const value=await driver.open(botId,{actor:'agent'}); assert.equal(value.ok,true,JSON.stringify(value)); return driver.capture(botId,{actor:'agent',persist:false}); }

test('desktop is gated independently and a healthy socket alone never enables release',async t=>{
  const {driver,backends}=await fixture(t,{accepted:false});
  assert.equal((await driver.probe()).available,false);
  assert.equal(driver.describe().nativeDesktop,false);
  assert.equal((await driver.open('alpha',{actor:'human'})).code,'DESKTOP_NOT_ACCEPTED');
  assert.equal(backends.alpha.started,undefined);
});

test('critical desktop process exit still permits exact-session cleanup and reopening', async t => {
  const { driver, runtimes, backends } = await fixture(t);
  await open(driver);
  const oldSession = runtimes.alpha.sessionId;
  backends.alpha.onExit();
  assert.equal(runtimes.alpha.ready, false);
  assert.equal(runtimes.alpha.sessionId, oldSession);
  const closed = await driver.closeAndWait('alpha');
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(runtimes.alpha.sessionId, null);
  assert.equal(backends.alpha.started, false);
  assert.equal(driver.resources().closing, 0);
  assert.equal((await open(driver)).ok, true);
  assert.notEqual(runtimes.alpha.sessionId, oldSession);
});

test('live Unix protocol opens exact Bot, captures real response and consumes observations once',async t=>{
  const {driver,backends}=await fixture(t);
  const shot=await open(driver); assert.equal(shot.ok,true); assert.equal(shot.screenDriverId,'linux-desktop');
  assert.equal(driver.describe().nativeDesktop,true); assert.equal(shot.width,1280);
  const result=await driver.act('alpha',{type:'type',text:'中文\nhello'},frameOpts(shot));
  assert.equal(result.actionOutcome,'applied'); assert.equal(backends.alpha.calls.length,1);
  const stale=await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot));
  assert.equal(stale.code,'SCREEN_NEEDS_OBSERVATION'); assert.equal(backends.alpha.calls.length,1);
  assert.equal((await driver.capture('alpha',{actor:'agent',persist:false})).inputRevision,1);
});

test('watching keeps agent ownership; human input needs takeover and current frame',async t=>{
  const {driver,backends}=await fixture(t);
  const result=await driver.open('alpha',{actor:'human'}); assert.equal(result.owner,'agent');
  const watch=await driver.capture('alpha',{actor:'human',persist:false});
  assert.equal((await driver.act('alpha',{type:'click',x:12,y:25},frameOpts(watch,'human'))).code,'SCREEN_NOT_TAKEN_OVER');
  const control=driver.control('alpha','takeover'); assert.equal(control.owner,'human');
  assert.equal((await driver.act('alpha',{type:'click',x:12,y:25},frameOpts(watch,'human'))).code,'STALE_SCREEN');
  const fresh=await driver.capture('alpha',{actor:'human',persist:false});
  assert.equal((await driver.act('alpha',{type:'key',key:'Ctrl+S'},frameOpts(fresh,'human'))).ok,true);
  assert.equal(backends.alpha.calls.length,1);
  driver.control('alpha','release');
  assert.equal((await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(fresh,'human'))).code,'STALE_SCREEN');
});

test('synchronous authorization is checked immediately before effect, async authorization is rejected',async t=>{
  const {driver,backends}=await fixture(t); const shot=await open(driver);
  const denied=await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot,'agent',{beforeDispatch:()=>{throw Object.assign(new Error('revoked'),{code:'PERMISSION_REVOKED'});}}));
  assert.equal(denied.code,'PERMISSION_REVOKED'); assert.equal(backends.alpha.calls.length,0);
  const bad=await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot,'agent',{beforeDispatch:async()=>{}}));
  assert.equal(bad.code,'ACTION_AUTHORITY_INVALID'); assert.equal(backends.alpha.calls.length,0);
});

test('takeover invalidates active and queued work, drains the physical operation before new input',async t=>{
  const {driver,backends}=await fixture(t); const started=deferred(), physical=deferred();
  backends.alpha.act=async function(action,{signal,state}) { state.dispatched=true; this.calls.push(action); started.resolve(); await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})); await physical.promise; throw Object.assign(new Error('interrupted'),{code:'ABORTED'}); };
  const shot=await open(driver), dependencies=[];
  const first=driver.act('alpha',{type:'type',text:'old'},frameOpts(shot,'agent',{trackDependency:p=>dependencies.push(p)}));
  const queued=driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot));
  await started.promise;
  driver.control('alpha','takeover');
  let settled=false; first.then(()=>settled=true);
  await new Promise(resolve=>setTimeout(resolve,30)); assert.equal(settled,false); assert.equal(backends.alpha.calls.length,1);
  physical.resolve();
  const old=await first; assert.equal(old.actionOutcome,'unknown'); assert.equal(old.actionApplied,true);
  assert.equal((await queued).code,'STALE_SCREEN'); await Promise.allSettled(dependencies);
  const current=await driver.capture('alpha',{actor:'human',persist:false}); assert.equal(current.ok,true);
  assert.equal(backends.alpha.resets,1); assert.equal(backends.alpha.calls.length,1);
});

test('abort carries unknown outcome, performs reset and does not replay input',async t=>{
  const {driver,backends}=await fixture(t); const started=deferred();
  backends.alpha.act=async function(action,{signal,state}) {state.dispatched=true;this.calls.push(action);started.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));throw Object.assign(new Error('abort'),{code:'ABORTED'});};
  const shot=await open(driver),controller=new AbortController(),actionState={};
  const pending=driver.act('alpha',{type:'type',text:'one'},frameOpts(shot,'agent',{signal:controller.signal,actionState}));
  await started.promise; controller.abort(); const result=await pending;
  assert.equal(result.actionOutcome,'unknown'); assert.equal(actionState.actionOutcome,'unknown');
  const next=await driver.capture('alpha',{actor:'agent',persist:false}); assert.equal(next.ok,true);
  assert.equal(backends.alpha.calls.length,1); assert.equal(backends.alpha.resets,1);
});

test('lost action acknowledgement stays unknown and forces fresh observation',async t=>{
  let lose=true;
  const {driver,backends}=await fixture(t,{clientFactory:config=>{
    const client=new DesktopRuntimeClient(config), original=client.request.bind(client);
    client.request=async(endpoint,body)=>{const result=await original(endpoint,body);if(endpoint==='/act'&&lose){lose=false;throw Object.assign(new Error('ack lost'),{code:'DESKTOP_TIMEOUT'});}return result;};return client;
  }});
  const shot=await open(driver);const result=await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot));
  assert.equal(result.ok,false);assert.equal(result.actionOutcome,'unknown');assert.equal(backends.alpha.calls.length,1);
  assert.equal((await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot))).code,'STALE_SCREEN');
  assert.equal((await driver.capture('alpha',{actor:'agent',persist:false})).ok,true);
});

test('per-Bot runtime state and files remain separate and duplicate runtime identities fail closed',async t=>{
  const {driver,backends}=await fixture(t,{bots:['alpha','beta']});
  await open(driver,'alpha');await open(driver,'beta');
  driver.control('alpha','takeover');
  assert.equal(driver.status('beta').owner,'agent');
  const frame=await driver.capture('alpha',{actor:'human',persist:false});
  const write=await driver.writeFile('alpha',{name:'结果.txt',dataBase64:Buffer.from('结果').toString('base64')},frameOpts(frame,'human'));
  assert.equal(write.ok,true);assert.equal((await driver.files('beta',{actor:'human'})).files.length,0);
  assert.equal(backends.alpha.fileMap.size,1);assert.equal(backends.beta.fileMap.size,0);
  await driver.closeAndWait('alpha');assert.equal(driver.status('beta').running,true);
  const dup=await fixture(t,{bots:['one','two'],sharedRuntime:true});await dup.driver.probe();
  assert.equal(dup.driver.describe('one').available,false);assert.equal(dup.driver.describe('two').available,false);
});

test('file transfer verifies bytes and names, rejects model writes and never overwrites',async t=>{
  const {driver,backends}=await fixture(t);await open(driver);driver.control('alpha','takeover');
  let shot=await driver.capture('alpha',{actor:'human',persist:false});const content=Buffer.from('上传中文\n');
  const file={name:'input.txt',dataBase64:content.toString('base64'),sha256:crypto.createHash('sha256').update(content).digest('hex')};
  assert.equal((await driver.writeFile('alpha',file,frameOpts(shot,'agent'))).code,'DESKTOP_FILE_PERMISSION_DENIED');
  assert.equal((await driver.writeFile('alpha',{...file,name:'../escape'},frameOpts(shot,'human'))).code,'BAD_DESKTOP_FILE');
  assert.equal((await driver.writeFile('alpha',file,frameOpts(shot,'human'))).ok,true);
  const read=await driver.readFile('alpha','input.txt',{actor:'human'});assert.equal(read.sha256,file.sha256);assert.equal(read.dataBase64,file.dataBase64);
  shot=await driver.capture('alpha',{actor:'human',persist:false});
  const overwrite=await driver.writeFile('alpha',file,frameOpts(shot,'human'));assert.equal(overwrite.ok,false);assert.equal(overwrite.actionOutcome,'not-applied');
  const original=backends.alpha.read.bind(backends.alpha);backends.alpha.read=async name=>({...await original(name),sha256:'0'.repeat(64)});
  assert.equal((await driver.readFile('alpha','input.txt',{actor:'human'})).code,'DESKTOP_FILE_INTEGRITY');
});

test('close confirms shutdown, invalidates old session and reopen gets new identity',async t=>{
  const {driver,backends}=await fixture(t);const shot=await open(driver);const session=shot.sessionId;
  const result=await driver.closeAndWait('alpha');assert.equal(result.ok,true,JSON.stringify(result));assert.equal(driver.status('alpha').running,false);
  assert.equal(backends.alpha.closes,1);const next=await open(driver);assert.notEqual(next.sessionId,session);assert(next.generation>shot.generation);
  assert.equal((await driver.act('alpha',{type:'key',key:'Enter'},frameOpts(shot))).code,'STALE_SCREEN');
});

test('explicit close retries a failed shutdown once without replaying input or resetting again', async t => {
  const endpoints = [];
  const { driver, runtimes, backends } = await fixture(t, { clientFactory: config => {
    const client = new DesktopRuntimeClient(config), request = client.request.bind(client);
    client.request = (endpoint, body) => { endpoints.push(endpoint); return request(endpoint, body); };
    return client;
  } });
  const shot = await open(driver);
  assert.equal((await driver.act('alpha', { type: 'key', key: 'Enter' }, frameOpts(shot))).ok, true);
  const close = backends.alpha.close.bind(backends.alpha);
  let attempts = 0;
  backends.alpha.close = async () => {
    if (++attempts === 1) throw Object.assign(new Error('process exit unconfirmed'), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
    await close();
  };
  assert.equal((await driver.closeAndWait('alpha')).code, 'DESKTOP_CLOSE_UNCONFIRMED');
  assert.equal(runtimes.alpha.sessionId, shot.sessionId);
  assert.equal(driver.describe('alpha').available, false);
  assert.equal((await driver.open('alpha', { actor: 'human' })).code, 'DESKTOP_UNAVAILABLE');
  assert.equal((await driver.act('alpha', { type: 'key', key: 'Enter' }, frameOpts(shot))).code, 'DESKTOP_UNAVAILABLE');
  assert.equal(attempts, 1);
  const generation = driver.status('alpha').generation;
  const [retried, joined] = await Promise.all([driver.closeAndWait('alpha'), driver.closeAndWait('alpha')]);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(attempts, 2);
  assert.equal(driver.status('alpha').generation, generation);
  assert.equal(driver.resources().closing, 0);
  assert.equal(runtimes.alpha.sessionId, null);
  assert.equal(driver.describe('alpha').available, true);
  assert.equal(endpoints.filter(endpoint => endpoint === '/close').length, 2);
  assert.equal(endpoints.filter(endpoint => endpoint === '/reset-input').length, 1);
  assert.equal(endpoints.filter(endpoint => endpoint === '/act').length, 1);
  assert.equal(backends.alpha.calls.length, 1);
  const reopened = await open(driver);
  assert.notEqual(reopened.sessionId, shot.sessionId);
  assert.equal((await driver.act('alpha', { type: 'key', key: 'Enter' }, frameOpts(shot))).code, 'STALE_SCREEN');
  assert.equal(backends.alpha.calls.length, 1);
});

test('close retry rejects a changed runtime and preserves its identity quarantine after cleanup', async t => {
  const { driver, runtimes, backends } = await fixture(t);
  await open(driver);
  const close = backends.alpha.close.bind(backends.alpha);
  let attempts = 0;
  backends.alpha.close = async () => {
    if (++attempts === 1) throw Object.assign(new Error('process exit unconfirmed'), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
    await close();
  };
  assert.equal((await driver.closeAndWait('alpha')).code, 'DESKTOP_CLOSE_UNCONFIRMED');
  const runtimeId = runtimes.alpha.runtimeId;
  runtimes.alpha.runtimeId = 'runtime_replaced';
  try {
    assert.equal((await driver.closeAndWait('alpha')).code, 'DESKTOP_RUNTIME_CHANGED');
    assert.equal(attempts, 1);
    assert.equal(backends.alpha.started, true);
  } finally { runtimes.alpha.runtimeId = runtimeId; }
  assert.equal((await driver.closeAndWait('alpha')).ok, true);
  assert.equal(attempts, 2);
  assert.equal(runtimes.alpha.sessionId, null);
  assert.equal(driver.resources().closing, 0);
  assert.equal(driver.describe('alpha').available, false);
  assert.equal((await driver.open('alpha', { actor: 'human' })).code, 'DESKTOP_UNAVAILABLE');
});

test('successful close retry leaves an independently detected duplicate-runtime block intact', async t => {
  const { driver, runtimes, backends } = await fixture(t, { bots: ['alpha', 'beta'] });
  await open(driver, 'alpha');
  const close = backends.alpha.close.bind(backends.alpha);
  let attempts = 0;
  backends.alpha.close = async () => {
    if (++attempts === 1) throw Object.assign(new Error('process exit unconfirmed'), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
    await close();
  };
  assert.equal((await driver.closeAndWait('alpha')).code, 'DESKTOP_CLOSE_UNCONFIRMED');
  const runtimeId = runtimes.beta.runtimeId;
  runtimes.beta.runtimeId = runtimes.alpha.runtimeId;
  try { await driver.probe('beta'); } finally { runtimes.beta.runtimeId = runtimeId; }
  assert.equal(driver.describe('alpha').available, false);
  assert.equal((await driver.closeAndWait('alpha')).ok, true);
  assert.equal(attempts, 2);
  assert.equal(runtimes.alpha.sessionId, null);
  assert.equal(driver.resources().closing, 0);
  assert.equal(driver.describe('alpha').available, false);
  assert.match(driver.describe('alpha').reason, /多个 Bot/);
  assert.equal((await driver.open('alpha', { actor: 'human' })).code, 'DESKTOP_UNAVAILABLE');
});

test('socket mappings reject duplicate paths and symlink endpoints; scope and host never fallback',async t=>{
  assert.throws(()=>new DesktopScreenDriver({runtimes:{one:'/tmp/a.sock',two:'/tmp/a.sock'}}),{code:'DUPLICATE_DESKTOP_RUNTIME'});
  const {driver,mapping,dir}=await fixture(t);await open(driver);
  assert.equal((await driver.capture('alpha',{actor:'human',scope:'workspace'})).code,'DESKTOP_SCOPE_UNAVAILABLE');
  assert.equal((await driver.capture('alpha',{actor:'human',hostId:'other'})).code,'UNKNOWN_EXECUTION_HOST');
  const link=path.join(dir,'link.sock');fs.symlinkSync(mapping.alpha.socketPath,link);
  const client=new DesktopRuntimeClient({socketPath:link,botId:'alpha'});await assert.rejects(client.request('/health'),{code:'BAD_DESKTOP_SOCKET'});
});

test('Unix transport has bounded timeout and JSON size without arbitrary endpoint access',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync('/tmp/ob-sock-')),socketPath=path.join(dir,'s.sock');
  const sockets=new Set();const server=http.createServer((req,res)=>{if(req.url==='/capture'){res.writeHead(200);res.end(JSON.stringify({x:'x'.repeat(5000)}));}});
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise(r=>server.listen(socketPath,r));
  t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
  const client=new DesktopRuntimeClient({socketPath,botId:'alpha',timeoutMs:100,maxBytes:1024});
  await assert.rejects(client.request('/health'),{code:'DESKTOP_TIMEOUT'});
  await assert.rejects(client.request('/capture'),{code:'DESKTOP_RESPONSE_TOO_LARGE'});
  await assert.rejects(client.request('http://127.0.0.1/'),{code:'BAD_DESKTOP_ENDPOINT'});
  await client.shutdown();
});

test('desktop action parsing uses a bounded X11 list and dimensions',()=>{
  assert.equal(parseAction({type:'key',key:'Ctrl+S'}).key,'Ctrl+S');
  assert.equal(parseAction({type:'key',key:'ArrowUp'}).key,'Up');
  assert.throws(()=>parseAction({type:'key',key:'Super+R'}),{code:'BAD_ACTION'});
  assert.throws(()=>parseAction({type:'click',x:1280,y:20}),{code:'BAD_ACTION'});
  assert.throws(()=>parseAction({type:'type',text:'hi',command:'sh'}),{code:'BAD_ACTION'});
});

test('cold launch and profile close have separate bounded deadlines from ordinary requests', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/ob-launch-')), socketPath = path.join(dir, 's.sock');
  const timers = new Set();
  let launches = 0, closes = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/launch') launches++;
    if (req.url === '/close') closes++;
    const timer = setTimeout(() => {
      timers.delete(timer);
      res.end(JSON.stringify({ ok: true }));
    }, 250);
    timers.add(timer);
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = new DesktopRuntimeClient({ socketPath, botId: 'alpha', timeoutMs: 100, launchTimeoutMs: 1500, closeTimeoutMs: 1500 });
  assert.equal((await client.request('/launch', { app: 'browser' })).ok, true);
  assert.equal((await client.request('/close')).ok, true);
  await assert.rejects(client.request('/health'), { code: 'DESKTOP_TIMEOUT' });
  const bounded = new DesktopRuntimeClient({ socketPath, botId: 'alpha', launchTimeoutMs: 100, closeTimeoutMs: 100 });
  await assert.rejects(bounded.request('/launch', { app: 'browser' }), { code: 'DESKTOP_TIMEOUT' });
  await assert.rejects(bounded.request('/close'), { code: 'DESKTOP_TIMEOUT' });
  assert.equal(launches, 2, 'neither successful nor timed out launch is retried');
  assert.equal(closes, 2, 'neither successful nor timed out close is retried');
  await Promise.all([client.shutdown(), bounded.shutdown()]);
});

test('lost reset ACK disables input until exact-session close reconciles runtime generation',async t=>{
  let lose=true;
  const {driver,backends}=await fixture(t,{clientFactory:config=>{
    const client=new DesktopRuntimeClient(config), original=client.request.bind(client);
    client.request=async(endpoint,body)=>{const result=await original(endpoint,body);if(endpoint==='/reset-input'&&lose){lose=false;throw Object.assign(new Error('reset ACK lost'),{code:'DESKTOP_TIMEOUT'});}return result;};return client;
  }});
  await open(driver);driver.control('alpha','takeover');
  const blocked=await driver.capture('alpha',{actor:'human',persist:false});assert.equal(blocked.code,'DESKTOP_UNAVAILABLE');
  assert.equal(driver.describe('alpha').available,false);
  assert.equal((await driver.closeAndWait('alpha')).ok,true);assert.equal(backends.alpha.started,false);
  assert.equal((await open(driver)).ok,true);
});

test('lost open ACK reconciles and closes the same runtime instead of orphaning a desktop',async t=>{
  let lose=true;
  const {driver,backends}=await fixture(t,{clientFactory:config=>{
    const client=new DesktopRuntimeClient(config), original=client.request.bind(client);
    client.request=async(endpoint,body)=>{const result=await original(endpoint,body);if(endpoint==='/open'&&lose){lose=false;throw Object.assign(new Error('open ACK lost'),{code:'DESKTOP_TIMEOUT'});}return result;};return client;
  }});
  const opened=await driver.open('alpha',{actor:'human'});assert.equal(opened.ok,false);assert.equal(opened.code,'DESKTOP_TIMEOUT');
  assert.equal(backends.alpha.started,false);assert.equal(driver.status('alpha').running,false);
  assert.equal((await open(driver)).ok,true);
});

test('lost open ACK still cleans up the exact session when its GUI has exited', async t => {
  let lose = true, exited;
  const { driver, backends, runtimes } = await fixture(t, { clientFactory: config => {
    const client = new DesktopRuntimeClient(config), original = client.request.bind(client);
    client.request = async (endpoint, body) => {
      const result = await original(endpoint, body);
      if (endpoint === '/open' && lose) {
        lose = false;
        exited();
        throw Object.assign(new Error('open ACK lost after GUI exit'), { code: 'DESKTOP_TIMEOUT' });
      }
      return result;
    };
    return client;
  } });
  exited = () => runtimes.alpha.invalidateExited();
  try {
    const opened = await driver.open('alpha', { actor: 'human' });
    assert.equal(opened.code, 'DESKTOP_TIMEOUT');
    assert.equal(backends.alpha.closes, 1);
    assert.equal(runtimes.alpha.health().sessionId, null);
    assert.equal(driver.status('alpha').cleanupRequired, false);
    assert.equal((await open(driver)).ok, true);
  } finally {
    // Allow the pre-fix fixture to drain after the regression assertion fails.
    if (runtimes.alpha.sessionId && !runtimes.alpha.ready) runtimes.alpha.ready = true;
  }
});

test('lost open ACK cleanup refuses a replacement session after stopped-session reconciliation', async t => {
  let lose = true, exited, replace, reconcile = false;
  const endpoints = [];
  const { driver, backends, runtimes } = await fixture(t, { clientFactory: config => {
    const client = new DesktopRuntimeClient(config), original = client.request.bind(client);
    client.request = async (endpoint, body) => {
      endpoints.push(endpoint);
      const result = await original(endpoint, body);
      if (endpoint === '/open' && lose) {
        lose = false;
        exited();
        reconcile = true;
        throw Object.assign(new Error('open ACK lost after GUI exit'), { code: 'DESKTOP_TIMEOUT' });
      }
      if (endpoint === '/health' && reconcile) {
        reconcile = false;
        await replace();
      }
      return result;
    };
    return client;
  } });
  exited = () => runtimes.alpha.invalidateExited();
  replace = () => runtimes.alpha.open({ botId: 'alpha', requestId: 'owned_replacement' });
  try {
    const opened = await driver.open('alpha', { actor: 'human' });
    assert.equal(opened.code, 'STALE_SCREEN');
    assert.equal(driver.status('alpha').cleanupRequired, true);
    assert.equal(runtimes.alpha.health().ready, true);
    assert.equal(backends.alpha.closes || 0, 0);
    assert.equal(endpoints.filter(endpoint => endpoint === '/close').length, 0);
    assert.equal((await driver.closeAndWait('alpha')).code, 'STALE_SCREEN');
  } finally {
    // The test-created replacement belongs to the fixture, not the old driver
    // session. Stop it explicitly before draining the driver's old session.
    await runtimes.alpha.shutdown();
    await driver.closeAndWait('alpha');
  }
});
