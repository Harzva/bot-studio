/* Session-only drafts for the persistent personal-chat textarea. */
(function(root,factory){
  var api=factory();
  if(typeof module==='object' && module.exports)module.exports=api;
  if(root)root.OpenBotComposerDrafts=api;
})(typeof window==='object'?window:null,function(){
  'use strict';
  function create(input,options){
    options=options||{};
    var drafts=new Map(),owner=null,target=null,composing=false,settling=false,compositionEpoch=0;
    var defer=options.defer||function(fn){if(typeof requestAnimationFrame==='function')requestAnimationFrame(fn);else setTimeout(fn,0);};
    function empty(){return {value:'',start:0,end:0,direction:'none',scrollTop:0};}
    function entry(key){if(!drafts.has(key))drafts.set(key,{revision:0,snapshot:empty()});return drafts.get(key);}
    function read(){
      var value=String(input.value||'');
      return {value:value,start:typeof input.selectionStart==='number'?input.selectionStart:value.length,
        end:typeof input.selectionEnd==='number'?input.selectionEnd:value.length,
        direction:input.selectionDirection||'none',scrollTop:input.scrollTop||0};
    }
    function remember(){
      if(owner===null)return;
      var record=entry(owner),snapshot=read();
      if(record.snapshot.value!==snapshot.value)record.revision++;
      record.snapshot=snapshot;
    }
    function write(snapshot){
      input.value=snapshot.value;
      if(options.resize)options.resize();
      try{input.setSelectionRange(snapshot.start,snapshot.end,snapshot.direction);}catch(error){}
      input.scrollTop=snapshot.scrollTop;
    }
    function mount(){
      if(composing||settling||owner===target)return;
      remember();owner=target;
      write(owner===null?empty():entry(owner).snapshot);
    }
    function bind(key){target=key===null||key===undefined?null:String(key);mount();}
    function ready(key){return key!==null&&key!==undefined&&!composing&&!settling&&owner===String(key)&&owner===target;}
    function take(key){
      if(!ready(key))return null;
      remember();var record=entry(owner),snapshot=record.snapshot;
      record.revision++;record.snapshot=empty();write(record.snapshot);
      return {key:owner,revision:record.revision,snapshot:snapshot};
    }
    function restore(lease){
      if(!lease||!drafts.has(lease.key))return false;
      if(owner===lease.key)remember();
      var record=entry(lease.key);
      // A later edit, composition or send owns the new revision, even if its
      // text is empty again. A delayed failure must not revive an older draft.
      if(record.revision!==lease.revision||record.snapshot.value!=='')return false;
      record.revision++;record.snapshot=lease.snapshot;
      if(owner===lease.key&&!composing&&!settling)write(record.snapshot);
      return true;
    }
    input.addEventListener('input',remember);
    input.addEventListener('compositionstart',function(){
      remember();composing=true;settling=false;compositionEpoch++;
      if(owner!==null)entry(owner).revision++;
    });
    input.addEventListener('compositionend',function(){
      composing=false;settling=true;var epoch=++compositionEpoch;
      // Native IMEs may deliver their final input after compositionend. Keep
      // the old DOM owner until that commit has had a chance to arrive.
      defer(function(){if(epoch!==compositionEpoch||composing)return;remember();settling=false;mount();});
    });
    return {bind:bind,ready:ready,take:take,restore:restore,remember:remember};
  }
  return {create:create};
});
