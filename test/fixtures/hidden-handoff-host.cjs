'use strict';
// Run only the existing source-level UI journey in an owned, hidden window.
// No provider requests outside the test's own loopback server are allowed.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {app,BrowserWindow,shell,session,dialog}=require('electron');
const root=path.resolve(__dirname,'../..');
const profile=fs.realpathSync(process.env.OPENBOT_USERDATA);
const owned=path.dirname(profile);
assert.match(path.basename(owned),/^openbot-chat-handoffs-owned-[A-Za-z0-9]{6}$/);
assert.equal(path.basename(profile),'userdata');
assert.equal(fs.realpathSync(process.env.HOME),path.join(owned,'home'));
const origin=process.env.OWNED_HANDOFF_ORIGIN;
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
const diagnostic=value=>fs.appendFileSync(path.join(owned,'boot.log'),
  String(value).replace(/(token|secret|key|bearer|password)\S*[^\n]*/gi,'[private]').slice(0,420)+'\n',{mode:0o600});
process.on('uncaughtExceptionMonitor',err=>diagnostic(err.stack));
process.on('unhandledRejection',err=>{diagnostic(err?.stack||err);throw err;});
app.on('browser-window-created',(_e,win)=>{
  diagnostic('created '+win.id);
  win.webContents.on('did-finish-load',()=>diagnostic('loaded '+win.id));
  win.webContents.on('did-fail-load',(_event,code)=>diagnostic('failed '+code));
});
app.setPath('home',process.env.HOME);
app.setPath('appData',process.env.HOME);
app.setPath('userData',profile);
const cache=path.join(owned,'session-cache');
fs.mkdirSync(cache,{recursive:true,mode:0o700});
app.setPath('sessionData',cache);
app.setAppPath(root);
app.setName(require('../../package.json').productName);
app.disableHardwareAcceleration();
app.dock?.hide();
for (const flag of ['password-store','use-mock-keychain']) {
  app.commandLine.removeSwitch(flag);
  assert.equal(app.commandLine.hasSwitch(flag),false);
}
BrowserWindow.prototype.show=BrowserWindow.prototype.showInactive=()=>{};
shell.openExternal=async()=>{throw Error('External navigation disabled for this isolated test')};
dialog.showMessageBox=async(win,opts)=>{diagnostic((opts||win)?.message);return {response:opts?.cancelId??1};};
dialog.showErrorBox=(_title,message)=>{diagnostic(_title);diagnostic(message);};
app.whenReady().then(()=>{
  diagnostic('ready');
  const home=process.env.HOME;
  try {
    process.env.HOME=process.env.OWNED_ENCRYPTION_HOME;
    assert(require('electron').safeStorage.isEncryptionAvailable());
  } finally {process.env.HOME=home;delete process.env.OWNED_ENCRYPTION_HOME;}
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},
    (req,next)=>next({cancel:new URL(req.url).origin!==origin}));
});
// The helper sees only synthetic chats. Record the navigation state and
// result code, never save payloads, text, environment values or user paths.
if(process.env.OWNED_NAV_TRACE==='1'){
  const {ipcMain}=require('electron');
  const handle=ipcMain.handle.bind(ipcMain);
  const stamp=Date.now();
  // A slow restart can miss the input deadline even when the document loaded.
  // Bound this trace to the first render and a fixed set of public IPC names.
  const starts=new Set(['appearance:get','state:load','config:get','channel:status','app:info']);
  const marks=[];
  let last=stamp, collecting=true;
  const clock=setInterval(()=>{
    const now=Date.now();
    if(now-last>=240&&marks.length<32) marks.push(['main-gap',last-stamp,now-stamp]);
    last=now;
  },50);
  clock.unref();
  process.__takeOwnedStartup=()=>{
    collecting=false;
    clearInterval(clock);
    return {marks:marks.slice(),duration:Date.now()-stamp};
  };
  ipcMain.handle=(name,listener)=>{
    if(starts.has(name)) return handle(name,function(...args){
      if(!collecting||marks.length>=32) return listener.apply(this,args);
      const mark=[name,Date.now()-stamp,null];
      marks.push(mark);
      const finish=()=>{mark[2]=Date.now()-stamp;};
      try {
        const value=listener.apply(this,args);
        if(value&&typeof value.then==='function') value.then(finish,finish);
        else finish();
        return value;
      } catch(error){finish();throw error;}
    });
    if(name!=='state:save') return handle(name,listener);
    return handle(name,async(event,value)=>{
      const mark=[Date.now()-stamp,value?.botMode,value?.orgMinimal,value?.ownerSettingsRevision];
      const result=await listener(event,value);
      diagnostic('save '+JSON.stringify([...mark,Date.now()-stamp,result?.ok,result?.code]));
      return result;
    });
  };
}
require(path.join(root,'main.js'));
