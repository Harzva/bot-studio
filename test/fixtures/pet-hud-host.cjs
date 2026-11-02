'use strict';
// An isolated, non-activating native Electron host for the shipped companion.
// It never starts main.js, opens user accounts, or displays a window on the desktop.
const {app,BrowserWindow,screen,ipcMain}=require('electron');
const path=require('node:path');
const {DesktopCompanion,companionView}=require('../../src/companion-window');
if(!process.env.OPENBOT_PET_TEST_HOME)throw Error('A dedicated test home is required');
app.setPath('userData',process.env.OPENBOT_PET_TEST_HOME);
app.whenReady().then(()=>{
  if(process.platform==='darwin')app.setActivationPolicy('prohibited');
  class HiddenWindow extends BrowserWindow {
    constructor(options){super({...options,show:false,webPreferences:{...options.webPreferences,backgroundThrottling:false}});}
    showInactive(){}
  }
  const state={activeId:'pet-a',companionMode:'natural',bots:[{id:'pet-a',name:'门门',avatar:'peek',color:'#5b8cff'}]};
  const live=new Map(),approvals=new Map(),outcomes=new Map();let tasks=[];
  const pet=new DesktopCompanion({BrowserWindow:HiddenWindow,screen,ipcMain,root:path.resolve(__dirname,'../..'),dir:process.env.OPENBOT_PET_TEST_HOME,language:process.env.OPENBOT_PET_TEST_LANGUAGE||'zh-CN',getView:()=>companionView(state,tasks,live,approvals,outcomes),openMain:id=>{globalThis.petTest.opened=id;},changed:()=>{}});
  globalThis.petTest={pet,opened:null,state,scenario(status){
    live.clear();approvals.clear();outcomes.clear();tasks=[];
    if(['thinking','working','waiting'].includes(status)){
      const run=new AbortController();run.botId='pet-a';run.companionReceived=status==='working';live.set('run-a',run);
      if(status==='waiting')approvals.set('approval-a',{runId:'run-a',arguments:'DO-NOT-EXPOSE'});
    }else if(status==='queued')tasks=[{id:'task-a',botId:'pet-a',status:'queued',prompt:'DO-NOT-EXPOSE'}];
    else if(['done','error','interrupted'].includes(status))outcomes.set('pet-a',{status:status==='error'?'failed':status,at:Date.now()});
    pet.refresh();return pet.view();
  },setMode(mode){state.companionMode=mode;pet.refresh();},setName(name){state.bots[0].name=name;pet.refresh();},empty(){state.bots=[];pet.refresh();}};
  pet.restore();if(!pet.enabled)pet.setEnabled(true);
  app.on('before-quit',()=>pet.dispose());
});
