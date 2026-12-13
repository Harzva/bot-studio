'use strict';
const {app,BrowserWindow,dialog,ipcMain}=require('electron');
const fs=require('node:fs');
const path=require('node:path'),{createRequire}=require('node:module');
const {GameMarketService}=require('../src/game-market');
const {BASE_URL}=require('../src/bot-studio-plugin-release');
const catalog=require('../vendor/game-market/catalog.json');
const reference=process.env.OPENBOT_REFERENCE_ROOT;
if(!reference||!path.isAbsolute(reference)||!process.env.OPENBOT_GAME_LAB_HOME)throw Error('Explicit reference and isolated profile paths are required');
const requireRuntime=createRequire(path.join(reference,'package.json'));
app.setName('OpenBot Game Market Lab');app.setPath('userData',process.env.OPENBOT_GAME_LAB_HOME);
let market;
function releaseFixture(url){
 const entry=catalog.entries.find(game=>BASE_URL+path.basename(game.packageFile)===url);
 if(!entry)throw Error('Unexpected fixture release request');
 return new Response(fs.readFileSync(path.join(__dirname,'../plugins/game-market',entry.packageFile)));
}
app.whenReady().then(()=>{
 market=new GameMarketService({home:path.join(app.getPath('userData'),'game-market'),runtimeModule:requireRuntime('@openbot/bot-agent-runtime'),fetchImpl:releaseFixture});
 for(const method of ['list','install','uninstall','start','step','play','stop','view'])ipcMain.handle('game-market:'+method,async(_event,r)=>{try{return{ok:true,data:await market[method](r)}}catch(e){return{ok:false,code:e.code,message:e.message}}});
 ipcMain.handle('game-market:import',async(event,{gameId}={})=>{
  try{
   const selected=await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender),{properties:['openFile'],filters:[{name:'Game release package',extensions:['tgz']}]});
   return {ok:true,data:selected.canceled?{canceled:true}:await market.import({gameId,sourcePath:selected.filePaths[0]})};
  }catch(error){return {ok:false,code:error.code,message:error.message};}
 });
 const win=new BrowserWindow({show:process.env.OPENBOT_GAME_LAB_HEADLESS!=='1',width:1100,height:820,title:'OpenBot 游戏插件市场 · 独立验收',webPreferences:{preload:path.join(__dirname,'game-market-lab-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.loadFile(path.join(__dirname,'game-market-lab.html'));
});
app.on('window-all-closed',()=>app.quit());app.on('before-quit',()=>market?.close());
