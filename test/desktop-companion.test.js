'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {DesktopCompanion,companionView,clampBounds}=require('../src/companion-window');
test('all thirty-two family identities cross the desktop bridge, unknown IDs remain rejected',()=>{
  const {characters}=require('../renderer/openbot-characters');
  assert.equal(characters.length,32);
  for(const c of characters){
    const avatar='pal-'+c.id;
    const view=companionView({bots:[{id:'a',avatar,apiKey:'SECRET'}]},[],new Map(),new Map(),new Map());
    assert.equal(view.bot.avatar,avatar);assert.ok(!Object.hasOwn(view.bot,'apiKey'));
  }
  for(const avatar of ['pal-constructor','pal-<script>','constructor'])assert.equal(companionView({bots:[{id:'a',avatar}]},[],new Map(),new Map(),new Map()).bot.avatar,'orbit');
});
test('desktop snapshot is a whitelist and reflects live work while main window is hidden',()=>{
  const state={activeId:'a',bots:[{id:'a',name:'A',avatar:'peek',color:'#123456',messages:['PRIVATE'],apiKey:'SECRET'}],companionMode:'lively'};
  const c=new AbortController();c.botId='a';
  const live=new Map([['run',c]]);
  const view=companionView(state,[],live,new Map([['approval',{runId:'run'}]]),new Map());
  assert.equal(view.presence.status,'waiting');assert.equal(view.bot.avatar,'peek');
  assert.ok(!JSON.stringify(view).includes('PRIVATE'));assert.ok(!JSON.stringify(view).includes('SECRET'));
  c.companionReceived=true;assert.equal(companionView(state,[],live,new Map(),new Map()).presence.status,'working');
  assert.equal(companionView({...state,activeId:'b',bots:[...state.bots,{id:'b',name:'B'}]},[],live,new Map(),new Map()).presence.status,'idle');
});
test('disconnected monitor and negative monitor coordinates stay reachable',()=>{
  const displays=[{workArea:{x:-1440,y:0,width:1440,height:900}},{workArea:{x:0,y:0,width:1200,height:800}}];
  assert.equal(clampBounds({x:-3000,y:3000},displays).x,-1440);
  const b=clampBounds({x:-100,y:-20},displays);assert.equal(b.x,-230);assert.equal(b.y,0);
});
test('only pet window IPC may open or hide it; enabled and position survive restart',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ob-desktop-pet-'));const handles=new Map();let opens=0;
  class Window extends EventEmitter{
    constructor(options){super();this.options=options;this.bounds=options;this.webContents=new EventEmitter();this.webContents.mainFrame={};this.webContents.send=()=>{};this.webContents.setWindowOpenHandler=()=>{};}
    isDestroyed(){return !!this.dead;}loadFile(file){this.file=file;}showInactive(){}getBounds(){return this.bounds;}setPosition(x,y){this.bounds={...this.bounds,x,y};}destroy(){this.dead=true;this.emit('closed');}
  }
  const options={dir,root:'/app',BrowserWindow:Window,screen:{getAllDisplays:()=>[{workArea:{x:0,y:0,width:1200,height:800}}]},ipcMain:{handle:(name,fn)=>handles.set(name,fn)},getView:()=>({bot:{id:'a'}}),openMain:()=>opens++,changed:()=>{}};
  let pet,restored;
  try{
    pet=new DesktopCompanion(options);assert.equal(pet.status().enabled,false);pet.setEnabled(true);
    assert.equal(pet.window.options.webPreferences.sandbox,true);assert.equal(pet.window.options.webPreferences.nodeIntegration,false);
    const open=handles.get('companion:pet-open');assert.throws(()=>open({sender:{}}),/拒绝/);assert.equal(opens,0);
    open({sender:pet.window.webContents,senderFrame:pet.window.webContents.mainFrame});assert.equal(opens,1);
    pet.window.bounds={x:300,y:200};pet.dispose();
    restored=new DesktopCompanion(options);restored.restore();assert.equal(restored.window.getBounds().x,300);
    handles.get('companion:pet-hide')({sender:restored.window.webContents});assert.equal(restored.enabled,false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'companion-window.json'))).enabled,false);
  }finally{if(pet)pet.dispose();if(restored)restored.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});
