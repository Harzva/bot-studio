'use strict';
const path = require('node:path');
const {readJson,writeJson} = require('./persistence');
const {summarize} = require('../renderer/openbot-presence');
const {normalizeMode} = require('../renderer/openbot-companion');
const {characters} = require('../renderer/openbot-characters');
const {ids:agentAvatarIds,artworkFor} = require('../renderer/openbot-agent-avatars');
const FAMILY_IDS = characters.map(c=>'pal-'+c.id);
const AVATARS = new Set(['orbit','sprout','pebble','wink','luma','nook','peek',...FAMILY_IDS,...agentAvatarIds]);
function projectedSidebarAvatar(bots, targetBot) {
  const raw = targetBot && AVATARS.has(targetBot.avatar) ? targetBot.avatar : 'orbit';
  if (!targetBot || !Array.isArray(bots) || bots.length < 2) return raw;
  const usedArt = new Set();
  const ordered = bots.slice().sort((a,b)=>(a.createdAt||0)-(b.createdAt||0)||(a.id<b.id?-1:a.id>b.id?1:0));
  let resolved = raw;
  for (const b of ordered) {
    const bRaw = AVATARS.has(b.avatar) ? b.avatar : 'orbit';
    let shown = typeof artworkFor === 'function' ? artworkFor(bRaw) : bRaw;
    let actual = bRaw;
    if (usedArt.has(shown) && b.avatarChoice !== 'manual') {
      const free = FAMILY_IDS.find(id => !usedArt.has(typeof artworkFor === 'function' ? artworkFor(id) : id));
      if (free) { actual = free; shown = typeof artworkFor === 'function' ? artworkFor(free) : free; }
    }
    usedArt.add(shown);
    if (b.id === targetBot.id) resolved = actual;
  }
  return resolved;
}
const EDGES = new Set(['free','top','bottom','left','right']);
const SNAP_DISTANCE = 28;
function petSize(edge, expanded) {
  const vertical = edge === 'left' || edge === 'right';
  return vertical ? {width:expanded?300:180,height:expanded?360:264} : {width:400,height:expanded?280:148};
}
function workArea(bounds, displays) {
  const areas = displays.map(d=>d.workArea).filter(a=>a && a.width>0 && a.height>0);
  if (!areas.length) return {x:0,y:0,width:1280,height:800};
  if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) return areas[0];
  const width=Number.isFinite(bounds.width)?bounds.width:400, height=Number.isFinite(bounds.height)?bounds.height:148;
  return areas.find(a=>bounds.x+width>a.x && bounds.x<a.x+a.width && bounds.y+height>a.y && bounds.y<a.y+a.height) || areas[0];
}
function clampBounds(bounds, displays, size=petSize('free',false)) {
  const area=workArea(bounds,displays), width=Math.min(size.width,area.width), height=Math.min(size.height,area.height);
  const valid=bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
  return {width,height,
    x:Math.round(Math.max(area.x,Math.min(valid?bounds.x:area.x+area.width-width-24,area.x+area.width-width))),
    y:Math.round(Math.max(area.y,Math.min(valid?bounds.y:area.y+area.height-height-24,area.y+area.height-height)))};
}
function dockBounds(bounds, displays, edge='free', expanded=false) {
  const area=workArea(bounds,displays), size=petSize(edge,expanded);
  const next=clampBounds(bounds,displays,size);
  if(edge==='left')next.x=area.x;
  if(edge==='right')next.x=area.x+area.width-next.width;
  if(edge==='top')next.y=area.y;
  if(edge==='bottom')next.y=area.y+area.height-next.height;
  return next;
}
function nearestEdge(bounds, displays) {
  const a=workArea(bounds,displays);
  const distances=[['left',Math.abs(bounds.x-a.x)],['right',Math.abs(bounds.x+bounds.width-a.x-a.width)],['top',Math.abs(bounds.y-a.y)],['bottom',Math.abs(bounds.y+bounds.height-a.y-a.height)]];
  distances.sort((a,b)=>a[1]-b[1]);
  return distances[0][1]<=SNAP_DISTANCE ? distances[0][0] : 'free';
}
function sameBounds(a,b){return a && b && ['x','y','width','height'].every(k=>a[k]===b[k]);}

