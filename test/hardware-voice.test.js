'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {HardwareVoice}=require('../src/hardware-voice');
function fixture(){
 const gateway=new EventEmitter(),audio=new EventEmitter(); let target={id:'a',name:'A'},frames=0,invalidations=0,issued=[];
 Object.assign(gateway,{status:()=>({}),start:async()=>{},close:async()=>{},playSpeech:async()=>{}});
 Object.assign(audio,{start:async()=>{},close:async()=>{},setSession:v=>{audio.session=v;},setSuppressed:()=>{},feedOpus:()=>{frames++;},synthesize:async()=>({packets:[],sampleRate:24000,frameDurationMs:60})});
 const voice=new HardwareVoice({gateway,audio,chat:{invalidate:()=>invalidations++,issue:v=>issued.push(v)},getTarget:()=>target,devices:[{id:'d',wakeName:'灰灰'}]});
 gateway.emit('state',{state:'connected',deviceId:'d',sessionId:'s',generation:1});
 return {voice,gateway,audio,issued,frames:()=>frames,unpin:()=>{target=null;voice.refreshTarget();},switchBot:()=>{target={id:'b',name:'B'};voice.refreshTarget();}};
}
test('volume preparation must succeed before any synthesis or playback',async()=>{
 const f=fixture();let synthesized=0,played=0;
 f.audio.synthesize=async()=>{synthesized++;return {packets:[],sampleRate:24000,frameDurationMs:60};};
 f.gateway.playSpeech=async()=>played++;
 f.voice.preparePlayback=async()=>{throw Object.assign(new Error(),{code:'DEVICE_NOT_READY'});};
 await f.voice.reply({sessionId:'s',revision:f.voice.revision,text:'quiet'});
 assert.equal(synthesized,0);assert.equal(played,0);assert.equal(f.voice.lastError,'DEVICE_NOT_READY');
 await f.voice.close();
});
test('changing Bot while volume command waits cannot play the old response',async()=>{
 const f=fixture();let release,synthesized=0;
 f.voice.preparePlayback=()=>new Promise(r=>release=r);
 f.audio.synthesize=async()=>{synthesized++;return {packets:[],sampleRate:24000,frameDurationMs:60};};
 const pending=f.voice.reply({sessionId:'s',revision:f.voice.revision,text:'old'});
 f.switchBot();release();await pending;assert.equal(synthesized,0);await f.voice.close();
});
test('transcript uses current physical session and selected Bot revision',()=>{
 const f=fixture(),revision=f.voice.revision;
 f.audio.emit('transcript',{sessionId:'s',revision,text:'你好'});
 assert.equal(f.issued.length,1); assert.equal(f.issued[0].deviceId,'d');
 f.switchBot(); f.audio.emit('transcript',{sessionId:'s',revision,text:'旧话'}); assert.equal(f.issued.length,1);
 assert.deepEqual(f.audio.session.wakeNames,['灰灰','B']);
});
test('disconnected sessions cannot feed recognition or speech',async()=>{
 const f=fixture(),revision=f.voice.revision;
 f.gateway.emit('state',{state:'disconnected',deviceId:'d',sessionId:'s'});
 f.gateway.emit('audio',{deviceId:'d',sessionId:'s',packet:Buffer.alloc(1)});
 assert.equal(f.frames(),0); assert.ok(!f.voice.isCurrent({sessionId:'s',revision})); await f.voice.close();
});
test('switch while synthesis awaits never sends old audio',async()=>{
 const f=fixture();let resolve,played=0;
 f.audio.synthesize=()=>new Promise(r=>resolve=r);f.gateway.playSpeech=async()=>{played++;};
 const pending=f.voice.reply({sessionId:'s',revision:f.voice.revision,text:'old'});
 f.switchBot();resolve({packets:[],sampleRate:24000,frameDurationMs:60});await pending;
 assert.equal(played,0);await f.voice.close();
});

test('unpinning the desktop Bot blocks wake, audio and stale replies until rebound',async()=>{
 const f=fixture(); let played=0,synthesized=0;
 f.gateway.playSpeech=async()=>{played++;};
 f.audio.synthesize=async()=>{synthesized++;return {packets:[],sampleRate:24000,frameDurationMs:60};};
 f.unpin();
 const unbound={sessionId:'s',revision:f.voice.revision};
 assert.equal(Boolean(f.voice.isCurrent(unbound)),false);
 f.audio.emit('wake',unbound);
 f.audio.emit('transcript',{...unbound,text:'你好'});
 f.gateway.emit('audio',{deviceId:'d',sessionId:'s',generation:1,packet:Buffer.alloc(1)});
 await f.voice.reply({...unbound,text:'迟到的回复'});
 assert.equal(f.issued.length,0);assert.equal(f.frames(),0);
 assert.equal(synthesized,0);assert.equal(played,0);
 f.switchBot();
 const rebound={sessionId:'s',revision:f.voice.revision};
 f.audio.emit('transcript',{...rebound,text:'继续'});
 assert.equal(f.issued.length,1);
 await f.voice.reply({...rebound,text:'我在'});
 assert.equal(played,1);
 await f.voice.close();
});
