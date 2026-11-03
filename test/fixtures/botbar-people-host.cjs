'use strict';
const {app, BrowserWindow, ipcMain, screen} = require('electron');
const fs = require('node:fs'), path = require('node:path'), {pathToFileURL} = require('node:url');
const root = process.env.OPENBOT_BOTBAR_RUNTIME_ROOT || path.resolve(__dirname, '../..');
const home = process.env.OPENBOT_BOTBAR_TEST_HOME, fixtureFile = process.env.OPENBOT_BOTBAR_FIXTURE;
if (!home || !fixtureFile || !process.env.OPENBOT_BOTBAR_NODE) throw Error('Owned fixture, home and Node are required');
const {createDesktopPluginHost} = require(path.join(root, 'src/desktop-plugin-host'));
const {createHumanTeamDesktop} = require(path.join(root, 'src/human-team-desktop'));
const {botbarView} = require(path.join(root, 'src/botbar-state'));
app.setPath('userData', home);app.on('window-all-closed',()=>{});
let host, service, mainWindow, ownedWindow;
app.whenReady().then(async()=>{
  const visible=process.env.OPENBOT_BOTBAR_TEST_VISIBLE==='1';
  if(process.platform==='darwin')app.setActivationPolicy(visible?'accessory':'prohibited');
  class HiddenWindow extends BrowserWindow {
    constructor(options){super({...options,show:false,webPreferences:{...options.webPreferences,backgroundThrottling:false}});ownedWindow=this;}
    showInactive(){if(visible)super.showInactive();}
  }
  const fixture=JSON.parse(fs.readFileSync(fixtureFile));
  const state={activeId:'brain',bots:[{id:'brain',name:'我的工作 Agent',avatar:'agent-openai'}, {id:'research',name:'研究 Agent',avatar:'agent-deepseek'}]};
  let modelCalls=0;
  service=await createHumanTeamDesktop({dir:path.join(home,'human-team'),persistSession:false,getBots:()=>state.bots,
    getPrimaryBotId:()=>state.activeId,model:{available:()=>false,run:async()=>{modelCalls++;throw Error('No model should be called');},close(){}}});
  await service.handle('configure',{identityURL:fixture.identityURL,nodeURL:fixture.nodeURL});
  await service.handle('signIn',fixture.login);
  const opened=[],agents=[];
  const fileURL=name=>pathToFileURL(path.join(root,'renderer',name)).href;
  const html='<!doctype html><html><head><meta charset="UTF-8"><title>Isolated team target</title><link rel="stylesheet" href="'+fileURL('openbot-macos.css')+'"><link rel="stylesheet" href="'+fileURL('openbot-human-team.css')+'"></head><body><script src="'+fileURL('openbot-i18n.js')+'"></script><script src="'+fileURL('openbot-human-team.js')+'"></script><script>window.OpenBotHumanTeam.init({bridge:window.grokbot});</script></body></html>';
  const targetFile=path.join(home,'team-target.html');fs.writeFileSync(targetFile,html);
  ipcMain.handle('human-team:action',async(_event,{action,input})=>{
    try{return await service.handle(action,input);}catch(error){return {ok:false,code:error.code,message:error.message};}
  });
  async function openCollaboration(target){
    opened.push(target);
    if(!mainWindow||mainWindow.isDestroyed()){
      mainWindow=new BrowserWindow({show:false,width:1000,height:760,webPreferences:{preload:path.join(root,'preload.js'),additionalArguments:['--openbot-ui-language='+(process.env.OPENBOT_BOTBAR_LANGUAGE||'zh-CN')],sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
      await mainWindow.loadFile(targetFile,{query:{uiLanguage:process.env.OPENBOT_BOTBAR_LANGUAGE||'zh-CN'}});
    }
    if(visible){mainWindow.show();mainWindow.focus();}
    mainWindow.webContents.send('botbar:open-collaboration',target);
  }
  const terminal={installed:false,enabled:false,settings:{},launchers:[],activeTerminals:0};
  host=await createDesktopPluginHost({home,trust:fixture.trust,
    fetch:async url=>new Response(String(url).endsWith('catalog.json')?JSON.stringify(fixture.catalog):fs.readFileSync(fixture.archive),{status:200}),
    nativeTerminal:{status:async()=>terminal,close:async()=>{},isBusy:()=>false},
    resolveTerminalScope:botId=>({botId,cwd:home}),resolveBot:id=>state.bots.some(b=>b.id===id),
    execPath:process.env.OPENBOT_BOTBAR_NODE,approve:async()=>true,
    nativeBotBarOptions:{BrowserWindow:HiddenWindow,screen,ipcMain,root,dir:home,language:process.env.OPENBOT_BOTBAR_LANGUAGE||'zh-CN',
      getView:()=>botbarView(state),openMain:id=>agents.push(id),readCollaboration:()=>service.collaborationSnapshot(),
      readCollaborationTask:(taskId,accountId)=>service.collaborationTask(taskId,accountId),
      runCollaboration:(action,input,accountId)=>service.collaborate(action,input,accountId),openCollaboration}
  });
  await host.start();await host.perform('botbar','install');await host.perform('botbar','enable');
  globalThis.botbarPeopleTest={host,service,state,opened,agents,window:()=>ownedWindow,mainWindow:()=>mainWindow,runtimeRoot:root,
    modelCalls:()=>modelCalls, async switchAccount(){host.refreshBotbarCollaboration();await service.handle('signOut');await service.handle('signIn',fixture.otherLogin);host.refreshBotbarCollaboration();},
    async signOut(){host.refreshBotbarCollaboration();await service.handle('signOut');host.refreshBotbarCollaboration();}};
  await host.manager.service.invoke('botbar','botbar.show',{}, {scope:{botId:'brain',cwd:home},capabilities:['botbar.display']});
}).catch(error=>{fs.writeFileSync(path.join(home,'startup-failure.txt'),error.stack);console.error(error);});
app.on('before-quit',event=>{
  if(!host&&!service)return;
  event.preventDefault();const currentHost=host,currentService=service;host=null;service=null;
  (async()=>{await currentHost?.close();await currentService?.close();app.quit();})().catch(error=>{console.error(error);app.exit(1);});
});
