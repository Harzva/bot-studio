'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../renderer/openbot-composer-drafts');
function fixture(){
  const events={},documentEvents={},deferred=[];let resizes=0;
  const input={value:'',selectionStart:0,selectionEnd:0,selectionDirection:'none',scrollTop:0,
    addEventListener(name,fn){(events[name]||(events[name]=[])).push(fn);},
    setSelectionRange(start,end,direction){this.selectionStart=start;this.selectionEnd=end;this.selectionDirection=direction;}};
  input.ownerDocument={addEventListener(name,fn){documentEvents[name]=fn;}};
  const drafts=create(input,{resize(){resizes++;},defer(fn){deferred.push(fn);}});
  function fire(name){for(const fn of events[name]||[])fn({type:name});}
  function type(value,start=value.length,end=start,direction='none',scrollTop=0){Object.assign(input,{value,selectionStart:start,selectionEnd:end,selectionDirection:direction,scrollTop});fire('input');}
  return {input,drafts,fire,type,outside(){documentEvents.pointerdown({target:{}});},flush(){while(deferred.length)deferred.shift()();},resizes:()=>resizes};
}

test('personal Bots keep separate text, caret, selection direction and textarea scroll',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha\nline two\nline three',2,12,'backward',48);
  f.drafts.bind('personal:B');assert.equal(f.input.value,'');f.type('Beta only',3);
  f.drafts.bind('personal:A');assert.equal(f.input.value,'Alpha\nline two\nline three');
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.selectionDirection,f.input.scrollTop],[2,12,'backward',48]);
  f.drafts.bind('personal:B');assert.equal(f.input.value,'Beta only');assert.equal(f.input.selectionStart,3);
});

test('same-owner redraws do not rewrite the editor or disturb selection and scroll',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Unfinished text',3,9,'forward',24);const n=f.resizes();
  f.drafts.bind('personal:A');f.drafts.bind('personal:A');
  assert.equal(f.resizes(),n);assert.equal(f.input.value,'Unfinished text');
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.scrollTop],[3,9,24]);
});

test('leaving personal chat deactivates its hidden textarea and later restores its own draft',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Personal only');f.drafts.bind(null);
  assert.equal(f.input.value,'');assert.equal(f.drafts.ready('personal:A'),false);assert.equal(f.drafts.take('personal:A'),null);
  f.drafts.bind('personal:A');assert.equal(f.input.value,'Personal only');assert(f.drafts.ready('personal:A'));
});

test('a delayed correction failure restores only its original hidden owner',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha correction',2,6,'backward',12);const lease=f.drafts.take('personal:A');
  assert.equal(f.input.value,'');f.drafts.bind('personal:B');f.type('Beta is being edited',7);
  assert(f.drafts.restore(lease));assert.equal(f.input.value,'Beta is being edited');assert.equal(f.input.selectionStart,7);
  f.drafts.bind('personal:A');assert.equal(f.input.value,'Alpha correction');assert.equal(f.input.selectionStart,2);assert.equal(f.input.selectionEnd,6);
});

test('delayed recovery cannot overwrite newer text or revive a draft after a newer send',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('First correction');const old=f.drafts.take('personal:A');
  f.type('A newer draft');assert.equal(f.drafts.restore(old),false);assert.equal(f.input.value,'A newer draft');
  const current=f.drafts.take('personal:A');assert.equal(f.input.value,'');assert.equal(f.drafts.restore(old),false);
  assert(f.drafts.restore(current));assert.equal(f.input.value,'A newer draft');assert.equal(f.drafts.restore(current),false);
});

test('a send lease can only clear the currently mounted matching owner',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Keep Alpha');assert.equal(f.drafts.take('personal:B'),null);assert.equal(f.input.value,'Keep Alpha');
  f.drafts.bind('personal:B');assert.equal(f.drafts.take('personal:A'),null);f.type('Keep Beta');assert.equal(f.input.value,'Keep Beta');
});

test('IME switch keeps final composition input with its old DOM owner and blocks sending until settled',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('原始');f.fire('compositionstart');f.type('中文候选');
  f.drafts.bind('personal:B');assert.equal(f.input.value,'中文候选');assert.equal(f.drafts.take('personal:B'),null);assert.equal(f.drafts.take('personal:A'),null);
  f.fire('compositionend');f.type('中文最终提交',2,4);assert.equal(f.drafts.ready('personal:B'),false);
  f.flush();assert.equal(f.input.value,'');assert(f.drafts.ready('personal:B'));
  f.drafts.bind('personal:A');assert.equal(f.input.value,'中文最终提交');assert.equal(f.input.selectionStart,2);assert.equal(f.input.selectionEnd,4);
});

test('newer navigation during an IME commit wins without copying text to intermediate Bots',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('A');f.fire('compositionstart');f.drafts.bind('personal:B');f.fire('compositionend');
  f.drafts.bind('personal:C');f.type('A final');f.flush();assert.equal(f.input.value,'');assert(f.drafts.ready('personal:C'));
  f.drafts.bind('personal:B');assert.equal(f.input.value,'');f.drafts.bind('personal:A');assert.equal(f.input.value,'A final');
});

test('starting composition invalidates an earlier recovery lease even before its text changes',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Older correction');const lease=f.drafts.take('personal:A');
  f.fire('compositionstart');assert.equal(f.drafts.restore(lease),false);assert.equal(f.input.value,'');
  f.type('新的');f.fire('compositionend');f.flush();assert.equal(f.input.value,'新的');
});

