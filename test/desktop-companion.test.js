'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {DesktopCompanion,companionView,clampBounds,dockBounds,nearestEdge,petSize}=require('../src/companion-window');
test('all thirty-eight family identities cross the desktop bridge, unknown IDs remain rejected',()=>{
  const {characters}=require('../renderer/openbot-characters');
  assert.equal(characters.length,38);
  for(const id of ['opcat','cat-ginger','cat-tuxedo','cat-calico','dog-shiba','dog-corgi'])assert.ok(characters.some(c=>c.id===id));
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

test('dual pinned desktop pets persist up to two pets, expose secondaryBot, and unpin individually',()=>{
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
    handles.get('companion:pet-open')({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame},'b');
    assert.equal(openedBot,'b');
    const s3=pet.setEnabled(true,{botId:'a',action:'unpin'});
    assert.equal(s3.enabled,true);
    assert.deepEqual(s3.pinnedBotIds,['b']);
    assert.equal(pet.view().bot.id,'b');
    assert.equal(pet.view().secondaryBot,null);
    const s4=pet.setEnabled(true,{botId:'b',action:'unpin'});
    assert.equal(s4.enabled,false);
  }finally{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('separate pet windows receive their own session and activity and reject another frame',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-window-scope-')),handles=new Map(),opened=[];
  const state={activeId:'a',primaryBotId:'a',bots:[{id:'a',name:'Alpha',avatar:'orbit'},{id:'b',name:'Beta',avatar:'peek'}]};
  const hints={a:{topic:'Alpha session',detail:'Alpha reply',messageCount:2},b:{topic:'Beta session',detail:'Beta reply',messageCount:5}};
  const live=new AbortController();live.botId='b';live.companionReceived=true;
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={...options};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}
    setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet;
  try{
    pet=new DesktopCompanion({dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:800}}]},
      ipcMain:{handle:(name,fn)=>handles.set(name,fn)},getView:()=>companionView(state,[{botId:'b',status:'running'}],new Map([['run-b',live]]),new Map(),new Map(),{...pet?.pinnedConfig(),sessionHints:hints}),
      openMain:id=>opened.push(id),changed:()=>{}});
    pet.setEnabled(true,{botId:'a',avatar:'orbit',action:'pin'});
    pet.setEnabled(true,{botId:'b',avatar:'peek',action:'pin'});
    assert.ok(pet.window);assert.ok(pet.secondaryWindow);assert.notEqual(pet.window,pet.secondaryWindow);
    const event=window=>({sender:window.webContents,senderFrame:window.webContents.mainFrame});
    const primary=event(pet.window),secondary=event(pet.secondaryWindow),snapshot=handles.get('companion:pet-state');
    assert.equal(snapshot(primary).slot,'primary');assert.equal(snapshot(primary).bot.id,'a');
    assert.deepEqual(snapshot(primary).bot.sessionHint,hints.a);assert.equal(snapshot(primary).activity.taskCount,0);
    assert.equal(snapshot(secondary).slot,'secondary');assert.equal(snapshot(secondary).bot.id,'b');
    assert.deepEqual(snapshot(secondary).bot.sessionHint,hints.b);assert.equal(snapshot(secondary).activity.taskCount,1);
    // The secondary Bot owns both the running task and the live reply.
    assert.equal(snapshot(secondary).presence.activeCount,2);assert.equal(snapshot(secondary).secondaryBot,null);
    assert.throws(()=>snapshot({...secondary,senderFrame:{}}),/拒绝/);
    const attention=handles.get('companion:pet-attention'),beforeAttention=Date.now();
    assert.equal(snapshot(primary).attention,null);
    assert.deepEqual(attention(secondary,'touch'),{ok:true});
    const gesture=snapshot(primary).attention;
    assert.equal(gesture.slot,'secondary');assert.equal(gesture.action,'touch');
    assert.ok(gesture.time>=beforeAttention&&gesture.time<=Date.now());
    assert.deepEqual(snapshot(secondary).attention,gesture);
    assert.throws(()=>attention({...secondary,senderFrame:{}},'drag'),/拒绝/);
    assert.throws(()=>attention({sender:{},senderFrame:{}},'touch'),/拒绝/);
    assert.deepEqual(snapshot(primary).attention,gesture);assert.deepEqual(opened,[]);
    handles.get('companion:pet-open')(secondary);assert.deepEqual(opened,['b']);
    handles.get('companion:pet-hide')(secondary);
    assert.deepEqual(pet.status().pinnedBotIds,['a']);assert.equal(pet.status().enabled,true);
    assert.equal(pet.secondaryWindow,null);assert.equal(snapshot(primary).bot.id,'a');
    assert.throws(()=>snapshot(secondary),/拒绝/);
    assert.throws(()=>attention(secondary,'touch'),/拒绝/);
    assert.deepEqual(snapshot(primary).attention,gesture);
  }finally{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});

