'use strict';
// Independent production-module event-order tests. DOM clamping is explicitly
// simulated; these tests do not establish which order occurred in native R1.
const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('../renderer/openbot-composer-drafts');
function fixture(){
  const events={},documentEvents={},frames=[];
  const outsideNode={},document={activeElement:outsideNode,addEventListener(name,fn){(documentEvents[name]||=[]).push(fn);}};
  const input={ownerDocument:document,value:'',selectionStart:0,selectionEnd:0,selectionDirection:'none',scrollTop:0,
    addEventListener(name,fn){(events[name]||=[]).push(fn);},setSelectionRange(start,end,direction){this.selectionStart=start;this.selectionEnd=end;this.selectionDirection=direction;}};
  const drafts=create(input,{defer:fn=>frames.push(fn),resize(){}});
  const fire=name=>{for(const fn of events[name]||[])fn({type:name,target:input});};
  const flush=()=>{while(frames.length)frames.shift()();};
  const outside=()=>{for(const fn of documentEvents.pointerdown||[])fn({type:'pointerdown',target:outsideNode});document.activeElement=outsideNode;};
  const outsideClick=()=>{for(const fn of documentEvents.click||[])fn({type:'click',target:outsideNode});};
  const type=(value,start,end)=>{document.activeElement=input;Object.assign(input,{value,selectionStart:start,selectionEnd:end,selectionDirection:'forward'});fire('input');};
  const clamp=()=>Object.assign(input,{selectionStart:0,selectionEnd:0,selectionDirection:'none'});
  const focus=()=>{document.activeElement=input;fire('focus');flush();};
  function alphaBravoAlpha(){
    drafts.reconcile(['personal:A','personal:B']);drafts.bind('personal:A');flush();type('UNSENT alpha personal draft',7,19);outside();fire('blur');
    drafts.bind('personal:B');flush();type('UNSENT bravo personal draft',7,19);outside();fire('blur');drafts.bind('personal:A');
    assert.equal(input.value,'UNSENT alpha personal draft');assert.deepEqual([input.selectionStart,input.selectionEnd],[7,19]);assert.equal(document.activeElement,outsideNode);
  }
  return {input,document,drafts,fire,flush,outside,outsideClick,type,clamp,focus,alphaBravoAlpha};
}
test('a pending owned repair protects cached caret even if unrelated-tab default clamps unfocused DOM',()=>{
  const f=fixture();f.alphaBravoAlpha();f.clamp();f.outside();f.flush();
  // The DOM may be zero while focus is external, but the actual editor's
  // focus handler must still recover its saved nonzero selection.
  f.focus();assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[7,19]);
  assert.deepEqual([f.drafts.take('personal:A').snapshot.start,f.input.scrollTop],[7,0]);
});
test('after post-layout repair, unfocused clamp then related-tab pointer must not overwrite the Bot caret',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();f.clamp();f.outside();f.flush();f.focus();
  const actualDOM=[f.input.selectionStart,f.input.selectionEnd],actualSaved=f.drafts.take('personal:A').snapshot;
  assert.deepEqual({dom:actualDOM,saved:[actualSaved.start,actualSaved.end]},{dom:[7,19],saved:[7,19]});
});
test('a new editor pointer intent still replaces protected selection and is never undone by deferred repair',()=>{
  const f=fixture();f.alphaBravoAlpha();f.fire('pointerdown');Object.assign(f.input,{selectionStart:4,selectionEnd:4,selectionDirection:'none'});f.focus();
  const actualSaved=f.drafts.take('personal:A').snapshot;assert.deepEqual([actualSaved.start,actualSaved.end],[4,4]);
});

test('when the input really owns focus, a new keyboard selection replaces restored caret',()=>{
  const f=fixture();f.drafts.reconcile(['personal:A','personal:B']);f.drafts.bind('personal:A');f.type('UNSENT alpha personal draft',7,19);f.flush();
  f.drafts.bind('personal:B');f.type('UNSENT bravo personal draft',7,19);f.drafts.bind('personal:A');f.flush();assert.equal(f.document.activeElement,f.input);
  f.fire('keydown');Object.assign(f.input,{selectionStart:3,selectionEnd:6,selectionDirection:'forward'});f.fire('blur');f.outside();
  f.drafts.bind('personal:B');f.drafts.bind('personal:A');f.flush();const actualSaved=f.drafts.take('personal:A').snapshot;assert.deepEqual([actualSaved.start,actualSaved.end],[3,6]);
});

// R4 native trace: switching back has finished its RAF repair; the related
// tab's pointerdown/focusin still sees 7..19, then the unfocused DOM becomes
// 0..0 without an input/select event. Keep navigation focus and repair the DOM,
// rather than testing only the cached selection after refocusing the editor.
test('related-tab default clamp is repaired while focus stays on the tab',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();
  f.outside();f.clamp();f.flush();
  assert.equal(f.input.value,'UNSENT alpha personal draft');
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[7,19]);
  assert.notEqual(f.document.activeElement,f.input);
});
test('a later editor selection cancels an external-tab repair',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();f.outside();f.clamp();
  f.fire('pointerdown');f.document.activeElement=f.input;
  Object.assign(f.input,{selectionStart:2,selectionEnd:5,selectionDirection:'forward'});
  f.fire('focus');f.flush();
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[2,5]);
});
test('new text and Bot ownership supersede an external-tab repair',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();f.outside();f.clamp();
  f.type('new alpha input',3,4);f.flush();
  assert.equal(f.input.value,'new alpha input');assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[3,4]);
  f.outside();f.drafts.bind('personal:B');f.flush();
  assert.equal(f.input.value,'UNSENT bravo personal draft');assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[7,19]);
});

// Source Chromium run composer-selection-r5-20261106-02 established 7..19
// with trusted keys, passed ordinary clicks, then lost it on a related-tab
// press held across two RAFs. The click-end clamp occurs after the down repair.
test('a related-tab press held beyond the down RAF repairs its late click default',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();f.outside();f.flush();
  f.outsideClick();f.clamp();f.flush();
  assert.equal(f.input.value,'UNSENT alpha personal draft');
  assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[7,19]);
  assert.notEqual(f.document.activeElement,f.input);
});
test('an old external click cannot undo a newer editor selection or text',()=>{
  const f=fixture();f.alphaBravoAlpha();f.flush();f.outside();f.flush();
  f.fire('pointerdown');f.document.activeElement=f.input;
  Object.assign(f.input,{selectionStart:2,selectionEnd:5,selectionDirection:'forward'});
  f.outsideClick();f.flush();assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[2,5]);
  f.type('new text after held press',3,6);f.outsideClick();f.flush();
  assert.equal(f.input.value,'new text after held press');assert.deepEqual([f.input.selectionStart,f.input.selectionEnd],[3,6]);
});