test('post-click layout restores the mounted selection without changing text or focusing the textarea',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha long draft',2,8,'backward',70);
  f.drafts.bind('personal:B');f.type('Beta');f.drafts.bind('personal:A');
  // Chromium's navigation click default can reset an unfocused textarea after
  // the synchronous selection restore; the next layout repairs that reset.
  Object.assign(f.input,{selectionStart:0,selectionEnd:0,selectionDirection:'forward',scrollTop:0});f.flush();
  assert.equal(f.input.value,'Alpha long draft');assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.selectionDirection,f.input.scrollTop],[2,8,'backward',70]);
});

test('returning from a hidden personal view restores its visible caret and textarea scroll',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('A\nlong\ndraft',2,7,'backward',64);f.drafts.bind('personal:A',false);
  assert.equal(f.drafts.ready('personal:A'),false);Object.assign(f.input,{selectionStart:0,selectionEnd:0,scrollTop:0});
  f.drafts.bind('personal:A',true);f.flush();assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.scrollTop],[2,7,64]);
});

test('new input intent cancels deferred selection restoration and invalidates even a same-value recovery',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Old correction');const old=f.drafts.take('personal:A');
  // Existing suggestion writers set .value directly. Clearing that suggestion
  // emits a genuine input even though the cached sent draft was already empty.
  f.input.value='Programmatic suggestion';f.input.value='';f.fire('input');
  assert.equal(f.drafts.restore(old),false);f.flush();assert.equal(f.input.value,'');
});

test('deleted Bot drafts are discarded before mounted text can be remembered again',()=>{
  const f=fixture();f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.type('Private deleted draft');
  f.drafts.reconcile(['personal:B']);f.drafts.bind('personal:B');assert.equal(f.input.value,'');
  f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.flush();assert.equal(f.input.value,'');
});

test('re-adding a Bot ID uses a new generation so an old lease cannot match a newer empty send',()=>{
  const f=fixture();f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.type('Old correction');const old=f.drafts.take('personal:A');
  f.drafts.reconcile(['personal:B']);f.drafts.bind('personal:B');f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');
  f.type('New correction');const current=f.drafts.take('personal:A');assert.equal(current.revision,old.revision);
  assert.notEqual(current.generation,old.generation);assert.equal(f.drafts.restore(old),false);assert.equal(f.input.value,'');assert(f.drafts.restore(current));assert.equal(f.input.value,'New correction');
});

test('deleting a composing owner ignores its final input and cannot recreate its private draft',()=>{
  const f=fixture();f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.type('待删除');f.fire('compositionstart');
  f.drafts.reconcile(['personal:B']);f.drafts.bind('personal:B');assert.equal(f.drafts.ready('personal:B'),false);
  f.type('被删除的最终中文');f.fire('compositionend');f.type('被删除的最终中文尾字');f.flush();assert.equal(f.input.value,'');assert(f.drafts.ready('personal:B'));
  f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.flush();assert.equal(f.input.value,'');
});

test('a new pointer or key intent cancels deferred caret repair instead of moving the user cursor back',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha text',2,7,'backward');f.drafts.bind('personal:B');f.drafts.bind('personal:A');
  f.fire('pointerdown');Object.assign(f.input,{selectionStart:4,selectionEnd:4,selectionDirection:'none'});f.flush();
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[4,4]);
});

test('external menu focus keeps the last editor selection through Space navigation defaults',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha private text',3,10,'backward',40);f.flush();
  // The menu pointer event sees the real editor selection. Chromium may clear
  // that unfocused selection before the subsequent Space menu item is chosen.
  f.outside();Object.assign(f.input,{selectionStart:0,selectionEnd:0,selectionDirection:'forward'});f.outside();f.outside();
  f.drafts.bind(null,false);f.drafts.bind('personal:A',true);f.flush();
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.selectionDirection,f.input.scrollTop],[3,10,'backward',40]);
});

test('opening a menu before post-click paint retains its pending owned selection',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha private text',3,10,'backward');f.drafts.bind('personal:B');f.drafts.bind('personal:A');
  Object.assign(f.input,{selectionStart:0,selectionEnd:0,selectionDirection:'forward'});f.outside();
  f.drafts.bind(null,false);f.drafts.bind('personal:A',true);f.flush();assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[3,10]);
});

test('new editor caret intent supersedes a selection protected while menus had focus',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha text',2,7,'backward');f.flush();f.outside();
  f.fire('pointerdown');Object.assign(f.input,{selectionStart:5,selectionEnd:5,selectionDirection:'none'});f.fire('blur');
  f.drafts.bind('personal:B');f.drafts.bind('personal:A');f.flush();assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[5,5]);
});

test('keyboard refocus restores the prior caret while a new editor pointer keeps its chosen caret',()=>{
  const f=fixture();f.drafts.bind('personal:A');f.type('Alpha editing text',3,9,'backward',30);f.flush();
  f.fire('keydown');f.fire('blur');Object.assign(f.input,{selectionStart:0,selectionEnd:0,selectionDirection:'forward'});f.fire('focus');f.flush();
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd,f.input.selectionDirection],[3,9,'backward']);
  f.fire('blur');Object.assign(f.input,{selectionStart:0,selectionEnd:0});f.fire('pointerdown');Object.assign(f.input,{selectionStart:6,selectionEnd:6,selectionDirection:'none'});f.fire('focus');f.flush();
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[6,6]);
});
