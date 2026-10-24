import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import desktopModule from '../src/human-team-desktop.js';
const {createHumanTeamDesktop}=desktopModule;
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const alice={issuer:'https://identity.example',id:'alice',email:'alice@example.test',name:'Alice',sessionId:'session-alice',emailVerified:true};
const bob={...alice,id:'bob',email:'bob@example.test',name:'Bob',sessionId:'session-bob'};
const account=p=>'account_'+crypto.createHash('sha256').update(JSON.stringify([p.issuer,p.id])).digest('hex').slice(0,32);

test('recommendation started by Alice cancels when account changes during team template lookup',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-boundary-recommend-'));
 const entered=deferred(),lookup=deferred();let principal=alice,modelCalls=0;
 const client={
  async principal(){if(!principal)throw Object.assign(new Error('signed out'),{code:'HT_CLIENT_AUTH_REQUIRED'});return principal;},
  async status(){return {ok:true,configured:true,signedIn:Boolean(principal)};},
  async request(action,input){if(action==='teamResources'&&input.action==='catalog'){entered.resolve();return lookup.promise;}if(action!=='state')throw Error('unexpected network action');return {account:{id:account(principal)},members:[],teams:[{id:'team-alice',name:'Alice confidential production plan',adminId:account(alice)}]};},
  async signOut(){principal=null;return {ok:true,signedIn:false};},
  async signIn(){principal=bob;return {ok:true,signedIn:true};},close(){},
 };
 const app=await createHumanTeamDesktop({dir,client,getBots:()=>[{id:'writer',name:'Writer'}],getPrimaryBotId:()=> 'writer',
  getProjects:async()=>{throw Error('global personal projects must not be a team fallback');},
  model:{available:()=>true,async run(){modelCalls++;return JSON.stringify({proposals:[{name:'Alice private department',projectRefs:[],botRefs:[],reason:'Alice private goal'}]});}},pollMs:100000});
 t.after(async()=>{await app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const pending=app.handle('recommend',{teamId:'team-alice',goal:'Alice confidential goal'});
 await entered.promise;
 await app.handle('signOut',{});await app.handle('signIn',{});
 lookup.resolve({templates:[]});
 await assert.rejects(pending,{code:'HT_CANCELLED'});
 assert.equal(modelCalls,0,'a changed account must cancel before submitting an old account suggestion');
});
