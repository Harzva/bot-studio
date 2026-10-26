'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
function handler(deps){const start=source.indexOf("  handle('human-team:action',"),end=source.indexOf("  for (const operation of ['status', 'install', 'enable', 'disable', 'configure'])",start);assert(start>=0&&end>start);let result;vm.runInNewContext(source.slice(start,end),{...deps,handle(channel,fn){assert.equal(channel,'human-team:action');result=fn;},uiText:zh=>zh});return result;}
test('real team IPC refuses late service access after desktop shutdown begins',async()=>{
 let release,open=true,calls=0;const waiting=new Promise(r=>release=r);
 const invoke=handler({getHumanTeamDesktop:()=>waiting,assertExecutionOpen(){if(!open)throw Error('desktop closing');}});
 const pending=invoke(null,{action:'createTeam',input:{name:'must not create'}});open=false;release({handle(){calls++;}});
 assert.equal((await pending).ok,false);assert.equal(calls,0);
});
test('native team entrypoint uses OS-encrypted persistent sessions and exposes no credential accessor',()=>{
 const code=source.slice(source.indexOf('function getHumanTeamDesktop()'),source.indexOf('function getTeamModeService('));
 assert.match(code,/persistSession: true/);assert.match(code,/safeStorage\.isEncryptionAvailable/);assert.match(code,/safeStorage\.encryptString/);assert.match(code,/safeStorage\.decryptString/);
 const preload=fs.readFileSync(path.join(__dirname,'../preload.js'),'utf8');assert.match(preload,/humanTeam: \(action, input = \{\}\)/);assert.doesNotMatch(preload,/humanTeamAuthorization|humanTeamPrincipal/);
});
