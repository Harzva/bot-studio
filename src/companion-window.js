'use strict';
const path = require('node:path');
const {readJson,writeJson} = require('./persistence');
const {summarize} = require('../renderer/openbot-presence');
const {normalizeMode} = require('../renderer/openbot-companion');
const {characters} = require('../renderer/openbot-characters');
const {ids:agentAvatarIds,artworkFor} = require('../renderer/openbot-agent-avatars');
const {ids:studioAvatarIds} = require('../renderer/openbot-studio-avatars');
const FAMILY_IDS = characters.map(c=>'pal-'+c.id);
const AVATARS = new Set(['orbit','sprout','pebble','wink','luma','nook','peek',...FAMILY_IDS,...agentAvatarIds,...studioAvatarIds]);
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
  return vertical ? {width:expanded?300:180,height:expanded?360:264} : {width:280,height:expanded?280:148};
}
function workArea(bounds, displays) {
  const areas = displays.map(d=>d.workArea).filter(a=>a && a.width>0 && a.height>0);
  if (!areas.length) return {x:0,y:0,width:1280,height:800};
  if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) return areas[0];
  const width=Number.isFinite(bounds.width)?bounds.width:280, height=Number.isFinite(bounds.height)?bounds.height:148;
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
function meetingSlotBounds(bounds, displays, edge='free') {
  const area=workArea(bounds,displays);
  const next=clampBounds(bounds,displays,{width:336,height:436});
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

function sanitizeSkinId(v) {
  return typeof v === 'string' && /^[a-z0-9_.-]{1,32}$/i.test(v.trim()) ? v.trim().toLowerCase() : null;
}
function sanitizePaletteId(v) {
  return typeof v === 'string' && /^(?:auto|moss|indigo|lilac|apricot|graphite|#[0-9a-f]{6})$/i.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function normalizePinnedBots(list, fallbackBotId, fallbackAvatar, limit = 32) {
  const out = [], seen = new Set();
  const items = Array.isArray(list) ? list : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const botId = typeof item.botId === 'string' && item.botId ? item.botId : null;
    if (!botId) continue;
    const avatar = typeof item.avatar === 'string' && AVATARS.has(item.avatar) ? item.avatar : null;
    const skin = sanitizeSkinId(item.skin);
    const palette = sanitizePaletteId(item.palette);
    const pinKey = item.pinId || (botId + (avatar ? (':' + avatar) : ''));
    if (seen.has(pinKey)) continue;
    seen.add(pinKey);
    const entry = avatar ? { botId, avatar } : { botId };
    if (skin && skin !== 'vector') entry.skin = skin;
    if (palette && palette !== 'auto') entry.palette = palette;
    if (item.pinId) entry.pinId = item.pinId;
    out.push(entry);
  }
  if (!out.length && typeof fallbackBotId === 'string' && fallbackBotId) {
    const avatar = typeof fallbackAvatar === 'string' && AVATARS.has(fallbackAvatar) ? fallbackAvatar : null;
    out.push(avatar ? { botId: fallbackBotId, avatar } : { botId: fallbackBotId });
  }
  return out.slice(0, limit);
}

function summarizeCompanionBot(bot, bots, tasks, live, approvals, outcomes, pinnedBotId, pinnedAvatar, sessionHint, pinnedSkin, pinnedPalette) {
  const runs=Array.from(live.entries()).filter(([,c])=>c.botId===bot.id && !c.signal.aborted);
  const waitingRuns=new Set(runs.filter(([,c])=>c.companionWaiting).map(([id])=>id));
  for(const approval of approvals.values())if(runs.some(([id])=>id===approval.runId))waitingRuns.add(approval.runId);
  const pending=runs.length?{id:runs[0][0],text:runs.some(([,c])=>c.companionReceived)?' ':''}:null;
  const presence=summarize(bot.id,{tasks,pending,approvals:waitingRuns.size?[{state:'pending'}]:[],outcome:outcomes.get(bot.id)});
  presence.activeCount+=Math.max(0,runs.length-1);
  const activity={activeCount:presence.activeCount,waitingCount:waitingRuns.size,taskCount:tasks.filter(t=>t && t.botId===bot.id && ['running','queued'].includes(t.status)).length};
  const fallbackAvatar=projectedSidebarAvatar(bots,bot);
  const effectiveAvatar=(bot.id===pinnedBotId&&pinnedAvatar&&AVATARS.has(pinnedAvatar))?pinnedAvatar:fallbackAvatar;
  const effectiveSkin=sanitizeSkinId(pinnedSkin)||sanitizeSkinId(bot.avatarSkin)||'vector';
  const effectivePalette=sanitizePaletteId(pinnedPalette)||sanitizePaletteId(bot.avatarPalette)||'auto';
  const cleanHint = sessionHint && typeof sessionHint === 'object' ? {
    topic: String(sessionHint.topic || '').slice(0, 60),
    detail: String(sessionHint.detail || '').slice(0, 80),
    messageCount: Number.isSafeInteger(sessionHint.messageCount) ? sessionHint.messageCount : 0
  } : null;
  return {
    bot:{
      id:bot.id,
      name:String(bot.name||'Bot Studio').slice(0,60),
      avatar:effectiveAvatar,
      ...(effectiveSkin!=='vector'?{avatarSkin:effectiveSkin}:{}),
      ...(effectivePalette!=='auto'?{avatarPalette:effectivePalette}:{}),
      color:/^#[0-9a-f]{6}$/i.test(bot.color)?bot.color:'#5b8cff',
      ...(cleanHint ? { sessionHint: cleanHint } : {})
    },
    presence,
    activity
  };
}

// Explicit projection: never send messages, credentials, files or task arguments.
function companionView(state, tasks, live, approvals, outcomes, pinned) {
  state=state||{};tasks=tasks||[];
  const bots=state.bots||[];
  const hints=pinned&&typeof pinned==='object'&&pinned.sessionHints&&typeof pinned.sessionHints==='object'?pinned.sessionHints:null;
  const pinnedList=pinned&&typeof pinned==='object'&&Array.isArray(pinned.pinnedBots)?normalizePinnedBots(pinned.pinnedBots):[];
  const pinnedBotId=typeof pinned==='string'?pinned:(pinned&&typeof pinned.botId==='string'?pinned.botId:(pinnedList[0]?.botId||null));
  const pinnedAvatar=pinned&&typeof pinned==='object'&&typeof pinned.avatar==='string'?pinned.avatar:(pinnedList[0]?.avatar||null);
  const pinnedSkin=pinned&&typeof pinned==='object'&&typeof pinned.skin==='string'?pinned.skin:(pinnedList[0]?.skin||null);
  const pinnedPalette=pinned&&typeof pinned==='object'&&typeof pinned.palette==='string'?pinned.palette:(pinnedList[0]?.palette||null);
  const bot=(pinnedBotId&&bots.find(b=>b.id===pinnedBotId))||bots.find(b=>b.id===state.activeId)||bots.find(b=>b.id===state.primaryBotId)||bots[0];
  if(!bot)return {bot:null,secondaryBot:null,pets:[],presence:{status:'idle',label:'先认识一个伙伴',activeCount:0},activity:{activeCount:0,waitingCount:0,taskCount:0},mode:normalizeMode(state.companionMode)};
  const primary=summarizeCompanionBot(bot,bots,tasks,live,approvals,outcomes,pinnedBotId,pinnedAvatar,hints?.[bot.id],pinnedSkin,pinnedPalette);

  let secondEntry=pinnedList.find((item,idx)=>idx>0||item.botId!==bot.id)||null;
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
    const secondSummary=summarizeCompanionBot(secondBot,bots,tasks,live,approvals,outcomes,secondEntry?.botId||secondBot.id,secondEntry?.avatar||null,hints?.[secondBot.id],secondEntry?.skin||null,secondEntry?.palette||null);
    secondaryBot={...secondSummary.bot,status:secondSummary.presence.status,label:secondSummary.presence.label,activity:secondSummary.activity};
  }

  // Build full pets collection for multi-pet rendering
  const pets = [];
  const entriesToProcess = pinnedList.length > 0 ? pinnedList : (secondEntry ? [{ botId: bot.id, avatar: pinnedAvatar, skin: pinnedSkin, palette: pinnedPalette }, secondEntry] : [{ botId: bot.id, avatar: pinnedAvatar, skin: pinnedSkin, palette: pinnedPalette }]);
  for (let i = 0; i < entriesToProcess.length; i++) {
    const entry = entriesToProcess[i];
    const slot = i === 0 ? 'primary' : (i === 1 ? 'secondary' : `slot-${i}`);
    let targetBot = bots.find(b => b.id === entry.botId);
    if (!targetBot) {
      targetBot = { id: entry.botId || `bot-${i}`, name: bot.name || 'Bot Studio', avatar: entry.avatar || 'orbit', color: '#5b8cff' };
    }
    const effAvatar = entry.avatar || (i === 0 ? pinnedAvatar : null);
    const effSkin = entry.skin || (i === 0 ? pinnedSkin : null);
    const effPalette = entry.palette || (i === 0 ? pinnedPalette : null);
    const summary = summarizeCompanionBot(targetBot, bots, tasks, live, approvals, outcomes, entry.botId, effAvatar, hints?.[targetBot.id], effSkin, effPalette);
    pets.push({
      slot,
      bot: summary.bot,
      presence: summary.presence,
      activity: summary.activity,
      pinId: entry.pinId || null
    });
  }

  return {bot:primary.bot,secondaryBot,pets,presence:primary.presence,activity:primary.activity,mode:normalizeMode(state.companionMode)};
}

