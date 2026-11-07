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

function summarizeCompanionBot(bot, bots, tasks, live, approvals, outcomes, pinnedBotId, pinnedAvatar, sessionHint) {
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
  const cleanHint = sessionHint && typeof sessionHint === 'object' ? {
    topic: String(sessionHint.topic || '').slice(0, 60),
    detail: String(sessionHint.detail || '').slice(0, 80),
    messageCount: Number.isSafeInteger(sessionHint.messageCount) ? sessionHint.messageCount : 0
  } : null;
  return {
    bot:{
      id:bot.id,
      name:String(bot.name||'OpenBot').slice(0,60),
      avatar:effectiveAvatar,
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
  const bot=(pinnedBotId&&bots.find(b=>b.id===pinnedBotId))||bots.find(b=>b.id===state.activeId)||bots.find(b=>b.id===state.primaryBotId)||bots[0];
  if(!bot)return {bot:null,secondaryBot:null,presence:{status:'idle',label:'先认识一个伙伴',activeCount:0},activity:{activeCount:0,waitingCount:0,taskCount:0},mode:normalizeMode(state.companionMode)};
  const primary=summarizeCompanionBot(bot,bots,tasks,live,approvals,outcomes,pinnedBotId,pinnedAvatar,hints?.[bot.id]);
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
    const secondSummary=summarizeCompanionBot(secondBot,bots,tasks,live,approvals,outcomes,secondEntry?.botId||secondBot.id,secondEntry?.avatar||null,hints?.[secondBot.id]);
    secondaryBot={...secondSummary.bot,status:secondSummary.presence.status,label:secondSummary.presence.label,activity:secondSummary.activity};
  }
  return {bot:primary.bot,secondaryBot,presence:primary.presence,activity:primary.activity,mode:normalizeMode(state.companionMode)};
}

class DesktopCompanion {
  constructor(options) {
    Object.assign(this,options);
    this.file=path.join(this.dir,'companion-window.json');
    const saved=readJson(this.file,{},v=>v && typeof v==='object' && !Array.isArray(v)).value;
    this.enabled=saved.enabled===true;this.bounds=saved.bounds;this.compactBounds=null;this.edge=EDGES.has(saved.edge)?saved.edge:'free';this.expanded=false;
    this.secondaryBounds=saved.secondaryBounds||null;this.secondaryCompactBounds=null;this.secondaryEdge=EDGES.has(saved.secondaryEdge)?saved.secondaryEdge:'free';this.secondaryExpanded=false;
    this.botId=typeof saved.botId==='string'&&saved.botId?saved.botId:null;
    this.botAvatar=typeof saved.botAvatar==='string'&&AVATARS.has(saved.botAvatar)?saved.botAvatar:null;
    this.pinnedBots=normalizePinnedBots(saved.pinnedBots,this.botId,this.botAvatar);
    if(this.pinnedBots.length&&!this.botId){this.botId=this.pinnedBots[0].botId;this.botAvatar=this.pinnedBots[0].avatar||null;}
    this.singleOnly=saved.singleOnly===true;
    this.window=null;this.secondaryWindow=null;this.disposing=false;this.signature='';this.secondarySignature='';
    this.draggingSlot=null;this.draggingUntil=0;
    this.lastAttention=null;
    this.socialPhase='seek';this.socialScene='seek';this.socialTick=0;this.socialBeat=0;this.chaseDir=1;
    this.slotForSender=event=>{
      if(this.window&&!this.window.isDestroyed()&&event.sender===this.window.webContents&&
        (!event.senderFrame||event.senderFrame===this.window.webContents.mainFrame))return 'primary';
      if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()&&event.sender===this.secondaryWindow.webContents&&
        (!event.senderFrame||event.senderFrame===this.secondaryWindow.webContents.mainFrame))return 'secondary';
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
      const defaultBot=slot==='secondary'&&view.secondaryBot?view.secondaryBot:view.bot;
      const targetId=(typeof requestedBotId==='string'&&requestedBotId&&(view.bot?.id===requestedBotId||view.secondaryBot?.id===requestedBotId))
        ?requestedBotId:(defaultBot&&defaultBot.id);
      this.openMain(targetId);
      return {ok:true};
    });
    handle('companion:pet-hide',slot=>{
      const view=this.getView();
      if(slot==='secondary'&&view.secondaryBot?.id){
        return this.setEnabled(true,{botId:view.secondaryBot.id,action:'unpin'});
      }
      if(slot==='primary'&&this.pinnedBots.length>=2&&view.bot?.id){
        return this.setEnabled(true,{botId:view.bot.id,action:'unpin'});
      }
      return this.setEnabled(false);
    });
    handle('companion:pet-dock',(slot,edge)=>this.setDock(edge,slot));
    handle('companion:pet-expand',(slot,expanded)=>this.setExpanded(expanded,slot));
    handle('companion:pet-move',(slot,dx,dy,userDrag)=>this.moveBy(dx,dy,slot,userDrag));
    handle('companion:pet-attention',(slot,action)=>{
      this.lastAttention={slot,action,time:Date.now()};
      this.refresh();
      return {ok:true};
    });
    this.displayChanged=()=>{
      const displays=this.screen.getAllDisplays();
      if(this.compactBounds)this.compactBounds=dockBounds(this.compactBounds,displays,this.edge,false);
      if(this.window&&!this.window.isDestroyed())this.applyLayout(this.compactBounds||this.bounds,'primary');
      if(this.secondaryCompactBounds)this.secondaryCompactBounds=dockBounds(this.secondaryCompactBounds,displays,this.secondaryEdge,false);
      if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed())this.applyLayout(this.secondaryCompactBounds||this.secondaryBounds,'secondary');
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
  partnerProximity(baseView,slot){
    if(!baseView?.bot||!baseView?.secondaryBot)return null;
    const b1=this.window&&!this.window.isDestroyed()?this.window.getBounds():(this.bounds||petSize('free',false));
    const b2=this.secondaryWindow&&!this.secondaryWindow.isDestroyed()?this.secondaryWindow.getBounds():(this.secondaryBounds||this.defaultSecondaryBounds());
    const cx1=(b1.x||0)+70,cy1=(b1.y||0)+74;
    const cx2=(b2.x||0)+70,cy2=(b2.y||0)+74;
    const dx=cx2-cx1,dy=cy2-cy1;
    const distance=Math.round(Math.hypot(dx,dy));
    const nearby=distance<=260&&Math.abs(dy)<=160;
    const social={
      phase:this.socialPhase||'roam',
      scene:this.socialScene||'roam',
      beat:this.socialBeat||0
    };
    if(slot==='secondary'){
      return {
        id:baseView.bot.id,
        name:baseView.bot.name,
        avatar:baseView.bot.avatar,
        status:baseView.presence?.status||'idle',
        nearby,
        side:dx>=0?'left':'right',
        distance,
        ...social
      };
    }
    return {
      id:baseView.secondaryBot.id,
      name:baseView.secondaryBot.name,
      avatar:baseView.secondaryBot.avatar,
      status:baseView.secondaryBot.status||'idle',
      nearby,
      side:dx>=0?'right':'left',
      distance,
      ...social
    };
  }
  view(){return this.viewForSlot('primary');}
  viewForSlot(slot='primary'){
    const base=this.getView()||{};
    const partner=this.partnerProximity(base,slot);
    const attention=(this.lastAttention&&(Date.now()-this.lastAttention.time<3500))?this.lastAttention:null;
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
        layout:{
          edge:this.secondaryEdge,
          expanded:this.secondaryExpanded,
          orientation:['left','right'].includes(this.secondaryEdge)?'vertical':'horizontal'
        }
      };
    }
    return {
      ...base,
      slot:'primary',
      separateWindows:Boolean(base.secondaryBot),
      partner,
      attention,
      layout:{
        edge:this.edge,
        expanded:this.expanded,
        orientation:['left','right'].includes(this.edge)?'vertical':'horizontal'
      }
    };
  }
  persist(){
    writeJson(this.file,{
      enabled:this.enabled,
      bounds:this.compactBounds||this.bounds,
      edge:this.edge,
      ...(this.secondaryBounds?{secondaryBounds:this.secondaryCompactBounds||this.secondaryBounds,secondaryEdge:this.secondaryEdge}:{}),
      ...(this.botId?{botId:this.botId}:{}),
      ...(this.botAvatar?{botAvatar:this.botAvatar}:{}),
      ...(this.pinnedBots.length?{pinnedBots:this.pinnedBots}:{}),
      ...(this.singleOnly?{singleOnly:true}:{})
    });
  }
  restore(){if(this.enabled)this.create();}
  moveBy(dx,dy,slot='primary',userDrag=false){
    if(!Number.isFinite(dx)||!Number.isFinite(dy))return {ok:false};
    const isSecondary=slot==='secondary';
    const targetWin=isSecondary?this.secondaryWindow:this.window;
    if(!targetWin||targetWin.isDestroyed())return {ok:false};
    const current=targetWin.getBounds();
    const displays=this.screen.getAllDisplays();
    const area=workArea(current,displays);
    const isDragMove=userDrag==='move';
    const isFling=userDrag==='fling';
    const isDragEnd=userDrag===true||userDrag==='end';
    if(!isDragMove&&!isDragEnd&&!isFling){
      const curEdge=isSecondary?this.secondaryEdge:this.edge;
      const curExpanded=isSecondary?this.secondaryExpanded:this.expanded;
      if(curEdge!=='free'||curExpanded)return {ok:false};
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
    if(isSecondary)this.secondaryBounds=nextBounds;
    else this.bounds=nextBounds;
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
      if(isSecondary){
        this.secondaryEdge=nearestEdge(nextBounds,displays);
        this.applyLayout(nextBounds,'secondary');
      }else{
        this.edge=nearestEdge(nextBounds,displays);
        this.applyLayout(nextBounds,'primary');
      }
      if(this.window&&!this.window.isDestroyed()&&this.secondaryWindow&&!this.secondaryWindow.isDestroyed()){
        const b1=this.window.getBounds(),b2=this.secondaryWindow.getBounds();
        if(Math.hypot((b2.x||0)-(b1.x||0),(b2.y||0)-(b1.y||0))<=220){
          this.socialPhase='interact';this.socialScene='highfive';this.socialTick=0;this.socialBeat++;
        }
      }
      try{this.persist();}catch(_){}
      this.refresh();
    }else{
      this.refresh();
    }
    return {ok:true,bounds:nextBounds};
  }
  stepSocialDirector(base){
    if(!this.enabled||!base?.bot||!base?.secondaryBot)return;
    if(!this.window||this.window.isDestroyed()||!this.secondaryWindow||this.secondaryWindow.isDestroyed())return;
    if(this.draggingSlot||Date.now()<(this.draggingUntil||0))return;
    if(this.edge!=='free'||this.secondaryEdge!=='free')return;
    if(this.expanded||this.secondaryExpanded||base.mode==='quiet')return;
    const b1=this.window.getBounds(),b2=this.secondaryWindow.getBounds();
    const displays=this.screen.getAllDisplays();
    const area=workArea(b1,displays);
    const minX=area.x+24,maxX=Math.max(minX,area.x+area.width-b1.width-24);
    const minY=area.y+24,maxY=Math.max(minY,area.y+area.height-b1.height-24);
    const clampX=v=>Math.round(Math.max(minX,Math.min(v,maxX)));
    const clampY=v=>Math.round(Math.max(minY,Math.min(v,maxY)));
    const stepToward=(cur,target,maxStep)=>Math.abs(target-cur)<=maxStep?target:cur+Math.sign(target-cur)*maxStep;
    const p1Left=b1.x<=b2.x;
    const dx=b2.x-b1.x,dy=b2.y-b1.y,dist=Math.hypot(dx,dy);
    const pStatus=base.presence?.status||'idle',sStatus=base.secondaryBot.status||'idle';
    const someoneBusy=['working','running','thinking','waiting'].includes(pStatus)||['working','running','thinking','waiting'].includes(sStatus);
    this.socialBeat=(this.socialBeat||0)+1;
    this.socialTick=(this.socialTick||0)+1;
    let next1={...b1},next2={...b2};
    if(someoneBusy&&dist>165){
      this.socialPhase='seek';
    }
    if(this.socialPhase==='seek'){
      this.socialScene='seek';
      const midX=clampX((b1.x+b2.x)/2);
      const midY=clampY((b1.y+b2.y)/2);
      const gap=132;
      const target1X=clampX(midX+(p1Left?-gap/2:gap/2));
      const target2X=clampX(midX+(p1Left?gap/2:-gap/2));
      next1.x=stepToward(b1.x,target1X,26);
      next2.x=stepToward(b2.x,target2X,26);
      next1.y=stepToward(b1.y,midY,16);
      next2.y=stepToward(b2.y,midY,16);
      if((Math.abs(next1.x-target1X)<=8&&Math.abs(next2.x-target2X)<=8&&Math.abs(next1.y-next2.y)<=12)||this.socialTick>=10){
        this.socialPhase='interact';this.socialTick=0;
      }
    }else if(this.socialPhase==='interact'){
      const midY=clampY((b1.y+b2.y)/2);
      const midX=clampX((b1.x+b2.x)/2);
      const scenes=['highfive','seesaw','gossip','toss','syncjump'];
      const sc=someoneBusy?'cheer':scenes[Math.floor(this.socialTick/3)%scenes.length];
      this.socialScene=sc;
      const desiredGap=sc==='highfive'?118:sc==='toss'?142:134;
      const target1X=clampX(midX+(p1Left?-desiredGap/2:desiredGap/2));
      const target2X=clampX(midX+(p1Left?desiredGap/2:-desiredGap/2));
      next1.x=stepToward(b1.x,target1X,16);
      next2.x=stepToward(b2.x,target2X,16);
      next1.y=stepToward(b1.y,midY,10);
      next2.y=stepToward(b2.y,midY,10);
      if(!someoneBusy&&this.socialTick>=12){
        this.socialPhase='chase';this.socialTick=0;
        this.chaseDir=(midX>(area.x+area.width/2))?-1:1;
      }
    }else if(this.socialPhase==='chase'){
      this.socialScene='chase';
      const stepX=this.chaseDir*24;
      const waveY=Math.round(Math.sin(this.socialBeat*0.9)*6);
      next1.x=clampX(b1.x+stepX);
      next2.x=clampX(b2.x+stepX);
      next1.y=clampY(b1.y+waveY);
      next2.y=clampY(b2.y-waveY);
      if(next1.x<=minX+10||next2.x<=minX+10)this.chaseDir=1;
      if(next1.x>=maxX-10||next2.x>=maxX-10)this.chaseDir=-1;
      if(this.socialTick>=6){
        this.socialPhase='disperse';this.socialTick=0;
      }
    }else if(this.socialPhase==='disperse'){
      this.socialScene='disperse';
      const dir1=p1Left?-1:1;
      next1.x=clampX(b1.x+dir1*22);
      next2.x=clampX(b2.x-dir1*22);
      if(Math.abs(next2.x-next1.x)>=236||this.socialTick>=4){
        this.socialPhase='roam';this.socialTick=0;
      }
    }else{
      this.socialScene='roam';
      const drift1=Math.round(Math.sin(this.socialBeat*0.6)*14);
      const drift2=Math.round(Math.cos(this.socialBeat*0.6)*14);
      next1.x=clampX(b1.x+drift1);
      next2.x=clampX(b2.x+drift2);
      if(this.socialTick>=4||dist<=190){
        this.socialPhase=dist<=190?'interact':'seek';
        this.socialTick=0;
      }
    }
    if(!sameBounds(next1,b1)){
      this.bounds=next1;
      if(typeof this.window.setPosition==='function')this.window.setPosition(next1.x,next1.y,false);
      else this.window.setBounds(next1);
    }
    if(!sameBounds(next2,b2)){
      this.secondaryBounds=next2;
      if(typeof this.secondaryWindow.setPosition==='function')this.secondaryWindow.setPosition(next2.x,next2.y,false);
      else this.secondaryWindow.setBounds(next2);
    }
  }
  applyLayout(bounds,slot='primary'){
    const displays=this.screen.getAllDisplays();
    if(slot==='secondary'){
      this.secondaryBounds=dockBounds(bounds,displays,this.secondaryEdge,this.secondaryExpanded);
      if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()&&!sameBounds(this.secondaryWindow.getBounds(),this.secondaryBounds)){
        this.secondaryWindow.setBounds(this.secondaryBounds);
      }
      this.refresh();
      return;
    }
    this.bounds=dockBounds(bounds,displays,this.edge,this.expanded);
    if(this.window&&!this.window.isDestroyed()&&!sameBounds(this.window.getBounds(),this.bounds))this.window.setBounds(this.bounds);
    this.refresh();
  }
  setDock(edge,slot='primary'){
    if(!EDGES.has(edge))throw new Error('无效的停靠方向');
    const displays=this.screen.getAllDisplays();
    if(slot==='secondary'){
      const previous={secondaryEdge:this.secondaryEdge,secondaryBounds:this.secondaryBounds,secondaryCompactBounds:this.secondaryCompactBounds};
      const bounds=this.secondaryCompactBounds||(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()?this.secondaryWindow.getBounds():this.secondaryBounds);
      this.secondaryEdge=edge;
      this.secondaryCompactBounds=this.secondaryExpanded?dockBounds(bounds,displays,edge,false):null;
      this.secondaryBounds=dockBounds(bounds,displays,edge,this.secondaryExpanded);
      try{this.persist();}catch(error){Object.assign(this,previous);throw error;}
      try{this.applyLayout(this.secondaryBounds,'secondary');}catch(error){
        Object.assign(this,previous);try{this.persist();}catch(_){}throw error;
      }
      return this.viewForSlot('secondary');
    }
    const previous={edge:this.edge,bounds:this.bounds,compactBounds:this.compactBounds};
    const bounds=this.compactBounds||(this.window&&!this.window.isDestroyed()?this.window.getBounds():this.bounds);
    this.edge=edge;
    this.compactBounds=this.expanded?dockBounds(bounds,displays,edge,false):null;
    this.bounds=dockBounds(bounds,displays,edge,this.expanded);
    // Persist before changing the native window so an IO failure leaves it unchanged.
    try{this.persist();}catch(error){Object.assign(this,previous);throw error;}
    try{this.applyLayout(this.bounds,'primary');}catch(error){
      Object.assign(this,previous);try{this.persist();}catch(_){}throw error;
    }
    return this.viewForSlot('primary');
  }
  setExpanded(expanded,slot='primary'){
    if(typeof expanded!=='boolean')throw new Error('展开状态必须是布尔值');
    if(slot==='secondary'){
      if(expanded!==this.secondaryExpanded){
        const previous={secondaryExpanded:this.secondaryExpanded,secondaryBounds:this.secondaryBounds,secondaryCompactBounds:this.secondaryCompactBounds};
        const anchor=this.secondaryCompactBounds||this.secondaryBounds;
        this.secondaryCompactBounds=expanded?{...this.secondaryBounds}:null;this.secondaryExpanded=expanded;
        try{this.applyLayout(anchor,'secondary');}catch(error){Object.assign(this,previous);throw error;}
      }
      return this.viewForSlot('secondary');
    }
    if(expanded!==this.expanded){
      const previous={expanded:this.expanded,bounds:this.bounds,compactBounds:this.compactBounds};
      const anchor=this.compactBounds||this.bounds;
      this.compactBounds=expanded?{...this.bounds}:null;this.expanded=expanded;
      try{this.applyLayout(anchor,'primary');}catch(error){Object.assign(this,previous);throw error;}
    }
    return this.viewForSlot('primary');
  }
  setEnabled(value,pin){
    if(typeof value!=='boolean')throw new Error('伙伴开关必须是布尔值');
    if(!value&&this.window&&!this.window.isDestroyed())this.bounds=dockBounds(this.compactBounds||this.window.getBounds(),this.screen.getAllDisplays(),this.edge,false);
    if(!value&&this.secondaryWindow&&!this.secondaryWindow.isDestroyed())this.secondaryBounds=dockBounds(this.secondaryCompactBounds||this.secondaryWindow.getBounds(),this.screen.getAllDisplays(),this.secondaryEdge,false);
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
    try{
      if(nextEnabled){this.create();this.refresh();}
      else{
        this.destroySecondaryWindow();
        if(this.window&&!this.window.isDestroyed())this.window.destroy();
      }
    }catch(e){Object.assign(this,previous);try{this.persist();}catch(_){}throw e;}
    this.changed(this.status());return this.status();
  }
  ensureSecondaryWindow(){
    if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()){
      this.secondaryWindow.showInactive();
      return;
    }
    this.secondaryExpanded=false;this.secondaryCompactBounds=null;
    const displays=this.screen.getAllDisplays();
    const initial=this.secondaryBounds||this.defaultSecondaryBounds();
    this.secondaryBounds=dockBounds(initial,displays,this.secondaryEdge,false);
    // Avoid exact overlap with primary window
    if(this.bounds&&Math.hypot((this.secondaryBounds.x||0)-(this.bounds.x||0),(this.secondaryBounds.y||0)-(this.bounds.y||0))<80){
      this.secondaryBounds=this.defaultSecondaryBounds();
    }
    const w=new this.BrowserWindow({...this.secondaryBounds,title:this.language==='en'?'OpenBot Companion 2':'OpenBot 桌面伙伴 2',frame:false,transparent:true,backgroundColor:'#00000000',resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,alwaysOnTop:true,show:false,hasShadow:false,webPreferences:{preload:path.join(this.root,'src','companion-preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,partition:'openbot-desktop-companion'}});
    this.secondaryWindow=w;this.secondarySignature='';
    w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    w.webContents.on('will-navigate',e=>e.preventDefault());
    w.once('ready-to-show',()=>{if(this.enabled&&!w.isDestroyed())w.showInactive();});
    w.webContents.on('did-finish-load',()=>this.refresh());
    w.on('move',()=>{
      if(sameBounds(w.getBounds(),this.secondaryBounds))return;
      clearTimeout(this.secondaryMoveTimer);
      this.secondaryMoveTimer=setTimeout(()=>{
        if(w.isDestroyed()||sameBounds(w.getBounds(),this.secondaryBounds))return;
        const bounds=w.getBounds();this.secondaryCompactBounds=null;this.secondaryEdge=nearestEdge(bounds,this.screen.getAllDisplays());
        this.applyLayout(bounds,'secondary');
        try{this.persist();}catch(_){}
      },350);
    });
    w.on('closed',()=>{
      clearTimeout(this.secondaryMoveTimer);this.secondaryWindow=null;this.secondarySignature='';
    });
    w.loadFile(path.join(this.root,'renderer','desktop-pet.html'),{query:{uiLanguage:this.language==='en'?'en':'zh-CN',slot:'secondary'}});
  }
  destroySecondaryWindow(){
    clearTimeout(this.secondaryMoveTimer);
    if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()){
      try{this.secondaryBounds=dockBounds(this.secondaryCompactBounds||this.secondaryWindow.getBounds(),this.screen.getAllDisplays(),this.secondaryEdge,false);}catch(_){}
      this.secondaryWindow.destroy();
    }
    this.secondaryWindow=null;this.secondarySignature='';
  }
  create(){
    if(this.window&&!this.window.isDestroyed()){
      this.window.showInactive();
      const base=this.getView()||{};
      if(base.secondaryBot)this.ensureSecondaryWindow();
      else this.destroySecondaryWindow();
      return;
    }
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
        this.applyLayout(bounds,'primary');
        try{this.persist();}catch(_){}
      },350);
    });
    w.on('closed',()=>{
      clearInterval(this.timer);clearTimeout(this.moveTimer);this.window=null;
      this.destroySecondaryWindow();
      if(this.enabled&&!this.disposing){this.enabled=false;try{this.persist();}catch(_){}this.changed(this.status());}
    });
    w.loadFile(path.join(this.root,'renderer','desktop-pet.html'),{query:{uiLanguage:this.language==='en'?'en':'zh-CN',slot:'primary'}});
    const base=this.getView()||{};
    if(base.secondaryBot)this.ensureSecondaryWindow();
    this.timer=setInterval(()=>{
      const b=this.getView()||{};
      this.stepSocialDirector(b);
      this.refresh();
    },650);this.timer.unref();
  }
  refresh(){
    if(!this.window||this.window.isDestroyed())return;
    const base=this.getView()||{};
    if(this.enabled&&base.secondaryBot)this.ensureSecondaryWindow();
    else if(this.secondaryWindow)this.destroySecondaryWindow();
    const view=this.viewForSlot('primary'),key=JSON.stringify(view);
    if(key!==this.signature){
      this.signature=key;
      this.window.webContents.send('companion:pet-update',view);
    }
    if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()){
      const secView=this.viewForSlot('secondary'),secKey=JSON.stringify(secView);
      if(secKey!==this.secondarySignature){
        this.secondarySignature=secKey;
        this.secondaryWindow.webContents.send('companion:pet-update',secView);
      }
    }
  }
  dispose(){
    if(this.window&&!this.window.isDestroyed()){this.bounds=dockBounds(this.compactBounds||this.window.getBounds(),this.screen.getAllDisplays(),this.edge,false);}
    if(this.secondaryWindow&&!this.secondaryWindow.isDestroyed()){this.secondaryBounds=dockBounds(this.secondaryCompactBounds||this.secondaryWindow.getBounds(),this.screen.getAllDisplays(),this.secondaryEdge,false);}
    try{this.persist();}catch(_){}
    this.disposing=true;clearInterval(this.timer);clearTimeout(this.moveTimer);clearTimeout(this.secondaryMoveTimer);
    for(const event of ['display-added','display-removed','display-metrics-changed'])this.screen.removeListener?.(event,this.displayChanged);
    this.destroySecondaryWindow();
    if(this.window&&!this.window.isDestroyed())this.window.destroy();
  }
}
module.exports={DesktopCompanion,companionView,clampBounds,dockBounds,nearestEdge,petSize};
