'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const hostModule=require('../src/game-room-recording-host');
const {GameRoomRecordingHost,globalRoomRecordingStatus}=hostModule;
const active={recordingId:'owned-recording',botId:'owned-bot',source:'browser',targetName:'Test',startedAt:42,state:'reserved'};
const plugin={enabled:true,installed:true},capability={supported:true,screenPermission:'granted',microphonePermission:'denied'};
const liveHost=new GameRoomRecordingHost({electron:{ipcMain:{handle(){}}},pluginStatus:()=>plugin,
  recording:{active,backend:{status:()=>capability},listRecordings:()=>[{id:'owned-media'}]},getBots:()=>[{id:'owned-bot',name:'Owned'}],
  gameService:{state:()=>({halls:[{id:'hall',spaceId:'space',botIds:['owned-bot']}],spaces:[{id:'space',memberBotIds:['owned-bot']}]})}});
const expected=liveHost.status();
assert.deepEqual(globalRoomRecordingStatus(plugin,capability,active),expected);
assert.equal(expected.active.ownerBotId,'owned-bot');assert.equal(expected.active.state,'starting');
assert.equal(globalRoomRecordingStatus({enabled:false},capability,null).supported,false);
assert.equal(globalRoomRecordingStatus(plugin,{supported:false},null).active,null);
const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const selected=main.slice(main.indexOf("  handle('game-room-recording:request'"),main.indexOf('  // Dedicated game bridge'));
let handler,opens=0,opensActive=0;
const context=vm.createContext({handle(name,fn){assert.equal(name,'game-room-recording:request');handler=fn;},
  require(name){assert.equal(name,'./src/game-room-recording-host');return hostModule;},
  assertExecutionOpen(){if(context.closed)throw Object.assign(new Error('closed'),{code:'CLOSED'});},
  getGameRoomRecordingHost:async()=>{opens++;return {request:async input=>{opensActive++;if(input===null)throw new TypeError('null request');return {input,realRoute:true};}};},
  appRecording:{active},gameRoomRecordingHost:null,capturePlugins:()=>({status:()=>plugin}),recordingBackendStatus:()=>capability});
vm.runInContext(selected,context);
const call=arg=>handler({},arg),plain=x=>JSON.parse(JSON.stringify(x));
test('cold global status keeps actual capability and active recording without opening an organization', async()=>{
  for(const arg of [undefined,{}, {action:'status'}, {action:'status',viewBotId:'public-spectator',hallId:'',botId:''}]){
    assert.deepEqual(plain(await call(arg)),plain(expected));
  }
  assert.equal(opens,0);
  for(const arg of [{action:'status',hallId:'hall'},{action:'status',botId:'owned-bot'},{action:'start'},{action:'stop'},{action:'read'},{action:'attach'},{action:''}]) {
    assert.deepEqual(plain(await call(arg)),{input:arg,realRoute:true});
  }
  assert.equal((await call(null)).ok,false);
  context.gameRoomRecordingHost=liveHost;
  assert.equal((await call({action:'status'})).realRoute,true);
  context.closed=true;
  assert.equal((await call()).code,'CLOSED');
  assert.equal(opens,9);assert.equal(opensActive,9);
});
