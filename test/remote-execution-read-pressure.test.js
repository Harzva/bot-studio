'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { RemoteExecution } = require('../src/remote-execution');

function fixture({ relay = true, latency = 0 } = {}) {
  const host = { id: 'local_11111111-1111-4111-8111-111111111111' }, botId = 'worker';
  const counts = {}, heartbeats = [], failures = [];
  let queue = Promise.resolve(), queued = 0, maxQueued = 0, revision = 0, session = 0;
  const target = () => ({ hostId: host.id, screenDriverId: 'linux-desktop', screenId: 'desktop_worker', generation: 1, inputRevision: revision });
  const send = (name, value) => {
    counts[name] = (counts[name] || 0) + 1;
    maxQueued = Math.max(maxQueued, ++queued);
    if (queued > 8) { queued--; failures.push(name); return Promise.resolve({ ok:false, code:'HT_NETWORK_BUSY' }); }
    const result = queue.then(async () => { if (latency) await delay(latency); return value(); });
    queue = result.catch(() => {}).finally(() => queued--);
    return result;
  };
  const client = { url: relay ? 'https://openbot-device.invalid/d/account/device' : 'https://node.example', token:'fixture',
    executionDescribe: () => send('describe', () => ({ ok:true, available:true, protocol:1, host, bots:[{ id:botId }],
      screenDrivers:[{ id:'linux-desktop', kind:'desktop', capabilities:['capture','input'] }] })),
    executionOpen: () => send('open', () => ({ ok:true, sessionId:'session_' + ++session })),
    executionClose: () => send('close', () => ({ ok:true })),
    executionHeartbeat: () => send('heartbeat', () => { heartbeats.push(Date.now()); return { ok:true }; }),
    executionEvents: () => send('events', () => ({ ok:true, cursor:1, events:[] })),
    executionTask: () => send('task', () => ({ ok:true, task:{ id:'owned_task',status:'running' } })),
    executionScreens: () => send('screens', () => ({ ok:true, screens:[{ botId, ...target(), running:true }] })),
    executionScreen: (id, operation) => send(operation, () => {
      if (operation === 'input') revision++;
      return { ok:true, botId:id, ...target(), running:true, ...(operation === 'capture' ? { dataUrl:'fixture-' + revision } : {}) };
    }) };
  const bridge = new RemoteExecution({ getClient:() => client, getBotHost:() => host.id, pollMs:250 });
  return { bridge, client, counts, heartbeats, failures, botId, target, maxQueued:() => maxQueued };
}

test('serial reverse relay keeps bounded read pressure and heartbeats with production read cadence', async t => {
  const f = fixture({ latency:650 }); await f.bridge.connect(); t.after(() => f.bridge.disconnect());
  const pending = new Set();
  const read = value => { const promise = value.catch(error => { f.failures.push(error.code || error.message); }); pending.add(promise); promise.finally(() => pending.delete(promise)); };
  // Simulate repeated visible-window timers and card rebinds, over two heartbeat intervals.
  const pressure = setInterval(() => {
    read(f.bridge.screens());
    read(f.bridge.screen(f.botId, 'status', { screenDriverId:'linux-desktop' }));
    read(f.bridge.screen(f.botId, 'capture', f.target()));
  }, 100);
  const taskPoll = setInterval(() => read(f.client.executionTask('owned_task')), 5000);
  try { await delay(16000); } finally { clearInterval(pressure); clearInterval(taskPoll); await Promise.all([...pending]); }
  assert.deepEqual(f.failures, []); assert.equal(f.bridge.status().connected, true);
  assert(f.maxQueued() <= 6, 'read consumers must not fill the eight-job Hub queue');
  for (const name of ['screens','status','capture']) assert(f.counts[name] <= 3, name + ' must share in-flight and recent reads');
  assert(f.heartbeats.length >= 3);
  for (let i=1;i<f.heartbeats.length;i++) assert(f.heartbeats[i]-f.heartbeats[i-1] < 10000, 'UI read pressure must leave heartbeat capacity');
  t.diagnostic(JSON.stringify({ maxQueued:f.maxQueued(), counts:f.counts, heartbeatGaps:f.heartbeats.slice(1).map((at,i) => at-f.heartbeats[i]) }));
});

