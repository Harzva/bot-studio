'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {createMediaService, serviceFor, chatDeadlineMs, serviceOrigin} = require('../server/routes/bot-services');
const id = 'grok-wemediabot';
test('only a registered Bot in an enabled isolated profile can use a local service', t => {
  const old = process.env.BOTSTUDIO_WEB_BOT_SERVICES;
  const oldUrl = process.env.BUTLER_URL;
  t.after(() => { if (old === undefined) delete process.env.BOTSTUDIO_WEB_BOT_SERVICES; else process.env.BOTSTUDIO_WEB_BOT_SERVICES = old; });
  t.after(() => { if (oldUrl === undefined) delete process.env.BUTLER_URL; else process.env.BUTLER_URL = oldUrl; });
  delete process.env.BUTLER_URL;
  const isolated = {mode:'ISOLATED_PROFILE'};
  process.env.BOTSTUDIO_WEB_BOT_SERVICES = '1';
  assert.equal(serviceFor(id,isolated).home, 'http://127.0.0.1:3847/#ceo-chat');
  assert.equal(serviceFor('grok-mediaopsbot',isolated),null);
  assert.equal(serviceFor(id,{mode:'FENCED_READONLY'}),null);
  assert.equal(serviceFor(id,{mode:'LIVE_BRIDGE_PROXY'}),null);
  process.env.BOTSTUDIO_WEB_BOT_SERVICES = '0';
  assert.equal(serviceFor(id,isolated),null);
});
test('cards can only deep link to a local item, with no draft body or credential', async()=>{
  const stub = {id:'item-A',kind:'draft',title:'标题',brand:'Example',href:'https://example.invalid',body:'private'};
  const svc=createMediaService(async path=>{
    assert.equal(path,'/api/botstudio/inbox');
    return {ok:true,botId:id,total:1,items:[stub]};
  });
  const inbox=await svc.inbox();
  assert.equal(inbox.items[0].href,'http://127.0.0.1:3847/#daily-review?kind=draft&id=item-A');
  assert.equal(inbox.items[0].body,undefined);
});
test('butler work cards retain only approved states and the CEO work deep link', async()=>{
  const rows = ['awaiting_review', 'blocked', 'running'].map((state, index) => ({
    kind: 'work', id: `job-${index + 1}`, title: `Task ${index + 1}`, brand: 'JustAgent', state,
    href: 'https://attacker.invalid/#steal', privatePrompt: 'must not leave the service',
  }));
  const svc = createMediaService(async path => {
    assert.equal(path, '/api/botstudio/inbox');
    return {ok:true,botId:id,total:3,items:rows};
  }, 1, {origin:'http://127.0.0.1:45678'});
  const inbox = await svc.inbox();
  assert.equal(inbox.home, 'http://127.0.0.1:45678/#ceo-chat');
  assert.deepEqual(inbox.items.map(row => row.state), ['awaiting_review', 'blocked', 'running']);
  assert.deepEqual(inbox.items.map(row => row.href), [
    '/#ceo-chat?work=job-1', '/#ceo-chat?work=job-2', '/#ceo-chat?work=job-3',
  ]);
  assert.equal(inbox.items.some(row => 'privatePrompt' in row), false);
});
test('isolated BUTLER_URL accepts loopback only and formal chat deadline is 15 minutes', t => {
  const old = process.env.BUTLER_URL;
  const oldEnabled = process.env.BOTSTUDIO_WEB_BOT_SERVICES;
  t.after(() => { if (old === undefined) delete process.env.BUTLER_URL; else process.env.BUTLER_URL = old; });
  t.after(() => { if (oldEnabled === undefined) delete process.env.BOTSTUDIO_WEB_BOT_SERVICES; else process.env.BOTSTUDIO_WEB_BOT_SERVICES = oldEnabled; });
  process.env.BOTSTUDIO_WEB_BOT_SERVICES = '1';
  process.env.BUTLER_URL = 'http://127.0.0.1:45678';
  assert.equal(serviceFor(id,{mode:'ISOLATED_PROFILE'}).home, 'http://127.0.0.1:45678/#ceo-chat');
  const primaryProfile = {mode:'ISOLATED_PROFILE',runtimeRoot:'/tmp/studio',resolvedDataDir:'/tmp/studio/profiles/web-main'};
  assert.equal(serviceFor(id,primaryProfile).home, 'http://127.0.0.1:3847/#ceo-chat');
  assert.equal(serviceOrigin(process.env.BUTLER_URL, true), 'http://127.0.0.1:45678');
  assert.throws(() => serviceOrigin('http://127.0.0.1:99999', true), {code:'BOT_SERVICE_UNAVAILABLE'});
  assert.throws(() => serviceOrigin('https://example.com', true), {code:'BOT_SERVICE_UNAVAILABLE'});
  assert.equal(serviceOrigin(process.env.BUTLER_URL, false), 'http://127.0.0.1:3847');
  assert.equal(chatDeadlineMs, 15 * 60 * 1000);
});
test('host sends only the explicit text task and polls only that job',async()=>{
  const calls=[];
  const svc=createMediaService(async(path,body)=>{
    calls.push({path,body});
    if(body)return {job:{id:'job-1',status:'running'}};
    return {job:{id:'job-1',status:'succeeded',result:{ok:true,text:'3 项待审',external_delivery:false}}};
  },1);
  const result=await svc.chat({requestId:'turn1',text:'待审',confirm:true});
  assert.equal(result.text,'3 项待审');
  assert.deepEqual(calls.map(c=>c.path),['/api/ceo-chat','/api/jobs/job-1']);
  assert.deepEqual(Object.keys(calls[0].body).sort(),['agent_id','request_id','text']);
  assert.ok(calls[0].body.request_id.startsWith('studio-'));
});
test('no silent second agent or publication on missing receipt', async()=>{
  let count=0;
  const svc=createMediaService(async()=>{count++;throw Error('private');});
  await assert.rejects(svc.chat({requestId:'q',text:'问候'}), {code:'BOT_SERVICE_UNAVAILABLE'});
  assert.equal(count,1);
});
