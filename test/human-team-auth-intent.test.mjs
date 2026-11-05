import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import desktop from '../src/human-team-desktop.js';

// This is a local intent-ordering transport fixture, not an identity-service
// simulation presented as a verified login. Real OTP/session tests are separate.
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function waitFor(fn){for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setImmediate(r));}assert.fail('intent did not start');}
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'group-auth-intent-'));
  const auth=gate(),logout=gate();let authStarted=false,logoutStarted=false;
  const principal={issuer:'https://owned-identity.test',id:'owned-person',sessionId:'owned-session',email:'owned@example.test',emailVerified:true,name:'Owned account'};
  const accountId='account_'+crypto.createHash('sha256').update(JSON.stringify([principal.issuer,principal.id])).digest('hex').slice(0,32);
  const signIn=()=>{authStarted=true;return auth.promise;};
  const client={
    principal:async()=>principal,status:async()=>({ok:true,signedIn:true,nodeURL:'https://owned-node.test'}),
    request:async action=>{assert.equal(action,'state');return {account:{id:accountId},teams:[{id:'team'}],members:[{id:'member',accountId,teamId:'team',botId:'team-bot'}]};},
    network:async()=>({ok:true,devices:[]}),cancelSSO(){},
    beginSSO:async()=>({authorizationURL:'https://owned-identity.test/consent'}),
    signIn,signInPassword:signIn,changePassword:signIn,setEmployeeCredentials:signIn,confirmEmailBinding:signIn,pollSSO:signIn,
    signOut(){logoutStarted=true;return logout.promise;},close(){}
  };
  const app=await desktop.createHumanTeamDesktop({dir,client,getBots:()=>[],getPrimaryBotId:()=>'',model:{available:()=>false,close(){}},collectionOptions:{homes:[]},openExternal:async()=>{}});
  t.after(async()=>{auth.resolve({signedIn:true});logout.resolve({signedIn:false});await app.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {app,dir,auth,logout,client,authStarted:()=>authStarted,logoutStarted:()=>logoutStarted};
}
for(const action of ['signIn','signInPassword','changePassword','setEmployeeCredentials','confirmEmailBinding','pollSSO']){
  test(`late ${action} success cannot undo a newer pending signout`,async t=>{
    const f=await fixture(t);
    if(action==='pollSSO')await f.app.handle('startSSO',{});
    const old=f.app.handle(action,{});const rejected=assert.rejects(old,{code:'HT_CANCELLED'});
    await waitFor(f.authStarted);
    const newer=f.app.handle('signOut');await waitFor(f.logoutStarted);
    await assert.rejects(f.app.handle('localBots',{teamId:'team'}),{code:'HT_SIGNOUT_PENDING'});
    f.auth.resolve({signedIn:true});await rejected;
    await assert.rejects(f.app.handle('localBots',{teamId:'team'}),{code:'HT_SIGNOUT_PENDING'});
    f.logout.resolve({signedIn:false});await newer;
  });
}
test('polling cached SSO success after signout started cannot reopen execution',async t=>{
  const f=await fixture(t);await f.app.handle('startSSO',{});
  const exiting=f.app.handle('signOut');await waitFor(f.logoutStarted);
  const old=f.app.handle('pollSSO');await waitFor(f.authStarted);f.auth.resolve({signedIn:true});await old;
  await assert.rejects(f.app.handle('localBots',{teamId:'team'}),{code:'HT_SIGNOUT_PENDING'});
  f.logout.resolve({signedIn:false});await exiting;
});
for(const action of ['changePassword','setEmployeeCredentials','confirmEmailBinding']){
  test(`${action} is not a fresh login and cannot clear a logout suspension`,async t=>{
    const f=await fixture(t);
    const exiting=f.app.handle('signOut');await waitFor(f.logoutStarted);
    const rotation=f.app.handle(action,{});await waitFor(f.authStarted);
    f.auth.resolve({signedIn:true});await rotation;
    await assert.rejects(f.app.handle('localBots',{teamId:'team'}),{code:'HT_SIGNOUT_PENDING'});
    f.logout.resolve({signedIn:false});await exiting;
  });
}
test('a stored logout pause survives reopen even when a client still reports the old session',async t=>{
  const f=await fixture(t),exiting=f.app.handle('signOut');await waitFor(f.logoutStarted);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir,'desktop.json'))).executionSuspended,true);
  f.logout.resolve({signedIn:false});await exiting;await f.app.close();
  const reopened=await desktop.createHumanTeamDesktop({dir:f.dir,client:f.client,getBots:()=>[],getPrimaryBotId:()=>'',model:{available:()=>false,close(){}},collectionOptions:{homes:[]}});
  try{await assert.rejects(reopened.handle('localBots',{teamId:'team'}),{code:'HT_SIGNOUT_PENDING'});}
  finally{await reopened.close();}
});