test('read reuse stays on exact frame and connection, and actions invalidate it without write retry', async t => {
  const f = fixture({ latency:10 }); await f.bridge.connect(); t.after(() => f.bridge.disconnect());
  const first = await f.bridge.screen(f.botId, 'capture', f.target());
  first.dataUrl = 'caller mutation';
  assert.equal((await f.bridge.screen(f.botId, 'capture', f.target())).dataUrl, 'fixture-0');
  assert.equal(f.counts.capture, 1);
  await f.bridge.screen(f.botId, 'capture', { ...f.target(), generation:2 });
  assert.equal(f.counts.capture, 2, 'another frame target cannot reuse a cached read');
  await f.bridge.screen(f.botId, 'status', { screenDriverId:'linux-desktop' });
  await f.bridge.screen(f.botId, 'input', { ...f.target(), action:{ type:'key',key:'Enter' } });
  assert.equal((await f.bridge.screen(f.botId, 'status', { screenDriverId:'linux-desktop' })).inputRevision, 1);
  assert.equal(f.counts.status, 2, 'action invalidates even a status read with the same request key');
  assert.equal((await f.bridge.screen(f.botId, 'capture', f.target())).inputRevision, 1);
  assert.equal(f.counts.capture, 3); assert.equal(f.counts.input, 1);
  await f.bridge.connect();
  await f.bridge.screen(f.botId, 'capture', f.target());
  assert.equal(f.counts.capture, 4, 'reconnection never reuses the previous lease cache');
  assert.equal(f.counts.input, 1);
});

test('direct Node screen-list calls share only in-flight work and reject delayed prior connections', async t => {
  const f = fixture({ relay:false, latency:10 }); await f.bridge.connect(); t.after(() => f.bridge.disconnect());
  await Promise.all([f.bridge.screens(),f.bridge.screens(),f.bridge.screens()]);
  assert.equal(f.counts.screens, 1);
  await f.bridge.screens(); assert.equal(f.counts.screens, 2, 'direct transport keeps its existing fresh-read cadence');
  let release;
  f.client.executionScreens = () => new Promise(resolve => { release = resolve; });
  const stale = f.bridge.screens(); await Promise.resolve();
  await f.bridge.connect();
  release({ ok:true, screens:[] });
  await assert.rejects(stale, { code:'REMOTE_TARGET_MISMATCH' });
  assert.equal(f.bridge.status().connected, true);
});

test('failed and foreign-target screen replies never become reusable read evidence', async t => {
  const f = fixture(); await f.bridge.connect(); t.after(() => f.bridge.disconnect());
  let calls = 0;
  f.client.executionScreen = async() => {
    calls++;
    if (calls === 1) return { ok:false, code:'TEMPORARY_UNAVAILABLE' };
    if (calls === 2) return { ok:true, ...f.target(), hostId:'foreign_host' };
    return { ok:true, ...f.target() };
  };
  const request = { screenDriverId:'linux-desktop' };
  assert.equal((await f.bridge.screen(f.botId,'status',request)).ok,false);
  await assert.rejects(f.bridge.screen(f.botId,'status',request), { code:'REMOTE_TARGET_MISMATCH' });
  assert.equal((await f.bridge.screen(f.botId,'status',request)).ok,true);
  assert.equal(calls,3);
});

test('actual main timer does not repaint an unchanged screen list', async () => {
  const source = fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
  const start = source.indexOf("  let publishedScreenSignature = '';");
  const end = source.indexOf('  screenStateTimer.unref();',start);
  const sent = []; let tick, list = [{ botId:'worker', running:false }];
  vm.runInNewContext(source.slice(start,end), { win:{ isDestroyed:() => false,isVisible:() => true },
    setInterval:fn => { tick=fn; return {}; }, workbenchScreenList:async() => list,
    sendWorkbench:(channel,payload) => sent.push({ channel,payload }) });
  tick(); await delay(0); tick(); await delay(0); assert.equal(sent.length,1);
  list = [{ botId:'worker',running:true }]; tick(); await delay(0); assert.equal(sent.length,2);
});
