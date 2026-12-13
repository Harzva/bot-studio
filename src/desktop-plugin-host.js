'use strict';
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createDesktopPluginManager}=require('./desktop-plugin-manager');
const {createDesktopTerminalBroker}=require('./desktop-plugin-terminal-broker');
const {createGenericPluginHostRegistry}=require('./desktop-plugin-generic-host');
const {createOpenScreenBroker}=require('./desktop-plugin-openscreen-broker');
const {HOST_API_VERSION}=require('./desktop-plugin-contract');
const terminalProtocol=require('./desktop-plugin-terminal-protocol');
const nasProtocol=require('./desktop-plugin-nas-protocol');
const {canonical}=require('./desktop-plugin-contract');
const failure=message=>Object.assign(new Error(message),{code:'DESKTOP_PLUGIN_UNAVAILABLE'});
async function drainDesktopPluginHost(resources){
  const errors=[];for(const close of resources){try{await close();}catch(error){errors.push(error);}}
  if(errors.length)throw new AggregateError(errors,'Desktop plugin cleanup incomplete');
}

async function createDesktopPluginHost({home,trust,nativeTerminal,resolveTerminalScope,resolveBot,nativeCaptureOptions,nativeBotBarOptions,nasEntry,
  execPath=process.execPath,fetch,assertOpen=()=>{},assertUnreferenced=()=>{},approve,onChanged=()=>{},openScreenHost,algorithmLab,fileBroker=null,proactiveEntry,teamEntry,contextStudioEntry,optionalKnowledgeEntry}){
  if(typeof approve!=='function')throw failure('Desktop plugin approval surface is required');
  let manager;const pendingApprovals=new Set();
  // The app ships its existing Node runtime. Do not assume Electron's own Node
  // version matches the plugin contract, and do not inherit Node loader options.
  const node=execFileSync(execPath,['--version'],{encoding:'utf8',timeout:3000,env:{PATH:'/usr/bin:/bin',ELECTRON_RUN_AS_NODE:'1'}}).trim().replace(/^v/,'');
  const hostRegistry=createGenericPluginHostRegistry();
  const capture=hostRegistry.createCaptureHost({getService:()=>manager.service,resolveBot,nativeOptions:nativeCaptureOptions,execPath});
  const computer=hostRegistry.createComputerHost({getService:()=>manager.service,resolveBot});
  const botbar=hostRegistry.createBotbarHost({getService:()=>manager.service,resolveBot,nativeOptions:nativeBotBarOptions});
  const algorithm=hostRegistry.createAlgorithmHost({getService:()=>manager.service,resolveBot,home,lab:algorithmLab,assertOpen});
  const proactive=proactiveEntry && optionalKnowledgeEntry
    ? require('./desktop-plugin-proactive-broker').createProactiveBroker({...proactiveEntry,home,
      getService:()=>manager.service,assertOpen,resolveScope:optionalKnowledgeEntry.resolveScope,getWorkspace:optionalKnowledgeEntry.getWorkspace})
    : null;
  let reflectionChanged;
  const broker={...createDesktopTerminalBroker({native:nativeTerminal,resolveScope:resolveTerminalScope}),...hostRegistry.getBroker(),...(openScreenHost?createOpenScreenBroker({host:openScreenHost}):{}),
    ...(nasEntry?require('./desktop-plugin-nas-broker').createDesktopNasBroker(nasEntry):{}),
    ...proactive?.broker,
    ...(teamEntry?require('./desktop-plugin-team-broker').createTeamBroker(teamEntry):{}),
    ...(contextStudioEntry?require('./desktop-plugin-contextstudio-broker').createContextStudioBroker(contextStudioEntry):{}),
    ...(optionalKnowledgeEntry?require('./desktop-plugin-knowledge-brokers').createOptionalKnowledgeBrokers({
      ...optionalKnowledgeEntry,home,getService:()=>manager.service,onReflectionChange:handler=>{reflectionChanged=handler;}
    }):{})};
  const {RENDERER_ASSET_CAPABILITY,DESCRIPTOR_CAPABILITY}=require('./desktop-plugin-contract');
  const host={osVersion:os.release(),node,capabilities:[RENDERER_ASSET_CAPABILITY,DESCRIPTOR_CAPABILITY,...(proactive?['proactive-review.automation.v1']:[]),...(teamEntry?['team-planner.missions.v1']:[]),...(nasEntry?['nas.entry.v1']:[]),...(contextStudioEntry?['contextstudio.metadata.v1']:[]),...(optionalKnowledgeEntry?['obsidian.vault.v1','obsidian.index.v1','obsidian.sync.v1','obsidian.sessions.v1','asset-evolution.metadata.v1',
      ...(optionalKnowledgeEntry.readTrace?['asset-evolution.trace.v1']:[]),
      ...(optionalKnowledgeEntry.getOrganization&&optionalKnowledgeEntry.approveOrganization&&optionalKnowledgeEntry.verifyCandidate?['asset-evolution.workspace.v1']:[]),'project-media.metadata.v1','project-media.filter.v1',
      ...(optionalKnowledgeEntry.previewMedia?['project-media.preview.v1']:[]),
      ...(optionalKnowledgeEntry.chooseMediaOutput?['project-media.export.v1']:[]),'proactive-review.metadata.v1','proactive-review.evidence.v1']:[])]};
  try{
    manager=await createDesktopPluginManager({home:path.join(home,'desktop-plugins-v1'),trust,broker,fetch,assertOpen,assertUnreferenced,onChanged:()=>{botbar.sync();algorithm.sync();proactive?.sync();onChanged();},legacy:require('./desktop-plugin-legacy').legacyDesktopPlugins(home),host,processOptions:{execPath,shutdownMs:10000}});
  }catch(error){await drainDesktopPluginHost([()=>algorithm.close(),()=>computer.close(),()=>botbar.close(),()=>capture.close()]);throw error;}
  async function perform(id,action,options={}){
    const controller=new AbortController();pendingApprovals.add(controller);
    options={...options,signal:options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal};
    let proposal;
    try{
    assertOpen();options.signal?.throwIfAborted();options.guard?.();
    proposal=await manager.prepare(id,action,options);
      assertOpen();options.signal.throwIfAborted();options.guard?.();
      if(!await (options.approve||approve)(proposal,options))throw Object.assign(new Error('插件操作未获批准。'),{code:'DESKTOP_PLUGIN_APPROVAL'});
      assertOpen();options.signal?.throwIfAborted();options.guard?.();await manager.commit(proposal.token,{signal:options.signal,guard:()=>{assertOpen();options.guard?.();}});
      return manager.status(id);
    }finally{if(proposal)manager.discard(proposal.token);pendingApprovals.delete(controller);}
  }
  async function importLocal(input,options={}){
    const controller=new AbortController();pendingApprovals.add(controller);let proposal;
    const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
    const guard=()=>{assertOpen();signal.throwIfAborted();options.guard?.();};
    try{
      guard();proposal=await require('./desktop-plugin-local-install').stageLocalPlugin(manager,{...input,trust,host},{guard,signal});
      guard();if(!await approve(proposal,{...options,signal}))throw Object.assign(new Error('插件安装未获批准。'),{code:'DESKTOP_PLUGIN_APPROVAL'});
      guard();await manager.commit(proposal.token,{signal,guard});return manager.status(proposal.pluginId);
    }finally{if(proposal)manager.discard(proposal.token);pendingApprovals.delete(controller);}
  }
  const terminal={
    async manageLifecycle(operation,options){await perform('superterminal',operation,options);return terminal.status();},
    async status(){const p=manager.status('superterminal'),n=await nativeTerminal.status();return {...n,installed:p.installed,enabled:p.enabled,version:p.version||p.availableVersion||'—',plugin:p,error:p.error||n.error};},
    async install(options){await perform('superterminal','install',options);return terminal.status();},
    async enable(options){await perform('superterminal','enable',options);return terminal.status();},
    async disable(options){await perform('superterminal','disable',options);return terminal.status();},
    async configure(input){
      if(!manager.status('superterminal').installed)throw failure('请先安装终端插件。');
      if(!(await nativeTerminal.status()).installed)await nativeTerminal.install();
      await nativeTerminal.configure(input);return terminal.status();
    },
    async invoke(scope,operation,input={},options={}){
      const method=operation==='settingsUpdate'?'settings-update':operation;
      if(!terminalProtocol.capabilities[method])throw failure('Unknown terminal operation');
      const check=()=>{
        assertOpen();options.guard?.();const actual=resolveTerminalScope(scope.botId);
        if(actual.botId!==scope.botId||actual.cwd!==scope.cwd)throw failure('Terminal BOT workspace changed');
      };
      check();return manager.service.invoke('superterminal','terminal.'+method,input,{scope,guard:check,signal:options.signal,capabilities:[terminalProtocol.capabilities[method]]});
    },
    disposeBot:id=>nativeTerminal.disposeBot(id),
    isBusy:()=>nativeTerminal.isBusy(),close:()=>nativeTerminal.close()
  };
  const capturePlugin={
    status(){const p=manager.status('desktop-capture');return {...p,version:p.version||p.availableVersion||'—',downloadAvailable:true,message:p.error||'',canUninstall:p.installed&&!p.busy&&!p.changing,demoAvailable:p.enabled&&p.capabilities.includes('capture.demo')};},
    busy:()=>capture.busy,
    backend(){if(!manager.status('desktop-capture').enabled)throw failure('请先安装并启用截图录屏插件。');return capture;},
    get instance(){return manager.status('desktop-capture').enabled?capture:null;},
    demoRuntime:context=>capture.demoRuntime(context),
    async download(){await perform('desktop-capture','install');return capturePlugin.status();},
    async importFile(sourcePath){await perform('desktop-capture','install',{sourcePath});return capturePlugin.status();},
    cancelDownload(){manager.cancelDownload('desktop-capture');return capturePlugin.status();},
    async setEnabled(enabled){await perform('desktop-capture',enabled?'enable':'disable');return capturePlugin.status();},
    async uninstall(){await perform('desktop-capture','uninstall');return capturePlugin.status();},
    close:()=>capture.close()
  };
  const contributions=require('./desktop-plugin-contributions').createDesktopPluginContributions({getService:()=>manager.service,assertOpen});
  const nas={
    status:()=>manager.status('nas'),
    async importLocal(input,options={}){
      const controller=new AbortController();pendingApprovals.add(controller);let proposal;
      const signal=options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal;
      const guard=()=>{assertOpen();signal.throwIfAborted();options.guard?.();};
      try{
        guard();proposal=await require('./desktop-plugin-nas-install').stageLocalNas(manager,{...input,trust,host},{guard,signal});
        guard();if(!await approve(proposal,{...options,signal}))throw Object.assign(new Error('插件安装未获批准。'),{code:'DESKTOP_PLUGIN_APPROVAL'});
        guard();await manager.commit(proposal.token,{signal,guard});return manager.status('nas');
      }finally{if(proposal)manager.discard(proposal.token);pendingApprovals.delete(controller);}
    },
    async invoke(method,input={},options={}){
      if(!nasEntry||!Object.hasOwn(nasProtocol.capabilities,method))throw failure('NAS 应用入口不可用。');
      const scope=options.scope,expected=canonical(scope);
      const guard=()=>{assertOpen();options.guard?.();if(canonical(nasEntry.resolveScope(scope))!==expected)throw failure('NAS 主机或 Bot 已变化，请重新打开。');};
      guard();return manager.service.invoke('nas','nas.'+method,input,{scope,guard,signal:options.signal,capabilities:[nasProtocol.capabilities[method]]});
    }
  };
  return {manager,hostRegistry,reflectionChanged,terminal,capturePlugin,computer,nas,algorithm,host,contributions,fileBroker,perform,importLocal,
    refreshBotbarCollaboration:()=>botbar.native?.invalidateCollaboration(),
    async start(){const result=await manager.start();proactive?.sync();return result;},
    async close(){for(const controller of pendingApprovals)controller.abort();await drainDesktopPluginHost([()=>proactive?.close(),()=>contributions.close(),()=>algorithm.close(),()=>computer.close(),()=>manager.close(),()=>botbar.close(),()=>capture.close(),()=>nativeTerminal.close()]);}
  };
}

