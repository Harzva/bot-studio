'use strict';
const path = require('node:path');
const {readJson,writeJson} = require('./persistence');
const {summarize} = require('../renderer/openbot-presence');
const {normalizeMode} = require('../renderer/openbot-companion');
const {characters} = require('../renderer/openbot-characters');
const AVATARS = new Set(['orbit','sprout','pebble','wink','luma','nook','peek',...characters.map(c=>'pal-'+c.id)]);
const SIZE = {width:230,height:276};

function clampBounds(bounds, displays) {
  const areas = displays.map(d=>d.workArea);
  if (!areas.length) return {...SIZE,x:20,y:20};
  const b = bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? bounds : null;
  const area = (b && areas.find(a=>b.x+SIZE.width>a.x && b.x<a.x+a.width && b.y+SIZE.height>a.y && b.y<a.y+a.height)) || areas[0];
  return {...SIZE,x:Math.round(Math.max(area.x,Math.min(b?b.x:area.x+area.width-SIZE.width-24,area.x+Math.max(0,area.width-SIZE.width)))),y:Math.round(Math.max(area.y,Math.min(b?b.y:area.y+area.height-SIZE.height-24,area.y+Math.max(0,area.height-SIZE.height))))};
}

// Explicit projection: never send messages, credentials, files or task arguments.
function companionView(state, tasks, live, approvals, outcomes) {
  const bots = (state && state.bots) || [];
  const bot = bots.find(b=>b.id===state.activeId) || bots.find(b=>b.id===state.primaryBotId) || bots[0];
  if (!bot) return {bot:null,presence:{status:'idle',label:'先认识一个伙伴',activeCount:0},mode:normalizeMode(state && state.companionMode)};
  const runs = Array.from(live.entries()).filter(([,c])=>c.botId===bot.id && !c.signal.aborted);
  const waiting = runs.some(([,c])=>c.companionWaiting) || Array.from(approvals.values()).some(a=>runs.some(([id])=>id===a.runId));
  const pending = runs.length ? {id:runs[0][0],text:runs.some(([,c])=>c.companionReceived)?' ':''} : null;
  const presence = summarize(bot.id,{tasks,pending,approvals:waiting?[{state:'pending'}]:[],outcome:outcomes.get(bot.id)});
  return {bot:{id:bot.id,name:String(bot.name||'OpenBot').slice(0,60),avatar:AVATARS.has(bot.avatar)?bot.avatar:'orbit',color:/^#[0-9a-f]{6}$/i.test(bot.color)?bot.color:'#5b8cff'},presence,mode:normalizeMode(state.companionMode)};
}

class DesktopCompanion {
  constructor(options) {
    Object.assign(this,options);
    this.file=path.join(this.dir,'companion-window.json');
    const saved=readJson(this.file,{},v=>v && typeof v==='object' && !Array.isArray(v)).value;
    this.enabled=saved.enabled===true;this.bounds=saved.bounds;this.window=null;this.disposing=false;this.signature='';
    const handle=(channel,fn)=>this.ipcMain.handle(channel,(event)=>{
      if (!this.window || this.window.isDestroyed() || event.sender!==this.window.webContents ||
        (event.senderFrame && event.senderFrame!==this.window.webContents.mainFrame)) throw new Error('拒绝非伙伴窗口的请求');
      return fn();
    });
    handle('companion:pet-state',()=>this.getView());
    handle('companion:pet-open',()=>{const view=this.getView();this.openMain(view.bot && view.bot.id);return {ok:true};});
    handle('companion:pet-hide',()=>this.setEnabled(false));
  }
  status(){return {enabled:this.enabled,available:true};}
  persist(){writeJson(this.file,{enabled:this.enabled,bounds:this.bounds});}
  restore(){if(this.enabled)this.create();}
  setEnabled(value){
    if (typeof value!=='boolean') throw new Error('伙伴开关必须是布尔值');
    if (!value && this.window && !this.window.isDestroyed()) this.bounds=clampBounds(this.window.getBounds(),this.screen.getAllDisplays());
    const previous=this.enabled;this.enabled=value;
    try{this.persist();}catch(e){this.enabled=previous;throw e;}
    try { if(value)this.create();else if(this.window&&!this.window.isDestroyed())this.window.destroy(); }
    catch(e){this.enabled=previous;try{this.persist();}catch(_){}throw e;}
    this.changed(this.status());return this.status();
  }
  create(){
    if(this.window&&!this.window.isDestroyed()){this.window.showInactive();return;}
    const bounds=clampBounds(this.bounds,this.screen.getAllDisplays());
    const w=new this.BrowserWindow({...bounds,title:this.language==='en'?'OpenBot Companion':'OpenBot 桌面伙伴',frame:false,transparent:true,backgroundColor:'#00000000',resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,alwaysOnTop:true,show:false,hasShadow:false,webPreferences:{preload:path.join(this.root,'src','companion-preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,partition:'openbot-desktop-companion'}});
    this.window=w;this.signature='';
    w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    w.webContents.on('will-navigate',e=>e.preventDefault());
    w.once('ready-to-show',()=>{if(this.enabled&&!w.isDestroyed())w.showInactive();});
    w.webContents.on('did-finish-load',()=>this.refresh());
    w.on('move',()=>{
      clearTimeout(this.moveTimer);
      this.moveTimer=setTimeout(()=>{
        if(w.isDestroyed())return;
        const safe=clampBounds(w.getBounds(),this.screen.getAllDisplays());
        this.bounds=safe;
        if(w.getBounds().x!==safe.x||w.getBounds().y!==safe.y)w.setPosition(safe.x,safe.y);
        try{this.persist();}catch(_){}
      },350);
    });
    w.on('closed',()=>{
      clearInterval(this.timer);clearTimeout(this.moveTimer);this.window=null;
      if(this.enabled&&!this.disposing){this.enabled=false;try{this.persist();}catch(_){}this.changed(this.status());}
    });
    w.loadFile(path.join(this.root,'renderer','desktop-pet.html'), {query:{uiLanguage:this.language==='en'?'en':'zh-CN'}});
    this.timer=setInterval(()=>this.refresh(),750);this.timer.unref();
  }
  refresh(){
    if(!this.window||this.window.isDestroyed())return;
    const view=this.getView(),key=JSON.stringify(view);
    if(key===this.signature)return;
    this.signature=key;this.window.webContents.send('companion:pet-update',view);
  }
  dispose(){if(this.window&&!this.window.isDestroyed()){this.bounds=clampBounds(this.window.getBounds(),this.screen.getAllDisplays());try{this.persist();}catch(_){}}this.disposing=true;clearInterval(this.timer);clearTimeout(this.moveTimer);if(this.window&&!this.window.isDestroyed())this.window.destroy();}
}
module.exports={DesktopCompanion,companionView,clampBounds};
