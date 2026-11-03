'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOOL, MAX_NUMBER, boundedText, validateDisplayArguments, SessionSequence, VoiceDisplayPublisher } = require('../src/host-display-publisher');
const defer = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const tick = async () => { for (let i=0;i<12;i++) await Promise.resolve(); };
const ack = f => ({ content:[{type:'text',text:JSON.stringify({accepted:true,display_only:true,recognition_state:'unknown',generation:f.generation,sequence:f.sequence})}] });
function setup(options={}) {
  const row={id:'usb-test',connected:true,ready:true,sessionId:'s-1',generation:1};
  const calls=[]; let primary='bot-A', enabled=true, now=0, outstanding=0, maximum=0;
  const gateway={ status:()=>({running:true,devices:[row]}), getToolSchemas:()=>[{name:TOOL}],
    call:async (id,name,args)=>{ calls.push({id,name,args}); maximum=Math.max(maximum,++outstanding); try { return options.call ? await options.call(args) : ack(args); } finally { --outstanding; } } };
  const publisher=new VoiceDisplayPublisher({gateway,deviceId:row.id,primaryBotId:'bot-A',getPrimaryBotId:()=>primary,isEnabled:()=>enabled,now:()=>now,...options.publisher});
  return {row,calls,gateway,publisher,get maximum(){return maximum;},setPrimary:v=>{primary=v;},setEnabled:v=>{enabled=v;},setNow:v=>{now=v;}};
}
const input = (text='你好',utteranceId='cm-1') => ({botId:'bot-A',text,utteranceId});

