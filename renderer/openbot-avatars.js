(function(root){
  'use strict';
  // Original OpenBot companions. Stable IDs preserve existing Bot identities.
  // All paths are local; expressions are a projection of task state, not memory.
  var LEGACY_IDS=['orbit','sprout','pebble','wink','luma','nook','peek'];
  var family=root.OpenBotCharacters;
  var FAMILY_IDS=family?family.characters.map(function(c){return 'pal-'+c.id;}):[];
  var IDS=LEGACY_IDS.concat(FAMILY_IDS);
  var META={
    peek:{name:'门门',desc:'躲在门后，也一直在你身边',tone:'#2878f2'},
    orbit:{name:'环环',desc:'接住你的想法，陪你转一转',tone:'#719be9'},
    sprout:{name:'芽芽',desc:'慢慢长大，小事也认真',tone:'#7fb690'},
    pebble:{name:'石仔',desc:'稳稳当当，是个可靠的小家伙',tone:'#d5a36f'},
    wink:{name:'眨眨',desc:'有一点机灵，有一点小得意',tone:'#d78da9'},
    luma:{name:'露露',desc:'留一盏小灯，陪你理清思路',tone:'#cba75d'},
    nook:{name:'角角',desc:'安安静静，给想法留个小窝',tone:'#a39aca'}
  };
  if(family)family.characters.forEach(function(c){META['pal-'+c.id]={name:c.name,desc:c.note,tone:c.color};});
  // One stylesheet per window, not one repeated 8 KB style block per icon.
  if(family && !document.getElementById('openbot-character-styles')){
    var style=document.createElement('style');style.id='openbot-character-styles';style.textContent=family.css;document.head.appendChild(style);
  }
  var POSES=['idle','queued','thinking','working','waiting','done','error','interrupted','pet','wave','cheer','rest'];
  function expression(value){return POSES.indexOf(value)>=0?value:'idle';}
  function familyState(pose){return {thinking:'thinking',waiting:'peeking',done:'done',pet:'done',wave:'peeking',cheer:'done',interrupted:'rest',rest:'rest'}[expression(pose)]||'idle';}
  function path(cls,d){return '<path class="'+cls+'" d="'+d+'"/>';}
  function face(x,y,wink){
    return '<g transform="translate('+x+' '+y+')"><g class="ob-face">'
      +'<g class="ob-face-open">'+(wink?path('ob-face-stroke ob-permanent-wink','M-6 0q2-2 4 0'):'<ellipse class="ob-pupil" cx="-4" cy="0" rx="1.6" ry="1.9"/>')+'<ellipse class="ob-pupil" cx="4" cy="0" rx="1.6" ry="1.9"/></g>'
      +path('ob-face-stroke ob-face-happy','M-6 0q2-3 4 0M2 0q2-3 4 0')
      +path('ob-face-stroke ob-face-sleep','M-6 0q2 1.3 4 0M2 0q2 1.3 4 0')
      +path('ob-face-stroke ob-face-brows','M-6-2l4-1.5M2-3.5l4 1.5')
      +path('ob-face-stroke ob-mouth-smile','M-2.2 5q2.2 2.2 4.4 0')
      +'<ellipse class="ob-mouth-o" cx="0" cy="5" rx="1.1" ry="1.35"/>'
      +path('ob-face-stroke ob-mouth-flat','M-1.7 5h3.4')
      +path('ob-face-stroke ob-mouth-worry','M-2 6q2-2 4 0')
      +'<g class="ob-blush"><ellipse cx="-7" cy="4" rx="2.1" ry="1.2"/><ellipse cx="7" cy="4" rx="2.1" ry="1.2"/></g>'
      +'</g></g>';
  }
  function feet(left,right,y){return path('ob-feet','M'+left+' '+y+'l-1.7 2.1h4M'+right+' '+y+'l1.7 2.1h-4');}
  function hands(left,right){return path('ob-hand ob-hand-left',left)+path('ob-hand ob-hand-right',right);}
  function body(d){return path('ob-shadow',d);}
  var SVG={
    peek:path('ob-portal-back','M9 39V23C9 12 15 6 24 6s15 6 15 17v16')
      +'<g class="ob-peeker">'+feet(23,32,39)+body('M19 30c-3-7 1-15 8-16 4-.6 8 1 9 4v22H24c-6 0-9-2-9-5 0-2 1-4 4-5Z')
      +face(27,24,false)+path('ob-hand ob-peek-hand','M35 29q-5-1-5 2t5 2')+'</g>'
      +path('ob-portal-front','M39 23v16')+path('ob-portal-glint','M13 15q4-6 9-6'),
    orbit:feet(19,30,39)+hands('M13 29q-5 0-5 4','M35 29q5-1 5-5')
      +body('M12 27c0-8 5-14 12-14s12 6 12 14v5c0 6-5 9-12 9s-12-3-12-9Z')
      +path('ob-orbit-band','M10 29C4 23 7 12 20 10s22 4 20 13')+path('ob-orbit-tip','M39 14l2 3-3 1')
      +'<circle class="ob-accent-fill ob-orbit-moon" cx="11" cy="15" r="2.6"/>'+face(24,26,false),
    sprout:feet(19,29,39)+hands('M13 30q-5 0-5 3','M35 30q4-2 5 1')
      +path('ob-stem','M24 16V10')+path('ob-leaf ob-leaf-left','M23 13C13 15 11 8 12 7c6-2 11 1 11 6Z')+path('ob-leaf ob-leaf-right','M24 12C24 5 31 3 35 5c1 5-4 9-11 7Z')
      +body('M12 29c0-9 5-15 12-15s12 6 12 15c0 8-4 12-12 12s-12-4-12-12Z')
      +path('ob-body-sheen','M17 23q1-3 4-4')+face(24,27,false),
    pebble:feet(17,31,38)+hands('M12 31q-5 1-4 4','M36 31q5 1 4 4')
      +body('M9 30c0-9 6-14 15-14 8 0 15 6 15 14 0 7-6 10-15 10S9 37 9 30Z')
      +path('ob-stone-cap','M13 24q3-9 13-8 7 1 10 6l-8-1-6 2-9 1Z')
      +path('ob-stone-seam','M17 19l4 2 5-3')+face(24,29,false),
    wink:feet(19,30,39)+hands('M13 29q-5-1-5 3','M35 28q7 0 5-6')
      +path('ob-wink-tuft','M24 15q-4-6-1-8 1 4 5 4 4-1 4 2l-8 2Z')
      +body('M12 26c0-7 5-12 12-12s13 5 13 12v6c0 6-5 9-13 9s-12-4-12-9Z')
      +path('ob-accent-patch','M31 15q6 2 6 8l-5-1-2-4Z')+face(24,26,true),
    luma:path('ob-tail','M34 31q11 3 9-5-2 4-6 0')+feet(19,29,39)+hands('M13 29q-5 0-5 3','M35 29q4-2 6-1')
      +body('M12 28c0-8 5-14 12-14s12 6 12 14v4c0 6-5 9-12 9s-12-3-12-9Z')
      +path('ob-lamp-stem','M24 14V9')+'<circle class="ob-lamp-light" cx="24" cy="7" r="3"/>'
      +path('ob-body-sheen','M17 23q1-3 4-4')+face(24,27,false),
    nook:feet(18,30,39)+hands('M12 29q-5 0-4 4','M36 29q5-1 4 3')
      +path('ob-roof','M12 19V9l9 6h6l9-6v10')
      +body('M12 21q0-6 6-6h12q6 0 6 6v12q0 8-12 8t-12-8Z')
      +path('ob-nook-bib','M18 35q6 3 12 0v4q-6 3-12 0Z')+face(24,25,false)
  };
  function normalize(id){return IDS.indexOf(id)>=0?id:'orbit';}
  function defaultForIndex(index){var n=Number(index);if(!isFinite(n)||n<0)n=0;return LEGACY_IDS[Math.floor(n)%LEGACY_IDS.length];}
  function newForIndex(index){var n=Number(index);if(!isFinite(n)||n<0)n=0;return FAMILY_IDS.length?FAMILY_IDS[Math.floor(n)%FAMILY_IDS.length]:defaultForIndex(n);}
  function defaultForId(value){var text=String(value||'');if(!text)return 'orbit';var hash=7;for(var i=0;i<text.length;i++)hash=(hash*31+text.charCodeAt(i))>>>0;return LEGACY_IDS[hash%LEGACY_IDS.length];}
  function safeTone(value,id){return /^#[0-9a-f]{6}$/i.test(String(value||''))?String(value):META[normalize(id)].tone;}
  function markup(id,tone,opts){
    opts=opts||{};var key=normalize(id),size=['list','header','picker','companion','mini','office'].indexOf(opts.size)>=0?opts.size:'list';
    var isFamily=FAMILY_IDS.indexOf(key)>=0;
    var graphic=isFamily?family.svg(key.slice(4),{state:familyState(opts.pose),withStyle:false}):'<svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">'+SVG[key]+'</svg>';
    return '<span class="avatar ob-avatar ob-avatar--'+key+' ob-avatar--'+size+(isFamily?' ob-avatar--family':'')+(opts.active?' is-selected':'')+'" data-avatar="'+key+'" data-expression="'+expression(opts.pose)+'" style="--ob-accent:'+safeTone(tone,key)+'" aria-hidden="true">'+graphic+'</span>';
  }
  function picker(current,tone){
    var selected=normalize(current);
    function options(ids){return ids.map(function(id){var meta=META[id],pressed=id===selected;return '<button type="button" class="avatar-option'+(pressed?' selected':'')+'" data-avatar="'+id+'" style="--ob-accent:'+safeTone(tone,id)+'" aria-label="选择'+meta.name+'：'+meta.desc+'" aria-pressed="'+pressed+'" title="'+meta.name+' · '+meta.desc+'">'+markup(id,tone,{size:'picker',active:pressed})+'<span class="avatar-option-copy"><span class="avatar-option-name">'+meta.name+'</span></span></button>';}).join('');}
    if(!FAMILY_IDS.length)return options(LEGACY_IDS);
    return '<div class="avatar-family-options" role="group" aria-label="伙伴角色">'+options(FAMILY_IDS)+'</div><details class="avatar-legacy"'+(LEGACY_IDS.indexOf(selected)>=0?' open':'')+'><summary>经典角色</summary><div class="avatar-family-options" role="group" aria-label="经典角色">'+options(LEGACY_IDS)+'</div></details>';
  }
  function setExpression(element,value){
    if(!element)return;
    element.dataset.expression=expression(value);
    var svg=element.querySelector('svg.obf-avatar,svg.obx-avatar');
    if(svg && family)family.setState(svg,familyState(value));
  }
  function revealSelection(container){
    if(!container)return;
    var selected=container.querySelector('.avatar-family-options .avatar-option.selected');
    if(!selected)return;
    var grid=selected.closest('.avatar-family-options');
    if(!grid.clientHeight)return;
    var item=selected.getBoundingClientRect(),bounds=grid.getBoundingClientRect();
    if(item.top<bounds.top)grid.scrollTop+=item.top-bounds.top;
    else if(item.bottom>bounds.bottom)grid.scrollTop+=item.bottom-bounds.bottom;
  }
  document.addEventListener('toggle',function(event){
    if(event.target.open && event.target.querySelector('.avatar-picker'))revealSelection(event.target);
  },true);
  // Pausing is local to visibility, never a new task state or stored preference.
  function observeMotion(){
    if(!family||!root.IntersectionObserver||!root.MutationObserver)return;
    var visible=new WeakMap(),observed=new Set();
    function sync(svg){svg.dataset.motion=document.hidden||visible.get(svg)!==true?'paused':'auto';}
    var observer=new IntersectionObserver(function(entries){entries.forEach(function(entry){visible.set(entry.target,entry.isIntersecting);sync(entry.target);});});
    function icons(node){if(node.nodeType!==1)return [];var selector='.ob-avatar--family svg.obf-avatar,.ob-avatar--family svg.obx-avatar';var items=Array.from(node.querySelectorAll(selector));if(node.matches(selector))items.push(node);return items;}
    function watch(node){icons(node).forEach(function(svg){if(observed.has(svg))return;observed.add(svg);sync(svg);observer.observe(svg);});}
    watch(document.body);
    new MutationObserver(function(records){records.forEach(function(record){record.removedNodes.forEach(function(node){icons(node).forEach(function(svg){if(!svg.isConnected){observer.unobserve(svg);observed.delete(svg);}});});record.addedNodes.forEach(watch);});}).observe(document.body,{subtree:true,childList:true});
    document.addEventListener('visibilitychange',function(){observed.forEach(sync);});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',observeMotion,{once:true});else observeMotion();
  root.OpenBotAvatars={ids:IDS.slice(),legacyIds:LEGACY_IDS.slice(),familyIds:FAMILY_IDS.slice(),meta:META,normalize:normalize,defaultForIndex:defaultForIndex,newForIndex:newForIndex,defaultForId:defaultForId,label:function(id){return META[normalize(id)].name;},markup:markup,picker:picker,revealSelection:revealSelection,setExpression:setExpression,expression:expression};
})(window);
