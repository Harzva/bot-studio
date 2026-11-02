'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {summarize, office} = require('../renderer/openbot-presence');
test('one completed task cannot hide another live task or cross bot identities', () => {
  const tasks = [{botId:'a',status:'done',endedAt:100},{botId:'a',status:'running'},{botId:'b',status:'failed',endedAt:101}];
  assert.equal(summarize('a',{tasks},102).status,'working');
  assert.equal(summarize('b',{tasks},102).status,'error');
  assert.equal(summarize('c',{tasks},102).status,'idle');
});
test('only a live turn waits for approvals, ahead of parallel work', () => {
  const input = {pending:{id:'turn'},approvals:[{state:'pending'}],tasks:[{botId:'a',status:'running'}]};
  assert.equal(summarize('a',input).status,'waiting');
  assert.equal(summarize('a',{...input,pending:null}).status,'working');
  assert.equal(summarize('a',{...input,approvals:[{state:'denied'}]}).status,'working');
});
test('queue, interruption, reply and completion expiry reflect real state', () => {
  assert.equal(summarize('a',{tasks:[{botId:'a',status:'queued'}]}).status,'queued');
  assert.equal(summarize('a',{pending:{text:''}}).status,'thinking');
  assert.equal(summarize('a',{pending:{text:'hello'}}).status,'working');
  assert.equal(summarize('a',{tasks:[{botId:'a',status:'interrupted'}]}).status,'interrupted');
  assert.equal(summarize('a',{outcome:{status:'done',at:100}},7999).status,'done');
  assert.equal(summarize('a',{outcome:{status:'done',at:100}},8100).status,'idle');
});
test('office names and identifiers are escaped and no tool content is rendered', () => {
  const markup = office([{id:'a" onclick="x',name:'<img src=x onerror=x>'}],()=>summarize('a'),()=>'<svg></svg>','');
  assert.ok(markup.includes('&lt;img'));
  assert.ok(markup.includes('a&quot; onclick=&quot;x'));
  assert.ok(!markup.includes('<img'));
  assert.match(office([],()=>{},()=>{},''),/还没有机器人/);
});