test('first session is clear-ack then text, all frames are display-only unknown and bounded', async()=>{
  const f=setup(); assert.equal((await f.publisher.publish(input())).accepted,true);
  assert.deepEqual(f.calls.map(x=>x.args.text_state),['clear','input_received']);
  assert.deepEqual(f.calls.map(x=>x.args.sequence),[1,2]);
  for(const c of f.calls) { assert.equal(c.name,TOOL); assert.equal(c.id,'usb-test'); assert.equal(c.args.bot_id,'bot-A'); assert.equal(c.args.session_id,'s-1'); assert.equal(c.args.recognition_state,'unknown'); assert.equal(Object.keys(c.args).length,9); }
  assert.equal(f.maximum,1); await f.publisher.close();
});
test('one pending latest value: superseded initial input is not sent after clear ack', async()=>{
  const wait=defer();const f=setup({call:a=>a.sequence===1?wait.promise:ack(a)});
  const a=f.publisher.publish(input('old'));await tick();
  const b=f.publisher.publish(input('middle','cm-2'));const c=f.publisher.publish(input('latest','cm-3'));
  assert.equal((await b).code,'DISPLAY_SUPERSEDED');wait.resolve(ack(f.calls[0].args));
  assert.equal((await a).code,'DISPLAY_SUPERSEDED');assert.equal((await c).accepted,true);
  assert.deepEqual(f.calls.map(x=>x.args.text),['','latest']);assert.equal(f.maximum,1);
});
test('clear fences in-flight handshake and cancels pending text',async()=>{
  const wait=defer();const f=setup({call:a=>a.sequence===1?wait.promise:ack(a)});
  const a=f.publisher.publish(input());await tick();const cleared=f.publisher.clear('blur');
  wait.resolve(ack(f.calls[0].args));assert.equal((await a).code,'DISPLAY_STALE');assert.equal((await cleared).accepted,true);
  assert.ok(f.calls.every(c=>c.args.text_state==='clear'));
});
test('reconnect cannot dispatch queued old text; fresh input establishes higher generation',async()=>{
  const wait=defer();const f=setup({call:a=>a.generation===1?wait.promise:ack(a)});
  const old=f.publisher.publish(input());await tick();f.row.sessionId='s-2';f.row.generation=2;await f.publisher.refresh();
  const fresh=f.publisher.publish(input('new','cm-2'));wait.resolve(ack(f.calls[0].args));
  assert.equal((await old).code,'DISPLAY_STALE');assert.equal((await fresh).accepted,true);
  assert.deepEqual(f.calls.slice(1).map(c=>[c.args.generation,c.args.sequence,c.args.text]),[[2,1,''],[2,2,'new']]);
});
test('primary, feature, wrong bot, ID and unavailable capability are rejected',async()=>{
  const f=setup(); f.setPrimary('bot-B'); assert.equal((await f.publisher.publish(input())).code,'DISPLAY_SCOPE_DENIED');
  f.setPrimary('bot-A');f.setEnabled(false);assert.equal((await f.publisher.publish(input())).accepted,false);
  f.setEnabled(true);assert.equal((await f.publisher.publish({...input(),botId:'bot-B'})).accepted,false);
  assert.equal((await f.publisher.publish(input('ok','x'.repeat(97)))).accepted,false);
  f.gateway.getToolSchemas=()=>[]; assert.equal((await f.publisher.publish(input())).code,'DISPLAY_UNAVAILABLE');assert.equal(f.calls.length,0);
});
test('queued text expires instead of acquiring a new full TTL',async()=>{
  const wait=defer();const f=setup({call:a=>a.sequence===1?wait.promise:ack(a)});
  const p=f.publisher.publish(input());await tick();f.setNow(4500);wait.resolve(ack(f.calls[0].args));
  assert.equal((await p).code,'DISPLAY_STALE');assert.equal(f.calls.length,1);
});
test('invalid ack or RPC failure blocks this session without retry',async()=>{
  for(const call of [()=>({accepted:true}),()=>Promise.reject(new Error('synthetic'))]) {
    const f=setup({call});const result=await f.publisher.publish(input());assert.equal(result.accepted,false);
    assert.equal((await f.publisher.publish(input('again','cm-2'))).code,'DISPLAY_SESSION_BLOCKED');assert.equal(f.calls.length,1);
  }
});
test('UTF8 truncation preserves codepoints, refuses invalid UTF16/C0 and limits input',()=>{
  const v=boundedText('你🙂'.repeat(100),32); assert.ok(v.bytes<=32); assert.equal(Buffer.from(v.text).toString('utf8'),v.text); assert.equal(v.truncated,true);
  assert.throws(()=>boundedText('a\0b'));assert.throws(()=>boundedText('\ud800'));assert.throws(()=>boundedText('x'.repeat(8193)));
  assert.equal(boundedText('a\n\tb').text,'a\n\tb');
});
test('wire schema rejects extra keys, getters, fractional numbers and claiming recognition',()=>{
  const frame={bot_id:'bot-A',session_id:'s-1',generation:1,sequence:1,utterance_id:'cm-1',text_state:'input_received',recognition_state:'unknown',text:'好',ttl_ms:5000};
  assert.deepEqual(validateDisplayArguments(frame),frame);
  for(const bad of [{...frame,extra:1},{...frame,generation:1.5},{...frame,sequence:MAX_NUMBER+1},{...frame,recognition_state:'recognizing'},{...frame,text:'x'.repeat(513)},{...frame,text_state:'clear'}])assert.throws(()=>validateDisplayArguments(bad));
  const getter={...frame};Object.defineProperty(getter,'text',{get(){throw new Error('must not invoke getter');},enumerable:true});assert.throws(()=>validateDisplayArguments(getter),/DISPLAY_ARGUMENTS_INVALID/);
});
test('sequence refuses regression, same-generation new session and exhaustion',()=>{
  const s=new SessionSequence(),b={deviceId:'d',sessionId:'s-1',generation:2};assert.equal(s.next(b),1);
  assert.throws(()=>s.next({...b,generation:1}));assert.throws(()=>s.next({...b,sessionId:'s-2'}));
  s.value=MAX_NUMBER;assert.throws(()=>s.next(b));assert.equal(s.next({...b,generation:3,sessionId:'s-3'}),1);
});
test('consumer enqueue during pump settlement is not stranded',async()=>{
  const f=setup();await f.publisher.publish(input());
  const a=f.publisher.publish(input('a','cm-2')).then(()=>f.publisher.publish(input('b','cm-3')));
  assert.equal((await a).accepted,true);await f.publisher.drain();assert.equal(f.calls.at(-1).args.text,'b');
});
test('no replay after explicit close',async()=>{
  const f=setup();await f.publisher.publish(input());await f.publisher.close();
  assert.equal(f.calls.at(-1).args.text_state,'clear');assert.equal((await f.publisher.publish(input())).accepted,false);
});

test('inert publisher close and a reconnect clear do not acquire an untouched session',async()=>{
  const idle=setup();assert.equal((await idle.publisher.close()).clearConfirmed,false);assert.equal(idle.calls.length,0);
  const f=setup();await f.publisher.publish(input());const count=f.calls.length;f.row.sessionId='s-2';f.row.generation=2;
  assert.equal((await f.publisher.clear('blur')).code,'DISPLAY_IDLE');assert.equal(f.calls.length,count);
});

test('configured lifetime reserves dispatch budget and rejects unusable 1000ms lifetime',async()=>{
  assert.throws(()=>setup({publisher:{ttlMs:1000}}),/DISPLAY_CONFIGURATION_INVALID/);
  const wait=defer();const f=setup({publisher:{ttlMs:2000},call:a=>a.sequence===1?wait.promise:ack(a)});
  const p=f.publisher.publish(input());await tick();f.setNow(1001);wait.resolve(ack(f.calls[0].args));
  assert.equal((await p).code,'DISPLAY_STALE');assert.equal(f.calls.length,1);
});