function normalizePinnedBots(list, fallbackBotId, fallbackAvatar) {
  const out = [], seen = new Set();
  const items = Array.isArray(list) ? list : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const botId = typeof item.botId === 'string' && item.botId ? item.botId : null;
    if (!botId || seen.has(botId)) continue;
    seen.add(botId);
    const avatar = typeof item.avatar === 'string' && AVATARS.has(item.avatar) ? item.avatar : null;
    out.push(avatar ? { botId, avatar } : { botId });
  }
  if (!out.length && typeof fallbackBotId === 'string' && fallbackBotId) {
    const avatar = typeof fallbackAvatar === 'string' && AVATARS.has(fallbackAvatar) ? fallbackAvatar : null;
    out.push(avatar ? { botId: fallbackBotId, avatar } : { botId: fallbackBotId });
  }
  return out.slice(-2);
}

function summarizeCompanionBot(bot, bots, tasks, live, approvals, outcomes, pinnedBotId, pinnedAvatar) {
  const runs=Array.from(live.entries()).filter(([,c])=>c.botId===bot.id && !c.signal.aborted);
  const waitingRuns=new Set(runs.filter(([,c])=>c.companionWaiting).map(([id])=>id));
  for(const approval of approvals.values())if(runs.some(([id])=>id===approval.runId))waitingRuns.add(approval.runId);
  const pending=runs.length?{id:runs[0][0],text:runs.some(([,c])=>c.companionReceived)?' ':''}:null;
  const presence=summarize(bot.id,{tasks,pending,approvals:waitingRuns.size?[{state:'pending'}]:[],outcome:outcomes.get(bot.id)});
  // Several live turns can belong to the selected Bot. The existing summary uses one
  // representative turn; retain its semantics while avoiding a single-turn undercount.
  presence.activeCount+=Math.max(0,runs.length-1);
  const activity={activeCount:presence.activeCount,waitingCount:waitingRuns.size,taskCount:tasks.filter(t=>t && t.botId===bot.id && ['running','queued'].includes(t.status)).length};
  const fallbackAvatar=projectedSidebarAvatar(bots,bot);
  const effectiveAvatar=(bot.id===pinnedBotId&&pinnedAvatar&&AVATARS.has(pinnedAvatar)&&(bot.avatarChoice!=='manual'||String(bot.avatar||'').startsWith('agent-')))?pinnedAvatar:fallbackAvatar;
  return {
    bot:{id:bot.id,name:String(bot.name||'OpenBot').slice(0,60),avatar:effectiveAvatar,color:/^#[0-9a-f]{6}$/i.test(bot.color)?bot.color:'#5b8cff'},
    presence,
    activity
  };
}

// Explicit projection: never send messages, credentials, files or task arguments.
function companionView(state, tasks, live, approvals, outcomes, pinned) {
  state=state||{};tasks=tasks||[];
  const bots=state.bots||[];
  const pinnedList=pinned&&typeof pinned==='object'&&Array.isArray(pinned.pinnedBots)?normalizePinnedBots(pinned.pinnedBots):[];
  const pinnedBotId=typeof pinned==='string'?pinned:(pinned&&typeof pinned.botId==='string'?pinned.botId:(pinnedList[0]?.botId||null));
  const pinnedAvatar=pinned&&typeof pinned==='object'&&typeof pinned.avatar==='string'?pinned.avatar:(pinnedList[0]?.avatar||null);
  const bot=(pinnedBotId&&bots.find(b=>b.id===pinnedBotId))||bots.find(b=>b.id===state.activeId)||bots.find(b=>b.id===state.primaryBotId)||bots[0];
  if(!bot)return {bot:null,secondaryBot:null,presence:{status:'idle',label:'先认识一个伙伴',activeCount:0},activity:{activeCount:0,waitingCount:0,taskCount:0},mode:normalizeMode(state.companionMode)};
  const primary=summarizeCompanionBot(bot,bots,tasks,live,approvals,outcomes,pinnedBotId,pinnedAvatar);
  let secondEntry=pinnedList.find(item=>item.botId!==bot.id)||null;
  if(!secondEntry&&pinned&&typeof pinned==='object'&&typeof pinned.secondaryBotId==='string'&&pinned.secondaryBotId!==bot.id){
    secondEntry={botId:pinned.secondaryBotId,avatar:typeof pinned.secondaryAvatar==='string'?pinned.secondaryAvatar:null};
  }
  let secondBot=secondEntry?bots.find(b=>b.id===secondEntry.botId&&b.id!==bot.id):null;
  if(!secondBot&&pinned&&typeof pinned==='object'&&pinned.dual===true&&!pinned.singleOnly&&bots.length>=2){
    secondBot=bots.find(b=>b.id!==bot.id&&b.id===state.activeId)
      ||bots.find(b=>b.id!==bot.id&&typeof b.avatar==='string'&&b.avatar.startsWith('pal-'))
      ||bots.find(b=>b.id!==bot.id)||null;
    if(secondBot)secondEntry={botId:secondBot.id,avatar:null};
  }
  let secondaryBot=null;
  if(secondBot){
    const secondSummary=summarizeCompanionBot(secondBot,bots,tasks,live,approvals,outcomes,secondEntry?.botId||secondBot.id,secondEntry?.avatar||null);
    secondaryBot={...secondSummary.bot,status:secondSummary.presence.status,label:secondSummary.presence.label};
  }
  return {bot:primary.bot,secondaryBot,presence:primary.presence,activity:primary.activity,mode:normalizeMode(state.companionMode)};
}

class DesktopCompanion {
  constructor(options) {
    Object.assign(this,options);
    this.file=path.join(this.dir,'companion-window.json');
    const saved=readJson(this.file,{},v=>v && typeof v==='object' && !Array.isArray(v)).value;
    this.enabled=saved.enabled===true;this.bounds=saved.bounds;this.compactBounds=null;this.edge=EDGES.has(saved.edge)?saved.edge:'free';this.expanded=false;
    this.botId=typeof saved.botId==='string'&&saved.botId?saved.botId:null;
    this.botAvatar=typeof saved.botAvatar==='string'&&AVATARS.has(saved.botAvatar)?saved.botAvatar:null;
    this.pinnedBots=normalizePinnedBots(saved.pinnedBots,this.botId,this.botAvatar);
    if(this.pinnedBots.length&&!this.botId){this.botId=this.pinnedBots[0].botId;this.botAvatar=this.pinnedBots[0].avatar||null;}
    this.singleOnly=saved.singleOnly===true;
    this.window=null;this.disposing=false;this.signature='';
    const handle=(channel,fn)=>this.ipcMain.handle(channel,(event,...args)=>{
      if(!this.window||this.window.isDestroyed()||event.sender!==this.window.webContents||
        (event.senderFrame&&event.senderFrame!==this.window.webContents.mainFrame))throw new Error('拒绝非伙伴窗口的请求');
      return fn(...args);
    });
    handle('companion:pet-state',()=>this.view());
    handle('companion:pet-open',requestedBotId=>{
      const view=this.getView();
      const targetId=(typeof requestedBotId==='string'&&requestedBotId&&(view.bot?.id===requestedBotId||view.secondaryBot?.id===requestedBotId))
        ?requestedBotId:(view.bot&&view.bot.id);
      this.openMain(targetId);
      return {ok:true};
    });
    handle('companion:pet-hide',()=>this.setEnabled(false));
    handle('companion:pet-dock',edge=>this.setDock(edge));
    handle('companion:pet-expand',expanded=>this.setExpanded(expanded));
    handle('companion:pet-move',(dx,dy)=>this.moveBy(dx,dy));
    this.displayChanged=()=>{
      if(this.compactBounds)this.compactBounds=dockBounds(this.compactBounds,this.screen.getAllDisplays(),this.edge,false);
      if(this.window&&!this.window.isDestroyed())this.applyLayout(this.compactBounds||this.bounds);
    };
    for(const event of ['display-added','display-removed','display-metrics-changed'])this.screen.on?.(event,this.displayChanged);
  }
  pinnedConfig(){
    return {
      ...(this.botId?{botId:this.botId}:{}),
      ...(this.botAvatar?{avatar:this.botAvatar}:{}),
      ...(this.pinnedBots.length?{pinnedBots:this.pinnedBots.map(item=>({...item}))}:{}),
      singleOnly:this.singleOnly===true,
      dual:true
    };
  }
  status(){
    return {
      enabled:this.enabled,
      available:true,
      ...(this.botId?{botId:this.botId}:{}),
      ...(this.botAvatar?{botAvatar:this.botAvatar}:{}),
      ...(this.pinnedBots.length?{pinnedBots:this.pinnedBots.map(item=>({...item})),pinnedBotIds:this.pinnedBots.map(item=>item.botId)}:{}),
      ...(this.singleOnly?{singleOnly:true}:{})
    };
  }
  view(){return {...this.getView(),layout:{edge:this.edge,expanded:this.expanded,orientation:['left','right'].includes(this.edge)?'vertical':'horizontal'}};}
  persist(){
    writeJson(this.file,{
      enabled:this.enabled,
      bounds:this.compactBounds||this.bounds,
      edge:this.edge,
      ...(this.botId?{botId:this.botId}:{}),
      ...(this.botAvatar?{botAvatar:this.botAvatar}:{}),
      ...(this.pinnedBots.length?{pinnedBots:this.pinnedBots}:{}),
      ...(this.singleOnly?{singleOnly:true}:{})
    });
  }
  restore(){if(this.enabled)this.create();}
  moveBy(dx,dy){
    if(!Number.isFinite(dx)||!Number.isFinite(dy))return {ok:false};
    if(!this.window||this.window.isDestroyed())return {ok:false};
    const current=this.window.getBounds();
    const x=Math.round(current.x+dx),y=Math.round(current.y+dy);
    if(typeof this.window.setPosition==='function')this.window.setPosition(x,y);
    else this.window.setBounds({...current,x,y});
    return {ok:true};
  }
  applyLayout(bounds){
    this.bounds=dockBounds(bounds,this.screen.getAllDisplays(),this.edge,this.expanded);
    if(this.window&&!this.window.isDestroyed()&&!sameBounds(this.window.getBounds(),this.bounds))this.window.setBounds(this.bounds);
    this.refresh();
  }
  setDock(edge){
    if(!EDGES.has(edge))throw new Error('无效的停靠方向');
    const previous={edge:this.edge,bounds:this.bounds,compactBounds:this.compactBounds};
    const bounds=this.compactBounds||(this.window&&!this.window.isDestroyed()?this.window.getBounds():this.bounds);
    this.edge=edge;
    this.compactBounds=this.expanded?dockBounds(bounds,this.screen.getAllDisplays(),edge,false):null;
    this.bounds=dockBounds(bounds,this.screen.getAllDisplays(),edge,this.expanded);
    // Persist before changing the native window so an IO failure leaves it unchanged.
    try{this.persist();}catch(error){Object.assign(this,previous);throw error;}
    try{this.applyLayout(this.bounds);}catch(error){
      Object.assign(this,previous);try{this.persist();}catch(_){}throw error;
    }
    return this.view();
  }
  setExpanded(expanded){
    if(typeof expanded!=='boolean')throw new Error('展开状态必须是布尔值');
    if(expanded!==this.expanded){
      const previous={expanded:this.expanded,bounds:this.bounds,compactBounds:this.compactBounds};
      const anchor=this.compactBounds||this.bounds;
      this.compactBounds=expanded?{...this.bounds}:null;this.expanded=expanded;
      try{this.applyLayout(anchor);}catch(error){Object.assign(this,previous);throw error;}
    }
    return this.view();
  }
  setEnabled(value,pin){
    if(typeof value!=='boolean')throw new Error('伙伴开关必须是布尔值');
    if(!value&&this.window&&!this.window.isDestroyed())this.bounds=dockBounds(this.compactBounds||this.window.getBounds(),this.screen.getAllDisplays(),this.edge,false);
    const previous={enabled:this.enabled,botId:this.botId,botAvatar:this.botAvatar,pinnedBots:this.pinnedBots.map(item=>({...item})),singleOnly:this.singleOnly};
    this.enabled=value;
    if(typeof pin==='string'){
      this.botId=pin||null;this.botAvatar=null;
      this.pinnedBots=pin?[{botId:pin}]:[];this.singleOnly=false;
    }else if(pin&&typeof pin==='object'){
      const targetId=typeof pin.botId==='string'&&pin.botId?pin.botId:null;
      const targetAvatar=typeof pin.avatar==='string'&&AVATARS.has(pin.avatar)?pin.avatar:null;
      if(pin.action==='pin'&&targetId){
        const entry=targetAvatar?{botId:targetId,avatar:targetAvatar}:{botId:targetId};
        const rest=this.pinnedBots.filter(item=>item.botId!==targetId);
        this.pinnedBots=[...rest,entry].slice(-2);
        this.botId=this.pinnedBots[0].botId;
        this.botAvatar=this.pinnedBots[0].avatar||null;
        this.singleOnly=false;
      }else if(pin.action==='unpin'&&targetId){
        this.pinnedBots=this.pinnedBots.filter(item=>item.botId!==targetId);
        if(this.pinnedBots.length){
          this.enabled=true;
          this.botId=this.pinnedBots[0].botId;
          this.botAvatar=this.pinnedBots[0].avatar||null;
          this.singleOnly=true;
        }else{
          this.enabled=false;
          this.botId=null;this.botAvatar=null;this.singleOnly=false;
        }
      }else if(Array.isArray(pin.pinnedBots)){
        this.pinnedBots=normalizePinnedBots(pin.pinnedBots);
        this.botId=this.pinnedBots[0]?.botId||null;
        this.botAvatar=this.pinnedBots[0]?.avatar||null;
        if(Object.hasOwn(pin,'singleOnly'))this.singleOnly=pin.singleOnly===true;
      }else{
        if(Object.hasOwn(pin,'botId'))this.botId=targetId;
        if(Object.hasOwn(pin,'avatar'))this.botAvatar=targetAvatar;
        if(Object.hasOwn(pin,'singleOnly'))this.singleOnly=pin.singleOnly===true;
        if(this.botId){
          const entry=this.botAvatar?{botId:this.botId,avatar:this.botAvatar}:{botId:this.botId};
          const others=this.pinnedBots.filter(item=>item.botId!==this.botId);
          this.pinnedBots=[entry,...others].slice(0,2);
        }else if(Object.hasOwn(pin,'botId')){
          this.pinnedBots=[];
        }
      }
    }else if(pin===null){
      this.botId=null;this.botAvatar=null;this.pinnedBots=[];this.singleOnly=false;
    }
    const nextEnabled=this.enabled;
    try{this.persist();}catch(e){Object.assign(this,previous);throw e;}
    try{if(nextEnabled){this.create();this.refresh();}else if(this.window&&!this.window.isDestroyed())this.window.destroy();}
    catch(e){Object.assign(this,previous);try{this.persist();}catch(_){}throw e;}
    this.changed(this.status());return this.status();
  }
  create(){
    if(this.window&&!this.window.isDestroyed()){this.window.showInactive();return;}
    this.expanded=false;this.compactBounds=null;this.bounds=dockBounds(this.bounds,this.screen.getAllDisplays(),this.edge,false);
    const w=new this.BrowserWindow({...this.bounds,title:this.language==='en'?'OpenBot Companion':'OpenBot 桌面伙伴',frame:false,transparent:true,backgroundColor:'#00000000',resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,alwaysOnTop:true,show:false,hasShadow:false,webPreferences:{preload:path.join(this.root,'src','companion-preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,partition:'openbot-desktop-companion'}});
    this.window=w;this.signature='';
    w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    w.webContents.on('will-navigate',e=>e.preventDefault());
    w.once('ready-to-show',()=>{if(this.enabled&&!w.isDestroyed())w.showInactive();});
    w.webContents.on('did-finish-load',()=>this.refresh());
    w.on('move',()=>{
      if(sameBounds(w.getBounds(),this.bounds))return;
      clearTimeout(this.moveTimer);
      this.moveTimer=setTimeout(()=>{
        if(w.isDestroyed()||sameBounds(w.getBounds(),this.bounds))return;
        const bounds=w.getBounds();this.compactBounds=null;this.edge=nearestEdge(bounds,this.screen.getAllDisplays());
        this.applyLayout(bounds);
        try{this.persist();}catch(_){}
      },350);
    });
    w.on('closed',()=>{
      clearInterval(this.timer);clearTimeout(this.moveTimer);this.window=null;
      if(this.enabled&&!this.disposing){this.enabled=false;try{this.persist();}catch(_){}this.changed(this.status());}
    });
    w.loadFile(path.join(this.root,'renderer','desktop-pet.html'),{query:{uiLanguage:this.language==='en'?'en':'zh-CN'}});
    this.timer=setInterval(()=>this.refresh(),750);this.timer.unref();
  }
  refresh(){
    if(!this.window||this.window.isDestroyed())return;
    const view=this.view(),key=JSON.stringify(view);
    if(key===this.signature)return;
    this.signature=key;this.window.webContents.send('companion:pet-update',view);
  }
  dispose(){
    if(this.window&&!this.window.isDestroyed()){this.bounds=dockBounds(this.compactBounds||this.window.getBounds(),this.screen.getAllDisplays(),this.edge,false);try{this.persist();}catch(_){}}
    this.disposing=true;clearInterval(this.timer);clearTimeout(this.moveTimer);
    for(const event of ['display-added','display-removed','display-metrics-changed'])this.screen.removeListener?.(event,this.displayChanged);
    if(this.window&&!this.window.isDestroyed())this.window.destroy();
  }
}
module.exports={DesktopCompanion,companionView,clampBounds,dockBounds,nearestEdge,petSize};
