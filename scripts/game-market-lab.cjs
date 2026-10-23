'use strict';
const {app,BrowserWindow,ipcMain}=require('electron');
const path=require('node:path'),{createRequire}=require('node:module');
const {GameMarketService}=require('../src/game-market');
const reference=process.env.OPENBOT_REFERENCE_ROOT;
if(!reference||!path.isAbsolute(reference)||!process.env.OPENBOT_GAME_LAB_HOME)throw Error('Explicit reference and isolated profile paths are required');
const requireRuntime=createRequire(path.join(reference,'package.json'));
app.setName('OpenBot Game Market Lab');app.setPath('userData',process.env.OPENBOT_GAME_LAB_HOME);
let market;
app.whenReady().then(()=>{
 market=new GameMarketService({home:path.join(app.getPath('userData'),'game-market'),runtimeModule:requireRuntime('@openbot/bot-agent-runtime')});
 for(const method of ['list','install','uninstall','start','step','play','stop','view'])ipcMain.handle('game-market:'+method,async(_event,r)=>{try{return{ok:true,data:await market[method](r)}}catch(e){return{ok:false,code:e.code,message:e.message}}});
 const win=new BrowserWindow({width:1100,height:820,title:'OpenBot 游戏插件市场 · 独立验收',webPreferences:{preload:path.join(__dirname,'game-market-lab-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.loadFile(path.join(__dirname,'game-market-lab.html'));
});
app.on('window-all-closed',()=>app.quit());app.on('before-quit',()=>market?.close());
