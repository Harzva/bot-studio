'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {GameRoomRecordingHost}=require('../src/game-room-recording-host');
const {createAppObservationTool}=require('../src/app-observation-tools');
function fixture(){
 const hall={id:'hall_a',spaceId:'space_a',matchId:'match_a',name:'公共房间',game:'doudizhu',viewBotId:null,botIds:['a','b','c'],table:{players:[{botId:'a',name:'A',handCount:17},{botId:'b',name:'B',handCount:17},{botId:'c',name:'C',handCount:17}]},messages:[],turn:0};
 const state={halls:[hall],spaces:[{id:'space_a',memberBotIds:['a','b','c']} ]};
 const bots=['a','b','c','outsider'].map(id=>({id,name:id,executionLocation:'local',apiKey:'NEVER',messages:['PRIVATE'],memory:{profile:'SECRET'}}));
 const channels=new Map();
 const recording={active:null,backend:{status:()=>({supported:true,screenPermission:'granted',microphonePermission:'granted'})},listRecordings:()=>[],describe:()=>{},getMetadata:()=>{}};
 const host=new GameRoomRecordingHost({electron:{ipcMain:{handle:(key,fn)=>channels.set(key,fn)}},gameService:{state:()=>state},getBots:()=>bots,recording,pluginStatus:()=>({enabled:true}),appearance:()=>({effective:'light',activeLanguage:'zh-CN'}),root:'/owned/source'});
 return {host,hall,state,bots,recording,channels};
}
test('room snapshots only derive public spectator and current local participant authorization',()=>{
 const {host,state,bots}=fixture();
 const good=host.snapshot({hallId:'hall_a'},{kind:'user',botId:'a'});
 assert.equal(good.publicHall.viewBotId,null);assert(good.publicHall.table.players.every(p=>!p.hand));
 assert.deepEqual(host.bindAgent('a','hall_a').roomBinding,{spaceId:'space_a',hallId:'hall_a',matchId:'match_a',viewBotId:'public-spectator'});
 assert.throws(()=>host.snapshot({hallId:'hall_a',viewBotId:'b'},{kind:'user',botId:'a'}));
 assert.throws(()=>host.bindAgent('outsider','hall_a'));
 bots[0].executionLocation='remote';assert.throws(()=>host.bindAgent('a','hall_a'));bots[0].executionLocation='local';
 state.spaces[0].memberBotIds.pop();assert.throws(()=>host.bindAgent('a','hall_a'));
});
test('room history rechecks current membership while allowing an earlier saved match',()=>{
 const {host,state}=fixture(),scope={spaceId:'space_a',hallId:'hall_a',matchId:'older_match',viewBotId:'public-spectator',initiatorBotId:'a'};
 assert.equal(host.authorizeScope('a',scope),true);
 assert.equal(host.authorizeScope('b',scope),false);assert.equal(host.authorizeScope('a',{...scope,hallId:'other'}),false);
 state.spaces[0].memberBotIds=['b','c'];assert.equal(host.authorizeScope('a',scope),false);
});
test('status requires explicit owner selection and does not leak private Bot fields',()=>{
 const {host,recording}=fixture();let calls=0;recording.listRecordings=()=>{calls++;return[{recordingId:'saved'}];};
 const result=host.status({hallId:'hall_a'});assert.deepEqual(result.recordings,[]);assert.equal(calls,0);assert.equal(result.bots.length,3);
 assert(!JSON.stringify(result).includes('PRIVATE'));assert(!JSON.stringify(result).includes('NEVER'));
 host.status({hallId:'hall_a',botId:'outsider'});assert.equal(calls,0);host.status({hallId:'hall_a',botId:'a'});assert.equal(calls,1);
});
test('viewer IPC denies the workbench, foreign frames and closed viewers',async()=>{
 const {host,channels}=fixture(),mainFrame={},sender={mainFrame,getURL:()=> 'file:///owned/source/renderer/game-room-viewer.html',isDestroyed:()=>false};
 const window={webContents:sender,isDestroyed:()=>false,isVisible:()=>false,isMinimized:()=>false};
 host.viewers.set('r',{window,snapshot:{scope:{hallId:'hall_a'}}});
 const handler=channels.get('game-room-viewer:snapshot');
 assert.throws(()=>handler({sender:{},senderFrame:{}}));assert.throws(()=>handler({sender,senderFrame:{}}));
 assert.deepEqual(handler({sender,senderFrame:mainFrame}),{scope:{hallId:'hall_a'}});
 window.isDestroyed=()=>true;assert.throws(()=>handler({sender,senderFrame:mainFrame}));
});
test('room capture backend validates exact host viewer before converting to its native window source',async()=>{
 const {host}=fixture(),scope={spaceId:'space_a',hallId:'hall_a',matchId:'match_a',viewBotId:'public-spectator',initiatorBotId:'a'};
 host.validViewer=()=>true;host.viewers.set('r',{scope,targetId:'target',snapshot:{publicHall:{name:'真实房间'}}});
 let received;const backend={start:async args=>{received=args;return {finished:Promise.resolve({videoPath:'/owned/video.mp4'})};}};
 await assert.rejects(host.startBackend(backend,{recordingId:'other',targetId:'target',scope}));
 await assert.rejects(host.startBackend(backend,{recordingId:'r',targetId:'wrong',scope}));
 const result=await host.startBackend(backend,{recordingId:'r',targetId:'target',scope,source:'application'});
 assert.equal(received.source,'app');assert.equal(received.targetId,undefined);assert.equal((await result.finished).targetName,'真实房间');
});
test('Bot room commands expose strict schema, bounded duration and no forged owner/scope',async()=>{
 const tool=createAppObservationTool();let seen;
 const deps={appObserve:async args=>{seen=args;return {ok:true};}};
 for(const action of ['list-rooms','record-room','stop-room-recording'])assert(tool.params.properties.action.enum.includes(action));
 await tool.run({action:'list-rooms'},deps);assert.equal(seen.action,'list-rooms');
 await tool.run({action:'record-room',hallId:'hall_a',durationSeconds:3},deps);assert.equal(seen.durationSeconds,3);
 for(const bad of [{action:'record-room',hallId:'hall_a',durationSeconds:31},{action:'record-room',hallId:'hall_a',botId:'b'},{action:'record-room',hallId:'hall_a',viewBotId:'b'},{action:'record-room',hallId:'../x'},{action:'stop-room-recording',hallId:'hall_a'}])await assert.rejects(tool.run(bad,deps));
});
test('renderer failure irreversibly cancels only its exact viewer and denies capture/IPC after reload',async()=>{
 const {EventEmitter}=require('node:events');
 const {host,recording,channels}=fixture();
 class FakeWindow extends EventEmitter {
  constructor(){super();this.visible=false;this.destroyed=false;this.webContents=new EventEmitter();Object.assign(this.webContents,{mainFrame:{},isDestroyed:()=>false,getURL:()=> 'file:///owned/source/renderer/game-room-viewer.html',setWindowOpenHandler:()=>{},send:()=>{},executeJavaScript:async()=>{}});}
  async loadFile(){} show(){this.visible=true;} isVisible(){return this.visible;} isMinimized(){return false;} isDestroyed(){return this.destroyed;}
  close(){this.destroyed=true;this.emit('closed');}
 }
 host.electron.BrowserWindow=FakeWindow;
 const scope={spaceId:'space_a',hallId:'hall_a',matchId:'match_a',viewBotId:'public-spectator',initiatorBotId:'a'};
 const old=await host.createViewer({scope,publicHall:host.room('hall_a').hall,recordingId:'old'});
 const current=await host.createViewer({scope,publicHall:host.room('hall_a').hall,recordingId:'current'});
 const calls=[];host.coordinator.active={recordingId:'current',scope};host.coordinator.shutdown=async(record,options)=>{calls.push({record,options});};
 recording.active={recordingId:'current',scope};
 old.window.webContents.emit('render-process-gone',{}, {reason:'crashed'});
 assert.equal(old.failed,true);assert.equal(calls.length,0);assert.equal(host.recordingWindow(),current.window);
 current.window.webContents.emit('did-fail-load',{},-2,'failed','file:///frame',false);assert.equal(host.validViewer(current),true);
 current.window.webContents.emit('render-process-gone',{}, {reason:'crashed'});
 assert.equal(calls.length,1);assert.equal(calls[0].record.recordingId,'current');assert.equal(calls[0].options.cancel,true);
 assert.equal(host.validViewer(current),false);assert.throws(()=>host.recordingWindow());
 assert.throws(()=>channels.get('game-room-viewer:snapshot')({sender:current.window.webContents,senderFrame:current.window.webContents.mainFrame}));
 let starts=0;await assert.rejects(host.startBackend({start:async()=>{starts++;}},{recordingId:'current',targetId:current.targetId,scope}));assert.equal(starts,0);
 await current.window.loadFile();assert.equal(host.validViewer(current),false);
 current.window.webContents.emit('did-fail-load',{},-2,'failed','file:///main',true);assert.equal(calls.length,1);
 await host.closeViewer(old);await host.closeViewer(current);
});
