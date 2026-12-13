'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { RoomCaptureCoordinator } = require('./game-room-capture');
const fail = (message, code = 'ROOM_CAPTURE_INVALID') => Object.assign(new Error(message), { code });
const PUBLIC = 'public-spectator';
const same = (a,b) => ['spaceId','hallId','matchId','viewBotId','initiatorBotId'].every(k=>a?.[k]===b?.[k]);
const publicBot = b => ({ id:b.id, name:b.name, avatar:b.avatar, color:b.color });

function publicActiveRecording(value, coordinatorActive) {
  if(!value)return null;
  return {recordingId:value.recordingId,botId:value.botId,ownerBotId:value.botId,source:value.source,targetName:value.targetName,startedAt:value.startedAt,state:value.state==='reserved'?'starting':value.state,scope:value.scope?{...value.scope}:undefined,
    audio:{system:true,microphone:true},systemAudioScope:'system-wide',...(coordinatorActive?.state==='unknown'?{cleanupUnconfirmed:true,error:coordinatorActive.error?.message}:{})};
}
function roomRecordingStatus(plugin,capability,{bots=[],active=null,recordings=[],error=''}={}) {
  return {ok:true,...capability,supported:plugin.enabled&&capability.supported,plugin,bots,active,recordings,recent:recordings[0]||null,error};
}
function globalRoomRecordingStatus(plugin,capability,active) {
  return roomRecordingStatus(plugin,capability,{active:publicActiveRecording(active)});
}

