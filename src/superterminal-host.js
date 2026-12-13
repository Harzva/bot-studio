'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { DSH_VERSION } = require('./dsh-core-compat');
const importRuntime = location => import(resolveDshRuntimeModule(require.resolve(location)));
const { randomUUID, createHash } = require('node:crypto');
const VENDOR = path.join(__dirname, '../vendor/dsh-superterminal-openbot');
const LAUNCHERS = { shell: process.platform === 'darwin' ? 'zsh' : 'bash', codex:'codex', claude:'claude', kimi:'kimi', kimicode:'kimicode', pi:'pi', piagent:'piagent', gemini:'gemini', opencode:'opencode', qodercli:'qodercli', qoder:'qoder', hermes:'hermes', deepseek:'deepseek', aider:'aider', goose:'goose', qwen:'qwen', amp:'amp', copilot:'copilot', omp:'omp', agy:'agy', atomcode:'atomcode', mimocode:'mimocode', likecode:'likecode', zcode:'zcode' };
const DEFAULTS = {rows:24, cols:100, defaultLauncher:'shell'};
const fail = (code, message) => Object.assign(new Error(message), {code});
function executable(command) {
  for(const dir of (process.env.PATH || '/usr/bin:/bin').split(path.delimiter)) {
    if(!path.isAbsolute(dir)) continue;
    const file=path.join(dir,command);
    try { fs.accessSync(file,fs.constants.X_OK); if(fs.statSync(file).isFile()) return file; } catch {}
  }
  return null;
}
function validateSettings(input) {
  if(!Number.isInteger(input.rows)||input.rows<2||input.rows>500 || !Number.isInteger(input.cols)||input.cols<10||input.cols>1000 || !Object.hasOwn(LAUNCHERS,input.defaultLauncher)) throw fail('INVALID_SETTINGS','Invalid terminal rows, columns or launcher');
  return {rows:input.rows,cols:input.cols,defaultLauncher:input.defaultLauncher};
}
function validateBotSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 32) throw fail('INVALID_SETTINGS', 'Invalid BOT terminal defaults');
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!/^[a-f0-9]{64}$/.test(key)) throw fail('INVALID_SETTINGS', 'Invalid BOT settings identity');
    return [key, validateSettings(value)];
  }));
}
const botKey = id => createHash('sha256').update(id).digest('hex');
function createSuperterminalHost({home, terminalHomeRoot, assertOpen = () => {}, resolveCodexHomeForBot,
  resolveCodexBinary = () => executable('codex')}) {
  if(!path.isAbsolute(home || '')) throw new Error('SuperTerminal requires an absolute host home');
  if(terminalHomeRoot!==undefined&&(typeof terminalHomeRoot!=='string'||!path.isAbsolute(terminalHomeRoot)||terminalHomeRoot.includes('\0')))throw fail('UNSAFE_STORAGE','Terminal home root must be an absolute host path');
  const externalRoot=terminalHomeRoot===undefined?null:path.resolve(terminalHomeRoot);
  const directory=path.join(home,'plugins','dsh-superterminal');
  const settingsFile=path.join(directory,'settings.json');
  let state={installed:false,enabled:false,revision:0,settings:{...DEFAULTS},botSettings:{}}, error=null, closed=false, draining=false;
  let core, runtime, runtimeFork, adapter, integration, pending=0, initialization, drainPromise, epoch=0;
  const owners=new Map();
  function storageDirectory(target, create=false) {
    const relative=path.relative(home,target);
    if(relative.startsWith('..')||path.isAbsolute(relative))throw fail('UNSAFE_STORAGE','Unsafe plugin storage path');
    let current=home;
    for(const part of ['',...relative.split(path.sep).filter(Boolean)]) {
      if(part)current=path.join(current,part);
      let info;
      try{info=fs.lstatSync(current)}catch(e){if(e.code!=='ENOENT'||!create)throw e;fs.mkdirSync(current,{mode:0o700});info=fs.lstatSync(current)}
      if(!info.isDirectory()||info.isSymbolicLink())throw fail('UNSAFE_STORAGE','Plugin storage must use ordinary directories');
    }
  }
  // Only the host supplies this boundary. Never scan or delete CLI-owned descendants.
  function terminalDirectory(target, create=false) {
    if(!externalRoot)return storageDirectory(target,create);
    const relative=path.relative(externalRoot,target);
    if(relative.startsWith('..')||path.isAbsolute(relative))throw fail('UNSAFE_STORAGE','Terminal home escaped its root');
    let current=path.parse(externalRoot).root;
    for(const part of path.resolve(target).slice(current.length).split(path.sep).filter(Boolean)) {
      current=path.join(current,part);
      const privatePart=current===externalRoot||current.startsWith(externalRoot+path.sep);
      let info;
      try{info=fs.lstatSync(current)}catch(e){if(e.code!=='ENOENT'||!create||!privatePart)throw e;fs.mkdirSync(current,{mode:0o700});info=fs.lstatSync(current)}
      if(!info.isDirectory()||info.isSymbolicLink())throw fail('UNSAFE_STORAGE','Terminal home ancestors must be ordinary directories');
      if(privatePart&&(info.uid!==process.getuid()||(info.mode&0o777)!==0o700))throw fail('UNSAFE_STORAGE','Terminal home directories must be owned by this user with mode 0700');
    }
    if(fs.realpathSync(target)!==path.resolve(target))throw fail('UNSAFE_STORAGE','Terminal home must use its physical path');
  }
  function readSaved() {
    storageDirectory(directory);
    const before=fs.lstatSync(settingsFile);
    if(!before.isFile()||before.isSymbolicLink()||before.size>16384)throw fail('UNSAFE_STORAGE','Invalid plugin settings file');
    const fd=fs.openSync(settingsFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{const info=fs.fstatSync(fd);if(!info.isFile()||info.size>16384)throw fail('UNSAFE_STORAGE','Invalid plugin settings file');try{return JSON.parse(fs.readFileSync(fd,'utf8'));}catch{throw fail('INVALID_STATE','Plugin settings contain invalid JSON');}}finally{fs.closeSync(fd)}
  }
  try {
    const saved=readSaved();
    if(typeof saved.installed!=='boolean'||typeof saved.enabled!=='boolean'||!Number.isSafeInteger(saved.revision)||saved.revision<0) throw new Error('Invalid state');
    state={installed:saved.installed,enabled:false,revision:saved.revision,settings:validateSettings(saved.settings),botSettings:validateBotSettings(saved.botSettings)};
  } catch(e) { if(e.code!=='ENOENT') error='Saved SuperTerminal settings are invalid; repair or remove its settings file before changing the plugin'; }
  function check(options={}) { assertOpen(); if(closed) throw fail('HOST_CLOSED','SuperTerminal host is closed'); options.signal?.throwIfAborted(); options.guard?.(); }
  function persist(next) {
    if(error) throw fail('INVALID_STATE',error);
    storageDirectory(directory,true);
    try{const saved=readSaved();if(saved.revision!==state.revision||saved.installed!==state.installed||JSON.stringify(saved.settings)!==JSON.stringify(state.settings)||JSON.stringify(validateBotSettings(saved.botSettings))!==JSON.stringify(state.botSettings))throw fail('REVISION_CONFLICT','Plugin settings changed on disk; reopen the host');}catch(e){if(e.code!=='ENOENT'||state.revision!==0)throw e;}
    const tmp=path.join(directory,`.settings-${randomUUID()}.json`);
    try {fs.writeFileSync(tmp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(tmp,settingsFile);} finally {try{fs.unlinkSync(tmp)}catch{}}
    state=next;
  }
  function catalog() {return Object.entries(LAUNCHERS).map(([id,command])=>({id,label:id==='shell'?'Shell':id,available:!!(id==='codex'?resolveCodexBinary():executable(command))}));}
  async function status() {const {botSettings,...publicState}=state;return {...publicState,settings:{...state.settings},launchers:catalog(),activeTerminals:core?[...core.owners.values()].reduce((n,s)=>n+[...s.entries.values()].filter(e=>!e.settled).length,0):0,backend:'DSH local PTY',version:'0.1.0-openbot.2',upstreamVersion:'0.1.0-alpha.18',error,closing:draining};}
  async function initialize() {
    if(core) return;
    if(initialization) return initialization;
    initialization=(async()=>{
      const [{Context},{default:Local}, {ScopedTerminalCore}, compat, shell] = await Promise.all([
        importRuntime('@deepseek-ai/cordis'),importRuntime('@deepseek-ai/dsh-subprocess-local'),importRuntime(path.join(VENDOR,'scoped-core.mjs')),importRuntime(path.join(VENDOR,'upstream/pty-compat.mjs')),importRuntime(path.join(VENDOR,'upstream/shell-integration.mjs'))
      ]);
      for (const name of ['@deepseek-ai/dsh-subprocess', '@deepseek-ai/dsh-subprocess-local']) {
        if (require(name + '/package.json').version !== DSH_VERSION) throw fail('PTY_VERSION', `SuperTerminal requires tested DSH subprocess/local ${DSH_VERSION}`);
      }
      const ctx=new Context(); runtimeFork=ctx.plugin(Local); await new Promise(resolve=>setImmediate(resolve)); runtime=ctx.subprocess;
      if(!(runtime instanceof Local)) throw fail('PTY_PROVIDER','DSH local subprocess provider did not initialize');
      adapter=compat.adaptLocalTerminalHandle; integration=shell.prepareShellIntegration;
      core=new ScopedTerminalCore(spawn);
    })();
    try{await initialization} finally{initialization=null}
  }
  async function spawn(owner,entry,requestSignal) {
    const commandConfig=owner.pendingCommandConfig||null;
    delete owner.pendingCommandConfig;
    const signal=AbortSignal.any([entry.controller.signal,owner.controller.signal,...(requestSignal?[requestSignal]:[])]);
    const verify=()=>{check({signal,guard:entry.guard});core.current(owner);if(!state.enabled||draining)throw fail('DISABLED','SuperTerminal is disabled');};
    try {
      verify(); if(!fs.statSync(owner.cwd).isDirectory())throw fail('INVALID_CWD','BOT workspace is not a directory');
      const selectedHome=!commandConfig?.useUserHome&&entry.launcher==='codex'&&resolveCodexHomeForBot?await resolveCodexHomeForBot(owner.id):null;
      if(selectedHome)entry.codexHomeLease=selectedHome;
      if(!commandConfig?.useUserHome&&entry.launcher==='codex'&&resolveCodexHomeForBot)verify();
      const command=entry.launcher==='codex'?resolveCodexBinary():executable(LAUNCHERS[entry.launcher]);
      if(!command) throw fail('LAUNCHER_MISSING','Selected terminal launcher is not installed');
      const verifyHome=()=>{
        if(!selectedHome)return;
        selectedHome.guard?.();
        const descriptor=require('./codex-workspace-executor').validateCodexHome(selectedHome);
        if(descriptor.identity!==selectedHome.identity)throw fail('CODEX_HOME_CHANGED','Selected Codex Home changed');
      };
      verifyHome();
      let homeForPty;
      if(commandConfig?.useUserHome) {
        const userHome=typeof commandConfig.homeDir==='string'&&path.isAbsolute(commandConfig.homeDir)?commandConfig.homeDir:(process.env.HOME||os.homedir());
        if(!fs.statSync(userHome).isDirectory())throw fail('INVALID_SCOPE','User home directory is unavailable');
        homeForPty=userHome;
      } else {
        homeForPty=path.join(externalRoot||path.join(directory,'bot-homes'),createHash('sha256').update(owner.id).digest('hex'));
        terminalDirectory(homeForPty,true);
      }
      // DSH env is an overlay; explicitly unset inherited credentials and shell hooks.
      const env=Object.fromEntries(Object.keys(process.env).map(key=>[key,undefined]));
      Object.assign(env,{HOME:homeForPty,PATH:process.env.PATH||'/usr/bin:/bin',LANG:process.env.LANG||'en_US.UTF-8',TERM:'xterm-256color',COLORTERM:'truecolor',TMPDIR:process.env.TMPDIR||'/tmp'});
      if(commandConfig?.useUserHome) {
        for(const key of ['CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_CODE_HOME']) {
          if(typeof process.env[key]==='string'&&process.env[key]) env[key]=process.env[key];
        }
      }
      let argv=[command];
      if(entry.launcher==='shell') {
        entry.shellIntegration=await integration(command,[],{environment:{HOME:homeForPty}});
        entry.commands=entry.shellIntegration.journal; argv=entry.shellIntegration.argv;Object.assign(env,entry.shellIntegration.env);
      }
      if(entry.launcher==='codex') {
        env.CODEX_HOME=selectedHome?selectedHome.path:path.join(homeForPty,'.codex');
        if(!selectedHome)terminalDirectory(env.CODEX_HOME,true);
        env.CODEX_SQLITE_HOME=env.CODEX_HOME;
        if(!selectedHome||selectedHome.credentialStore==='file')argv.push('-c','cli_auth_credentials_store="file"');
      }
      verify();verifyHome();if(!commandConfig?.useUserHome){terminalDirectory(homeForPty);if(env.CODEX_HOME&&!selectedHome)terminalDirectory(env.CODEX_HOME);}
      entry.handle=await runtime.spawnTerminal({argv,cwd:owner.cwd,env,rows:entry.rows,cols:entry.cols,terminalType:'xterm-256color',graceMs:600,signal});
      verify();verifyHome();entry.handle=adapter(entry.handle);entry.state='running';entry.consume=core.consume(entry);
      entry.completion=entry.handle.done.then(async outcome=>{entry.exitCode=outcome.exitCode??null;await core.settle(entry)},async()=>{entry.state='error';await core.settle(entry)})
        .finally(()=>{entry.codexHomeLease?.release?.();delete entry.codexHomeLease;});
      void entry.completion.catch(()=>{entry.state='cleanup-error'});
      return core.summary(entry);
    } catch(e) {entry.state='error';await core.settle(entry);entry.codexHomeLease?.release?.();delete entry.codexHomeLease;core.owners.get(owner)?.entries.delete(entry.id);throw e;}
    finally {delete entry.guard}
  }
  async function disposeBot(botId) {
    const owner=owners.get(botId);if(!owner)return;
    if(owner.disposal)return owner.disposal;
    owner.disposed=true;owner.controller.abort();
    const activeCore=core, s=activeCore?.owners.get(owner);
    owner.disposal=(async()=>{
      if(s){for(const e of s.entries.values())e.controller.abort();await Promise.allSettled([...s.opens.values()].map(x=>x.result));const outcomes=await Promise.allSettled([...s.entries.values()].map(e=>activeCore.settle(e)));if(outcomes.some(x=>x.status==='rejected'))throw fail('CLEANUP_FAILED','Terminal cleanup failed; retry closing the plugin');activeCore.owners.delete(owner);}
      if(owners.get(botId)===owner)owners.delete(botId);
    })();
    try{await owner.disposal} catch(e){owner.disposal=null;throw e}
  }
  async function drain() {
    if(drainPromise)return drainPromise;
    draining=true;
    drainPromise=(async()=>{
      await initialization?.catch(()=>{});
      const results=await Promise.allSettled([...owners.keys()].map(disposeBot));
      if(results.some(x=>x.status==='rejected'))throw fail('CLEANUP_FAILED','Some terminals could not be closed');
      if(runtimeFork)await runtimeFork.dispose();core=null;runtime=null;runtimeFork=null;
    })();
    try{await drainPromise}finally{draining=false;drainPromise=null}
  }
  // Cleanup must remain available after the desktop admission gate closes.
  // Only the trusted plugin lifecycle broker receives this method.
  async function suspend() {
    epoch++;let saveError;
    try{if(state.enabled)persist({...state,enabled:false,revision:state.revision+1});}catch(e){saveError=e;state={...state,enabled:false};}
    await drain();if(saveError)throw saveError;return status();
  }
  return {
    status,
    async install() {check();if(state.installed)return status();const provenance=JSON.parse(fs.readFileSync(path.join(VENDOR,'provenance.json'),'utf8'));for(const [name,digest] of Object.entries(provenance.files)){if(createHash('sha256').update(fs.readFileSync(path.join(VENDOR,'upstream',name))).digest('hex')!==digest)throw fail('PLUGIN_INTEGRITY','Bundled terminal module verification failed');}for(const [name,digest] of Object.entries(provenance.adapterFiles)){if(createHash('sha256').update(fs.readFileSync(path.join(VENDOR,name))).digest('hex')!==digest)throw fail('PLUGIN_INTEGRITY','Bundled terminal adapter verification failed');}persist({...state,installed:true,enabled:false,revision:state.revision+1});return status();},
    async enable(options={}) {check(options);const startEpoch=epoch;if(!state.installed)throw fail('NOT_INSTALLED','Install SuperTerminal first');if(draining)throw fail('BUSY','SuperTerminal is stopping');await initialize();check(options);if(startEpoch!==epoch)throw fail('CANCELLED','Plugin activation was cancelled');if(draining)throw fail('BUSY','SuperTerminal is stopping');if(!state.enabled)persist({...state,enabled:true,revision:state.revision+1});return status();},
    async disable() {check();return suspend();},
    suspend,
    async configure(input={}) {check();if(!state.installed)throw fail('NOT_INSTALLED','Install SuperTerminal first');if(input.expectedRevision!==state.revision)throw fail('REVISION_CONFLICT','Terminal settings changed; refresh before saving');if(Object.keys(input).some(k=>!['expectedRevision','rows','cols','defaultLauncher'].includes(k)))throw fail('INVALID_SETTINGS','Unknown terminal setting');const settings=validateSettings({...state.settings,...input});persist({...state,settings,revision:state.revision+1});return status();},
    async invoke(scope,operation,args={},options={}) {
      check(options);if(!state.installed||!state.enabled||draining)throw fail('DISABLED','Install and enable SuperTerminal first');
      if(!['list','open','read','claim','write','resize','close','commands','rerun','settings','settingsUpdate'].includes(operation))throw fail('INVALID_OPERATION','Unsupported terminal operation');
      if(!scope||typeof scope.botId!=='string'||!scope.botId||scope.botId.length>256||!path.isAbsolute(scope.cwd||''))throw fail('INVALID_SCOPE','A trusted BOT workspace is required');
      if(!args||typeof args!=='object'||Array.isArray(args))throw fail('INVALID_INPUT','Terminal arguments must be an object');
      const settingsKey=botKey(scope.botId);
      if(operation==='settings'||operation==='settingsUpdate') {
        const settings=state.botSettings[settingsKey]||state.settings;
        if(operation==='settings') {
          if(Object.keys(args).length)throw fail('INVALID_INPUT','Settings takes no arguments');
          return {revision:state.revision,settings:{...settings}};
        }
        if(Object.keys(args).some(k=>!['expectedRevision','rows','cols','defaultLauncher'].includes(k)))throw fail('INVALID_SETTINGS','Unknown BOT terminal setting');
        if(args.expectedRevision!==state.revision)throw fail('REVISION_CONFLICT','Settings changed; read settings before saving');
        const updated=validateSettings({...settings,...args});
        const botSettings=validateBotSettings({...state.botSettings,[settingsKey]:updated});
        check(options);
        persist({...state,revision:state.revision+1,botSettings});
        return {revision:state.revision,settings:{...updated}};
      }
      pending++;
      try {
        await initialize();check(options);if(!state.enabled||draining)throw fail('DISABLED','SuperTerminal is stopping');
        let owner=owners.get(scope.botId);
        if(owner&&owner.cwd!==scope.cwd){await disposeBot(scope.botId);check(options);if(!state.enabled||draining)throw fail('DISABLED','SuperTerminal is stopping');owner=null;}
        if(!owner){owner={id:scope.botId,cwd:scope.cwd,controller:new AbortController(),openGuards:new Map()};owners.set(scope.botId,owner);}
        if(operation==='list'){if(Object.keys(args).length)throw fail('INVALID_INPUT','List takes no arguments');return {terminals:[...core.owned(owner).entries.values()].filter(e=>!e.dismissed).map(e=>core.summary(e)),launchers:catalog(),cwd:owner.cwd};}
        if(operation==='open') {
          const defaults=state.botSettings[settingsKey]||state.settings;
          args={rows:defaults.rows,cols:defaults.cols,launcher:defaults.defaultLauncher,...args};
          if(!Object.hasOwn(LAUNCHERS,args.launcher)||args.remote)throw fail('INVALID_LAUNCHER','Select an available local launcher');
          owner.openGuards.set(args.requestId,options.guard);
          try{return await core.open(owner,args,options.signal)}finally{owner.openGuards.delete(args.requestId);}
        }
        return await core[operation](owner,args,options.signal,options.guard);
      } catch(e) {if(e.name==='AbortError'||e.code)throw e;throw fail('TERMINAL_ERROR',String(e.message||'Terminal operation failed').slice(0,400));} finally{pending--;}
    },
    async openCommand(scope, request = {}, options = {}) {
      check(options);
      if (!state.installed || !state.enabled || draining) throw fail('DISABLED', 'Install and enable SuperTerminal first');
      if (!scope || typeof scope.botId !== 'string' || !scope.botId || scope.botId.length > 256 || !path.isAbsolute(scope.cwd || '') || scope.cwd.includes('\0')) {
        throw fail('INVALID_SCOPE', 'A valid local directory is required');
      }
      const commandText = typeof request.command === 'string' ? request.command : '';
      if (!commandText || /[\0\r\n]/.test(commandText) || commandText.length > 4096) {
        throw fail('INVALID_INPUT', 'A single-line command is required');
      }
      const defaults = state.botSettings[botKey(scope.botId)] || state.settings;
      const openArgs = {
        rows: Number.isInteger(request.rows) ? request.rows : defaults.rows,
        cols: Number.isInteger(request.cols) ? request.cols : defaults.cols,
        launcher: 'shell',
        requestId: typeof request.requestId === 'string' && request.requestId ? request.requestId : randomUUID()
      };
      pending++;
      try {
        await initialize(); check(options); if (!state.enabled || draining) throw fail('DISABLED', 'SuperTerminal is stopping');
        let owner = owners.get(scope.botId);
        if (owner && owner.cwd !== scope.cwd) {
          await disposeBot(scope.botId); check(options);
          if (!state.enabled || draining) throw fail('DISABLED', 'SuperTerminal is stopping');
          owner = null;
        }
        if (!owner) { owner = { id: scope.botId, cwd: scope.cwd, controller: new AbortController(), openGuards: new Map() }; owners.set(scope.botId, owner); }
        owner.openGuards.set(openArgs.requestId, options.guard);
        owner.pendingCommandConfig = { useUserHome: request.useUserHome === true, homeDir: request.homeDir };
        let summary;
        try { summary = await core.open(owner, openArgs, options.signal); }
        finally { delete owner.pendingCommandConfig; owner.openGuards.delete(openArgs.requestId); }
        const lease = await core.claim(owner, { terminalId: summary.id, viewerId: 'host-resume' }, options.signal);
        await core.write(owner, { terminalId: summary.id, lease: lease.lease, sequence: lease.nextSequence, data: commandText + '\r' }, options.signal);
        const spawned = core.entry(owner, summary.id);
        spawned.writer = null;
        spawned.lease = null;
        return core.summary(spawned);
      } catch (e) { if (e.name === 'AbortError' || e.code) throw e; throw fail('TERMINAL_ERROR', String(e.message || 'Terminal operation failed').slice(0, 400)); }
      finally { pending--; }
    },
    disposeBot,
    async close() {if(closed&&!core)return;closed=true;epoch++;await drain();},
    isBusy() {return pending>0||draining||!!initialization||!!core&&[...core.owners.values()].some(s=>[...s.entries.values()].some(e=>!e.settled));}
  };
}
module.exports={createSuperterminalHost};
