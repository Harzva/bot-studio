'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createTeamBotReadRelay,ACTIONS}=require('../src/team-bot-read-relay');
function fixture(){
 let now=1000;const roles={admin:'admin',bob:'member',carol:'member'},active=new Set(Object.keys(roles));
 const p=(id,sessionId=id+'-session')=>({id,issuer:'fixture',email:id+'@example.test',emailVerified:true,sessionId});
 const authorize=(principal,teamId)=>{if(!['team_a','team_b'].includes(teamId)||!active.has(principal.id))throw Object.assign(new Error('revoked'),{code:'HT_FORBIDDEN'});return {teamId,accountId:'account_'+principal.id,memberId:teamId+'_'+principal.id,role:roles[principal.id],aclRevision:1,members:[...active].map(id=>({memberId:teamId+'_'+id,accountId:'account_'+id,role:roles[id]}))};};
 const relay=createTeamBotReadRelay({authorize,clock:()=>now}),call=(who,action,input={},teamId='team_a')=>relay.dispatch(typeof who==='string'?p(who):who,{teamId,action,input});
 const bot=(extra={})=>({id:'bot_bob',kind:'worker',teamId:'team_a',ownerMemberId:'team_a_bob',revision:1,name:'Worker',persona:'Useful persona',skills:[{id:'write',name:'Writing',description:'Draft from context'}],knowledge:[{id:'guide',title:'Guide',content:'Clear language'}],requiredPermissions:['workspace.read'],grantedPermissions:['workspace.read'],runtimeCapabilities:[],templateOrigin:null,...extra});
 return {relay,call,bot,p,roles,active,advance:ms=>now+=ms};
}
test('admin reads only own requested profiles; device claims are bound to member, team and session',()=>{
 const f=fixture();f.call('bob','registerBotDevice',{deviceId:'device_bob'});
 assert.throws(()=>f.call('bob','requestBotRead',{targetMemberId:'team_a_bob'}),{code:'HT_FORBIDDEN'});
 const request=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob',botId:'bot_bob'}).read;
 assert.throws(()=>f.call('carol','listBotDevices',{}),{code:'HT_FORBIDDEN'});
 assert.equal(f.call('admin','listBotDevices',{}).devices.length,1);
 assert.throws(()=>f.call(f.p('bob','another-session'),'claimBotRead',{deviceId:'device_bob'}),{code:'HT_DEVICE_OFFLINE'});
 assert.throws(()=>f.call('carol','claimBotRead',{deviceId:'device_bob'}),{code:'HT_DEVICE_OFFLINE'});
 assert.throws(()=>f.call('bob','claimBotRead',{deviceId:'device_bob'},'team_b'),{code:'HT_DEVICE_OFFLINE'});
 const claimed=f.call('bob','claimBotRead',{deviceId:'device_bob'}).read;assert.equal(claimed.readId,request.readId);assert.equal(claimed.botId,'bot_bob');
 assert.equal(f.call('bob','claimBotRead',{deviceId:'device_bob'}).read,null);
 assert.equal(f.call('admin','getBotRead',{readId:request.readId}).read.status,'claimed');
 assert.throws(()=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:request.readId,nonce:'wrong',bots:[f.bot()]}),{code:'HT_READ_CLAIM_INVALID'});
 f.call('bob','completeBotRead',{deviceId:'device_bob',readId:request.readId,nonce:claimed.nonce,bots:[f.bot()]});
 const result=f.call('admin','getBotRead',{readId:request.readId}).read;assert.equal(result.status,'done');assert.equal(result.bots[0].persona,'Useful persona');assert.equal(JSON.stringify(result).includes('session'),false);
 result.bots[0].persona='mutated';assert.equal(f.call('admin','getBotRead',{readId:request.readId}).read.bots[0].persona,'Useful persona');
 assert.throws(()=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:request.readId,nonce:claimed.nonce,bots:[f.bot()]}),{code:'HT_READ_CLAIM_INVALID'});
 f.roles.carol='admin';assert.throws(()=>f.call('carol','getBotRead',{readId:request.readId}),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.call('admin','getBotRead',{readId:request.readId},'team_b'),{code:'HT_FORBIDDEN'});
 assert.throws(()=>f.call(f.p('admin','new-session'),'getBotRead',{readId:request.readId}),{code:'HT_FORBIDDEN'});
 f.relay.close();assert.throws(()=>f.call('admin','getBotRead',{readId:request.readId}),{code:'HT_CLOSED'});
});
test('offline devices and multiple devices require explicit selection; expiry removes reads and results',()=>{
 const f=fixture();assert.throws(()=>f.call('admin','requestBotRead',{targetMemberId:'team_a_bob'}),{code:'HT_DEVICE_OFFLINE'});
 for(const deviceId of ['device_one','device_two'])f.call('bob','registerBotDevice',{deviceId});
 assert.throws(()=>f.call('admin','requestBotRead',{targetMemberId:'team_a_bob'}),{code:'HT_DEVICE_SELECTION_REQUIRED'});
 const request=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob',deviceId:'device_one'}).read;
 const claimed=f.call('bob','claimBotRead',{deviceId:'device_one'}).read;f.call('bob','completeBotRead',{deviceId:'device_one',readId:request.readId,nonce:claimed.nonce,bots:[f.bot()]});
 f.advance(30000);assert.equal(f.call('admin','listBotDevices',{}).devices.length,0);assert.equal(f.call('admin','getBotRead',{readId:request.readId}).read.status,'done');
 f.advance(30000);assert.throws(()=>f.call('admin','getBotRead',{readId:request.readId}),{code:'HT_NOT_FOUND'});
 f.relay.close();
});
test('strict 64KiB profile boundary rejects paths, execution fields, foreign owners and teams',()=>{
 const f=fixture();f.call('bob','registerBotDevice',{deviceId:'device_bob'});const req=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob',botId:'bot_bob'}).read,claim=f.call('bob','claimBotRead',{deviceId:'device_bob'}).read;
 const complete=bots=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:req.readId,nonce:claim.nonce,bots});
 for(const extra of [{path:'/home/private'},{credentials:'SECRET'},{command:'run'},{history:['PRIVATE']},{binding:{}}])assert.throws(()=>complete([f.bot(extra)]),{code:'HT_INVALID_INPUT'});
 for(const extra of [{teamId:'team_b'},{ownerMemberId:'team_a_carol'},{id:'bot_wrong'},{kind:'avatar'}])assert.throws(()=>complete([f.bot(extra)]),{code:'HT_FORBIDDEN'});
 assert.throws(()=>complete([f.bot({runtimeCapabilities:['shell.execute']})]),{code:'HT_INVALID_INPUT'});
 assert.throws(()=>complete([f.bot({knowledge:Array.from({length:5},(_,i)=>({id:'k'+i,title:'Guide',content:'x'.repeat(16000)}))})]),{code:'HT_PROFILE_TOO_LARGE'});
 complete([f.bot()]);assert.equal(f.call('admin','getBotRead',{readId:req.readId}).read.bots.length,1);f.relay.close();
});
test('role changes, member revocation, session replacement and authorityChanged revoke pending/results/devices',()=>{
 const f=fixture();f.call('bob','registerBotDevice',{deviceId:'device_bob'});const req=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob'}).read;
 f.roles.admin='member';assert.equal(f.call('bob','claimBotRead',{deviceId:'device_bob'}).read,null);assert.throws(()=>f.call('admin','getBotRead',{readId:req.readId}),{code:'HT_FORBIDDEN'});
 f.roles.admin='admin';const claim=f.call('bob','claimBotRead',{deviceId:'device_bob'}).read;
 f.active.delete('bob');assert.throws(()=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:req.readId,nonce:claim.nonce,bots:[f.bot()]}),{code:'HT_FORBIDDEN'});assert.throws(()=>f.call('admin','getBotRead',{readId:req.readId}),{code:'HT_FORBIDDEN'});
 f.active.add('bob');f.call(f.p('bob','new-session'),'registerBotDevice',{deviceId:'device_bob'});
 assert.throws(()=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:req.readId,nonce:claim.nonce,bots:[f.bot()]}),{code:'HT_DEVICE_OFFLINE'});
 assert.throws(()=>f.call(f.p('bob','new-session'),'completeBotRead',{deviceId:'device_bob',readId:req.readId,nonce:claim.nonce,bots:[f.bot()]}),{code:'HT_READ_CLAIM_INVALID'});
 f.call('bob','registerBotDevice',{deviceId:'other_team'},'team_b');f.relay.authorityChanged({teamId:'team_a'});
 assert.throws(()=>f.call('admin','getBotRead',{readId:req.readId}),{code:'HT_NOT_FOUND'});assert.equal(f.call('admin','listBotDevices',{}).devices.length,0);assert.equal(f.call('admin','listBotDevices',{},'team_b').devices.length,1);
 f.relay.close();
});
test('relay does not accept actor fields, async authorizers or unverified callers',()=>{
 const f=fixture();assert.throws(()=>f.call({...f.p('bob'),emailVerified:false},'registerBotDevice',{deviceId:'d'}),{code:'HT_AUTH_REQUIRED'});
 assert.throws(()=>f.call('bob','registerBotDevice',{deviceId:'d',teamId:'team_b'}),{code:'HT_INVALID_INPUT'});
 const asyncRelay=createTeamBotReadRelay({authorize:async()=>({})});assert.throws(()=>asyncRelay.dispatch(f.p('bob'),{teamId:'team_a',action:'registerBotDevice',input:{deviceId:'d'}}),{code:'HT_FORBIDDEN'});asyncRelay.close();f.relay.close();assert.ok(ACTIONS.includes('getBotRead'));
});
test('verified employee sessions without email can serve reads but initial-password sessions cannot',()=>{
 const f=fixture();
 const employee={...f.p('bob'),accountType:'employee',employeeNumber:'bob001',email:null,emailVerified:false,mustChangePassword:false};
 f.call(employee,'registerBotDevice',{deviceId:'employee_device'});
 const request=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob'}).read;
 const claim=f.call(employee,'claimBotRead',{deviceId:'employee_device'}).read;
 assert.equal(claim.readId,request.readId);
 f.call(employee,'completeBotRead',{deviceId:'employee_device',readId:request.readId,nonce:claim.nonce,bots:[f.bot()]});
 assert.equal(f.call('admin','getBotRead',{readId:request.readId}).read.status,'done');
 assert.throws(()=>f.call({...employee,mustChangePassword:true},'registerBotDevice',{deviceId:'initial_password'}),{code:'HT_AUTH_REQUIRED'});
 assert.throws(()=>f.call({...employee,employeeNumber:undefined},'registerBotDevice',{deviceId:'missing_identity'}),{code:'HT_AUTH_REQUIRED'});
 f.relay.close();
});
test('target device can report a bounded unavailable profile without storing partial content',()=>{
 const f=fixture();f.call('bob','registerBotDevice',{deviceId:'device_bob'});
 const req=f.call('admin','requestBotRead',{targetMemberId:'team_a_bob'}).read,claim=f.call('bob','claimBotRead',{deviceId:'device_bob'}).read;
 const complete=extra=>f.call('bob','completeBotRead',{deviceId:'device_bob',readId:req.readId,nonce:claim.nonce,...extra});
 assert.throws(()=>complete({error:'private path or arbitrary error'}),{code:'HT_INVALID_INPUT'});
 assert.throws(()=>complete({error:'HT_PROFILE_TOO_LARGE',bots:[]}),{code:'HT_INVALID_INPUT'});
 complete({error:'HT_PROFILE_TOO_LARGE'});
 const result=f.call('admin','getBotRead',{readId:req.readId}).read;assert.equal(result.status,'failed');assert.equal(result.error,'HT_PROFILE_TOO_LARGE');assert.equal(result.bots,undefined);f.relay.close();
});