test('pet social movement stays in the work area and yields to quiet mode, dragging and docking',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-pet-social-')),handles=new Map();
  const area={x:0,y:0,width:1200,height:800};
  const state={activeId:'a',primaryBotId:'a',companionMode:'natural',bots:[{id:'a',name:'Alpha',avatar:'orbit'},{id:'b',name:'Beta',avatar:'peek'}]};
  fs.writeFileSync(path.join(dir,'companion-window.json'),JSON.stringify({enabled:true,botId:'a',botAvatar:'orbit',
    bounds:{x:200,y:220,width:280,height:148},secondaryBounds:{x:700,y:220,width:280,height:148},edge:'free',secondaryEdge:'free',
    pinnedBots:[{botId:'a',avatar:'orbit'},{botId:'b',avatar:'peek'}]}));
  class Window extends EventEmitter{
    constructor(options){super();this.bounds={x:options.x,y:options.y,width:options.width,height:options.height};this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(){}showInactive(){}getBounds(){return this.bounds;}
    setPosition(x,y){this.bounds={...this.bounds,x,y};}setBounds(bounds){this.bounds={...bounds};this.emit('move');}destroy(){this.dead=true;this.emit('closed');}
  }
  let pet;
  t.after(()=>{pet?.dispose();fs.rmSync(dir,{recursive:true,force:true});});
  pet=new DesktopCompanion({dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:area}]},
    ipcMain:{handle:(name,fn)=>handles.set(name,fn)},getView:()=>companionView(state,[],new Map(),new Map(),new Map(),pet?.pinnedConfig()),openMain:()=>{},changed:()=>{}});
  pet.restore();
  const positions=()=>[pet.window,pet.secondaryWindow].map(w=>({...w.getBounds()}));
  const distance=()=>Math.abs(pet.window.getBounds().x-pet.secondaryWindow.getBounds().x);
  const beforeDistance=distance();pet.stepSocialDirector(pet.getView());assert.ok(distance()<beforeDistance);
  for(const b of positions()){assert.ok(b.x>=area.x&&b.y>=area.y);assert.ok(b.x+b.width<=area.width&&b.y+b.height<=area.height);}
  state.companionMode='quiet';const quiet=positions();pet.stepSocialDirector(pet.getView());assert.deepEqual(positions(),quiet);
  state.companionMode='natural';
  const event={sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame},move=handles.get('companion:pet-move');
  handles.get('companion:pet-dock')(event,'left');const docked=positions();
  pet.stepSocialDirector(pet.getView());assert.deepEqual(positions(),docked);
  assert.equal(move(event,20,0,false).ok,false);assert.deepEqual(positions(),docked);
  handles.get('companion:pet-dock')(event,'free');const manualBase=positions();
  assert.throws(()=>move({...event,senderFrame:{}},40,0,'move'),/拒绝/);assert.deepEqual(positions(),manualBase);
  assert.equal(move(event,40,0,'move').ok,true);const dragging=positions();
  pet.stepSocialDirector(pet.getView());assert.deepEqual(positions(),dragging);
  assert.equal(move(event,0,0,true).ok,true);const released=positions();
  pet.stepSocialDirector(pet.getView());assert.deepEqual(positions(),released);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'companion-window.json'))).bounds,released[0]);
});
