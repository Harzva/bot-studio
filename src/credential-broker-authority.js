'use strict';

const path = require('node:path');
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { AuthorizationStore } = require('./app-authorization-store');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { validBotId } = require('./persistence');

const ACTIONS = new Set(['github.profile.read', 'github.repos.list']);
const HASH = /^[a-f0-9]{64}$/;
const VALIDATION_ERRORS = Object.freeze({ CONNECTION_NOT_FOUND:'BROKER_INVALID', BOT_NOT_FOUND:'BROKER_DENIED',
  AUTH_RECONNECT_REQUIRED:'BROKER_DENIED', APP_ACTION_DENIED:'BROKER_DENIED', INVALID_ACTION:'BROKER_INVALID',
  INVALID_PARAMS:'BROKER_INVALID', INVALID_AUDIT_RANGE:'BROKER_INVALID', GRANT_CAPACITY:'BROKER_CAPACITY',
  CONNECTION_CAPACITY:'BROKER_CAPACITY', AUDIT_CAPACITY:'BROKER_CAPACITY', AUTH_MUTATION_BUSY:'BROKER_BUSY' });
const SERVICE_AUDIT_KINDS = new Set(['connection.verify','connection.cleaned','grant.updated','grant.revoked',
  'connection.disconnected','authorization.begin','authorization.canceled','call','call.denied','audit.pruned']);
const LIMIT = { devices: 128, bots: 512, pairings: 32, activations: 2048, nonces: 4096, caps: 1024, calls: 32 };
const copy = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('hex');
const key = (...values) => JSON.stringify(values);
const messages = Object.freeze({ BROKER_DENIED: 'Credential broker request denied.', BROKER_CLOSED: 'Credential broker is closed.',
  BROKER_FAULT: 'Credential broker requires owner recovery.', BROKER_INVALID: 'Invalid credential broker request.',
  BROKER_CAPACITY: 'Credential broker capacity reached.', BROKER_UNAVAILABLE: 'Credential backend is unavailable.', BROKER_REPLAY: 'Credential broker request already consumed.',
  BROKER_BUSY: 'Credential broker mutation is busy.', BROKER_CALL_FAILED: 'Credential broker operation failed.' });
function fail(code = 'BROKER_DENIED') { throw Object.assign(new Error(messages[code]), { code }); }
function validString(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value); }
function validateState(s) {
  if (!s || s.version !== 1 || !Array.isArray(s.devices) || s.devices.length > LIMIT.devices || !Array.isArray(s.audit) || s.audit.length > 2048) throw Error();
  const devices = new Set(), bindings = new Set(); let count = 0;
  for (const d of s.devices) {
    if (!d || !/^bd_[a-f0-9]{32}$/.test(d.id) || devices.has(d.id) || !HASH.test(d.tokenHash) || typeof d.revoked !== 'boolean' || !Array.isArray(d.bots)) throw Error();
    devices.add(d.id); const bots = new Set();
    for (const b of d.bots) {
      if (!b || !validBotId(b.botId) || bots.has(b.botId) || !/^bb_[a-f0-9]{32}$/.test(b.binding) || bindings.has(b.binding)) throw Error();
      bots.add(b.botId); bindings.add(b.binding); count++;
    }
  }
  if (count > LIMIT.bots || s.audit.some(e => !e || !['device.paired','bot.registered','device.revoked','grant.updated','grant.revoked','connection.disconnected','activation','capability.issued'].includes(e.kind) || !Number.isSafeInteger(e.at))) throw Error();
}

