'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
function fixture(metadata){
 const begin=source.indexOf('function appObservationPrompt('),end=source.indexOf('function appObservationHistory(',begin);
 const calls=[];const context={appRecordingService:()=>({getMetadata:(bot,id)=>{calls.push([bot,id]);if(metadata instanceof Error)throw metadata;return metadata;}})};
 vm.createContext(context);vm.runInContext(source.slice(begin,end),context);return {...context,calls};
}
test('historical room media advertises the host-authorized room action after restart',()=>{
 const f=fixture({recordingId:'saved',at:123,frameCount:3,scope:{hallId:'actual_room'}});
 const messages=[{role:'user',content:'review'}],bot={id:'owner',messages:[{role:'user',text:'review',appRecording:{recordingId:'saved',hallId:'forged_room'}}]};
 const history=f.appRecordingHistory(bot,messages);
 assert.deepEqual(JSON.parse(JSON.stringify(history)),[{recordingId:'saved',at:123,frameCount:3,messageIndex:0,hallId:'actual_room'}]);
 assert.deepEqual(f.calls,[['owner','saved']]);
 const prompt=f.appObservationPrompt({appRecordingHistory:history})[0].content;
 assert(prompt.includes('read-room-recording'));assert(prompt.includes('actual_room'));assert(!prompt.includes('forged_room'));
});
test('foreign, revoked or deleted saved media is not exposed in the history prompt',()=>{
 const f=fixture(new Error('owner or membership rejected'));
 const history=f.appRecordingHistory({id:'wrong',messages:[{role:'user',text:'review',appRecording:{recordingId:'saved'}}]},[{role:'user',content:'review'}]);
 assert.equal(history.length,0);assert.equal(f.appObservationPrompt({appRecordingHistory:history}).length,0);
});
test('ordinary recordings retain their existing action with no fabricated room binding',()=>{
 const f=fixture({recordingId:'normal',at:123,frameCount:1});
 const history=f.appRecordingHistory({id:'owner',messages:[{role:'user',text:'review',appRecording:{recordingId:'normal'}}]},[{role:'user',content:'review'}]);
 assert.equal(history[0].hallId,undefined);assert(f.appObservationPrompt({appRecordingHistory:history})[0].content.includes('read-recording'));
});
