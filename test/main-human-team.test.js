'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../src/main-domains/workspace-service.js'),'utf8');
function handler(deps) {
 const handlers = new Map();
 const handle = (name,fn) => handlers.set(name,fn);
 require('../src/main-domains/ipc-dsh-and-misc').registerDshAndMiscIpc({
   ctx:{...deps,uiText:zh=>zh},handle,ipcMain:{handle,on(){}}
 });
 assert.equal(typeof handlers.get('human-team:action'),'function');
 return handlers.get('human-team:action');
}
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