// The lock-owning factory is the sole exported construction boundary. None of
// the durable identity state, service, bearer hashes or ephemeral maps escapes.
async function openCredentialBrokerAuthority({ home, passphrase, createService, now = Date.now } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || typeof passphrase !== 'string' || !passphrase || typeof createService !== 'function' || typeof now !== 'function') fail('BROKER_INVALID');
  const lock = await acquireNodeInstanceLock(home);
  let service;
  try {
    const bootEpoch = random();
    const store = new AuthorizationStore({ dir: path.join(lock.home, 'identity'), passphrase });
    let state = store.read() || { version: 1, devices: [], audit: [] };
    validateState(state);
    let closed = false, fault = false, closing, authorityGeneration = 0;
    const confirmedActivations = new Set();
    const pairings = new Map(), activations = new Map(), nonces = new Map(), caps = new Map(), calls = new Set(), busy = new Set();
    const deniedDevices = new Set(), deniedGrants = new Set(), deniedConnections = new Set(), mutationSerial = new Map();
    const time = () => { const n = now(); if (!Number.isSafeInteger(n) || n < 0) fail('BROKER_INVALID'); return n; };
    const abort = predicate => { for (const op of calls) if (predicate(op)) op.controller.abort(); };
    const storageFault = () => {
      fault = true; pairings.clear(); activations.clear(); caps.clear(); abort(() => true);
      // The service also owns OAuth/provider operations outside runtime calls.
      // Closing it aborts those immediately while this authority retains its lock.
      try { Promise.resolve(service?.close()).catch(() => {}); } catch (_) {}
    };
    function guard() {
      if (closed) fail('BROKER_CLOSED'); if (fault) fail('BROKER_FAULT');
      try { store.read(); } catch (_) { storageFault(); fail('BROKER_FAULT'); }
    }
    function save(next, kind, fields = {}) {
      const e = { id: 'be_' + randomBytes(16).toString('hex'), kind, at: time(), ...fields }; next.audit.push(e);
      // Keep a separate bounded reserve for revocations so ordinary issuance
      // cannot consume the space required for a durable deny decision.
      const revoke = x => ['device.revoked', 'grant.revoked', 'connection.disconnected'].includes(x.kind);
      for (const [security, max] of [[false, 1536], [true, 512]]) {
        while (next.audit.filter(x => revoke(x) === security).length > max) next.audit.splice(next.audit.findIndex(x => revoke(x) === security), 1);
      }
      try { state = store.commit(next); } catch (_) { storageFault(); fail('BROKER_FAULT'); }
    }
    function device(id) {
      const d = state.devices.find(d => d.id === id);
      if (!d || d.revoked || deniedDevices.has(id)) fail(); return d;
    }
    function binding(deviceId, botId) {
      if (!validBotId(botId)) fail(); const d = device(deviceId), b = d.bots.find(b => b.botId === botId);
      if (!b) fail(); return { d, b };
    }
    function authenticate(token, botId) {
      if (typeof token !== 'string' || !HASH.test(token)) fail();
      const digest = Buffer.from(hash(token), 'hex');
      const d = state.devices.find(d => timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), digest));
      if (!d) fail(); return binding(d.id, botId);
    }
    function tuple(d, b, connectionId, action, revision) { return key(d.id, b.binding, connectionId, action, revision); }
    async function snapshot() {
      let s; try { s = await service.status(); } catch (_) { storageFault(); fail('BROKER_FAULT'); }
      guard(); if (!s || s.fault || (s.metadataReady === undefined ? s.ready === false : s.metadataReady !== true)) { storageFault(); fail('BROKER_FAULT'); } return s;
    }
    function backendProjection(s) {
      const b=s.backend;
      if(!b)return {backend:'local',configured:true,ready:true,verifiedAt:null,checkedAt:null,code:null};
      return {backend:b.backend==='openbao'?'openbao':'local',configured:b.configured===true,ready:b.ready===true,
        verifiedAt:Number.isSafeInteger(b.verifiedAt)&&b.verifiedAt>=0?b.verifiedAt:null,
        checkedAt:Number.isSafeInteger(b.checkedAt)&&b.checkedAt>=0?b.checkedAt:null,
        code:b.ready===true?null:b.code==='CREDENTIAL_UNAVAILABLE'?'CREDENTIAL_UNAVAILABLE':'CREDENTIAL_UNVERIFIED'};
    }
    async function requireBackend(signal) {
      guard();if(typeof service.checkCredentialBackend!=='function')return; // Legacy synthetic service interface.
      try {const result=await service.checkCredentialBackend({signal});guard();if(result?.ready!==true)fail('BROKER_UNAVAILABLE');}
      catch(error){if(error?.code?.startsWith('BROKER_'))throw error;await snapshot();if(signal?.aborted)fail();fail('BROKER_UNAVAILABLE');}
    }
    async function current(d, b, cid, action, revision, signal) {
      if (!validString(cid) || !ACTIONS.has(action)) fail();
      function inspect(s, expected) {
        device(d.id);if(deniedConnections.has(cid)||deniedGrants.has(key(b.binding,cid)))fail();
        const c=s.connections?.find(c=>c.id===cid),g=s.grants?.find(g=>g.botId===b.binding&&g.connectionId===cid);
        if(!c||c.status!=='connected'||!g||!Number.isSafeInteger(g.revision)||!g.actions?.includes(action)||expected!==undefined&&g.revision!==expected)fail();
        return g.revision;
      }
      const first=inspect(await snapshot(),revision);
      await requireBackend(signal);
      return inspect(await snapshot(),first);
    }
    const cleanConnection = c => {
      const result = {};
      for (const field of ['id','providerId','status']) if(typeof c[field]==='string'&&c[field].length<=160)result[field]=c[field];
      if(typeof c.label==='string')result.label=c.label.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,160);
      if(typeof c.accountId==='string'&&/^[0-9]{1,32}$/.test(c.accountId))result.accountId=c.accountId;
      if(typeof c.login==='string'&&/^[A-Za-z0-9-]{1,100}$/.test(c.login))result.login=c.login;
      if(['api_token','oauth_device'].includes(c.authType))result.authType=c.authType;
      if(Array.isArray(c.scopes)&&c.scopes.length<=30&&c.scopes.every(v=>typeof v==='string'&&/^[A-Za-z0-9:_-]{1,80}$/.test(v)))result.scopes=[...c.scopes];
      for(const field of ['revision','createdAt','updatedAt'])if(Number.isSafeInteger(c[field])&&c[field]>=0)result[field]=c[field];
      return result;
    };
    function cleanServiceAudit(event) {
      if(!event||!/^ae_[a-f0-9]{32}$/.test(event.id||'')||!SERVICE_AUDIT_KINDS.has(event.kind)||!Number.isSafeInteger(event.at)||event.at<0)return null;
      const result={id:event.id,kind:event.kind,at:event.at};
      if(['started','completed','failed','denied','interrupted'].includes(event.status))result.status=event.status;
      if(['owner','bot'].includes(event.actor))result.actor=event.actor;
      if(validString(event.connectionId))result.connectionId=event.connectionId;
      if(ACTIONS.has(event.action))result.action=event.action;
      if(Array.isArray(event.actions)&&event.actions.length<=ACTIONS.size&&event.actions.every(a=>ACTIONS.has(a)))result.actions=[...event.actions];
      for(const field of ['grantRevision','connectionRevision','finishedAt','count'])if(Number.isSafeInteger(event[field])&&event[field]>=0)result[field]=event[field];
      for(const field of ['digest','runRef'])if(HASH.test(event[field]||''))result[field]=event[field];
      if(/^ae_[a-f0-9]{32}$/.test(event.throughId||''))result.throughId=event.throughId;
      if(typeof event.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(event.code))result.code=event.code;
      for(const d of state.devices){const b=d.bots.find(b=>b.binding===event.botId);if(b){result.deviceId=d.id;result.botId=b.botId;break;}}
      return result;
    }
    function cleanCleanup(result) {
      return {ok:true,providerRevoked:false,cleanupPending:result?.cleanupPending===true||result?.connection?.status==='disconnected_cleanup_pending',
        ...(result?.connection ? {connection:cleanConnection(result.connection)} : {})};
    }
    function invalidate(predicate) {
      authorityGeneration++;
      for (const [k,a] of activations) if (predicate(a)) activations.delete(k);
      for (const [k,c] of caps) if (predicate(c)) caps.delete(k);
      abort(predicate);
    }
    async function mutate(mutationKey, fn, conflicts = []) {
      guard();const owned=[mutationKey,...conflicts];if(owned.some(k=>busy.has(k)))fail('BROKER_BUSY');for(const k of owned)busy.add(k);
      try { return await fn(); }
      catch (e) { if (e?.code?.startsWith('BROKER_')) throw e;
        if(Object.hasOwn(VALIDATION_ERRORS,e?.code||'')){await snapshot();fail(VALIDATION_ERRORS[e.code]);}
        storageFault(); fail('BROKER_FAULT'); }
      finally { for(const k of owned)busy.delete(k); }
    }
    service = await createService({ getBot: id => {
      if (closed || fault) return undefined;
      for (const d of state.devices) if (!d.revoked && !deniedDevices.has(d.id)) {
        const b = d.bots.find(b => b.binding === id); if (b) return { id: b.binding };
      }
      return undefined;
    } });
    if (!service || !['status','grant','revokeGrant','disconnect','call','listForBot','close'].every(m => typeof service[m] === 'function')) fail('BROKER_INVALID');
    const api = {
      async issuePairing() {
        guard(); const at = time(); for (const [k,p] of pairings) if (p.expiresAt <= at) pairings.delete(k);
        if (pairings.size >= LIMIT.pairings) fail('BROKER_CAPACITY');
        const code = random(); pairings.set(hash(code), { expiresAt: at + 600000 }); return { ok: true, code, expiresAt: at + 600000 };
      },
      async pair({ code } = {}) {
        guard(); if (typeof code !== 'string' || !HASH.test(code)) fail();
        const digest = hash(code), p = pairings.get(digest); pairings.delete(digest);
        if (!p || p.expiresAt <= time()) fail(); if (state.devices.length >= LIMIT.devices) fail('BROKER_CAPACITY');
        const deviceToken = random(), deviceId = 'bd_' + randomBytes(16).toString('hex'), next = copy(state);
        next.devices.push({ id: deviceId, tokenHash: hash(deviceToken), revoked: false, bots: [] });
        save(next, 'device.paired', { deviceId }); guard(); return { ok: true, deviceId, deviceToken };
      },
      async registerBot({ deviceId, botId } = {}) {
        guard(); if (!validBotId(botId)) fail('BROKER_INVALID'); const d = device(deviceId);
        if (d.bots.some(b => b.botId === botId)) return { ok: true, deviceId, botId };
        if (state.devices.reduce((n,d) => n + d.bots.length,0) >= LIMIT.bots) fail('BROKER_CAPACITY');
        const next = copy(state); next.devices.find(d => d.id === deviceId).bots.push({ botId, binding: 'bb_' + randomBytes(16).toString('hex') });
        save(next,'bot.registered',{deviceId,botId}); return {ok:true,deviceId,botId};
      },
      async revokeDevice({ deviceId } = {}) {
        guard(); const d = state.devices.find(d => d.id === deviceId); if (!d) fail();
        deniedDevices.add(deviceId); invalidate(x => x.deviceId === deviceId);
        const next = copy(state); next.devices.find(d => d.id === deviceId).revoked = true;
        save(next,'device.revoked',{deviceId}); return {ok:true};
      },
      async status() {
        guard(); const s = await snapshot();
        const grants = [];
        for (const d of state.devices) for (const b of d.bots) for (const g of s.grants || []) if (g.botId === b.binding) {
          grants.push({deviceId:d.id,botId:b.botId,connectionId:g.connectionId,revision:g.revision,actions:[...g.actions],
            activation: g.actions.map(action => ({ action, status: !d.revoked && !deniedDevices.has(d.id) && activations.has(tuple(d,b,g.connectionId,action,g.revision)) ? 'reactivated':'pending' })) });
        }
        const backend=backendProjection(s),metadataReady=s.metadataReady===undefined?s.ready!==false:s.metadataReady===true;
        return {ok:true,epoch:bootEpoch,metadataReady,ready:metadataReady&&backend.ready,suspended:!backend.ready,backend,devices:state.devices.map(d=>({deviceId:d.id,revoked:d.revoked,bots:d.bots.map(b=>({botId:b.botId}))})),connections:(s.connections||[]).map(cleanConnection),grants};
      },
      async listConnections() { guard(); const s = await snapshot(); return {ok:true,connections:(s.connections||[]).map(cleanConnection)}; },
      async listForBot({deviceToken,botId} = {}) {
        guard(); const {d,b} = authenticate(deviceToken,botId), s = await snapshot(); device(d.id);
        return {ok:true,epoch:bootEpoch,connections:(s.connections||[]).filter(c=>c.status==='connected' && !deniedConnections.has(c.id)).flatMap(c=>{
          const g=(s.grants||[]).find(g=>g.connectionId===c.id&&g.botId===b.binding);
          return g&&!deniedGrants.has(key(b.binding,c.id))?[{...cleanConnection(c),actions:[...g.actions]}]:[];
        })};
      },
      async grant({deviceId,botId,connectionId,actions} = {}) {
        guard(); const {d,b}=binding(deviceId,botId);
        if (!validString(connectionId)||!Array.isArray(actions)||!actions.length||actions.some(a=>!ACTIONS.has(a))||new Set(actions).size!==actions.length) fail('BROKER_INVALID');
        const k=key(b.binding,connectionId);
        return mutate(k,async()=>{
          const version=(mutationSerial.get(k)||0)+1;mutationSerial.set(k,version);deniedGrants.add(k);invalidate(x=>x.binding===b.binding&&x.connectionId===connectionId);
          await service.grant({botId:b.binding,connectionId,actions:[...actions]}); guard(); device(d.id);
          if(mutationSerial.get(k)!==version||deniedConnections.has(connectionId)){storageFault();fail('BROKER_FAULT');}
          save(copy(state),'grant.updated',{deviceId,botId,connectionId}); deniedGrants.delete(k);
          const s=await snapshot(),g=s.grants.find(g=>g.botId===b.binding&&g.connectionId===connectionId);
          if(!g) {storageFault();fail('BROKER_FAULT');}
          return {ok:true,grant:{deviceId,botId,connectionId,actions:[...g.actions],revision:g.revision}};
        },[key('connection',connectionId)]);
      },
      async revokeGrant({deviceId,botId,connectionId} = {}) {
        guard();const {b}=binding(deviceId,botId);if(!validString(connectionId))fail('BROKER_INVALID');
        const k=key(b.binding,connectionId);
        return mutate(k,async()=>{mutationSerial.set(k,(mutationSerial.get(k)||0)+1);deniedGrants.add(k);invalidate(x=>x.binding===b.binding&&x.connectionId===connectionId);
          await service.revokeGrant({botId:b.binding,connectionId});guard();save(copy(state),'grant.revoked',{deviceId,botId,connectionId});return {ok:true};},[key('connection',connectionId)]);
      },
      async disconnect({connectionId} = {}) {
        guard();if(!validString(connectionId))fail('BROKER_INVALID');
        return mutate(key('connection',connectionId),async()=>{deniedConnections.add(connectionId);invalidate(x=>x.connectionId===connectionId);const result=await service.disconnect({connectionId});guard();save(copy(state),'connection.disconnected',{connectionId});return cleanCleanup(result);});
      },
      async activation({epoch,nonce,deviceId,botId,connectionId,action,grantRevision} = {}) {
        guard();if(epoch!==bootEpoch||!HASH.test(nonce||'')||!Number.isSafeInteger(grantRevision))fail();
        const {d,b}=binding(deviceId,botId),t=tuple(d,b,connectionId,action,grantRevision),digest=hash(key('activation',t)),n=key('owner',nonce);
        const prior=nonces.get(n);
        if(prior){
          if(prior.digest!==digest)fail('BROKER_REPLAY');const receipt=await prior.completion;
          if(!receipt)fail('BROKER_REPLAY');await current(d,b,connectionId,action,grantRevision);
          if(!activations.has(t))fail();return copy(receipt);
        }
        if(nonces.size>=LIMIT.nonces||confirmedActivations.size>=LIMIT.activations)fail('BROKER_CAPACITY');
        let complete;const pending={digest,completion:new Promise(resolve=>{complete=resolve;})};
        nonces.set(n,pending);const generation=authorityGeneration;
        try{
          await current(d,b,connectionId,action,grantRevision);guard();if(generation!==authorityGeneration)fail();
          if(confirmedActivations.has(t))fail('BROKER_REPLAY');if(confirmedActivations.size>=LIMIT.activations)fail('BROKER_CAPACITY');
          const value={deviceId,binding:b.binding,connectionId,action,revision:grantRevision};
          save(copy(state),'activation',{deviceId,botId,connectionId,action,requestDigest:hash(key(epoch,nonce,digest))});activations.set(t,value);confirmedActivations.add(t);
          const receipt={ok:true,epoch:bootEpoch,deviceId,botId,connectionId,action,grantRevision};complete(receipt);return receipt;
        }catch(error){complete(null);throw error;}
      },
      async mintCapability({deviceToken,botId,connectionId,action,epoch,nonce} = {}) {
        guard();if(epoch!==bootEpoch||!HASH.test(nonce||''))fail();const {d,b}=authenticate(deviceToken,botId);
        const n=key('runtime',d.id,nonce);if(nonces.has(n))fail('BROKER_REPLAY');
        const at=time();for(const [k,c]of caps)if(c.expiresAt<=at)caps.delete(k);
        if(nonces.size>=LIMIT.nonces||caps.size>=LIMIT.caps)fail('BROKER_CAPACITY');
        nonces.set(n,hash(key(b.binding,connectionId,action,epoch))); const generation=authorityGeneration;
        const revision=await current(d,b,connectionId,action),t=tuple(d,b,connectionId,action,revision);
        if(generation!==authorityGeneration||!activations.has(t))fail();if(caps.size>=LIMIT.caps)fail('BROKER_CAPACITY');
        const capability=random(),c={deviceId:d.id,binding:b.binding,connectionId,action,revision,epoch,expiresAt:time()+300000};
        save(copy(state),'capability.issued',{deviceId:d.id,botId,connectionId,action,requestDigest:hash(key(d.id,b.binding,connectionId,action,epoch,nonce))});caps.set(hash(capability),c);
        return {ok:true,capability,epoch,expiresAt:c.expiresAt,grantRevision:revision};
      },
      async call({deviceToken,botId,connectionId,action,capability,epoch,params={},signal} = {}) {
        guard();if(epoch!==bootEpoch||typeof capability!=='string'||!HASH.test(capability))fail();
        const {d,b}=authenticate(deviceToken,botId),c=caps.get(hash(capability));
        if(!c||c.deviceId!==d.id||c.binding!==b.binding||c.connectionId!==connectionId||c.action!==action||c.epoch!==epoch||c.expiresAt<=time())fail();
        if(calls.size>=LIMIT.calls)fail('BROKER_CAPACITY');
        const controller=new AbortController(),op={...c,controller};const onAbort=()=>controller.abort();
        if(signal?.aborted)controller.abort();signal?.addEventListener('abort',onAbort,{once:true});calls.add(op);
        try{
          await current(d,b,connectionId,action,c.revision,controller.signal);
          if(controller.signal.aborted||!caps.has(hash(capability))||c.expiresAt<=time()||!activations.has(tuple(d,b,connectionId,action,c.revision)))fail();
          const result=await service.call({botId:b.binding,connectionId,action,params,signal:controller.signal});
          await current(d,b,connectionId,action,c.revision,controller.signal);
          if(controller.signal.aborted||!caps.has(hash(capability))||c.expiresAt<=time()||!activations.has(tuple(d,b,connectionId,action,c.revision)))fail();
          return result;
        }catch(e){if(e?.code?.startsWith('BROKER_'))throw e;await snapshot();if(e?.code==='CREDENTIAL_UNAVAILABLE')fail('BROKER_UNAVAILABLE');fail('BROKER_CALL_FAILED');}
        finally{signal?.removeEventListener('abort',onAbort);calls.delete(op);}
      },
      async beginAuthorization({providerId,label} = {}) {
        guard();if(providerId!=='github')fail('BROKER_INVALID');await requireBackend();
        try {const r=await service.beginAuthorization({providerId,label});guard();return r;}catch(e){await snapshot();fail('BROKER_CALL_FAILED');}
      },
      async pollAuthorization({authorizationId} = {}) {
        guard();await requireBackend();try {const r=await service.pollAuthorization({authorizationId});guard();return r;}catch(e){await snapshot();fail('BROKER_CALL_FAILED');}
      },
      async cancelAuthorization({authorizationId} = {}) {
        guard();try {const r=await service.cancelAuthorization({authorizationId});guard();return r;}catch(e){await snapshot();fail('BROKER_CALL_FAILED');}
      },
      async audit() {
        guard();let serviceAudit;
        try{serviceAudit=typeof service.audit==='function'?await service.audit():{events:[]};}
        catch(e){await snapshot();fail('BROKER_CALL_FAILED');}guard();
        const events=[...copy(state.audit),...(Array.isArray(serviceAudit?.events)?serviceAudit.events.map(cleanServiceAudit).filter(Boolean):[])];
        events.sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
        return {ok:true,events,prunedCount:Number.isSafeInteger(serviceAudit?.prunedCount)&&serviceAudit.prunedCount>=0?serviceAudit.prunedCount:0};
      },
      async pruneAudit({throughId} = {}) {
        guard();if(/^ae_[a-f0-9]{32}$/.test(throughId||'')){
          if(typeof service.pruneAudit!=='function')fail('BROKER_INVALID');
          return mutate(key('audit','service'),async()=>{const r=await service.pruneAudit({throughId});guard();return {ok:true,
            ...(Number.isSafeInteger(r?.pruned)&&r.pruned>=0?{pruned:r.pruned}:{}),
            ...(Number.isSafeInteger(r?.prunedCount)&&r.prunedCount>=0?{prunedCount:r.prunedCount}:{})};});
        }
        if(!/^be_[a-f0-9]{32}$/.test(throughId||''))fail('BROKER_INVALID');
        const index=state.audit.findIndex(e=>e.id===throughId);if(index<0)fail('BROKER_INVALID');
        const next=copy(state);next.audit.splice(0,index+1);
        try{state=store.commit(next);}catch(_){storageFault();fail('BROKER_FAULT');}return {ok:true,pruned:index+1};
      },
      async cleanupConnection({connectionId} = {}) {
        guard();if(!validString(connectionId))fail('BROKER_INVALID');const s=await snapshot();if(!s.connections?.some(c=>c.id===connectionId&&['disconnected','disconnected_cleanup_pending'].includes(c.status)))fail();
        return mutate(key('connection',connectionId),async()=>{deniedConnections.add(connectionId);const result=await service.cleanupConnection({connectionId});guard();return cleanCleanup(result);});
      },
      close() {
        if(closing)return closing;closed=true;pairings.clear();activations.clear();caps.clear();abort(()=>true);
        closing=(async()=>{await service.close();await lock.release();})();return closing;
      }
    };
    return Object.freeze(api);
  } catch (_) {
    try { if(service)await service.close(); } finally { await lock.release(); }
    fail('BROKER_FAULT');
  }
}
module.exports = { openCredentialBrokerAuthority };
