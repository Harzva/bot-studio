'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {randomBytes}=require('node:crypto');
const {openCredentialBrokerAuthority}=require('../src/credential-broker-authority');
const {AuthorizationStore}=require('../src/app-authorization-store');
const {OpenBaoCredentialProvider}=require('../src/credential-provider-openbao');
const nonce=()=>randomBytes(32).toString('hex');
const denied=e=>/^BROKER_/.test(e.code)&&!e.message.includes('synthetic-secret');
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(t,{backend}={}){
  // The caller supplies an owned short TMPDIR on the verified build volume.
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'cb-authority-'));let clock=1000,calls=0,closed=0;
  const model={connections:[{id:'ac_fixture',providerId:'github',status:'connected',revision:1,credentialRef:'synthetic-secret-ref',accountId:'101',login:'synthetic-user',authType:'oauth_device',scopes:['read:user'],createdAt:10,updatedAt:20}],grants:[],audit:[]};
  const hooks={};let getBot;
  const createService=({getBot:resolve})=>{getBot=resolve;return {
    status(){return {metadataReady:true,ready:backend?backend.status().ready:true,...(backend?{backend:backend.status()}:{}),connections:structuredClone(model.connections),grants:structuredClone(model.grants)};},
    grant(x){assert(getBot(x.botId));if(hooks.grant)return hooks.grant(x);let g=model.grants.find(g=>g.botId===x.botId&&g.connectionId===x.connectionId);const revision=(g?.revision||0)+1;model.grants=model.grants.filter(v=>v!==g);model.grants.push({...x,revision});},
    revokeGrant(x){if(hooks.revokeGrant)return hooks.revokeGrant(x);model.grants=model.grants.filter(g=>g.botId!==x.botId||g.connectionId!==x.connectionId);},
    disconnect(x){if(hooks.disconnect)return hooks.disconnect(x);model.connections[0].status='disconnected';model.grants=[];return {cleanupPending:false,connection:model.connections[0]};},
    cleanupConnection(x){return hooks.cleanupConnection?hooks.cleanupConnection(x):{cleanupPending:false,connection:model.connections[0]};},
    audit(){return {events:structuredClone(model.audit),prunedCount:2};},
    pruneAudit(x){if(hooks.pruneAudit)return hooks.pruneAudit(x);const i=model.audit.findIndex(e=>e.id===x.throughId);if(i<0)throw Object.assign(new Error('synthetic-secret'),{code:'INVALID_AUDIT_RANGE'});model.audit.splice(0,i+1);return {ok:true,pruned:i+1,prunedCount:3};},
    ...(backend?{checkCredentialBackend:input=>backend.probe(input)}:{}),
    listForBot(){return {connections:[]};},
    async call(x){calls++;assert(getBot(x.botId));return hooks.call?hooks.call(x):{ok:true,result:{login:'synthetic-user'}};},
    close(){closed++;return Promise.resolve();}
  };};
  const options={home,passphrase:'fixture-passphrase',createService,now:()=>clock};
  let broker=await openCredentialBrokerAuthority(options);
  t.after(async()=>{await broker.close();fs.rmSync(home,{recursive:true,force:true});});
  return {home,model,hooks,options,get broker(){return broker;},get calls(){return calls;},get closed(){return closed;},getBot:id=>getBot(id),advance:ms=>clock+=ms,
    async restart(){await broker.close();broker=await openCredentialBrokerAuthority(options);return broker;}};
}
async function device(f,botId='alpha'){
  const p=await f.broker.issuePairing(),d=await f.broker.pair({code:p.code});await f.broker.registerBot({...d,botId});return {...d,botId};
}
async function granted(f,d){return (await f.broker.grant({...d,connectionId:'ac_fixture',actions:['github.profile.read']})).grant;}
async function activate(f,d,g){const {epoch}=await f.broker.status();await f.broker.activation({...d,connectionId:'ac_fixture',action:'github.profile.read',grantRevision:g.revision,epoch,nonce:nonce()});return epoch;}
async function capability(f,d,epoch){return f.broker.mintCapability({...d,connectionId:'ac_fixture',action:'github.profile.read',epoch,nonce:nonce()});}
function request(d,c){return {...d,...c,connectionId:'ac_fixture',action:'github.profile.read'};}

