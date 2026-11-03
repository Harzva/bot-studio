'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HardwareChat } = require('../src/hardware-chat');
function setup() {
  let bot = 'a', time = 1; const sent = [], replies = [];
  const chat = new HardwareChat({ getTarget: () => ({ id: bot }), now: () => time,
    send: (_, p) => sent.push(p), onReply: reply => replies.push(reply) });
  const issue = () => chat.issue({ deviceId: 'd', sessionId: 's', revision: 2, text: '今天做什么' });
  const admit = id => chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 'msg' }, { id: 'msg', text: '今天做什么' });
  return { chat, sent, replies, issue, admit, switchBot: () => {bot='b';}, expire: () => {time=16000;} };
}
test('same saved message produces one reply bound to physical session', () => {
  const s=setup(), id=s.issue(); s.admit(id);
  s.chat.complete('run',{text:'继续昨天的计划'},true); s.chat.complete('run',{text:'duplicate'},true);
  assert.equal(s.replies.length,1); assert.equal(s.replies[0].sessionId,'s'); assert.equal(s.replies[0].botId,'a');
  assert.throws(()=>s.admit(id),{code:'HARDWARE_TICKET_STALE'});
});
test('switch, reload and expiry reject tickets; no fallback Bot dispatch', () => {
  for (const action of ['switchBot','expire','reload']) {
    const s=setup(), id=s.issue(); action==='reload'?s.chat.invalidate():s[action]();
    assert.throws(()=>s.admit(id),{code:'HARDWARE_TICKET_STALE'}); assert.equal(s.chat.runs.size,0);
  }
});
test('changed source is not admitted and consumes ticket', () => {
  const s=setup(),id=s.issue();
  assert.throws(()=>s.chat.admit({hardwareTicketId:id,botId:'a',streamId:'run',sourceMessageId:'msg'},{id:'msg',text:'other'}));
  assert.throws(()=>s.admit(id));
});
test('late completion after switch/reload/stop never speaks', () => {
  for(const action of ['switchBot','reload','stop']) {
    const s=setup(); s.admit(s.issue());
    if(action==='switchBot')s.switchBot(); else if(action==='reload')s.chat.invalidate(); else s.chat.cancel('run');
    s.chat.complete('run',{text:'old response'},true); assert.equal(s.replies.length,0);
  }
});
test('invalidation retains host-issued admitted ticket identity after consumption for delayed-renderer revocation', () => {
  const s = setup(), id = s.issue(); s.admit(id);
  assert.equal(s.chat.tickets.size, 0); s.switchBot();
  assert.deepEqual(s.chat.invalidate(), { streamIds: ['run'], tickets: [{ ticketId: id, botId: 'a' }] });
  assert.equal(s.chat.runs.size, 0); assert.equal(s.chat.speechRuns.size, 0);
  assert.deepEqual(s.chat.invalidate(), { streamIds: ['run'], tickets: [{ ticketId: id, botId: 'a' }] });
  s.chat.noteExecution('run', { confirmed: true, source: 'revoked-preflight', status: 'canceled' });
  assert.deepEqual(s.chat.invalidate(), { streamIds: [], tickets: [] });
});