class DesktopCompanion {
  constructor(options) {
    Object.assign(this,options);
    this.file=path.join(this.dir,'companion-window.json');
    const saved=readJson(this.file,{},v=>v && typeof v==='object' && !Array.isArray(v)).value;
    this.enabled=saved.enabled===true;
    this.botId=typeof saved.botId==='string'&&saved.botId?saved.botId:null;
    this.botAvatar=typeof saved.botAvatar==='string'&&AVATARS.has(saved.botAvatar)?saved.botAvatar:null;
    this.pinnedBots=normalizePinnedBots(saved.pinnedBots,this.botId,this.botAvatar);
    if(this.pinnedBots.length&&!this.botId){this.botId=this.pinnedBots[0].botId;this.botAvatar=this.pinnedBots[0].avatar||null;}
    this.singleOnly=saved.singleOnly===true;

    this.petWindows = new Map();
    this.slotStates = new Map();

    const pState = this.getSlotState('primary');
    pState.bounds = saved.bounds || null;
    pState.edge = EDGES.has(saved.edge) ? saved.edge : 'free';

    const sState = this.getSlotState('secondary');
    sState.bounds = saved.secondaryBounds || null;
    sState.edge = EDGES.has(saved.secondaryEdge) ? saved.secondaryEdge : 'free';

    if (saved.slotStates && typeof saved.slotStates === 'object') {
      for (const [k, v] of Object.entries(saved.slotStates)) {
        if (v && typeof v === 'object') {
          const st = this.getSlotState(k);
          st.bounds = v.bounds || null;
          st.edge = EDGES.has(v.edge) ? v.edge : 'free';
        }
      }
    }

    this.disposing=false;
    this.meetingOpen=false;
    this.onMeetingChanged=()=>{this.refresh();};
    this.meetingManager?.on?.('changed',this.onMeetingChanged);
    this.draggingSlot=null;this.draggingUntil=0;
    this.lastAttention=null;
    this.socialPhase='seek';this.socialScene='seek';this.socialTick=0;this.socialBeat=0;this.chaseDir=1;

    this.slotForSender = event => {
      for (const [slot, win] of this.petWindows.entries()) {
        if (win && !win.isDestroyed() && event.sender === win.webContents &&
          (!event.senderFrame || event.senderFrame === win.webContents.mainFrame)) {
          return slot;
        }
      }
      return null;
    };

    const handle=(channel,fn)=>this.ipcMain.handle(channel,(event,...args)=>{
      const slot=this.slotForSender(event);
      if(!slot)throw new Error('拒绝非伙伴窗口的请求');
      return fn(slot,...args);
    });

    handle('companion:pet-state',slot=>this.viewForSlot(slot));
    handle('companion:pet-open',(slot,requestedBotId)=>{
      const view=this.getView();
      const currentPet=this.petForSlot(slot,view);
      const targetId=(typeof requestedBotId==='string'&&requestedBotId)?requestedBotId:(currentPet?.id||view.bot?.id);
      this.openMain(targetId);
      return {ok:true};
    });
    handle('companion:pet-hide',slot=>{
      const view=this.getView();
      const pet=this.petForSlot(slot,view);
      if(this.pinnedBots.length>=2&&pet?.id){
        return this.setEnabled(true,{botId:pet.id,avatar:pet.avatar,action:'unpin'});
      }
      return this.setEnabled(false);
    });
    handle('companion:pet-recall-all',()=>this.recallAll());
    handle('companion:pet-dock',(slot,edge)=>this.setDock(edge,slot));
    handle('companion:pet-expand',(slot,expanded)=>this.setExpanded(expanded,slot));
    handle('companion:pet-move',(slot,dx,dy,userDrag)=>this.moveBy(dx,dy,slot,userDrag));
    handle('companion:pet-attention',(slot,action)=>{
      this.lastAttention={slot,action,time:Date.now()};
      this.refresh();
      return {ok:true};
    });
    handle('companion:pet-trigger-chase',()=>this.triggerChase());
    handle('companion:pet-feed-file',(slot,data)=>{
      if(typeof this.onFeedFile==='function')return this.onFeedFile(slot,data);
      return {ok:true};
    });
    handle('companion:meeting-panel',(slot,open)=>this.setMeetingOpen(open,slot));
    handle('companion:meeting-targets',async ()=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.listTargets();
    });
    handle('companion:meeting-start',async (_slot,input)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      const snap=await this.meetingManager.start(input);
      this.setMeetingOpen(true,'primary');
      return snap;
    });
    handle('companion:meeting-stop',async ()=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.stop({writeRecap:true});
    });
    handle('companion:meeting-mode',async (_slot,mode,outputDeviceUid)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.setMode(mode,outputDeviceUid);
    });
    handle('companion:meeting-ask-cue',async (_slot,prompt)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.askCue(prompt);
    });
    handle('companion:meeting-share-link',async (_slot,input)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.shareLink(input);
    });
    handle('companion:meeting-live-demo',async (_slot,input)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.startLiveDemo(input);
    });
    handle('companion:meeting-stop-takeover',()=>{
      return this.meetingManager?this.meetingManager.stopTakeover():{ok:true,interrupted:false};
    });
    handle('companion:meeting-switch-bot',async (_slot,botId)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.switchBot(botId);
    });
    handle('companion:meeting-quick-attach',async (_slot,input)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      const res=await this.meetingManager.joinOrAttachTencentMeeting(input||{});
      this.setMeetingOpen(true,'primary');
      return res;
    });
    handle('companion:meeting-playbook-demo',async (_slot,input)=>{
      if(!this.meetingManager)throw new Error('参会服务暂未就绪');
      return this.meetingManager.startPlaybookDemo(input||{});
    });
    handle('companion:meeting-voice-call',async (_slot,botId)=>{
      if(typeof this.openVoiceCall==='function')return this.openVoiceCall(botId);
      return {ok:false,code:'VOICE_WINDOW_NOT_READY'};
    });
    handle('companion:meeting-cloud',async (_slot,input)=>{
      if(typeof this.meetingCloud!=='function')return {ok:false,code:'TMEET_UNAVAILABLE',message:'腾讯会议云端服务暂未就绪'};
      try{return await this.meetingCloud(input&&typeof input==='object'?input:{});}
      catch(error){return {ok:false,code:error?.code||'TMEET_ACTION_FAILED',message:error?.message||'腾讯会议云端操作失败'};}
    });
    handle('companion:open-permission-guide',async (_slot,service)=>{
      if(typeof this.openPermissionGuide!=='function')return {ok:false,code:'PERMISSION_GUIDE_UNAVAILABLE',message:'系统权限引导暂未就绪'};
      try{return await this.openPermissionGuide(typeof service==='string'?service:'screen_capture');}
      catch(error){return {ok:false,code:error?.code||'PERMISSION_GUIDE_FAILED',message:error?.message||'无法打开系统权限引导'};}
    });

    this.displayChanged=()=>{
      const displays=this.screen.getAllDisplays();
      for(const [slot,win] of this.petWindows.entries()){
        const st=this.getSlotState(slot);
        if(st.compactBounds)st.compactBounds=dockBounds(st.compactBounds,displays,st.edge,false);
        if(win&&!win.isDestroyed())this.applyLayout(st.compactBounds||st.bounds,slot);
      }
    };
    for(const event of ['display-added','display-removed','display-metrics-changed'])this.screen.on?.(event,this.displayChanged);
  }

  getSlotState(slot='primary'){
    let st=this.slotStates.get(slot);
    if(!st){
      st={bounds:null,compactBounds:null,edge:'free',expanded:false,signature:'',moveTimer:null};
      this.slotStates.set(slot,st);
    }
    return st;
  }

  // Backward compatibility getters/setters
  get window(){return this.petWindows.get('primary')||null;}
  set window(w){if(w)this.petWindows.set('primary',w);else this.petWindows.delete('primary');}
  get secondaryWindow(){return this.petWindows.get('secondary')||null;}
  set secondaryWindow(w){if(w)this.petWindows.set('secondary',w);else this.petWindows.delete('secondary');}
  get bounds(){return this.getSlotState('primary').bounds;}
  set bounds(b){this.getSlotState('primary').bounds=b;}
  get edge(){return this.getSlotState('primary').edge;}
  set edge(e){this.getSlotState('primary').edge=e;}
  get compactBounds(){return this.getSlotState('primary').compactBounds;}
  set compactBounds(b){this.getSlotState('primary').compactBounds=b;}
  get expanded(){return this.getSlotState('primary').expanded;}
  set expanded(e){this.getSlotState('primary').expanded=e;}
  get signature(){return this.getSlotState('primary').signature;}
  set signature(s){this.getSlotState('primary').signature=s;}
  get moveTimer(){return this.getSlotState('primary').moveTimer;}
  set moveTimer(t){this.getSlotState('primary').moveTimer=t;}

  get secondaryBounds(){return this.getSlotState('secondary').bounds;}
  set secondaryBounds(b){this.getSlotState('secondary').bounds=b;}
  get secondaryEdge(){return this.getSlotState('secondary').edge;}
  set secondaryEdge(e){this.getSlotState('secondary').edge=e;}
  get secondaryCompactBounds(){return this.getSlotState('secondary').compactBounds;}
  set secondaryCompactBounds(b){this.getSlotState('secondary').compactBounds=b;}
  get secondaryExpanded(){return this.getSlotState('secondary').expanded;}
  set secondaryExpanded(e){this.getSlotState('secondary').expanded=e;}
  get secondarySignature(){return this.getSlotState('secondary').signature;}
  set secondarySignature(s){this.getSlotState('secondary').signature=s;}
  get secondaryMoveTimer(){return this.getSlotState('secondary').moveTimer;}
  set secondaryMoveTimer(t){this.getSlotState('secondary').moveTimer=t;}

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

  defaultSecondaryBounds(){
    const displays=this.screen.getAllDisplays();
    const base=dockBounds(this.bounds,displays,this.edge,false);
    const area=workArea(base,displays);
    const gap=240;
    const xLeft=base.x-gap;
    const xRight=base.x+gap;
    const nextX=xLeft>=area.x+16?xLeft:(xRight+base.width<=area.x+area.width-16?xRight:Math.max(area.x+16,base.x-160));
    return dockBounds({x:nextX,y:base.y,width:base.width,height:base.height},displays,'free',false);
  }

  defaultBoundsForSlot(slot, index=0){
    if(slot==='primary')return dockBounds(this.bounds,this.screen.getAllDisplays(),this.edge,false);
    if(slot==='secondary')return this.defaultSecondaryBounds();
    const displays=this.screen.getAllDisplays();
    const base=dockBounds(this.bounds,displays,this.edge,false);
    const area=workArea(base,displays);
    const col=index%4;
    const row=Math.floor(index/4);
    const offsetX=(col===0?0:(col===1?-240:(col===2?240:-480)));
    const offsetY=row*160;
    const rawX=base.x+offsetX;
    const rawY=base.y+offsetY;
    const clampedX=Math.max(area.x+16,Math.min(rawX,area.x+area.width-base.width-16));
    const clampedY=Math.max(area.y+16,Math.min(rawY,area.y+area.height-base.height-16));
    return dockBounds({x:clampedX,y:clampedY,width:base.width,height:base.height},displays,'free',false);
  }

  petForSlot(slot, base){
    if(!base)base=this.getView()||{};
    if(Array.isArray(base.pets)){
      const found=base.pets.find(p=>p.slot===slot);
      if(found)return found.bot;
    }
    if(slot==='primary')return base.bot||null;
    if(slot==='secondary')return base.secondaryBot||null;
    return null;
  }

  partnerProximity(baseView,slot){
    const thisWin=this.petWindows.get(slot);
    const thisBounds=thisWin&&!thisWin.isDestroyed()?thisWin.getBounds():(this.getSlotState(slot).bounds||petSize('free',false));
    const cx1=(thisBounds.x||0)+70,cy1=(thisBounds.y||0)+74;
    let nearest=null, minDistance=Infinity;

    for(const [otherSlot,otherWin] of this.petWindows.entries()){
      if(otherSlot===slot||!otherWin||otherWin.isDestroyed())continue;
      const b2=otherWin.getBounds();
      const cx2=(b2.x||0)+70,cy2=(b2.y||0)+74;
      const dx=cx2-cx1,dy=cy2-cy1;
      const dist=Math.hypot(dx,dy);
      if(dist<minDistance){
        minDistance=dist;
        const otherPet=this.petForSlot(otherSlot,baseView);
        if(otherPet){
          nearest={
            id:otherPet.id,
            name:otherPet.name,
            avatar:otherPet.avatar,
            status:otherPet.status||'idle',
            side:dx>=0?'right':'left',
            distance:Math.round(dist),
            nearby:dist<=260&&Math.abs(dy)<=160
          };
        }
      }
    }

    if(!nearest){
      if(slot==='secondary'&&baseView.bot){
        return {id:baseView.bot.id,name:baseView.bot.name,avatar:baseView.bot.avatar,status:baseView.presence?.status||'idle',nearby:false,side:'left',distance:280,phase:this.socialPhase||'roam',scene:this.socialScene||'roam',beat:this.socialBeat||0};
      }
      if(slot==='primary'&&baseView.secondaryBot){
        return {id:baseView.secondaryBot.id,name:baseView.secondaryBot.name,avatar:baseView.secondaryBot.avatar,status:baseView.secondaryBot.status||'idle',nearby:false,side:'right',distance:280,phase:this.socialPhase||'roam',scene:this.socialScene||'roam',beat:this.socialBeat||0};
      }
      return null;
    }

    return {
      ...nearest,
      phase:this.socialPhase||'roam',
      scene:this.socialScene||'roam',
      beat:this.socialBeat||0
    };
  }

  view(){return this.viewForSlot('primary');}
  viewForSlot(slot='primary'){
    const base=this.getView()||{};
    const partner=this.partnerProximity(base,slot);
    const attention=(this.lastAttention&&(Date.now()-this.lastAttention.time<3500))?this.lastAttention:null;
    const st=this.getSlotState(slot);
    const pet=this.petForSlot(slot,base);
    const layout={
      edge:st.edge,
      expanded:st.expanded,
      orientation:['left','right'].includes(st.edge)?'vertical':'horizontal'
    };

    if(slot==='primary'){
      const meeting=this.meetingManager
        ? {...this.meetingManager.snapshot(),panelOpen:this.meetingOpen}
        : undefined;
      return {
        ...base,
        slot:'primary',
        separateWindows:Boolean(base.pets&&base.pets.length>1),
        partner,
        attention,
        layout,
        ...(meeting?{meeting}:{})
      };
    }
    if(slot==='secondary'&&base.secondaryBot){
      const sec=base.secondaryBot;
      return {
        ...base,
        slot:'secondary',
        separateWindows:true,
        attention,
        bot:{
          id:sec.id,
          name:sec.name,
          avatar:sec.avatar,
          ...(sec.avatarSkin?{avatarSkin:sec.avatarSkin}:{}),
          ...(sec.avatarPalette?{avatarPalette:sec.avatarPalette}:{}),
          color:sec.color,
          ...(sec.sessionHint?{sessionHint:sec.sessionHint}:{})
        },
        secondaryBot:null,
        presence:{
          status:sec.status||'idle',
          label:sec.label||'',
          activeCount:sec.activity?.activeCount||0
        },
        activity:sec.activity||{activeCount:0,waitingCount:0,taskCount:0},
        partner,
        layout
      };
    }

    return {
      ...base,
      slot,
      separateWindows:true,
      attention,
      bot:pet?{
        id:pet.id,
        name:pet.name,
        avatar:pet.avatar,
        ...(pet.avatarSkin?{avatarSkin:pet.avatarSkin}:{}),
        ...(pet.avatarPalette?{avatarPalette:pet.avatarPalette}:{}),
        color:pet.color,
        ...(pet.sessionHint?{sessionHint:pet.sessionHint}:{})
      }:(base.bot||null),
      secondaryBot:null,
      presence:pet?pet.presence:(base.presence||{status:'idle',label:'',activeCount:0}),
      activity:pet?pet.activity:(base.activity||{activeCount:0,waitingCount:0,taskCount:0}),
      partner,
      layout
    };
  }

  persist(){
    const extraStates={};
    for(const [k,v] of this.slotStates.entries()){
      if(k!=='primary'&&k!=='secondary'){
        extraStates[k]={bounds:v.compactBounds||v.bounds,edge:v.edge};
      }
    }
    writeJson(this.file,{
      enabled:this.enabled,
      bounds:this.compactBounds||this.bounds,
      edge:this.edge,
      ...(this.secondaryBounds?{secondaryBounds:this.secondaryCompactBounds||this.secondaryBounds,secondaryEdge:this.secondaryEdge}:{}),
      ...(Object.keys(extraStates).length?{slotStates:extraStates}:{}),
      ...(this.botId?{botId:this.botId}:{}),
      ...(this.botAvatar?{botAvatar:this.botAvatar}:{}),
      ...(this.pinnedBots.length?{pinnedBots:this.pinnedBots}:{}),
      ...(this.singleOnly?{singleOnly:true}:{})
    });
  }

  restore(){if(this.enabled)this.create();}

  moveBy(dx,dy,slot='primary',userDrag=false){
    if(!Number.isFinite(dx)||!Number.isFinite(dy))return {ok:false};
    const targetWin=this.petWindows.get(slot);
    if(!targetWin||targetWin.isDestroyed())return {ok:false};
    const st=this.getSlotState(slot);
    const current=targetWin.getBounds();
    const displays=this.screen.getAllDisplays();
    const area=workArea(current,displays);
    const isDragMove=userDrag==='move';
    const isFling=userDrag==='fling';
    const isDragEnd=userDrag===true||userDrag==='end';
    if(!isDragMove&&!isDragEnd&&!isFling){
      if(st.edge!=='free'||st.expanded||this.meetingOpen||this.meetingManager?.snapshot()?.active)return {ok:false};
    }
    const margin=(isDragMove||isDragEnd||isFling)?0:28;
    const rawX=Math.round(current.x+dx),rawY=Math.round(current.y+dy);
    const minX=area.x+margin,maxX=Math.max(minX,area.x+area.width-current.width-margin);
    const minY=area.y+margin,maxY=Math.max(minY,area.y+area.height-current.height-margin);
    const x=Math.max(minX,Math.min(rawX,maxX));
    const y=Math.max(minY,Math.min(rawY,maxY));
    const bouncedX=isFling&&(rawX<=minX||rawX>=maxX);
    const bouncedY=isFling&&(rawY<=minY||rawY>=maxY);
    const nextBounds={...current,x,y};
    st.bounds=nextBounds;

    if(isDragMove||isFling){
      this.draggingSlot=slot;
      this.draggingUntil=Date.now()+(isFling?200:400);
      if(typeof targetWin.setPosition==='function')targetWin.setPosition(x,y,false);
      else targetWin.setBounds(nextBounds);
      return {ok:true,bounds:nextBounds,bouncedX,bouncedY};
    }
    if(typeof targetWin.setPosition==='function')targetWin.setPosition(x,y,false);
    else targetWin.setBounds(nextBounds);

    if(isDragEnd){
      this.draggingSlot=null;
      this.draggingUntil=Date.now()+600;
      st.edge=nearestEdge(nextBounds,displays);
      this.applyLayout(nextBounds,slot);
      if(slot==='primary'&&this.meetingOpen&&st.bounds){
        const compactSize=petSize(st.edge,false);
        st.compactBounds=dockBounds({...st.bounds,width:compactSize.width,height:compactSize.height},displays,st.edge,false);
      }
      if(this.petWindows.size>=2){
        const w1=this.petWindows.get('primary'),w2=this.petWindows.get('secondary');
        if(w1&&!w1.isDestroyed()&&w2&&!w2.isDestroyed()){
          const b1=w1.getBounds(),b2=w2.getBounds();
          if(Math.hypot((b2.x||0)-(b1.x||0),(b2.y||0)-(b1.y||0))<=220){
            this.socialPhase='interact';this.socialScene='highfive';this.socialTick=0;this.socialBeat++;
          }
        }
      }
      try{this.persist();}catch(_){}
      this.refresh();
    }else{
      this.refresh();
    }
    return {ok:true,bounds:nextBounds};
  }

  triggerChase(){
    this.socialPhase='chase';
    this.socialScene='chase';
    this.socialTick=0;
    this.socialBeat=(this.socialBeat||0)+1;
    this.chaseDir=Math.random()<0.5?-1:1;
    this.refresh();
    return {ok:true,phase:'chase'};
  }

  stepSocialDirector(base){
    if(!this.enabled||!base?.bot)return;
    if(this.meetingOpen||this.meetingManager?.snapshot()?.active)return;
    const activeSlots=Array.from(this.petWindows.keys()).filter(slot=>{
      const w=this.petWindows.get(slot);
      return w&&!w.isDestroyed();
    });
    if(activeSlots.length<2)return;
    if(this.draggingSlot||Date.now()<(this.draggingUntil||0))return;

    const displays=this.screen.getAllDisplays();
    const primaryWin=this.petWindows.get(activeSlots[0]);
    if(!primaryWin||primaryWin.isDestroyed())return;
    const area=workArea(primaryWin.getBounds(),displays);
    const pBounds=primaryWin.getBounds();
    const minX=area.x+24,maxX=Math.max(minX,area.x+area.width-pBounds.width-24);
    const minY=area.y+24,maxY=Math.max(minY,area.y+area.height-pBounds.height-24);
    const clampX=v=>Math.round(Math.max(minX,Math.min(v,maxX)));
    const clampY=v=>Math.round(Math.max(minY,Math.min(v,maxY)));
    const stepToward=(cur,target,maxStep)=>Math.abs(target-cur)<=maxStep?target:cur+Math.sign(target-cur)*maxStep;

    this.socialBeat=(this.socialBeat||0)+1;
    this.socialTick=(this.socialTick||0)+1;

    let someoneBusy=false;
    for(const slot of activeSlots){
      const pet=this.petForSlot(slot,base);
      const st=pet?.status||pet?.presence?.status||'idle';
      if(['working','running','thinking','waiting'].includes(st))someoneBusy=true;
    }

    const runnerSlot=activeSlots[0];
    const chaserSlots=activeSlots.slice(1);
    const runnerWin=this.petWindows.get(runnerSlot);
    const runnerBounds=runnerWin.getBounds();

    if(someoneBusy){
      this.socialPhase='roam';
      this.socialScene='cheer';
    }

    if(this.socialPhase==='chase'){
      this.socialScene='chase';
      const stepX=this.chaseDir*10;
      const waveY=Math.round(Math.sin(this.socialBeat*0.5)*4);
      const nextRunner={
        ...runnerBounds,
        x:clampX(runnerBounds.x+stepX),
        y:clampY(runnerBounds.y+waveY)
      };
      if(nextRunner.x<=minX+10)this.chaseDir=1;
      if(nextRunner.x>=maxX-10)this.chaseDir=-1;

      let closestDist=9999;
      for(const cSlot of chaserSlots){
        const cWin=this.petWindows.get(cSlot);
        if(!cWin||cWin.isDestroyed())continue;
        const cb=cWin.getBounds();
        const dist=Math.hypot(runnerBounds.x-cb.x,runnerBounds.y-cb.y);
        if(dist<closestDist)closestDist=dist;
        const nextC={
          ...cb,
          x:stepToward(cb.x,nextRunner.x,10),
          y:stepToward(cb.y,nextRunner.y,6)
        };
        const st=this.getSlotState(cSlot);
        st.bounds=nextC;
        if(typeof cWin.setPosition==='function')cWin.setPosition(nextC.x,nextC.y,false);
      }

      const stRunner=this.getSlotState(runnerSlot);
      stRunner.bounds=nextRunner;
      if(typeof runnerWin.setPosition==='function')runnerWin.setPosition(nextRunner.x,nextRunner.y,false);

      if(closestDist<=120||this.socialTick>=12){
        this.socialPhase='roughhouse';
        this.socialScene='roughhouse';
        this.socialTick=0;
      }
    }else if(this.socialPhase==='roughhouse'){
      this.socialScene='roughhouse';
      const midX=runnerBounds.x,midY=runnerBounds.y;
      for(let i=0;i<activeSlots.length;i++){
        const slot=activeSlots[i];
        const win=this.petWindows.get(slot);
        if(!win||win.isDestroyed())continue;
        const b=win.getBounds();
        const bounceY=(this.socialTick%2===(i%2)?-4:2);
        const wobbleX=(i%2===0?-1:1)*(6+(this.socialTick%2)*3);
        const next={...b,x:clampX(midX+wobbleX),y:clampY(midY+bounceY)};
        const st=this.getSlotState(slot);
        st.bounds=next;
        if(typeof win.setPosition==='function')win.setPosition(next.x,next.y,false);
      }
      if(this.socialTick>=6){
        this.socialPhase='disperse';
        this.socialScene='disperse';
        this.socialTick=0;
      }
    }else if(this.socialPhase==='disperse'){
      this.socialScene='disperse';
      for(let i=0;i<activeSlots.length;i++){
        const slot=activeSlots[i];
        const win=this.petWindows.get(slot);
        if(!win||win.isDestroyed())continue;
        const b=win.getBounds();
        const dir=(i%2===0?-1:1);
        const next={...b,x:clampX(b.x+dir*10)};
        const st=this.getSlotState(slot);
        st.bounds=next;
        if(typeof win.setPosition==='function')win.setPosition(next.x,next.y,false);
      }
      if(this.socialTick>=5){
        this.socialPhase='roam';
        this.socialScene='roam';
        this.socialTick=0;
      }
    }else{
      this.socialScene='roam';
      // In calm roam state, pets stay comfortably docked without jittering the window every 650ms.
      // Bio-rhythm: 75% quiet loafing / breathing, 25% playful chase trigger.
      if(!someoneBusy&&this.socialTick>=20){
        this.socialTick=0;
        if(Math.random()<0.25){
          this.socialPhase='chase';
          this.socialScene='chase';
          this.chaseDir=Math.random()<0.5?-1:1;
        }
      }
    }
  }

  applyLayout(bounds,slot='primary'){
    const displays=this.screen.getAllDisplays();
    const st=this.getSlotState(slot);
    st.bounds=(slot==='primary'&&this.meetingOpen)
      ? meetingSlotBounds(bounds,displays,st.edge)
      : dockBounds(bounds,displays,st.edge,st.expanded);
    const win=this.petWindows.get(slot);
    if(win&&!win.isDestroyed()&&!sameBounds(win.getBounds(),st.bounds)){
      win.setBounds(st.bounds);
    }
    this.refresh();
  }

  setDock(edge,slot='primary'){
    if(!EDGES.has(edge))throw new Error('无效的停靠方向');
    const displays=this.screen.getAllDisplays();
    const st=this.getSlotState(slot);
    const win=this.petWindows.get(slot);
    const previous={edge:st.edge,bounds:st.bounds,compactBounds:st.compactBounds};
    const bounds=st.compactBounds||(win&&!win.isDestroyed()?win.getBounds():st.bounds);
    st.edge=edge;
    st.compactBounds=(st.expanded||(slot==='primary'&&this.meetingOpen))?dockBounds(bounds,displays,edge,false):null;
    st.bounds=dockBounds(bounds,displays,edge,st.expanded);
    try{this.persist();}catch(error){Object.assign(st,previous);throw error;}
    try{this.applyLayout(st.bounds,slot);}catch(error){
      Object.assign(st,previous);try{this.persist();}catch(_){}throw error;
    }
    return this.viewForSlot(slot);
  }

  setExpanded(expanded,slot='primary'){
    if(typeof expanded!=='boolean')throw new Error('展开状态必须是布尔值');
    const st=this.getSlotState(slot);
    if(expanded!==st.expanded){
      const previous={expanded:st.expanded,bounds:st.bounds,compactBounds:st.compactBounds};
      const anchor=st.compactBounds||st.bounds;
      st.compactBounds=(expanded||(slot==='primary'&&this.meetingOpen))?(st.compactBounds||{...st.bounds}):null;
      st.expanded=expanded;
      try{this.applyLayout(anchor,slot);}catch(error){Object.assign(st,previous);throw error;}
    }
    return this.viewForSlot(slot);
  }

  setMeetingOpen(open,slot='primary'){
    if(typeof open!=='boolean')throw new Error('参会面板状态必须是布尔值');
    const st=this.getSlotState('primary');
    if(open!==this.meetingOpen){
      const previous={open:this.meetingOpen,bounds:st.bounds,compactBounds:st.compactBounds};
      const anchor=st.compactBounds||st.bounds;
      st.compactBounds=open
        ? (st.compactBounds||(st.bounds?{...st.bounds}:null))
        : (st.expanded?(st.compactBounds||(st.bounds?{...st.bounds}:null)):null);
      this.meetingOpen=open;
      try{this.applyLayout(anchor,'primary');}
      catch(error){
        this.meetingOpen=previous.open;
        st.bounds=previous.bounds;
        st.compactBounds=previous.compactBounds;
        throw error;
      }
    }
    return this.viewForSlot(slot);
  }

  recallAll(){
    return this.setEnabled(false);
  }

  setPinned(pin,unpin){
    if(unpin){
      const botId=typeof unpin==='string'?unpin:unpin.botId;
      const avatar=typeof unpin==='object'?unpin.avatar:null;
      return this.setEnabled(true,{botId,avatar,action:'unpin'});
    }
    if(typeof pin==='string'){
      return this.setEnabled(true,{botId:pin,action:'pin'});
    }
    if(pin&&typeof pin==='object'){
      return this.setEnabled(true,{...pin,action:pin.action||'pin'});
    }
    return this.status();
  }

  setEnabled(value,pin){
    if(typeof value!=='boolean')throw new Error('伙伴开关必须是布尔值');
    let normalizedBatch=null;
    if(pin&&typeof pin==='object'&&pin.action!=='pin'&&pin.action!=='unpin'&&Array.isArray(pin.pinnedBots)){
      normalizedBatch=normalizePinnedBots(pin.pinnedBots,null,null,33);
      if(normalizedBatch.length>32){
        throw Object.assign(new Error('桌面宠物最多保留 32 个；本次未写入任何变更'),{code:'COMPANION_PIN_LIMIT'});
      }
    }
    for(const [slot,win] of this.petWindows.entries()){
      if(win&&!win.isDestroyed()){
        const st=this.getSlotState(slot);
        st.bounds=dockBounds(st.compactBounds||win.getBounds(),this.screen.getAllDisplays(),st.edge,false);
      }
    }
    const previous={enabled:this.enabled,botId:this.botId,botAvatar:this.botAvatar,pinnedBots:this.pinnedBots.map(item=>({...item})),singleOnly:this.singleOnly};
    this.enabled=value;
    if(typeof pin==='string'){
      this.botId=pin||null;this.botAvatar=null;
      this.pinnedBots=pin?[{botId:pin}]:[];this.singleOnly=false;
    }else if(pin&&typeof pin==='object'){
      const targetId=typeof pin.botId==='string'&&pin.botId?pin.botId:null;
      const targetAvatar=typeof pin.avatar==='string'&&AVATARS.has(pin.avatar)?pin.avatar:null;
      const targetSkin=sanitizeSkinId(pin.skin);
      const targetPalette=sanitizePaletteId(pin.palette);
      if(pin.action==='pin'){
        const effId=targetId||this.botId||'default';
        const entry=targetAvatar?{botId:effId,avatar:targetAvatar}:{botId:effId};
        if(targetSkin&&targetSkin!=='vector')entry.skin=targetSkin;
        if(targetPalette&&targetPalette!=='auto')entry.palette=targetPalette;
        if(pin.pinId)entry.pinId=pin.pinId;
        const rest=this.pinnedBots.filter(item=>{
          if(targetAvatar)return !(item.botId===effId && item.avatar===targetAvatar);
          return item.botId!==effId;
        });
        this.pinnedBots=[...rest,entry].slice(0,32);
        this.botId=this.pinnedBots[0].botId;
        this.botAvatar=this.pinnedBots[0].avatar||null;
        this.singleOnly=false;
      }else if(pin.action==='unpin'){
        this.pinnedBots=this.pinnedBots.filter(item=>{
          if(targetAvatar&&targetId)return !(item.botId===targetId&&item.avatar===targetAvatar);
          if(targetAvatar)return item.avatar!==targetAvatar;
          if(targetId)return item.botId!==targetId;
          return true;
        });
        if(this.pinnedBots.length){
          this.enabled=true;
          this.botId=this.pinnedBots[0].botId;
          this.botAvatar=this.pinnedBots[0].avatar||null;
          this.singleOnly=this.pinnedBots.length===1;
        }else{
          this.enabled=false;
          this.botId=null;
          this.botAvatar=null;
          this.singleOnly=false;
        }
      }else if(Array.isArray(pin.pinnedBots)){
        this.pinnedBots=normalizedBatch;
        this.botId=this.pinnedBots[0]?.botId||null;
        this.botAvatar=this.pinnedBots[0]?.avatar||null;
        if(Object.hasOwn(pin,'singleOnly'))this.singleOnly=pin.singleOnly===true;
      }else if(pin.secondaryAvatar&&AVATARS.has(pin.secondaryAvatar)){
        const first=this.pinnedBots[0]||(this.botId?{botId:this.botId,avatar:this.botAvatar}:{botId:targetId||'default'});
        const secId=targetId||'secondary';
        this.pinnedBots=[first,{botId:secId,avatar:pin.secondaryAvatar}];
        this.botId=first.botId;
        this.botAvatar=first.avatar||null;
        this.singleOnly=false;
      }else{
        if(Object.hasOwn(pin,'botId'))this.botId=targetId;
        if(Object.hasOwn(pin,'avatar'))this.botAvatar=targetAvatar;
        if(Object.hasOwn(pin,'singleOnly'))this.singleOnly=pin.singleOnly===true;
        if(this.botId){
          const entry=this.botAvatar?{botId:this.botId,avatar:this.botAvatar}:{botId:this.botId};
          if(targetSkin&&targetSkin!=='vector')entry.skin=targetSkin;
          if(targetPalette&&targetPalette!=='auto')entry.palette=targetPalette;
          const others=this.pinnedBots.filter(item=>item.botId!==this.botId);
          this.pinnedBots=[entry,...others].slice(0,32);
        }else if(Object.hasOwn(pin,'botId')){
          this.pinnedBots=[];
        }
      }
    }else if(pin===null){
      this.botId=null;this.botAvatar=null;this.pinnedBots=[];this.singleOnly=false;
    }

    const nextEnabled=this.enabled;
    try{this.persist();}catch(e){Object.assign(this,previous);throw e;}
    try{
      if(nextEnabled){
        this.create();
        this.refresh();
      }else{
        this.destroyAllPetWindows();
      }
    }catch(e){
      Object.assign(this,previous);
      try{this.persist();}catch(_){}
      throw e;
    }
    this.changed(this.status());
    return this.status();
  }

  ensureWindowForSlot(slot,index=0){
    const existing=this.petWindows.get(slot);
    if(existing&&!existing.isDestroyed()){
      existing.showInactive();
      return existing;
    }
    const st=this.getSlotState(slot);
    st.expanded=false;st.compactBounds=null;
    const displays=this.screen.getAllDisplays();
    const initial=st.bounds||this.defaultBoundsForSlot(slot,index);
    st.bounds=dockBounds(initial,displays,st.edge,false);

    const titleNumber=slot==='primary'?'':(slot==='secondary'?' 2':` ${index+1}`);
    const title=(this.language==='en'?'Bot Studio Companion':'Bot Studio 桌面伙伴')+titleNumber;

    const w=new this.BrowserWindow({
      ...st.bounds,
      title,
      frame:false,
      transparent:true,
      backgroundColor:'#00000000',
      resizable:false,
      maximizable:false,
      minimizable:false,
      fullscreenable:false,
      skipTaskbar:true,
      alwaysOnTop:true,
      show:false,
      hasShadow:false,
      webPreferences:{
        preload:path.join(this.root,'src','companion-preload.js'),
        contextIsolation:true,
        nodeIntegration:false,
        sandbox:true,
        partition:'openbot-desktop-companion'
      }
    });

    this.petWindows.set(slot,w);
    st.signature='';

    w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    w.webContents.on('will-navigate',e=>e.preventDefault());
    w.once('ready-to-show',()=>{if(this.enabled&&!w.isDestroyed())w.showInactive();});
    w.webContents.on('did-finish-load',()=>this.refresh());
    w.on('move',()=>{
      if(sameBounds(w.getBounds(),st.bounds))return;
      clearTimeout(st.moveTimer);
      st.moveTimer=setTimeout(()=>{
        if(w.isDestroyed()||sameBounds(w.getBounds(),st.bounds))return;
        const b=w.getBounds();
        st.edge=nearestEdge(b,this.screen.getAllDisplays());
        st.compactBounds=(slot==='primary'&&this.meetingOpen)?dockBounds(b,this.screen.getAllDisplays(),st.edge,false):null;
        this.applyLayout(b,slot);
        try{this.persist();}catch(_){}
      },350);
    });
    w.on('closed',()=>{
      clearTimeout(st.moveTimer);
      this.petWindows.delete(slot);
      st.signature='';
      if(slot==='primary'&&this.enabled&&!this.disposing){
        if(this.petWindows.size===0){
          this.enabled=false;
          try{this.persist();}catch(_){}
          this.changed(this.status());
        }
      }
    });

    w.loadFile(path.join(this.root,'renderer','desktop-pet.html'),{
      query:{uiLanguage:this.language==='en'?'en':'zh-CN',slot}
    });

    return w;
  }

  destroyWindowForSlot(slot){
    const st=this.getSlotState(slot);
    if(slot==='primary')this.meetingOpen=false;
    clearTimeout(st.moveTimer);
    const w=this.petWindows.get(slot);
    if(w&&!w.isDestroyed()){
      try{st.bounds=dockBounds(st.compactBounds||w.getBounds(),this.screen.getAllDisplays(),st.edge,false);}catch(_){}
      w.destroy();
    }
    this.petWindows.delete(slot);
    st.signature='';
  }

  destroyAllPetWindows(){
    for(const slot of Array.from(this.petWindows.keys())){
      this.destroyWindowForSlot(slot);
    }
  }

  ensureSecondaryWindow(){return this.ensureWindowForSlot('secondary',1);}
  destroySecondaryWindow(){return this.destroyWindowForSlot('secondary');}

  create(){
    this.refresh();
    if(!this.timer){
      this.timer=setInterval(()=>{
        const b=this.getView()||{};
        this.stepSocialDirector(b);
        this.refresh();
      },650);
      this.timer.unref?.();
    }
  }

  refresh(){
    if(!this.enabled){
      this.destroyAllPetWindows();
      return;
    }
    const base=this.getView()||{};
    const pets=Array.isArray(base.pets)&&base.pets.length
      ? base.pets
      : (base.bot?[{slot:'primary',bot:base.bot}]:[]);

    const neededSlots=new Set();
    for(let i=0;i<pets.length;i++){
      const slot=pets[i].slot||(i===0?'primary':(i===1?'secondary':`slot-${i}`));
      neededSlots.add(slot);
      const w=this.ensureWindowForSlot(slot,i);
      const view=this.viewForSlot(slot);
      const key=JSON.stringify(view);
      const st=this.getSlotState(slot);
      if(key!==st.signature&&w&&!w.isDestroyed()){
        st.signature=key;
        w.webContents.send('companion:pet-update',view);
      }
    }

    for(const slot of Array.from(this.petWindows.keys())){
      if(!neededSlots.has(slot)){
        this.destroyWindowForSlot(slot);
      }
    }
  }

  notifySystemPermissionsChanged(status){
    for(const win of this.petWindows.values()){
      if(win&&!win.isDestroyed()){
        try{win.webContents.send('system-permissions:changed',status);}catch(_){}
      }
    }
  }

  dispose(){
    for(const [slot,win] of this.petWindows.entries()){
      const st=this.getSlotState(slot);
      if(win&&!win.isDestroyed()){
        st.bounds=dockBounds(st.compactBounds||win.getBounds(),this.screen.getAllDisplays(),st.edge,false);
      }
    }
    try{this.persist();}catch(_){}
    this.disposing=true;
    clearInterval(this.timer);
    for(const st of this.slotStates.values()){
      clearTimeout(st.moveTimer);
    }
    for(const event of ['display-added','display-removed','display-metrics-changed']){
      this.screen.removeListener?.(event,this.displayChanged);
    }
    this.meetingManager?.removeListener?.('changed',this.onMeetingChanged);
    this.destroyAllPetWindows();
  }
}

module.exports={DesktopCompanion,companionView,clampBounds,dockBounds,nearestEdge,petSize};
