'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {setTimeout:delay} = require('node:timers/promises');
const {createWebServer} = require('../server');

async function until(check) {
  for (let n = 0; n < 300; n++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for drain state');
}
function latch() {
  let open;
  const wait = new Promise(resolve => {open=resolve;});
  return {open,wait};
}

test('host drain refuses new mutations and waits for admitted and post-response writes', {timeout: 12000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'botstudio-web-release-drain-'));
  const options = {host:'127.0.0.1',port:0,dataDir:path.join(root,'profile'),
    stateDir:path.join(root,'state'),runtimeRoot:root,desktopDataDir:path.join(root,'not-production'),isolated:true,testEchoLlm:true};
  const app = await createWebServer(options);
  const bound = await app.listen();
  const pauseRequest = latch(), pauseReply = latch();
  let reopened;
  t.after(async () => {
    pauseRequest.open();
    pauseReply.open();
    if (app.server.listening) await app.close();
    if (reopened) await reopened.close();
    await fs.rm(root,{force:true,recursive:true});
  });
  function api(base, runtime, method, route, body, auth = true) {
    return fetch(base+route,{method, signal:AbortSignal.timeout(5000),
      headers:{...(auth?{Authorization:'Bearer '+runtime.security.secret}:{}),'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  const create = name => api(bound.baseUrl,app,'POST','/api/v1/bots',{name});
  const mutate = app.facade.mutateBotsState.bind(app.facade);
  let hold = pauseRequest;
  app.facade.mutateBotsState = async (...args) => {
    const pending = hold;
    hold = null;
    if (pending) await pending.wait;
    return mutate(...args);
  };
  const first = create('Already admitted');
  first.catch(() => {});
  await until(() => app.releaseDrainStatus().admittedWrites === 1);
  assert.deepEqual(await app.closeForRelease(), {closed:false,draining:true,
    admittedWrites:1,backgroundWrites:0,activeRuns:0,nativeDrainUnverified:false,ready:false});
  const rejected = await create('Should not exist');
  assert.equal(rejected.status,503);
  assert.equal((await rejected.json()).code,'WEB_RELEASE_DRAINING');
  assert.ok([401,403].includes((await api(bound.baseUrl,app,'POST','/api/v1/bots',{name:'Anonymous'},false)).status));
  assert.equal((await api(bound.baseUrl,app,'GET','/api/v1/bots')).status,200);
  pauseRequest.open();
  const bot = (await (await first).json()).bot;
  assert.ok(bot?.id);
  assert.equal(app.cancelReleaseDrain(),true);

  const accepted = await api(bound.baseUrl,app,'POST','/api/v1/bots/'+bot.id+'/chat',{text:'Synthetic delayed reply'});
  assert.equal(accepted.status,202);
  const chat = await accepted.json();
  hold = pauseReply;
  await until(() => {
    const s = app.releaseDrainStatus();
    return s.activeRuns===0 && s.backgroundWrites===1 && hold===null;
  });
  assert.deepEqual(await app.closeForRelease(),{closed:false,draining:true,
    admittedWrites:0,backgroundWrites:1,activeRuns:0,nativeDrainUnverified:false,ready:false});
  assert.equal((await create('Also should not exist')).status,503);
  pauseReply.open();
  await until(() => app.releaseDrainStatus().ready);
  assert.deepEqual(await app.closeForRelease(),{closed:true});
  assert.equal(app.cancelReleaseDrain(),false);
  assert.equal(app.server.listening,false);

  reopened = await createWebServer(options);
  const fresh = await reopened.listen();
  const res = await api(fresh.baseUrl,reopened,'GET','/api/v1/bots/'+bot.id);
  assert.equal(res.status,200);
  const row = await res.json();
  assert.ok((row.bot?.messages ?? row.messages ?? []).some(msg => msg.id===chat.messageId && msg.role==='assistant'));
  const all = await (await api(fresh.baseUrl,reopened,'GET','/api/v1/bots')).json();
  assert.equal(all.bots.filter(b => /should not exist/i.test(b.name)).length,0);
  console.log('WEB_RELEASE_DRAIN_RECEIPT',JSON.stringify({newWritesBlocked:true,admittedWriteSurvives:true,
    postResponsePersistWaited:true,reopenedReplyPresent:true,noModelRequest:true,anonymousDenied:true}));
});


test('an untracked native lane never passes release drain based on Web idle counters', {timeout: 8000}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'botstudio-web-native-drain-unknown-'));
  const app = await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'profile'),
    stateDir:path.join(root,'state'),runtimeRoot:root,desktopDataDir:path.join(root,'not-production'),
    isolated:true,nativeHandoffOwnerAction:() => {throw Error('No native call allowed in this fixture');},
    nativeHandoffReadiness:() => true});
  t.after(async () => {
    await app.close();
    await fs.rm(root,{force:true,recursive:true});
  });
  await app.listen();
  assert.deepEqual(await app.closeForRelease(),{closed:false,draining:true,admittedWrites:0,
    backgroundWrites:0,activeRuns:0,nativeDrainUnverified:true,ready:false});
  assert.equal(app.server.listening,true);
  assert.equal(app.cancelReleaseDrain(),true);
});
