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
  const type=(value,start,end)=>{document.activeElement=input;Object.assign(input,{value,selectionStart:start,selectionEnd:end,selectionDirection:'forward'});fire('input');};
  const clamp=()=>Object.assign(input,{selectionStart:0,selectionEnd:0,selectionDirection:'none'});
  const focus=()=>{document.activeElement=input;fire('focus');flush();};
  function alphaBravoAlpha(){
    drafts.reconcile(['personal:A','personal:B']);drafts.bind('personal:A');flush();type('UNSENT alpha personal draft',7,19);outside();fire('blur');
    drafts.bind('personal:B');flush();type('UNSENT bravo personal draft',7,19);outside();fire('blur');drafts.bind('personal:A');
    assert.equal(input.value,'UNSENT alpha personal draft');assert.deepEqual([input.selectionStart,input.selectionEnd],[7,19]);assert.equal(document.activeElement,outsideNode);
  }
  return {input,document,drafts,fire,flush,outside,type,clamp,focus,alphaBravoAlpha};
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