test('factory holds exclusive home lock before service creation; close denies and restart gets fresh empty epoch',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=await activate(f,d,g),c=await capability(f,d,epoch);
  let created=false;await assert.rejects(openCredentialBrokerAuthority({...f.options,createService(){created=true;}}),e=>e.code==='NODE_HOME_LOCKED');assert(!created);
  assert.equal((await f.broker.call(request(d,c))).ok,true);
  const old=f.broker;await f.restart();assert.equal(f.closed,1);await assert.rejects(old.status(),e=>e.code==='BROKER_CLOSED');
  assert.notEqual((await f.broker.status()).epoch,epoch);assert.equal((await f.broker.status()).grants[0].activation[0].status,'pending');
  await assert.rejects(f.broker.call(request(d,c)),denied);await assert.rejects(capability(f,d,(await f.broker.status()).epoch),denied);
});
test('pairing single-use, hashed durable identity and public projections contain no credentials or internal bindings',async t=>{
  const f=await fixture(t),p=await f.broker.issuePairing(),d=await f.broker.pair({code:p.code});await assert.rejects(f.broker.pair({code:p.code}),denied);
  await f.broker.registerBot({...d,botId:'alpha'});await granted(f,{...d,botId:'alpha'});
  const raw=fs.readFileSync(path.join(f.home,'identity','authorizations.json'),'utf8');assert(!raw.includes(d.deviceToken));assert(!raw.includes(p.code));
  const store=new AuthorizationStore({dir:path.join(f.home,'identity'),passphrase:'fixture-passphrase'}),state=store.read();assert.notEqual(state.devices[0].tokenHash,d.deviceToken);
  const publicValue=JSON.stringify([await f.broker.status(),await f.broker.listConnections(),await f.broker.audit()]);
  for(const secret of [d.deviceToken,'tokenHash','credentialRef','synthetic-secret','bb_'])assert(!publicValue.includes(secret));
  assert.equal(f.getBot('alpha'),undefined);assert(f.getBot(state.devices[0].bots[0].binding));
  const exp=await f.broker.issuePairing();f.advance(600000);await assert.rejects(f.broker.pair({code:exp.code}),denied);
});
test('device, Bot, connection, action, epoch and capability swaps deny before service I/O',async t=>{
  const f=await fixture(t),a=await device(f),b=await device(f,'alpha'),g=await granted(f,a),epoch=await activate(f,a,g),c=await capability(f,a,epoch);
  await f.broker.registerBot({...a,botId:'beta'});assert.equal((await f.broker.listForBot(a)).epoch,epoch);
  for(const change of [{deviceToken:b.deviceToken},{botId:'beta'},{connectionId:'ac_other'},{action:'github.repos.list'},{epoch:nonce()},{capability:nonce()}]){
    await assert.rejects(f.broker.call({...request(a,c),...change}),denied);
  }
  assert.equal(f.calls,0);assert.equal((await f.broker.call(request(a,c))).ok,true);assert.equal(f.calls,1);
});
test('activation and issuance nonce replay and expiry are rejected; grant revision invalidates old authority',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=(await f.broker.status()).epoch,n=nonce();
  const activation={...d,connectionId:'ac_fixture',action:'github.profile.read',grantRevision:g.revision,epoch,nonce:n};
  const acknowledged=await f.broker.activation(activation);assert.deepEqual(await f.broker.activation(activation),acknowledged);
  await assert.rejects(f.broker.activation({...activation,nonce:nonce()}),e=>e.code==='BROKER_REPLAY');
  await assert.rejects(f.broker.activation({...activation,action:'github.repos.list'}),e=>e.code==='BROKER_REPLAY');
  const input={...d,connectionId:'ac_fixture',action:'github.profile.read',epoch,nonce:nonce()},c=await f.broker.mintCapability(input);
  await assert.rejects(f.broker.mintCapability(input),e=>e.code==='BROKER_REPLAY');
  f.advance(300000);await assert.rejects(f.broker.call(request(d,c)),denied);
  const fresh=await capability(f,d,epoch);await granted(f,d);await assert.rejects(f.broker.call(request(d,fresh)),denied);await assert.rejects(capability(f,d,epoch),denied);assert.equal(f.calls,0);
});
test('revoking A aborts late delivery while B remains usable; device revoke survives restart',async t=>{
  const f=await fixture(t),a=await device(f),b=await device(f,'beta'),ga=await granted(f,a),gb=await granted(f,b),epoch=await activate(f,a,ga);await activate(f,b,gb);
  const ca=await capability(f,a,epoch),cb=await capability(f,b,epoch),entered=deferred(),result=deferred();
  f.hooks.call=async x=>{entered.resolve(x.signal);return result.promise;};
  const pending=f.broker.call(request(a,ca)),signal=await entered.promise;await f.broker.revokeGrant({...a,connectionId:'ac_fixture'});assert(signal.aborted);
  result.resolve({ok:true,result:'late'});await assert.rejects(pending,denied);delete f.hooks.call;
  assert.equal((await f.broker.call(request(b,cb))).ok,true);await f.broker.revokeDevice({deviceId:b.deviceId});await assert.rejects(f.broker.call(request(b,cb)),denied);
  await f.restart();await assert.rejects(granted(f,b),denied);
});
test('metadata write fault aborts all active operations and denies further issuance',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=await activate(f,d,g),c=await capability(f,d,epoch),entered=deferred(),result=deferred();
  f.hooks.call=async x=>{entered.resolve(x.signal);return result.promise;};const pending=f.broker.call(request(d,c)),signal=await entered.promise;
  fs.chmodSync(path.join(f.home,'identity'),0o755);await assert.rejects(f.broker.revokeDevice({deviceId:d.deviceId}),e=>e.code==='BROKER_FAULT');assert(signal.aborted);
  result.resolve({ok:true});await assert.rejects(pending,e=>e.code==='BROKER_FAULT');await assert.rejects(f.broker.issuePairing(),e=>e.code==='BROKER_FAULT');
});
test('reentrant issuance reserves nonce before await and grant revocation during activation prevents resurrection',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=await activate(f,d,g),input={...d,connectionId:'ac_fixture',action:'github.profile.read',epoch,nonce:nonce()};
  const outcomes=await Promise.allSettled([f.broker.mintCapability(input),f.broker.mintCapability(input)]);assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  const g2=await granted(f,d),p=f.broker.activation({...d,connectionId:'ac_fixture',action:'github.profile.read',grantRevision:g2.revision,epoch,nonce:nonce()});
  await f.broker.revokeGrant({...d,connectionId:'ac_fixture'});await assert.rejects(p,denied);await assert.rejects(capability(f,d,epoch),denied);
});
test('uncertain commit issues no credential, closes service and remains faulted even if disk write succeeded',async t=>{
  const f=await fixture(t),p=await f.broker.issuePairing(),original=AuthorizationStore.prototype.commit;
  AuthorizationStore.prototype.commit=function(next){original.call(this,next);throw Object.assign(new Error('synthetic-secret'),{code:'APP_AUTHORIZATION_RECOVERY_REQUIRED'});};
  try {await assert.rejects(f.broker.pair({code:p.code}),e=>e.code==='BROKER_FAULT'&&!e.message.includes('synthetic-secret'));}
  finally {AuthorizationStore.prototype.commit=original;}
  assert.equal(f.closed,1);await assert.rejects(f.broker.issuePairing(),e=>e.code==='BROKER_FAULT');
});
test('close aborts in-flight provider and rejects late delivery before releasing ownership',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=await activate(f,d,g),c=await capability(f,d,epoch),entered=deferred(),result=deferred();
  f.hooks.call=async x=>{entered.resolve(x.signal);return result.promise;};const pending=f.broker.call(request(d,c)),signal=await entered.promise;
  await f.broker.close();assert(signal.aborted);result.resolve({ok:true});await assert.rejects(pending,e=>e.code==='BROKER_CLOSED');
});
test('disconnect and cleanup preserve sanitized cleanupPending and account identification',async t=>{
  const f=await fixture(t),d=await device(f);await granted(f,d);
  f.hooks.disconnect=()=>{f.model.connections[0].status='disconnected_cleanup_pending';return {cleanupPending:true,connection:f.model.connections[0],credentialRef:'synthetic-secret',providerRevoked:true};};
  const pending=await f.broker.disconnect({connectionId:'ac_fixture'});assert(pending.cleanupPending);assert.equal(pending.providerRevoked,false);
  assert.deepEqual(pending.connection,{id:'ac_fixture',providerId:'github',status:'disconnected_cleanup_pending',revision:1,accountId:'101',login:'synthetic-user',authType:'oauth_device',scopes:['read:user'],createdAt:10,updatedAt:20});
  f.hooks.cleanupConnection=()=>({cleanupPending:true,connection:f.model.connections[0]});assert((await f.broker.cleanupConnection({connectionId:'ac_fixture'})).cleanupPending);
  f.hooks.cleanupConnection=()=>{f.model.connections[0].status='disconnected';return {cleanupPending:false,connection:f.model.connections[0]};};
  const done=await f.broker.cleanupConnection({connectionId:'ac_fixture'});assert.equal(done.cleanupPending,false);assert.equal(done.connection.status,'disconnected');assert(!JSON.stringify([pending,done,await f.broker.status()]).includes('credentialRef'));
  Object.assign(f.model.connections[0],{accountId:101,login:{secret:'synthetic-secret'},authType:'synthetic-secret',scopes:['invalid scope'],createdAt:'synthetic-secret',updatedAt:-1});
  const projected=(await f.broker.listConnections()).connections[0];for(const field of ['accountId','login','authType','scopes','createdAt','updatedAt'])assert(!Object.hasOwn(projected,field));
});
test('known service validation and capacity errors retain local fences without faulting unrelated B',async t=>{
  const f=await fixture(t),a=await device(f),b=await device(f,'beta');await granted(f,a);const gb=await granted(f,b),epoch=await activate(f,b,gb),cb=await capability(f,b,epoch);
  for(const code of ['CONNECTION_NOT_FOUND','AUTH_RECONNECT_REQUIRED','GRANT_CAPACITY','INVALID_ACTION','AUDIT_CAPACITY','AUTH_MUTATION_BUSY']){
    f.hooks.grant=()=>{throw Object.assign(new Error('synthetic-secret'),{code});};await assert.rejects(granted(f,a),e=>e.code!=='BROKER_FAULT'&&denied(e));
    assert.equal(f.closed,0);assert.equal((await f.broker.call(request(b,cb))).ok,true);
  }
  f.hooks.grant=()=>{throw Object.assign(new Error('synthetic-secret'),{code:'AUTH_STORE_UNAVAILABLE'});};await assert.rejects(granted(f,a),e=>e.code==='BROKER_FAULT');assert.equal(f.closed,1);
});
test('combined audit translates service Bot bindings and explicitly routes be/ae pruning',async t=>{
  const f=await fixture(t),d=await device(f),g=await granted(f,d),epoch=await activate(f,d,g),c=await capability(f,d,epoch);await f.broker.call(request(d,c));
  const id='ae_'+randomBytes(16).toString('hex'),internal=f.model.grants[0].botId;
  f.model.audit.push({id,kind:'call',at:1000,status:'completed',actor:'bot',botId:internal,connectionId:'ac_fixture',action:'github.profile.read',grantRevision:g.revision,credentialRef:'synthetic-secret',accessToken:'synthetic-secret',params:{secret:'synthetic-secret'}});
  f.model.audit.push({id:'ae_'+randomBytes(16).toString('hex'),kind:'call.denied',at:1001,status:'denied',botId:'unknown_internal_binding',connectionId:'ac_fixture'});
  const audit=await f.broker.audit(),call=audit.events.find(e=>e.id===id);assert.equal(call.botId,d.botId);assert.equal(call.deviceId,d.deviceId);assert.equal(audit.prunedCount,2);
  for(const secret of [internal,'unknown_internal_binding','credentialRef','accessToken','synthetic-secret'])assert(!JSON.stringify(audit).includes(secret));
  const servicePruned=await f.broker.pruneAudit({throughId:id});assert.equal(servicePruned.pruned,1);assert.equal(f.model.audit.length,1);
  const brokerId=audit.events.find(e=>e.kind==='device.paired').id;assert.equal((await f.broker.pruneAudit({throughId:brokerId})).pruned,1);assert.equal(f.model.audit.length,1);
  await assert.rejects(f.broker.pruneAudit({throughId:'not-an-event'}),e=>e.code==='BROKER_INVALID');assert.equal(f.closed,0);
});
test('abort-listener reentrant grant cannot take ownership before revocation or disconnect',async t=>{
  for(const operation of ['revokeGrant','disconnect']){
    const f=await fixture(t),a=await device(f),b=await device(f,'beta'),ga=await granted(f,a),gb=await granted(f,b),epoch=await activate(f,a,ga);await activate(f,b,gb);
    const ca=await capability(f,a,epoch),cb=await capability(f,b,epoch),entered=deferred(),result=deferred(),internalA=f.model.grants[0].botId;let reentrant;
    f.hooks.call=async x=>{x.signal.addEventListener('abort',()=>{reentrant=granted(f,operation==='disconnect'?b:a).catch(e=>e);},{once:true});entered.resolve();return result.promise;};
    const pending=f.broker.call(request(a,ca));await entered.promise;await f.broker[operation]({...a,connectionId:'ac_fixture'});
    assert.equal((await reentrant).code,'BROKER_BUSY');result.resolve({ok:true});await assert.rejects(pending,denied);delete f.hooks.call;
    await assert.rejects(f.broker.call(request(a,ca)),denied);assert.equal(f.closed,0);
    if(operation==='revokeGrant'){assert.equal((await f.broker.call(request(b,cb))).ok,true);assert(!f.model.grants.some(g=>g.botId===internalA));}
    else{assert.equal(f.model.grants.length,0);await assert.rejects(f.broker.call(request(b,cb)),denied);}
  }
});
test('busy disconnect has no fence or abort side effects while another grant owns connection mutation',async t=>{
  const f=await fixture(t),a=await device(f),b=await device(f,'beta');await granted(f,a);const gb=await granted(f,b),epoch=await activate(f,b,gb),cb=await capability(f,b,epoch),gate=deferred(),entered=deferred();
  f.hooks.grant=async x=>{entered.resolve();await gate.promise;const g=f.model.grants.find(g=>g.botId===x.botId);g.actions=[...x.actions];g.revision++;};
  const pending=granted(f,a);await entered.promise;await assert.rejects(f.broker.disconnect({connectionId:'ac_fixture'}),e=>e.code==='BROKER_BUSY');assert.equal((await f.broker.call(request(b,cb))).ok,true);gate.resolve();await pending;
  assert.equal((await f.broker.call(request(b,cb))).ok,true);assert.equal(f.closed,0);
});
test('fresh scoped backend probes suspend activation/capabilities/outbound without faulting metadata; recovery keeps only existing activations',async t=>{
  let mode=404,probes=0;
  const backend=new OpenBaoCredentialProvider({address:'https://synthetic.example.test',ownerId:'synthetic',tokenProvider:()=> 'synthetic_bao_private_token',fetchImpl:async()=>{
    probes++;if(mode==='network')throw Error('synthetic-secret');return new Response('{}',{status:mode});}});
  const f=await fixture(t,{backend}),a=await device(f),b=await device(f,'beta'),ga=await granted(f,a),gb=await granted(f,b);
  const initial=await f.broker.status();assert.equal(initial.ready,false);assert.equal(initial.suspended,true);assert.equal(initial.backend.code,'CREDENTIAL_UNVERIFIED');assert.equal(probes,0);
  const epoch=await activate(f,a,ga),ca=await capability(f,a,epoch);assert.equal((await f.broker.status()).ready,true);
  for(const down of [503,403,'network']){
    mode=down;await assert.rejects(capability(f,a,epoch),e=>e.code==='BROKER_UNAVAILABLE');
    await assert.rejects(activate(f,b,gb),e=>e.code==='BROKER_UNAVAILABLE');await assert.rejects(f.broker.call(request(a,ca)),e=>e.code==='BROKER_UNAVAILABLE');
    const suspended=await f.broker.status();assert.equal(suspended.metadataReady,true);assert.equal(suspended.ready,false);assert.equal(suspended.suspended,true);assert.equal(suspended.backend.code,'CREDENTIAL_UNAVAILABLE');assert.equal(suspended.epoch,epoch);assert.equal(f.closed,0);assert.equal(f.calls,0);
  }
  mode=404;const recovered=await capability(f,a,epoch);assert.equal((await f.broker.call(request(a,recovered))).ok,true);
  const entered=deferred(),result=deferred();f.hooks.call=async()=>{entered.resolve();return result.promise;};
  const late=f.broker.call(request(a,recovered));await entered.promise;mode=503;result.resolve({ok:true,result:'must-not-deliver'});await assert.rejects(late,e=>e.code==='BROKER_UNAVAILABLE');delete f.hooks.call;
  mode=404;await assert.rejects(capability(f,b,epoch),e=>e.code==='BROKER_DENIED');
  mode=503;await f.broker.revokeGrant({...a,connectionId:'ac_fixture'});assert.equal(f.closed,0);assert.equal((await f.broker.status()).metadataReady,true);
  mode=404;await assert.rejects(capability(f,a,epoch),e=>e.code==='BROKER_DENIED');assert.equal(f.calls,2);
  mode=503;await f.broker.disconnect({connectionId:'ac_fixture'});assert.equal((await f.broker.status()).connections[0].status,'disconnected');assert.equal(f.closed,0);
  assert(!JSON.stringify(await f.broker.status()).includes('synthetic_bao_private_token'));
});