// A corrupt optional-plugin store must not prevent ordinary chat startup. Keep
// the original state files intact and expose a useful error instead of resetting.
function unavailableDesktopPluginHost(error){
  const message='可选桌面插件暂不可用，原配置已保留：'+error.message;
  const fail=()=>{throw failure(message);};
  const status=id=>({id,name:id,installed:false,enabled:false,enabledIntent:false,state:'failed',version:null,availableVersion:null,previousVersion:null,capabilities:[],busy:false,changing:false,error:message,message,downloadAvailable:false});
  const manager={list:()=>({hostApi:HOST_API_VERSION,plugins:['desktop-capture','superterminal','botbar','nas','mac-computer'].map(status),refreshError:message}),status,refresh:fail,prepare:fail,commit:fail,discard:()=>{},cancelDownload:()=>{},busy:()=>false};
  return {manager,terminal:{status:()=>({...status('superterminal'),settings:{rows:24,cols:100,defaultLauncher:'shell'},launchers:[],activeTerminals:0}),install:fail,enable:fail,disable:fail,configure:fail,invoke:fail,disposeBot:async()=>{},isBusy:()=>false,close:async()=>{}},
    capturePlugin:{status:()=>status('desktop-capture'),busy:()=>false,backend:fail,demoRuntime:fail,download:fail,importFile:fail,cancelDownload:()=>{},setEnabled:fail,uninstall:fail,instance:null},computer:{status:()=>status('mac-computer'),invoke:fail,closeTurn:async()=>{},close:async()=>{},busy:false},nas:{status:()=>status('nas'),invoke:fail},algorithm:{status:()=>status('algorithm-lab'),isEnabled:()=>false,close:async()=>{}},contributions:{list:()=>[],invoke:fail,readDetail:fail,abortView:()=>0,revokeBot:()=>0},fileBroker:null,importLocal:fail,perform:fail,start:async()=>[],close:async()=>{}};
}
module.exports={createDesktopPluginHost,unavailableDesktopPluginHost,drainDesktopPluginHost};
