'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HardwareInputModes } = require('../src/hardware-input-mode');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = async () => { for (let i=0;i<20;i++) await Promise.resolve(); };
function fixture(preferred = null, options = {}) {
  const events = []; let owner = null, enabled = false, binding = 0, primary = 'bot-A', focused = true;
  const store = { read: () => preferred, save: mode => { events.push('save:' + mode); preferred = mode; } };
  const display = {
    snapshot: () => ({ enabled, botId: enabled ? primary : null, code: 'DISPLAY' }),
    enable: async () => { events.push('display:enable'); if (options.displayStart) await options.displayStart; enabled = true; return { enabled: true, botId: primary, bindingId: 'binding-' + (++binding) }; },
    disable: async () => { enabled = false; events.push('display:disable'); if (options.displayClose) await options.displayClose; return { enabled: false }; },
    publish: async () => ({ accepted: enabled }), clear: async () => ({ accepted: true })
  };
  let creates = 0, captures = 0;
  const runtime = new HardwareInputModes({ display, store, timeoutMs: options.timeoutMs || 100,
    isOpen: () => true, isFocused: () => focused, getPrimaryBotId: () => primary,
    createPtt: () => {
      const id = ++creates;
      owner = { closed: false, start: async () => { events.push('ptt:start:' + id); if (options.pttStart) await options.pttStart; },
        close: async () => { events.push('ptt:close:' + id); owner.closed = true; if (options.pttClose) await options.pttClose; },
        pttControl: { start: async () => { events.push('capture:' + id); ++captures; return { ok: true }; } } };
      return owner;
    }, getPtt: () => owner });
  return { runtime, events, display, store, get creates(){return creates;}, get captures(){return captures;}, get preferred(){return preferred;}, setPrimary: value=>{primary=value;}, setFocused: value=>{focused=value;} };
}
test('absent setting preserves legacy startup; explicit off creates no runtime; USB cold start creates no ASR owner', async () => {
  const legacy=fixture();await legacy.runtime.start();assert.equal(legacy.runtime.snapshot().mode,'legacy');assert.equal(legacy.creates,1);assert.equal(legacy.preferred,null);
  const off=fixture('off');await off.runtime.start();assert.equal(off.creates,0);assert.deepEqual(off.events,[]);
  const usb=fixture('usb-display');await usb.runtime.start();assert.equal(usb.creates,0);assert.equal(usb.runtime.snapshot().enabled,true);assert.deepEqual(usb.events,['display:enable']);
});
test('corrupt setting fails closed and never falls back to legacy or replacement',async()=>{
  const f=fixture();f.store.read=()=>{throw Object.assign(Error('corrupt'),{code:'HARDWARE_MODE_INVALID'});};await f.runtime.start();
  assert.equal(f.runtime.snapshot().code,'HARDWARE_MODE_INVALID');assert.equal(f.creates,0);await assert.rejects(f.runtime.setDisplayEnabled(true));assert.equal(f.events.length,0);
});
test('USB mode starts only after the exact old PTT owner has closed, then persists its own preference',async()=>{
  const close=deferred(), f=fixture(null,{pttClose:close.promise});await f.runtime.start();
  const switching=f.runtime.setDisplayEnabled(true);await tick();assert.ok(f.events.includes('ptt:close:1'));assert.ok(!f.events.includes('display:enable'));assert.equal(f.preferred,null);
  close.resolve();const result=await switching;assert.equal(result.enabled,true);assert.equal(f.creates,1);assert.equal(f.preferred,'usb-display');
  assert.ok(f.events.indexOf('ptt:close:1')<f.events.indexOf('display:enable'));
});
test('turning USB off stays off; explicit PTT mode constructs a new legacy owner without recording',async()=>{
  const f=fixture();await f.runtime.start();await f.runtime.setDisplayEnabled(true);await f.runtime.setDisplayEnabled(false);
  assert.equal(f.preferred,'off');assert.equal(f.runtime.snapshot().enabled,false);assert.equal(f.creates,1);
  const chosen=await f.runtime.usePttMode();assert.equal(chosen.mode,'ptt');assert.equal(f.creates,2);assert.equal(f.captures,0);assert.equal(f.preferred,'ptt');
  await f.runtime.startPtt();assert.equal(f.captures,1);assert.equal(f.creates,2);
});
test('primary change while enable waits cannot adopt the new primary or save USB preference',async()=>{
  const close=deferred(),f=fixture(null,{pttClose:close.promise});await f.runtime.start();
  const enabling=f.runtime.setDisplayEnabled(true);await tick();f.setPrimary('bot-B');close.resolve();assert.equal((await enabling).enabled,false);
  assert.equal(f.preferred,null);assert.ok(!f.events.includes('display:enable'));
});
test('primary change during display startup is revoked before an enable reply exposes a binding',async()=>{
  const start=deferred(),f=fixture('off',{displayStart:start.promise});await f.runtime.start();
  const enabling=f.runtime.setDisplayEnabled(true);await tick();f.setPrimary('bot-B');start.resolve();const r=await enabling;
  assert.equal(r.enabled,false);assert.equal(r.bindingId,undefined);assert.equal(f.display.snapshot().enabled,false);
});
test('disable during display startup drains the late owner and fences all later text',async()=>{
  const start=deferred(),f=fixture('off',{displayStart:start.promise});await f.runtime.start();const enabling=f.runtime.setDisplayEnabled(true);await tick();
  const disabled=f.runtime.setDisplayEnabled(false);start.resolve();assert.equal((await enabling).enabled,false);await disabled;
  assert.equal(f.preferred,'off');assert.equal(f.runtime.snapshot().enabled,false);assert.equal((await f.runtime.publish({})).accepted,false);
});
test('unconfirmed close blocks resource replacement and reports bounded failure',async()=>{
  const stuck=deferred(),f=fixture(null,{pttClose:stuck.promise,timeoutMs:10});await f.runtime.start();
  await assert.rejects(f.runtime.setDisplayEnabled(true),/HARDWARE_MODE_CLOSE_UNCONFIRMED/);
  assert.equal(f.creates,1);assert.ok(!f.events.includes('display:enable'));await assert.rejects(f.runtime.usePttMode());assert.equal(f.creates,1);stuck.resolve();
});
test('unfocused explicit choices are denied and status never exposes a binding or a draft',async()=>{
  const f=fixture('off');await f.runtime.start();f.setFocused(false);await assert.rejects(f.runtime.setDisplayEnabled(true));await assert.rejects(f.runtime.usePttMode());
  const status=f.runtime.snapshot();assert.equal(status.bindingId,undefined);assert.equal(status.text,undefined);assert.equal(f.creates,0);
});
test('renderer/primary invalidation requires a new explicit enable; shutdown preserves only preference',async()=>{
  const f=fixture('usb-display');await f.runtime.start();await f.runtime.invalidate('DISPLAY_PRIMARY_CHANGED');assert.equal(f.runtime.snapshot().enabled,false);assert.equal(f.preferred,'usb-display');
  await f.runtime.setDisplayEnabled(true);await f.runtime.close();assert.equal(f.preferred,'usb-display');assert.equal((await f.runtime.publish({})).accepted,false);await assert.rejects(f.runtime.setDisplayEnabled(true));
});

test('pointer hold never waits for a mode switch or starts audio while USB/off/switching',async()=>{
  const f=fixture('usb-display');await f.runtime.start();assert.throws(()=>f.runtime.startPtt(),/HARDWARE_PTT_UNAVAILABLE/);assert.equal(f.creates,0);assert.equal(f.captures,0);
  await f.runtime.setDisplayEnabled(false);assert.throws(()=>f.runtime.startPtt(),/HARDWARE_PTT_UNAVAILABLE/);assert.equal(f.creates,0);
  const close=deferred(),g=fixture(null,{pttClose:close.promise});await g.runtime.start();const switching=g.runtime.setDisplayEnabled(true);await tick();assert.throws(()=>g.runtime.startPtt(),/HARDWARE_PTT_UNAVAILABLE/);assert.equal(g.captures,0);close.resolve();await switching;
});
