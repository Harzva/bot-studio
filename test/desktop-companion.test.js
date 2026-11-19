'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {DesktopCompanion,companionView,clampBounds,dockBounds,nearestEdge,petSize}=require('../src/companion-window');
test('all forty-five family identities cross the desktop bridge, unknown IDs remain rejected',()=>{
  const {characters}=require('../renderer/openbot-characters');
  assert.equal(characters.length,45);
  for(const c of characters){
    const avatar='pal-'+c.id;
    const view=companionView({bots:[{id:'a',avatar,apiKey:'SECRET'}]},[],new Map(),new Map(),new Map());
    assert.equal(view.bot.avatar,avatar);assert.ok(!Object.hasOwn(view.bot,'apiKey'));
  }
  for(const avatar of ['pal-constructor','pal-<script>','constructor'])assert.equal(companionView({bots:[{id:'a',avatar}]},[],new Map(),new Map(),new Map()).bot.avatar,'orbit');
});
test('desktop snapshot is a whitelist and reflects live work while main window is hidden',()=>{
  const state={activeId:'a',bots:[{id:'a',name:'A',avatar:'peek',color:'#123456',messages:['PRIVATE'],apiKey:'SECRET'}],companionMode:'lively'};
  const c=new AbortController();c.botId='a';
  const live=new Map([['run',c]]);
  const view=companionView(state,[],live,new Map([['approval',{runId:'run'}]]),new Map());
  assert.equal(view.presence.status,'waiting');assert.equal(view.bot.avatar,'peek');
  assert.ok(!JSON.stringify(view).includes('PRIVATE'));assert.ok(!JSON.stringify(view).includes('SECRET'));
  c.companionReceived=true;assert.equal(companionView(state,[],live,new Map(),new Map()).presence.status,'working');
  assert.equal(companionView({...state,activeId:'b',bots:[...state.bots,{id:'b',name:'B'}]},[],live,new Map(),new Map()).presence.status,'idle');
});
test('disconnected monitor and negative monitor coordinates stay reachable',()=>{
  const displays=[{workArea:{x:-1440,y:0,width:1440,height:900}},{workArea:{x:0,y:0,width:1200,height:800}}];
  assert.equal(clampBounds({x:-3000,y:3000},displays).x,-1440);
  const b=clampBounds({x:-100,y:-20},displays);assert.equal(b.x,-280);assert.equal(b.y,0);
});
test('only pet window IPC may open or hide it; enabled and position survive restart',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-desktop-pet-'));const handles=new Map();let opens=0;
  class Window extends EventEmitter{
    constructor(options){super();this.options=options;this.bounds=options;this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(file){this.file=file;}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:800}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},getView:()=>({bot:{id:'a'}}),openMain:()=>opens++,changed:()=>{}};
  let pet,restored;
  try{
    pet=new DesktopCompanion(options);assert.equal(pet.status().enabled,false);pet.setEnabled(true);
    assert.equal(pet.window.options.webPreferences.sandbox,true);assert.equal(pet.window.options.webPreferences.nodeIntegration,false);
    const open=handles.get('companion:pet-open');assert.throws(()=>open({sender:{}}),/拒绝/);assert.equal(opens,0);
    open({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame});assert.equal(opens,1);
    pet.window.bounds={x:300,y:200};pet.dispose();
    restored=new DesktopCompanion(options);restored.restore();assert.equal(restored.window.getBounds().x,300);
    handles.get('companion:pet-hide')({sender:restored.window.webContents});assert.equal(restored.enabled,false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'companion-window.json'))).enabled,false);
  }finally{if(pet)pet.dispose();if(restored)restored.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('four edges respect the work area, orientation, expansion and small displays',()=>{
  const area={x:-1200,y:30,width:1200,height:770}, displays=[{workArea:area}];
  const start={x:-800,y:300,width:280,height:148};
  for(const edge of ['left','right','top','bottom']){
    const compact=dockBounds(start,displays,edge,false), expanded=dockBounds(compact,displays,edge,true);
    for(const b of [compact,expanded]){
      assert(b.x>=area.x && b.y>=area.y);
      assert(b.x+b.width<=area.x+area.width && b.y+b.height<=area.y+area.height);
      if(edge==='left')assert.equal(b.x,area.x);
      if(edge==='right')assert.equal(b.x+b.width,area.x+area.width);
      if(edge==='top')assert.equal(b.y,area.y);
      if(edge==='bottom')assert.equal(b.y+b.height,area.y+area.height);
    }
    assert.equal(nearestEdge(compact,displays),edge);
    assert.deepEqual({width:compact.width,height:compact.height},petSize(edge,false));
  }
  assert.equal(nearestEdge(start,displays),'free');
  const tiny=dockBounds(start,[{workArea:{x:0,y:0,width:240,height:200}}],'right',true);
  assert.deepEqual(tiny,{x:0,y:0,width:240,height:200});
  assert.deepEqual(dockBounds({x:-4000,y:8000},[{workArea:{x:0,y:30,width:1000,height:700}}],'bottom'),{x:0,y:582,width:280,height:148});
});

test('activity counts stay scoped to selected Bot and expose no task or approval content',()=>{
  const a=new AbortController(),b=new AbortController(),foreign=new AbortController();
  a.botId=b.botId='a';foreign.botId='b';a.companionWaiting=true;
  const state={activeId:'a',bots:[{id:'a',name:'A'},{id:'b'}]};
  const live=new Map([['one',a],['two',b],['foreign',foreign]]);
  const approvals=new Map([['a',{runId:'one',arguments:'SECRET'}],['b',{runId:'two'}],['foreign',{runId:'foreign'}]]);
  const view=companionView(state,[{botId:'b',status:'running',prompt:'SECRET'}],live,approvals,new Map());
  assert.deepEqual(view.activity,{activeCount:2,waitingCount:2,taskCount:0});
  assert.equal(view.presence.status,'waiting');
  const withTasks=companionView(state,[{botId:'a',status:'running'},{botId:'a',status:'queued'}],live,approvals,new Map());
  assert.deepEqual(withTasks.activity,{activeCount:4,waitingCount:2,taskCount:2});
  assert(!JSON.stringify(view).includes('SECRET'));
  a.abort();b.abort();assert.equal(companionView(state,[],live,approvals,new Map()).activity.waitingCount,0);
  assert.equal(companionView(null,[],new Map(),new Map(),new Map()).bot,null);
});

test('dock/expand IPC is sender-restricted, validated, persistent and survives display removal',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-dock-')),handles=new Map(),screen=new EventEmitter();
  let displays=[{workArea:{x:-1200,y:0,width:1200,height:800}}];screen.getAllDisplays=()=>displays;
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  const options={dir,root:'/app',BrowserWindow:Window,screen,ipcMain:{handle:(name,fn)=>handles.set(name,fn)},getView:()=>({bot:{id:'a'}}),openMain:()=>{},changed:()=>{}};
  let pet,restored;
  try{
    pet=new DesktopCompanion(options);pet.setEnabled(true);
    const event={sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame};
    const dock=handles.get('companion:pet-dock'),expand=handles.get('companion:pet-expand');
    for(const fn of [dock,expand])assert.throws(()=>fn({sender:{}},'left'),/拒绝/);
    assert.throws(()=>dock({...event,senderFrame:{}},'left'),/拒绝/);
    assert.throws(()=>dock(event,'constructor'),/无效/);assert.throws(()=>expand(event,'true'),/布尔/);
    assert.equal(dock(event,'left').layout.orientation,'vertical');
    assert.equal(pet.window.getBounds().x,-1200);
    const compact={...pet.window.getBounds()};
    expand(event,true);expand(event,false);assert.deepEqual(pet.window.getBounds(),compact);
    assert.equal(expand(event,true).layout.expanded,true);
    assert.equal(pet.window.getBounds().width,300);
    displays=[{workArea:{x:0,y:40,width:1000,height:700}}];screen.emit('display-removed');
    assert.equal(pet.window.getBounds().x,0);assert(pet.window.getBounds().y>=40);
    // Native movement away from an edge must release docking after settling.
    pet.window.setBounds({x:350,y:250,width:300,height:360});
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal(pet.view().layout.edge,'free');
    pet.setDock('bottom');pet.dispose();
    const persisted=JSON.parse(fs.readFileSync(path.join(dir,'companion-window.json')));
    assert.equal(persisted.edge,'bottom');assert.equal(Object.hasOwn(persisted,'expanded'),false);
    assert.equal(screen.listenerCount('display-removed'),0);
    restored=new DesktopCompanion(options);restored.restore();
    assert.equal(restored.view().layout.edge,'bottom');assert.equal(restored.view().layout.expanded,false);
    assert.equal(restored.window.getBounds().y+restored.window.getBounds().height,740);
    const old={...restored.window.getBounds()},setBounds=restored.window.setBounds;
    restored.window.setBounds=()=>{throw Error('native bounds rejected');};
    assert.throws(()=>restored.setDock('right'),/native bounds/);
    assert.equal(restored.view().layout.edge,'bottom');assert.deepEqual(restored.window.getBounds(),old);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'companion-window.json'))).edge,'bottom');
    assert.throws(()=>restored.setExpanded(true),/native bounds/);
    assert.equal(restored.view().layout.expanded,false);assert.deepEqual(restored.window.getBounds(),old);
    restored.window.setBounds=setBounds;
    restored.persist=()=>{throw Error('disk full');};
    assert.throws(()=>restored.setDock('left'),/disk full/);
    assert.equal(restored.view().layout.edge,'bottom');assert.deepEqual(restored.window.getBounds(),old);
  }finally{pet?.dispose();restored?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('pinned desktop pet overrides activeId and persists pinned botId and avatar across restarts',()=>{
  const state={activeId:'a',primaryBotId:'a',bots:[
    {id:'a',name:'HarvisBrain',avatar:'orbit'},
    {id:'b',name:'平台运维 Bot',avatar:'orbit'},
    {id:'c',name:'DeepSeek',avatar:'agent-deepseek'}
  ]};
  const pinnedView=companionView(state,[],new Map(),new Map(),new Map(),{botId:'b',avatar:'pal-tuantuan'});
  assert.equal(pinnedView.bot.id,'b');
  assert.equal(pinnedView.bot.name,'平台运维 Bot');
  assert.equal(pinnedView.bot.avatar,'pal-tuantuan');
  const agentPinned=companionView(state,[],new Map(),new Map(),new Map(),{botId:'c',avatar:'pal-mochi'});
  assert.equal(agentPinned.bot.id,'c');
  assert.equal(agentPinned.bot.avatar,'pal-mochi');

  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-pin-'));
  const handles=new Map();
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet,restored;
  try{
    const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:800}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.botId?{botId:pet.botId,avatar:pet.botAvatar}:null),openMain:()=>{},changed:()=>{}};
    pet=new DesktopCompanion(options);
    const status=pet.setEnabled(true,{botId:'b',avatar:'pal-tuantuan'});
    assert.equal(status.enabled,true);assert.equal(status.botId,'b');assert.equal(status.botAvatar,'pal-tuantuan');
    assert.equal(pet.view().bot.id,'b');assert.equal(pet.view().bot.avatar,'pal-tuantuan');
    pet.dispose();
    restored=new DesktopCompanion({...options,getView:()=>companionView(state,[],new Map(),new Map(),new Map(),restored?.botId?{botId:restored.botId,avatar:restored.botAvatar}:null)});
    restored.restore();
    assert.equal(restored.status().botId,'b');assert.equal(restored.status().botAvatar,'pal-tuantuan');
    assert.equal(restored.view().bot.id,'b');assert.equal(restored.view().bot.avatar,'pal-tuantuan');
    const unpinned=restored.setEnabled(false,null);
    assert.equal(unpinned.enabled,false);assert.equal(Object.hasOwn(unpinned,'botId'),false);
  }finally{pet?.dispose();restored?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('dual pinned desktop pets persist companion identity, handle voice receipts and unpin individually',async ()=>{
  const state={activeId:'a',primaryBotId:'a',bots:[
    {id:'a',name:'HarvisBrain',avatar:'pal-tuantuan'},
    {id:'b',name:'长期任务 Codex',avatar:'pal-ghost'},
    {id:'c',name:'DeepSeek',avatar:'pal-peek'}
  ]};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-dual-'));
  const handles=new Map();
  let openedBot=null;
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet;
  try{
    pet=new DesktopCompanion({dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:800}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.pinnedConfig()),openMain:id=>{openedBot=id;},changed:()=>{}});
    pet.setEnabled(true,{botId:'a',avatar:'pal-tuantuan',action:'pin'});
    const s2=pet.setEnabled(true,{botId:'b',avatar:'pal-ghost',action:'pin'});
    assert.deepEqual(s2.pinnedBotIds,['a','b']);
    assert.equal(pet.view().bot.id,'a');
    assert.equal(pet.view().secondaryBot.id,'b');
    assert.equal(pet.view().secondaryBot.avatar,'pal-ghost');
    const attentionFn=handles.get('companion:pet-attention');
    assert(typeof attentionFn==='function');
    assert.throws(()=>attentionFn({sender:{}},'stroke'),/拒绝/);
    attentionFn({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame},'stroke');
    assert.equal(pet.viewForSlot('primary').attention?.action,'stroke');
    assert.equal(pet.viewForSlot('primary').attention?.slot,'primary');
    assert.equal(pet.viewForSlot('secondary').attention?.action,'stroke');
    assert.equal(pet.viewForSlot('secondary').attention?.slot,'primary');
    handles.get('companion:pet-open')({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame},'b');
    assert.equal(openedBot,'b');
    const openVoice = handles.get('companion:meeting-voice-call');
    const sender = {sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame};
    assert.deepEqual(await openVoice(sender,'a'), {ok:false,code:'VOICE_WINDOW_NOT_READY'});
    assert.equal(openedBot,'b');
    pet.openVoiceCall = botId => ({ok:true,botId});
    assert.deepEqual(await openVoice(sender,'a'), {ok:true,botId:'a'});
    const s3=pet.setEnabled(true,{botId:'a',action:'unpin'});
    assert.equal(s3.enabled,true);
    assert.deepEqual(s3.pinnedBotIds,['b']);
    assert.equal(pet.view().bot.id,'b');
    assert.equal(pet.view().secondaryBot,null);
    const s4=pet.setEnabled(true,{botId:'b',action:'unpin'});
    assert.equal(s4.enabled,false);
  }finally{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('multi-pet concurrency supports 3+ desktop pets and one-click recall all',()=>{
  const state={activeId:'a',primaryBotId:'a',bots:[
    {id:'a',name:'HarvisBrain',avatar:'pal-opcat'},
    {id:'b',name:'长期任务 Codex',avatar:'pal-cat-ginger'},
    {id:'c',name:'DeepSeek',avatar:'pal-dog-shiba'},
    {id:'d',name:'果蔬伙伴',avatar:'pal-strawberry'}
  ]};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-multi-'));
  const handles=new Map();
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet,restored;
  try{
    const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1600,height:900}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.pinnedConfig()),openMain:()=>{},changed:()=>{}};
    pet=new DesktopCompanion(options);

    // Pin 4 pets
    pet.setEnabled(true,{botId:'a',avatar:'pal-opcat',action:'pin'});
    pet.setEnabled(true,{botId:'b',avatar:'pal-cat-ginger',action:'pin'});
    pet.setEnabled(true,{botId:'c',avatar:'pal-dog-shiba',action:'pin'});
    const s4=pet.setEnabled(true,{botId:'d',avatar:'pal-strawberry',action:'pin'});

    assert.equal(s4.enabled,true);
    assert.deepEqual(s4.pinnedBotIds,['a','b','c','d']);
    assert.equal(pet.petWindows.size,4);
    assert(pet.petWindows.has('primary'));
    assert(pet.petWindows.has('secondary'));
    assert(pet.petWindows.has('slot-2'));
    assert(pet.petWindows.has('slot-3'));

    const baseView=pet.getView();
    assert.equal(baseView.pets.length,4);
    assert.equal(baseView.pets[0].bot.avatar,'pal-opcat');
    assert.equal(baseView.pets[1].bot.avatar,'pal-cat-ginger');
    assert.equal(baseView.pets[2].bot.avatar,'pal-dog-shiba');
    assert.equal(baseView.pets[3].bot.avatar,'pal-strawberry');

    // Test slot views
    const slot2View=pet.viewForSlot('slot-2');
    assert.equal(slot2View.slot,'slot-2');
    assert.equal(slot2View.bot.id,'c');
    assert.equal(slot2View.bot.avatar,'pal-dog-shiba');

    // Test recallAll() via IPC companion:pet-recall-all
    const recallFn=handles.get('companion:pet-recall-all');
    assert(typeof recallFn==='function');
    const recallResult=recallFn({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame});
    assert.equal(recallResult.enabled,false);
    assert.equal(pet.enabled,false);
    assert.equal(pet.petWindows.size,0);

    // Verify pinned pets retained in saved storage after recall
    pet.dispose();
    restored=new DesktopCompanion({...options,getView:()=>companionView(state,[],new Map(),new Map(),new Map(),restored?.pinnedConfig())});
    assert.equal(restored.status().enabled,false);
    assert.deepEqual(restored.status().pinnedBotIds,['a','b','c','d']);

    // Re-summon all pinned pets with one click
    const reSummon=restored.setEnabled(true);
    assert.equal(reSummon.enabled,true);
    assert.deepEqual(reSummon.pinnedBotIds,['a','b','c','d']);
    assert.equal(restored.petWindows.size,4);
  }finally{pet?.dispose();restored?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('batch pinnedBots replaces the pet set atomically, preserves order and survives restart',()=>{
  const state={activeId:'main',primaryBotId:'main',bots:[
    {id:'main',name:'MainBot',avatar:'orbit'},
    {id:'worker',name:'Worker',avatar:'peek'},
    {id:'spare',name:'Spare',avatar:'pal-clawd'}
  ]};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-batch-'));
  const handles=new Map();
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet,restored;
  try{
    const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1600,height:900}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),(pet||restored)?.pinnedConfig()),openMain:()=>{},changed:()=>{}};
    pet=new DesktopCompanion(options);
    const pinned=[{botId:'spare',avatar:'pal-clawd'},{botId:'main',avatar:'orbit'},{botId:'worker',avatar:'peek'}];
    const status=pet.setEnabled(true,{pinnedBots:pinned,singleOnly:false});
    assert.equal(status.enabled,true);
    assert.deepEqual(status.pinnedBotIds,['spare','main','worker']);
    assert.equal(pet.petWindows.size,3);
    assert.deepEqual(pet.getView().pets.map(item=>item.bot.id),['spare','main','worker']);

    const tooMany=Array.from({length:33},(_,index)=>({botId:'limit-'+index,avatar:'orbit'}));
    assert.throws(()=>pet.setEnabled(false,{pinnedBots:tooMany}),error=>error.code==='COMPANION_PIN_LIMIT'&&/32/.test(error.message));
    assert.equal(pet.enabled,true,'an over-limit batch cannot disable or partially replace the current set');
    assert.deepEqual(pet.status().pinnedBotIds,['spare','main','worker']);
    pet.dispose();pet=null;
    restored=new DesktopCompanion(options);
    restored.restore();
    assert.deepEqual(restored.status().pinnedBotIds,['spare','main','worker'],'batch order persists through restart');
    assert.equal(restored.petWindows.size,3);
    const deduped=[...Array.from({length:32},(_,index)=>({botId:'limit-'+index,avatar:'orbit'})),{botId:'limit-0',avatar:'orbit'}];
    assert.equal(restored.setEnabled(true,{pinnedBots:deduped}).pinnedBotIds.length,32,'duplicate pins do not consume the limit');
  }finally{pet?.dispose();restored?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('setPinned supports multiple avatars on same bot and specific unpin',()=>{
  const state={activeId:'main',primaryBotId:'main',bots:[
    {id:'main',name:'MainBot',avatar:'orbit'}
  ]};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-samebot-'));
  const handles=new Map();
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet;
  try{
    const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1600,height:900}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.pinnedConfig()),openMain:()=>{},changed:()=>{}};
    pet=new DesktopCompanion(options);

    // Pin three different cat avatars to the same bot
    pet.setPinned({botId:'main',avatar:'pal-opcat'});
    pet.setPinned({botId:'main',avatar:'pal-cat-ginger'});
    pet.setPinned({botId:'main',avatar:'pal-cat-calico'});

    assert.equal(pet.pinnedBots.length,3);
    assert.equal(pet.petWindows.size,3);
    const view=pet.getView();
    assert.equal(view.pets.length,3);
    assert.equal(view.pets[0].bot.avatar,'pal-opcat');
    assert.equal(view.pets[1].bot.avatar,'pal-cat-ginger');
    assert.equal(view.pets[2].bot.avatar,'pal-cat-calico');

    // Unpin specific avatar
    pet.setPinned(null,{botId:'main',avatar:'pal-cat-ginger'});
    assert.equal(pet.pinnedBots.length,2);
    const viewAfter=pet.getView();
    assert.equal(viewAfter.pets.length,2);
    assert.equal(viewAfter.pets[0].bot.avatar,'pal-opcat');
    assert.equal(viewAfter.pets[1].bot.avatar,'pal-cat-calico');

    // recallAll closes all
    pet.recallAll();
    assert.equal(pet.enabled,false);
    assert.equal(pet.petWindows.size,0);
  }finally{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('AI pals companion series (Clawd, DeepSeek, ChatGPT, Grok, etc.) pin concurrently and skin registry attributes upstream source',()=>{
  const ai=require('../renderer/openbot-ai-characters');
  assert.equal(ai.characters.length,7);
  assert.equal(ai.characters[0].id,'clawd');
  assert.match(ai.characters[0].attribution,/Anthropic/);

  // Verify Clawd sprite decoding and animation clips
  const clip=ai.getClawdClip('Swaying');
  assert.ok(clip);
  assert.equal(clip.frames.length,49);
  assert.equal(clip.palette.length,2);
  const laptop=ai.getClawdClip('Laptop');
  assert.ok(laptop);
  assert.equal(laptop.frames.length,43);

  // Verify all AI SVG outputs
  for(const c of ai.characters){
    const svg=ai.svg(c.id,{size:128,state:'idle'});
    assert.ok(svg.startsWith('<svg'));
    assert.ok(svg.includes('ob-ai-avatar'));
  }

  // Verify DSH skin registry contains openbot.skin.ai-pals with attribution
  const registry=require('../renderer/openbot-skin-registry');
  const packs=registry.listSkinPacks();
  const aiPack=packs.find(p=>p.id==='openbot.skin.ai-pals');
  assert.ok(aiPack);
  assert.equal(aiPack.seriesId,'ai-pals');
  assert.equal(aiPack.defaultCharacterId,'clawd');
  assert.match(aiPack.attribution,/Anthropic.*OpenAI.*DeepSeek/i);
  assert.match(aiPack.author.url,/agent-hud-open/);

  // Verify concurrent multi-pet pinning with Clawd, DeepWhale and Sparky
  const state={activeId:'c1',primaryBotId:'c1',bots:[
    {id:'c1',name:'Claude',avatar:'agent-claude'},
    {id:'c2',name:'DeepSeek',avatar:'agent-deepseek'},
    {id:'c3',name:'ChatGPT',avatar:'agent-openai'}
  ]};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-aipals-'));
  const handles=new Map();
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet;
  try{
    const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1600,height:900}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},
      getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.pinnedConfig()),openMain:()=>{},changed:()=>{}};
    pet=new DesktopCompanion(options);

    pet.setPinned({botId:'c1',avatar:'pal-clawd'});
    pet.setPinned({botId:'c2',avatar:'pal-deepseek-whale'});
    pet.setPinned({botId:'c3',avatar:'pal-openai-spark'});

    assert.equal(pet.pinnedBots.length,3);
    assert.equal(pet.petWindows.size,3);
    const view=pet.getView();
    assert.equal(view.pets.length,3);
    assert.equal(view.pets[0].bot.avatar,'pal-clawd');
    assert.equal(view.pets[1].bot.avatar,'pal-deepseek-whale');
    assert.equal(view.pets[2].bot.avatar,'pal-openai-spark');
  }finally{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('multi-pet chase, roughhousing and file feeding IPC interactions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-chase-test-'));
  const state = {
    bots: [
      { id: 'b1', name: 'Clawd', avatar: 'pal-clawd' },
      { id: 'b2', name: 'DeepSeek', avatar: 'pal-deepseek-whale' },
      { id: 'b3', name: 'ChatGPT', avatar: 'pal-openai-spark' }
    ],
    companionMode: 'natural'
  };
  const handles = new Map();
  class Window extends EventEmitter {
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let fedRecord = null;
  let pet;
  try {
    const options = {
      dir,
      root: '/app',
      BrowserWindow: Window,
      screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1600, height: 900 } }] },
      ipcMain: { handle: (name, fn) => handles.set(name, fn) },
      onFeedFile: (slot, data) => { fedRecord = { slot, data }; return { ok: true }; },
      getView: () => companionView(state, [], new Map(), new Map(), new Map(), pet?.pinnedConfig()),
      openMain: () => {},
      changed: () => {}
    };
    pet = new DesktopCompanion(options);
    pet.setPinned({ botId: 'b1', avatar: 'pal-clawd' });
    pet.setPinned({ botId: 'b2', avatar: 'pal-deepseek-whale' });

    assert.equal(pet.petWindows.size, 2);

    // 1. Test triggerChase
    const chaseRes = pet.triggerChase();
    assert.equal(chaseRes.ok, true);
    assert.equal(pet.socialPhase, 'chase');

    // Run social director step in chase mode
    pet.stepSocialDirector(pet.getView());
    assert.equal(pet.socialScene, 'chase');

    // 2. Test pet-feed-file IPC handler
    const feedHandler = handles.get('companion:pet-feed-file');
    assert.ok(typeof feedHandler === 'function');
    const fakeEvent = {
      sender: pet.petWindows.get('primary').webContents,
      senderFrame: pet.petWindows.get('primary').webContents.mainFrame
    };
    const res = await feedHandler(fakeEvent, { botId: 'b1', name: 'report.txt', size: 1024 });
    assert.equal(res.ok, true);
    assert.deepEqual(fedRecord, {
      slot: 'primary',
      data: { botId: 'b1', name: 'report.txt', size: 1024 }
    });

    // 3. Test pet-trigger-chase IPC handler
    const triggerHandler = handles.get('companion:pet-trigger-chase');
    assert.ok(typeof triggerHandler === 'function');
    const triggerRes = await triggerHandler(fakeEvent);
    assert.equal(triggerRes.ok, true);
    assert.equal(triggerRes.phase, 'chase');
  } finally {
    pet?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