// One host-owned viewer and the existing AppRecording store. No second recorder.
class GameRoomRecordingHost {
  constructor({ electron, gameService, getBots, recording, pluginStatus, appearance, onChanged = () => {}, root }) {
    Object.assign(this,{electron,gameService,getBots,recording,pluginStatus,appearance,onChanged,root});
    this.viewers = new Map(); this.closing = false; this.error = '';
    this.coordinator = new RoomCaptureCoordinator({
      getAuthorizedSnapshot: (input,context) => this.snapshot(input,context),
      subscribeChanges: (_binding,callback) => {
        const timer=setInterval(()=>{ if(!this.closing)callback(); },500);timer.unref?.();return ()=>clearInterval(timer);
      },
      createViewer: args => this.createViewer(args),
      closeViewer: async ({viewer}) => { await this.closeViewer(viewer);return {closed:true}; },
      capture: {
        reserve: ({ownerBotId,scope}) => {
          try { const r=this.recording.reserve(ownerBotId,{scope}); this.changed(); return r; }
          catch(error) { if(error.code==='APP_RECORDING_BUSY')error.code='ROOM_CAPTURE_BUSY';throw error; }
        },
        start: async ({ownerBotId,recordingId,...options}) => {
          await this.recording.startReserved(ownerBotId,recordingId,options);
          const finished=this.recording.getCompletion(ownerBotId,recordingId);
          finished.then(()=>this.changed(),()=>this.changed());this.changed();return {finished};
        },
        stop: async ({ownerBotId,recordingId,cancel}) => {
          try { return cancel ? await this.recording.cancel(ownerBotId,recordingId) : await this.recording.stop(ownerBotId,recordingId); }
          catch(error) { if(this.recording.statusExact(ownerBotId,recordingId).state!=='closed')throw error;this.error=error.message; }
          finally { this.changed(); }
        },
        status: ({recordingId}) => this.recording.statusExact(this.coordinator.active.scope.initiatorBotId,recordingId),
        release: ({ownerBotId,recordingId}) => { const r=this.recording.release(ownerBotId,recordingId);this.changed();return r; }
      },
      media: {
        describe: ({botId,recordingId}) => this.recording.describe(botId,recordingId),
        attach: ({botId,recordingId,expectedScope}) => ({ok:true,botId,metadata:this.recording.getMetadata(botId,recordingId,{expectedScope})})
      }
    },{timeoutMs:15000});
    for(const [channel,operation] of [['game-room-viewer:snapshot',v=>v.snapshot],['game-room-viewer:stop',async v=>this.stop(v.scope.initiatorBotId,v.recordingId,v.scope.hallId)]]) {
      electron.ipcMain.handle(channel,(event)=>{
        const v=[...this.viewers.values()].find(item=>!item.window.isDestroyed()&&item.window.webContents===event.sender);
        if(!v||event.senderFrame!==v.window.webContents.mainFrame||!this.validViewer(v,true))throw fail('观战窗口身份无效');
        return operation(v);
      });
    }
  }
  room(hallId) {
    const state=this.gameService.state();
    const hall=state.halls.find(h=>h.id===hallId),space=hall&&state.spaces.find(s=>s.id===hall.spaceId);
    if(!hall||!space||hall.botIds.some(id=>!space.memberBotIds.includes(id)))throw fail('房间或成员已不可用');
    return {hall,space,bots:this.getBots().filter(b=>hall.botIds.includes(b.id))};
  }
  authorizeScope(botId,scope) {
    try { const {hall}=this.room(scope.hallId);return scope.initiatorBotId===botId&&scope.spaceId===hall.spaceId&&scope.viewBotId===PUBLIC&&hall.botIds.includes(botId); }
    catch { return false; }
  }
  snapshot({hallId,viewBotId=PUBLIC},context) {
    if(this.closing)throw fail('录制宿主正在关闭');
    if(viewBotId!==PUBLIC)throw fail('房间录制仅使用公共观战视角');
    const {hall,space,bots}=this.room(hallId),bot=bots.find(b=>b.id===context.botId);
    if(!bot||['node','remote'].includes(bot.executionLocation))throw fail('请选择本房间的本机 Bot');
    const authorizationKey=crypto.createHash('sha256').update(JSON.stringify([space.memberBotIds.slice().sort(),bots.map(b=>[b.id,b.executionLocation,b.settingsRevision,b.permissionRevision])])).digest('hex');
    return {roomSnapshot:{spaceId:hall.spaceId,hallId,matchId:hall.matchId,viewBotId:PUBLIC},membership:{memberBotIds:hall.botIds.slice(),authorizedViewBotIds:[]},authorizationKey,engineAvailable:true,captureAllowed:true,publicHall:hall};
  }
  bindAgent(botId,hallId,{guard,signal}={}) { const snap=this.snapshot({hallId},{kind:'agent',botId});return {kind:'agent',botId,roomBinding:{...snap.roomSnapshot},guard,signal}; }
  viewerDocument() { return path.join(this.root,'renderer','game-room-viewer.html'); }
  validViewer(v,allowHidden=false) {
    return !v.failed&&!v.window.isDestroyed()&&!v.window.webContents.isDestroyed()&&(allowHidden||(v.window.isVisible()&&!v.window.isMinimized()))&&
      v.window.webContents.getURL().split('?')[0]===pathToFileURL(this.viewerDocument()).href;
  }
  invalidateViewer(v,reason) {
    if(v.failed||v.allowClose)return;
    v.failed=true;this.error=reason;
    const r=this.coordinator.active;
    if(r?.recordingId===v.recordingId) {
      r.error=fail(reason,'ROOM_CAPTURE_VIEWER_FAILED');
      this.coordinator.shutdown(r,{cancel:true,reason:'viewer-failed'}).then(()=>this.changed(),error=>{this.error=error.message;this.changed();});
    }
    this.changed();
  }
  async createViewer({scope,publicHall,recordingId}) {
    if(this.closing)throw fail('录制宿主正在关闭');
    const {BrowserWindow}=this.electron;
    const window=new BrowserWindow({width:1280,height:800,minWidth:800,minHeight:600,show:false,title:publicHall.name+' · 录制',
      backgroundColor:this.appearance().effective==='dark'?'#17191c':'#f6f7f8',
      webPreferences:{preload:path.join(this.root,'src','game-room-viewer-preload.js'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:false}});
    const v={window,recordingId,scope:Object.freeze({...scope}),targetId:crypto.randomBytes(16).toString('hex'),snapshot:null};
    const makeSnapshot=hall=>({scope:{...scope},publicHall:structuredClone(hall),bots:this.room(scope.hallId).bots.map(publicBot),language:this.appearance().activeLanguage,appearance:this.appearance().effective,status:{active:this.active(),message:this.error}});
    v.snapshot=makeSnapshot(publicHall);
    v.validate=bound=>same(bound,v.scope)&&this.validViewer(v);
    v.update=({scope:bound,publicHall:hall})=>{if(!same(bound,v.scope)||!this.validViewer(v))throw fail('观战窗口已改变');v.snapshot=makeSnapshot(hall);window.webContents.send('game-room-viewer:changed',v.snapshot);};
    this.viewers.set(recordingId,v);
    window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    window.webContents.on('will-navigate',(event)=>event.preventDefault());
    window.webContents.on('will-attach-webview',event=>event.preventDefault());
    window.webContents.on('render-process-gone',()=>this.invalidateViewer(v,'观战窗口已崩溃，录制已取消'));
    window.webContents.on('did-fail-load',(_event,_code,_description,_url,isMainFrame)=>{
      if(isMainFrame)this.invalidateViewer(v,'观战窗口加载失败，录制已取消');
    });
    window.on('close',event=>{
      if(v.allowClose)return;
      event.preventDefault();this.stop(scope.initiatorBotId,recordingId,scope.hallId).catch(error=>{this.error=error.message;this.changed();});
    });
    try {
      await window.loadFile(this.viewerDocument(),{query:{uiLanguage:this.appearance().activeLanguage}});
      if(this.closing)throw fail('录制宿主正在关闭');
      window.show();
      await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      if(!this.validViewer(v))throw fail('观战窗口未就绪');
      this.changed();return v;
    } catch(error) { v.allowClose=true;if(!window.isDestroyed())window.close();this.viewers.delete(recordingId);throw error; }
  }
  async closeViewer(v) {
    v.allowClose=true;
    if(!v.window.isDestroyed()) {
      const closed=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(fail('观战窗口关闭超时')),5000);v.window.once('closed',()=>{clearTimeout(timer);resolve();});});
      v.window.close();await closed;
    }
    this.viewers.delete(v.recordingId);
  }
  recordingWindow() {
    const record=this.recording.active;
    if(!record?.scope)return null;
    const v=this.viewers.get(record.recordingId);
    if(!v||!same(v.scope,record.scope)||!this.validViewer(v))throw fail('固定的录制窗口已不可用');
    return v.window;
  }
  async startBackend(backend,options) {
    if(!options.scope)return backend.start(options);
    const v=this.viewers.get(options.recordingId);
    if(!v||v.targetId!==options.targetId||!same(v.scope,options.scope)||!this.validViewer(v))throw fail('录制目标与房间不匹配');
    const session=await backend.start({...options,source:'app',targetId:undefined});
    return {...session,targetName:v.snapshot.publicHall.name,finished:session.finished.then(result=>({...result,targetName:v.snapshot.publicHall.name}))};
  }
  active() {
    return publicActiveRecording(this.recording.active,this.coordinator.active);
  }
  changed() {
    this.onChanged({active:this.active(),error:this.error});
    for(const v of this.viewers.values())if(!v.failed&&!v.window.isDestroyed()&&!v.window.webContents.isDestroyed()) {
      v.snapshot.status={active:this.active(),message:this.error};v.window.webContents.send('game-room-viewer:changed',v.snapshot);
    }
  }
  status({hallId,botId}={}) {
    const plugin=this.pluginStatus(),capability=this.recording.backend.status();
    const bots=hallId?this.room(hallId).bots.filter(b=>!['node','remote'].includes(b.executionLocation)).map(publicBot):[];
    const recordings=botId&&hallId&&bots.some(b=>b.id===botId)?this.recording.listRecordings(botId,{hallId}):[];
    return roomRecordingStatus(plugin,capability,{bots,active:this.active(),recordings,error:this.error});
  }
  async start(input,context) {
    const result=await this.coordinator.start(input,context);
    result.ready.then(()=>this.changed(),error=>{this.error=error.message;this.changed();});this.changed();
    return result;
  }
  async stop(botId,recordingId,hallId,context={kind:'user',botId}) {
    const result=await this.coordinator.stop({recordingId,hallId},context);this.changed();
    if(result.fenceRetained)throw fail(result.error||'录制停止尚未确认','ROOM_CAPTURE_UNKNOWN');
    let metadata;try{metadata=this.recording.getMetadata(botId,recordingId);}catch{}
    return {ok:true,...result,...(metadata||{}),active:this.active()};
  }
  async request(input={}) {
    const {action='status',hallId,botId,recordingId}=input;
    if(action==='status')return this.status(input);
    if(!botId||!hallId)throw fail('请选择录制房间与素材所属 Bot');
    const context={kind:'user',botId};
    if(action==='start') {const r=await this.start(input,context);return {ok:true,recordingId:r.recordingId,scope:r.scope,active:this.active()};}
    if(action==='stop')return this.stop(botId,recordingId,hallId);
    if(['read','attach'].includes(action)) {
      const result=await this.coordinator.attach({recordingId,hallId},context);
      return action==='attach'?result:this.recording.read(botId,recordingId);
    }
    throw fail('未知房间录制操作');
  }
  async close() {
    this.closing=true;this.coordinator.closed=true;
    const r=this.coordinator.active;
    if(r){r.stopping=true;r.controller.abort();r.unsub?.();}
    await this.recording.close();
    if(r)await this.coordinator.bounded(()=>r.ready.catch(()=>{}));
    for(const v of [...this.viewers.values()])await this.closeViewer(v);
    this.coordinator.active=null;
  }
}
module.exports={GameRoomRecordingHost,PUBLIC,globalRoomRecordingStatus};
