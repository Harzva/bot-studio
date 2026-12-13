'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {atomicWrite} = require('./unified-thread-store');
const {MAX_BYTES,fail,digest,account,identifier,credential,operation} = require('./device-network-protocol');

// The enclosing HumanTeam core holds the single-writer home lock. This hub never
// listens separately and never takes an identity from a request payload.
function createDeviceNetworkHub({dir,authenticate,allowedOrigins=[],now=Date.now}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||st.mode&0o077||process.getuid&&st.uid!==process.getuid())throw fail('UNSAFE_STORE');
  const file=path.join(dir,'devices.json');
  let state={schema:1,devices:[],receipts:[]},sealed=false,closed=false;
  try {
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.mode&0o077||process.getuid&&s.uid!==process.getuid()||s.size>72*1024*1024)throw fail('UNSAFE_STORE');state=JSON.parse(fs.readFileSync(fd,'utf8'));}
    finally{fs.closeSync(fd);}
    if(state.schema!==1||!Array.isArray(state.devices)||!Array.isArray(state.receipts)||state.devices.length>4096||state.receipts.length>10000)throw fail('UNSAFE_STORE');
    for(const d of state.devices)if(!identifier(d.id)||!/^[a-f0-9]{64}$/.test(d.owner)||!/^[a-f0-9]{64}$/.test(d.secretHash)||typeof d.name!=='string'||typeof d.platform!=='string'||typeof d.executor!=='boolean'||!Array.isArray(d.sessions)||d.sessions.length>64||d.sessions.some(s=>!/^[a-f0-9]{64}$/.test(s)))throw fail('UNSAFE_STORE');
    for(const r of state.receipts)if(!identifier(r.id)||!identifier(r.source)||!identifier(r.target)||!/^[a-f0-9]{64}$/.test(r.hash)||!/^[a-f0-9]{64}$/.test(r.owner)||!['queued','dispatched','done','unknown','expired','revoked'].includes(r.status))throw fail('UNSAFE_STORE');
  }catch(e){if(e.code!=='ENOENT')throw fail('UNSAFE_STORE');}
  const authorizations=new Map(),seen=new Map(),origins=new Set(allowedOrigins);
  function save(){try{atomicWrite(file,state);}catch{sealed=true;throw fail('STORE_UNCERTAIN',503);}}
  function reserve(extra){
    let size=Buffer.byteLength(JSON.stringify(state));
    for(const r of state.receipts){
      if(size+extra<=64*1024*1024)break;
      if(r.response){size-=Buffer.byteLength(JSON.stringify(r.response));delete r.response;}
    }
    if(size+extra>64*1024*1024)throw fail('BUSY',429);
  }
  // No command is replayed after a hub restart, including an unacknowledged send.
  for(const r of state.receipts)if(['queued','dispatched'].includes(r.status)){r.status='unknown';delete r.operation;}
  save();
  function device(p,c,allowNewSession=false){
    credential(c);const d=state.devices.find(d=>d.owner===account(p)&&d.id===c.deviceId);
    if(!d||d.revokedAt||d.secretHash!==digest(c.secret))throw fail('DEVICE_REVOKED',403);
    if(!allowNewSession&&!d.sessions.includes(digest([account(p),p.sessionId])))throw fail('REGISTRATION_REQUIRED',403);
    return d;
  }
  function publicDevice(d){return {id:d.id,name:d.name,platform:d.platform,executor:d.executor,createdAt:d.createdAt,lastSeen:seen.get(d.id)||d.lastSeen||null,online:!d.revokedAt&&(seen.get(d.id)||0)>now()-45000,revoked:Boolean(d.revokedAt)};}
  function expire(){
    let changed=false;
    // Reads have no execution side effect. Expire their old receipts instead of
    // allowing screen/status polling to exhaust the durable mutation ledger.
    const keep=state.receipts.filter(r=>!(r.readOnly&&r.expiresAt+300000<=now()));
    if(keep.length!==state.receipts.length){state.receipts=keep;changed=true;}
    for(const r of state.receipts){
      if(['queued','dispatched'].includes(r.status)&&r.expiresAt<=now()){r.status=r.status==='queued'?'expired':'unknown';delete r.operation;authorizations.delete(r.id);changed=true;}
      if(r.response&&r.expiresAt+300000<=now()){delete r.response;changed=true;}
    }
    if(changed)save();
  }
  async function dispatch(p,action,v,authorization){
    if(closed||sealed)throw fail('UNAVAILABLE',503);
    expire();const owner=account(p),session=digest([owner,p.sessionId]);
    // A removed device cannot mint a new device ID using its retained login.
    // A fresh interactive login is required before any fresh enrollment.
    if(state.devices.some(d=>d.owner===owner&&d.revokedAt&&d.sessions.includes(session)))throw fail('DEVICE_REVOKED',403);
    if(action==='list'){device(p,v);return {ok:true,devices:state.devices.filter(d=>d.owner===owner).map(publicDevice)};}
    if(action==='register'){
      credential(v);
      if(typeof v.name!=='string'||!v.name.trim()||v.name.length>120||typeof v.platform!=='string'||v.platform.length>32||typeof v.executor!=='boolean')throw fail('INVALID_DEVICE');
      reserve(4096);
      let d=state.devices.find(d=>d.id===v.deviceId);
      if(d){device(p,v,true);if(!d.sessions.includes(session)&&d.sessions.length>=64)throw fail('SESSION_LIMIT',429);if(d.executor!==v.executor||d.name!==v.name||d.platform!==v.platform||!d.sessions.includes(session)){Object.assign(d,{executor:v.executor,name:v.name,platform:v.platform,sessions:[...new Set([...d.sessions,session])]});save();}}
      else{
        if(state.devices.length>=4096||state.devices.filter(d=>d.owner===owner).length>=64)throw fail('DEVICE_LIMIT',429);
        d={id:v.deviceId,owner,secretHash:digest(v.secret),sessions:[session],name:v.name,platform:v.platform,executor:v.executor,createdAt:now(),lastSeen:now()};state.devices.push(d);save();
      }
      seen.set(d.id,now());return {ok:true,device:publicDevice(d)};
    }
    if(action==='revoke'){
      device(p,v);
      if(!identifier(v.targetId))throw fail('INVALID_DEVICE');
      const d=state.devices.find(d=>d.owner===owner&&d.id===v.targetId);if(!d)throw fail('NOT_FOUND',404);
      d.revokedAt=now();seen.delete(d.id);
      for(const r of state.receipts)if(r.owner===owner&&(r.source===d.id||r.target===d.id)&&['queued','dispatched'].includes(r.status)){r.status='revoked';delete r.operation;authorizations.delete(r.id);}
      save();return {ok:true};
    }
    const local=device(p,v);seen.set(local.id,now());
    if(action==='offline'){seen.delete(local.id);return {ok:true};}
    if(action==='request'){
      if(!identifier(v.requestId)||!identifier(v.targetId))throw fail('INVALID_REQUEST');
      const op=operation(v.operation),hash=digest([v.targetId,op]);
      const old=state.receipts.find(r=>r.id===v.requestId);
      if(old){if(old.owner!==owner||old.source!==local.id||old.session!==p.sessionId||old.hash!==hash)throw fail('REQUEST_CONFLICT',409);return {ok:true,requestId:old.id,status:old.status};}
      const target=state.devices.find(d=>d.owner===owner&&d.id===v.targetId&&!d.revokedAt);
      if(!target||!target.executor||!publicDevice(target).online)throw fail('DEVICE_OFFLINE',409);
      const active=state.receipts.filter(r=>['queued','dispatched'].includes(r.status));
      if(state.receipts.length>=10000||active.length>=16||active.filter(r=>r.owner===owner).length>=8)throw fail('BUSY',429);
      const receipt={id:v.requestId,owner,source:local.id,target:target.id,session:p.sessionId,hash,status:'queued',operation:op,readOnly:op.method==='GET',expiresAt:now()+60000};
      reserve(Buffer.byteLength(JSON.stringify(receipt))+1024);state.receipts.push(receipt);
      save();authorizations.set(v.requestId,authorization);return {ok:true,requestId:v.requestId,status:'queued'};
    }
    if(action==='poll'){
      if(!local.executor)throw fail('EXECUTOR_DISABLED',403);
      const job=state.receipts.find(r=>r.owner===owner&&r.target===local.id&&r.status==='queued');if(!job)return {ok:true,job:null};
      let source;
      try{source=await authenticate(authorizations.get(job.id));}catch{}
      // Re-check after identity I/O: concurrent polling, logout, revocation, expiry.
      device(p,v);
      if(state.devices.some(d=>d.owner===owner&&d.revokedAt&&d.sessions.includes(session)))throw fail('DEVICE_REVOKED',403);
      if(closed||sealed)throw fail('UNAVAILABLE',503);
      if(job.status!=='queued')return {ok:true,job:null};
      if(!source||account(source)!==owner||source.sessionId!==job.session||job.expiresAt<=now()||state.devices.some(d=>d.owner===owner&&d.revokedAt&&d.sessions.includes(digest([owner,job.session])))){
        job.status='expired';delete job.operation;authorizations.delete(job.id);save();return {ok:true,job:null};
      }
      job.status='dispatched';job.delivery=crypto.randomBytes(24).toString('hex');save();
      return {ok:true,job:{requestId:job.id,delivery:job.delivery,operation:job.operation}};
    }
    const r=state.receipts.find(r=>r.id===v.requestId&&r.owner===owner);
    if(!r)throw fail('NOT_FOUND',404);
    if(action==='complete'){
      if(r.target!==local.id||typeof v.delivery!=='string'||r.delivery!==v.delivery)throw fail('DELIVERY_FORBIDDEN',403);
      if(r.status==='done')return {ok:true};
      if(r.status!=='dispatched')throw fail('RESULT_UNCERTAIN',409);
      if(!v.response||!Number.isInteger(v.response.status)||v.response.status<200||v.response.status>599||typeof v.response.body?.ok!=='boolean'||Buffer.byteLength(JSON.stringify(v.response))>MAX_BYTES)throw fail('INVALID_RESPONSE');
      // Bound retained payloads across accounts, while permanent hash receipts block replay.
      reserve(Buffer.byteLength(JSON.stringify(v.response))+1024);
      r.response=v.response;r.status='done';delete r.operation;authorizations.delete(r.id);save();return {ok:true};
    }
    if(action==='result'){
      if(r.source!==local.id||r.session!==p.sessionId)throw fail('RESULT_FORBIDDEN',403);
      return {ok:true,requestId:r.id,status:r.status,...(r.response?{response:r.response}:{})};
    }
    throw fail('INVALID_ACTION');
  }
  async function handle(req,res){
    res.setHeader('content-type','application/json; charset=utf-8');res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
    try{
      if(req.headers.origin&&!origins.has(req.headers.origin))throw fail('ORIGIN_FORBIDDEN',403);
      if(req.headers.origin){res.setHeader('access-control-allow-origin',req.headers.origin);res.setHeader('vary','Origin');}
      const match=/^\/api\/openbot-network\/(register|list|revoke|offline|request|poll|complete|result)$/.exec(req.url||'');
      if(!match)throw fail('NOT_FOUND',404);
      if(req.method==='OPTIONS'&&req.headers.origin){res.setHeader('access-control-allow-methods','POST');res.setHeader('access-control-allow-headers','Authorization, Content-Type');res.statusCode=204;res.end();return;}
      if(req.method!=='POST')throw fail('METHOD_NOT_ALLOWED',405);
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw fail('JSON_REQUIRED',415);
      const p=await authenticate(req.headers.authorization);
      if(Number(req.headers['content-length'])>MAX_BYTES+65536)throw fail('BODY_TOO_LARGE',413);
      let bytes=0;const chunks=[];
      for await(const chunk of req){bytes+=chunk.length;if(bytes>MAX_BYTES+65536)throw fail('BODY_TOO_LARGE',413);chunks.push(chunk);}
      let v;try{v=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw fail('INVALID_JSON');}
      if(!v||Object.getPrototypeOf(v)!==Object.prototype)throw fail('INVALID_JSON');
      const current=await authenticate(req.headers.authorization);
      if(account(current)!==account(p)||current.sessionId!==p.sessionId)throw fail('AUTH_CHANGED',401);
      res.end(JSON.stringify(await dispatch(current,match[1],v,req.headers.authorization)));
    }catch(e){const code=/^HT_[A-Z_]+$/.test(e.code||'')?e.code:'HT_NETWORK_INTERNAL';if(!res.headersSent)res.statusCode=e.status||500;res.end(JSON.stringify({ok:false,code,error:code}));}
  }
  return {handle,close(){closed=true;seen.clear();authorizations.clear();}};
}
module.exports={createDeviceNetworkHub};
