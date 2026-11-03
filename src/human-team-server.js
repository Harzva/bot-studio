'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { openHumanTeamCore } = require('./human-team-core');
const {createTeamSpaceHost} = require('./team-space-host');
const {createDeviceNetworkHub} = require('./device-network-hub');
const { checkedPrincipal, principalFromSession, normalizeEmployeeNumber } = require('./human-team-principal');
const ACTIONS = new Set(['collaborationTask','collaboration','assignTask','acceptTask','submitTask','approveTask','cancelTask','handoffTask','state','messages','createTeam','createDepartment','createInvite','previewInvite','acceptInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin','acceptTransfer','cancelTransfer','sendMessage','setTakeover','requestAI','registerDevice','claimAI','completeAI','addEmployee']);
const error = (code, status = 400) => Object.assign(new Error(code), { code, status });
const samePrincipal = (a,b) => a && b && a.issuer === b.issuer && a.id === b.id && a.sessionId === b.sessionId;
const grantKey = (roomId,accountId) => JSON.stringify([roomId,accountId]);
async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw error('HT_JSON_REQUIRED',415);
  if (Number(req.headers['content-length']) > 65536) { req.resume(); throw error('HT_BODY_TOO_LARGE',413); }
  return new Promise((resolve,reject) => {
    let size = 0, chunks = [], stopped = false;
    req.on('data', chunk => {
      if (stopped) return;
      size += chunk.length;
      if (size > 65536) { stopped = true; chunks = []; reject(error('HT_BODY_TOO_LARGE',413)); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (stopped) return;
      try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw Error(); resolve(value); }
      catch { reject(error('HT_INVALID_JSON')); }
    });
    req.on('error', () => reject(error('HT_REQUEST_FAILED')));
    req.on('aborted', () => reject(error('HT_REQUEST_FAILED')));
  });
}
function identityOrigin(identityURL) {
  const url = new URL(identityURL);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw error('HT_INVALID_IDENTITY_URL');
  if (url.protocol !== 'https:' && !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw error('HT_IDENTITY_HTTPS_REQUIRED');
  return url.origin;
}
async function identityJSON(response) {
  if(Number(response.headers.get('content-length'))>65536){await response.body?.cancel();throw error('HT_IDENTITY_RESPONSE_INVALID',503);}
  const reader=response.body?.getReader();if(!reader)throw error('HT_IDENTITY_RESPONSE_INVALID',503);
  const chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536){await reader.cancel();throw error('HT_IDENTITY_RESPONSE_INVALID',503);}chunks.push(value);}}
  finally{reader.releaseLock();}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw error('HT_IDENTITY_RESPONSE_INVALID',503);}
}
function createRemoteVerifier(identityURL) {
  const issuer = identityOrigin(identityURL);
  return async headers => {
    // Identity receives only this credential; never business request bodies or cookies.
    const authorization = headers.get('authorization');
    if (!authorization) return null;
    const response = await fetch(`${issuer}/api/auth/get-session`, { headers: { authorization }, redirect: 'manual', signal: AbortSignal.timeout(5000) });
    if (response.status !== 200) {await response.body?.cancel();return null;}
    return principalFromSession(issuer,await identityJSON(response));
  };
}
function createRemoteEmployeeResolver(identityURL){
  const issuer=identityOrigin(identityURL);
  return async(authorization,employeeNumber)=>{
    try{
      const response=await fetch(issuer+'/api/auth/employees/admin/get',{method:'POST',headers:{authorization,origin:issuer,'content-type':'application/json'},body:JSON.stringify({employeeNumber}),redirect:'error',signal:AbortSignal.timeout(5000)});
      if(!response.ok){await response.body?.cancel();throw error(response.status===404?'HT_EMPLOYEE_NOT_FOUND':response.status===403?'HT_FORBIDDEN':'HT_IDENTITY_UNAVAILABLE',response.status===404?404:response.status===403?403:503);}
      return await identityJSON(response);
    }catch(cause){if(typeof cause.code==='string'&&cause.code.startsWith('HT_'))throw cause;throw error('HT_IDENTITY_UNAVAILABLE',503);}
  };
}

async function createHumanTeamServer({ dir, identityURL, verify, resolveEmployee, host='127.0.0.1', port=0, allowedOrigins=[], executeAI, executorAvailable=()=>false, companyData=true, publicOrigin, teamRepositories={}, runTeamCLI }) {
  const verifySession = verify || (identityURL && createRemoteVerifier(identityURL));
  if (typeof verifySession !== 'function') throw error('HT_IDENTITY_REQUIRED');
  const employeeResolver=resolveEmployee||(identityURL&&createRemoteEmployeeResolver(identityURL));
  const origins = new Set(allowedOrigins);
  const grants = new Map(), jobs = new Map(), bindings = new Map(), devices = new Map();
  let closing = false, assets = null, teamSpace;
  function localAvailability(accountId,botId,teamId) { return bindings.has(grantKey(teamId,botId)) || (typeof executeAI === 'function' && executorAvailable(accountId,botId,teamId) === true); }
  function availability(accountId,botId,teamId) { return localAvailability(accountId,botId,teamId) || [...devices.values()].some(d=>d.teamId===teamId&&d.accountId===accountId&&d.botId===botId&&d.expiresAt>Date.now()); }
  function authorityChanged(event) {
    teamSpace?.authorityChanged(event);
    // Scope edits cancel in-flight contexts. Room consent of unaffected existing
    // members remains valid; every new context is rebuilt against the new ACL.
    for (const [key,grant] of grants) if (event.roomId && grant.roomId === event.roomId && (!event.accountId || grant.accountId === event.accountId)) grants.delete(key);
    for (const job of jobs.values()) if ((event.roomId && job.run.roomId === event.roomId && (!event.accountId || job.run.accountId === event.accountId)) || (event.teamId && job.run.teamId === event.teamId)) job.controller.abort();
  }
  const core = await openHumanTeamCore({dir,executorAvailable:availability,onAuthorityChanged:authorityChanged});
  try {teamSpace=createTeamSpaceHost({dir:path.join(dir,'team-spaces'),core,repositories:teamRepositories,...(runTeamCLI?{runCLI:runTeamCLI}:{})});}
  catch(cause){await core.close();throw cause;}
  async function authenticate(authorization) {
    if (typeof authorization !== 'string' || !/^Bearer [^\s]{1,8192}$/i.test(authorization)) throw error('HT_AUTH_REQUIRED',401);
    try { return checkedPrincipal(await verifySession(new Headers({ authorization }))); }
    catch (cause) { if (cause.code === 'HT_AUTH_REQUIRED') throw cause; throw error('HT_IDENTITY_UNAVAILABLE',503); }
  }
  function startJob(begun) {
    const {run,context} = begun;
    const grant = grants.get(grantKey(run.roomId,run.accountId));
    if (!grant || grant.principal.sessionId !== run.sessionId || grant.epoch !== run.epoch) { core.rejectRun(run.id,'grant_unavailable'); throw error('HT_AI_GRANT_UNAVAILABLE',409); }
    if (!localAvailability(run.accountId,run.botId,run.teamId)) {
      if (![...devices.values()].some(d=>d.teamId===run.teamId&&d.accountId===run.accountId&&d.botId===run.botId&&d.sessionId===run.sessionId&&d.expiresAt>Date.now())) {core.rejectRun(run.id,'executor_unavailable');throw error('HT_EXECUTOR_UNAVAILABLE',409);}
      const controller=new AbortController();let resolve;const promise=new Promise(r=>{resolve=r;});
      const job={remote:true,run,context,grant,controller,promise,state:'queued',nonce:null,deviceId:null};
      const timer=setTimeout(()=>controller.abort(),60000);
      job.cleanup=()=>{clearTimeout(timer);jobs.delete(run.id);resolve();};
      controller.signal.addEventListener('abort',()=>{job.state='cancelled';job.nonce=null;queueMicrotask(()=>{if(!closing){try{core.rejectRun(run.id,'cancelled');}catch{}}job.cleanup();});},{once:true});
      jobs.set(run.id,job);return;
    }
    const runner = bindings.get(grantKey(run.teamId,run.botId)) || executeAI;
    if (typeof runner !== 'function' || !availability(run.accountId,run.botId,run.teamId)) { core.rejectRun(run.id,'executor_unavailable'); throw error('HT_EXECUTOR_UNAVAILABLE',409); }
    const controller = new AbortController(), job = {run,controller,promise:null};
    jobs.set(run.id,job);
    let timer;
    const aborted = new Promise((_,reject) => controller.signal.addEventListener('abort', () => reject(error('HT_AI_CANCELLED')), {once:true}));
    timer = setTimeout(() => controller.abort(),60000);
    job.promise = Promise.race([(async () => {
      const before = await authenticate(grant.authorization);
      if (!samePrincipal(before,grant.principal) || controller.signal.aborted || grants.get(grantKey(run.roomId,run.accountId)) !== grant) throw error('HT_AI_GRANT_REVOKED');
      const result = await runner({run,context,signal:controller.signal});
      if (typeof result !== 'string' || !result.trim() || result.length > 32000) throw error('HT_AI_RESULT_INVALID');
      const after = await authenticate(grant.authorization);
      if (!samePrincipal(after,grant.principal) || controller.signal.aborted || grants.get(grantKey(run.roomId,run.accountId)) !== grant || !availability(run.accountId,run.botId,run.teamId)) throw error('HT_AI_GRANT_REVOKED');
      core.finishAI(run.id,result);
    })(), aborted]).catch(() => { if (!closing) { try { core.rejectRun(run.id,controller.signal.aborted?'cancelled':'failed','AI execution failed or authorization expired'); } catch {} } }).finally(() => { clearTimeout(timer); jobs.delete(run.id); });
  }
  function deviceFor(principal,deviceId,teamId) {
    if(typeof deviceId!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(deviceId))throw error('HT_DEVICE_INVALID');
    const authority=core.teamAuthority(principal,{teamId}),account={id:authority.accountId},key=JSON.stringify([account.id,teamId,deviceId]),device=devices.get(key);
    if(!device||device.botId!==authority.botId||device.memberId!==authority.memberId||device.sessionId!==principal.sessionId||device.expiresAt<=Date.now())throw error('HT_DEVICE_EXPIRED',403);
    return {account,device};
  }
  function fields(value,keys){if(Object.keys(value).some(k=>!keys.includes(k)))throw error('HT_INVALID_INPUT');}
  async function remoteAction(principal,action,value) {
    if(action==='registerDevice') {
      fields(value,['deviceId','teamId']);if(typeof value.deviceId!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(value.deviceId))throw error('HT_DEVICE_INVALID');
      const authority=core.teamAuthority(principal,{teamId:value.teamId}),account={id:authority.accountId},key=JSON.stringify([account.id,value.teamId,value.deviceId]);
      for(const [id,d] of devices)if(d.expiresAt<=Date.now())devices.delete(id);
      if(!devices.has(key)&&devices.size>=100)throw error('HT_DEVICE_LIMIT',429);
      const expiresAt=Date.now()+30000;devices.set(key,{accountId:account.id,teamId:authority.teamId,memberId:authority.memberId,botId:authority.botId,sessionId:principal.sessionId,deviceId:value.deviceId,expiresAt});
      return {ok:true,expiresAt};
    }
    if(action==='claimAI') {
      fields(value,['deviceId','teamId']);const {account}=deviceFor(principal,value.deviceId,value.teamId);
      const job=[...jobs.values()].find(j=>j.remote&&j.state==='queued'&&j.run.teamId===value.teamId&&j.run.accountId===account.id&&j.run.sessionId===principal.sessionId);
      if(!job)return {ok:true,job:null};
      // Claim synchronously before awaiting verification so concurrent devices cannot claim twice.
      job.state='checking';
      try {
        const verified=await authenticate(job.grant.authorization);
        if(!samePrincipal(verified,principal)||job.controller.signal.aborted||grants.get(grantKey(job.run.roomId,account.id))!==job.grant)throw error('HT_AI_GRANT_REVOKED',403);
        deviceFor(principal,value.deviceId,value.teamId);
        job.state='claimed';job.deviceId=value.deviceId;job.nonce=crypto.randomBytes(24).toString('base64url');
        return {ok:true,job:{runId:job.run.id,teamId:job.run.teamId,memberId:job.run.memberId,botId:job.run.botId,instanceId:job.run.instanceId,context:job.context,claimNonce:job.nonce}};
      } catch(cause) {job.controller.abort();throw cause;}
    }
    fields(value,['teamId','deviceId','runId','claimNonce','text','error']);const {account}=deviceFor(principal,value.deviceId,value.teamId);
    const job=jobs.get(value.runId);
    if(!job?.remote||job.state!=='claimed'||job.run.teamId!==value.teamId||job.run.accountId!==account.id||job.run.sessionId!==principal.sessionId||job.deviceId!==value.deviceId||typeof value.claimNonce!=='string'||job.nonce!==value.claimNonce)throw error('HT_AI_CLAIM_INVALID',403);
    if((typeof value.text!=='string'||!value.text.trim()||value.text.length>32000)&&value.error!==true)throw error('HT_AI_RESULT_INVALID');
    job.state='completing';job.nonce=null;
    try {
      const verified=await authenticate(job.grant.authorization);
      if(!samePrincipal(verified,principal)||job.controller.signal.aborted||grants.get(grantKey(job.run.roomId,account.id))!==job.grant)throw error('HT_AI_GRANT_REVOKED',403);
      deviceFor(principal,value.deviceId,value.teamId);
      return value.error===true?core.rejectRun(job.run.id,'failed','Remote executor reported failure'):core.finishAI(job.run.id,value.text);
    } catch(cause) {if(!job.controller.signal.aborted){try{core.rejectRun(job.run.id,'failed','Remote authorization expired');}catch{}}throw cause;}
    finally{job.cleanup();}
  }
  let network;
  try{network=createDeviceNetworkHub({dir:path.join(dir,'device-network'),authenticate,allowedOrigins});}
  catch(cause){await teamSpace.close();await core.close();throw cause;}
  const server = http.createServer(async (req,res) => {
    if(String(req.url).startsWith('/api/openbot-network/')){await network.handle(req,res);return;}
    if (assets && !closing && !String(req.url).startsWith('/api/human-team/')) { assets.handleRequest(req,res); return; }
    res.setHeader('content-type','application/json; charset=utf-8');
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    try {
      if (closing) throw error('HT_CLOSED',503);
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) throw error('HT_ORIGIN_FORBIDDEN',403);
      if (origin) {res.setHeader('access-control-allow-origin',origin);res.setHeader('vary','Origin');}
      const match = /^\/api\/human-team\/([A-Za-z]+)$/.exec(req.url || '');
      if (!match || (!ACTIONS.has(match[1])&&match[1]!=='teamResources')) throw error('HT_NOT_FOUND',404);
      if (req.method !== 'POST') throw error('HT_METHOD_NOT_ALLOWED',405);
      const principal = await authenticate(req.headers.authorization);
      const value = await readBody(req);
      const current = await authenticate(req.headers.authorization);
      if (!samePrincipal(current,principal)) throw error('HT_AUTH_REQUIRED',401);
      if (closing) throw error('HT_CLOSED',503);
      const action = match[1];
      let result;
      if (action==='teamResources') {
        const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort();};
        res.once('close',abort);
        try {result=await teamSpace.dispatch(principal,value,{signal:controller.signal,reauthorize:async()=>{const p=await authenticate(req.headers.authorization);if(!samePrincipal(p,principal))throw error('HT_AUTH_REQUIRED',401);}});}
        finally {res.removeListener('close',abort);}
      } else if(action==='addEmployee'){
        fields(value,['teamId','employeeNumber','departmentIds','operationId']);
        let employeeNumber;try{employeeNumber=normalizeEmployeeNumber(value.employeeNumber);}catch{throw error('HT_INVALID_INPUT');}
        core.authorizeEmployeeAssignment(current,value.teamId);
        if(typeof employeeResolver!=='function')throw error('HT_IDENTITY_UNAVAILABLE',503);
        const resolved=await employeeResolver(req.headers.authorization,employeeNumber);
        const latest=await authenticate(req.headers.authorization);
        if(!samePrincipal(latest,current))throw error('HT_AUTH_REQUIRED',401);
        if(closing)throw error('HT_CLOSED',503);
        // Only the trusted lookup supplies the target; request fields cannot override it.
        if(resolved?.ok!==true||!resolved.employee||resolved.employee.accountType!=='employee'||resolved.employee.isAccountAdmin!==false)throw error('HT_FORBIDDEN',403);
        let actual;try{actual=normalizeEmployeeNumber(resolved.employee.employeeNumber);}catch{throw error('HT_IDENTITY_RESPONSE_INVALID',503);}
        if(actual!==employeeNumber)throw error('HT_IDENTITY_RESPONSE_INVALID',503);
        let target;try{target=checkedPrincipal({...resolved.employee,issuer:identityURL?identityOrigin(identityURL):latest.issuer,sessionId:'membership-assignment'},{allowPasswordChange:true});}catch{throw error('HT_IDENTITY_RESPONSE_INVALID',503);}
        result=core.assignEmployee(latest,{teamId:value.teamId,departmentIds:value.departmentIds===undefined?[]:value.departmentIds,operationId:value.operationId},target);
      } else if (['registerDevice','claimAI','completeAI'].includes(action)) {
        result=await remoteAction(principal,action,value);
      } else if (action === 'requestAI') {
        if(jobs.size>=32)throw error('HT_AI_BUSY',429);
        const begun = core.beginAI(principal,value);
        if (!begun.duplicate) startJob(begun);
        const {sessionId,audience,...publicRun}=begun.run;
        result = {ok:true,run:publicRun,duplicate:Boolean(begun.duplicate)};
      } else {
        if(action==='createDepartment'&&value.botRefs?.length) {
          const catalog=await teamSpace.dispatch(principal,{teamId:value.teamId,action:'catalog'});
          const refreshed=await authenticate(req.headers.authorization);
          if(!samePrincipal(refreshed,principal))throw error('HT_AUTH_REQUIRED',401);
          const authority=core.teamAuthority(principal,{teamId:value.teamId,write:true});
          const permitted=[...catalog.templates.map(t=>({id:t.id,name:t.versions.at(-1).name})),...authority.members.map(m=>({id:m.botId,name:m.name}))];
          value.botRefs=value.botRefs.map(ref=>{const found=permitted.find(p=>p.id===ref.id);if(!found)throw error('HT_FORBIDDEN',403);return found;});
        }
        result = core.dispatch(principal,action,value);
        if (assets && action === 'removeMember') assets.store.revokeRemovedMemberNodes(principal,value.teamId,result.result.memberId);
        if (action === 'setTakeover' && value.enabled === true && !result.result?.duplicate) {
          const account = core.account(principal), state = core.dispatch(principal,'state',{});
          const room = state.rooms.find(row => row.id === value.roomId);
          if (room) grants.set(grantKey(value.roomId,account.id),{roomId:value.roomId,teamId:room.teamId,accountId:account.id,epoch:result.result.epoch,principal:{...principal},authorization:req.headers.authorization});
        }
      }
      res.writeHead(200); res.end(JSON.stringify(result));
    } catch (cause) {
      const code = typeof cause.code === 'string' && cause.code.startsWith('HT_') ? cause.code : 'HT_INTERNAL_ERROR';
      const status = cause.status || (code === 'HT_AUTH_REQUIRED'?401:code === 'HT_FORBIDDEN'?403:code === 'HT_NOT_FOUND'?404:code === 'HT_INTERNAL_ERROR'?500:400);
      if (!res.headersSent) res.writeHead(status);
      res.end(JSON.stringify({ok:false,error:code,code}));
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  try {
    if(publicOrigin && (new URL(publicOrigin).protocol!=='https:' || new URL(publicOrigin).origin!==publicOrigin)) throw error('HT_INVALID_PUBLIC_ORIGIN');
    if(companyData) assets=await require('../vendor/zhitro-wave/src/server.cjs').createService({dir:path.join(dir,'company-data'),openbotRoot:path.resolve(__dirname,'..'),identityURL,verify:verifySession,core,listen:false,allowedOrigins,serviceOrigin:()=>publicOrigin||`http://${host==='::1'?'[::1]':host}:${server.address().port}`});
    await new Promise((resolve,reject) => {server.once('error',reject);server.listen(port,host,resolve);});
  }
  catch (cause) {network.close();await assets?.close();await teamSpace.close();await core.close();throw cause;}
  const address = server.address(), url = `http://${address.family === 'IPv6'?'['+address.address+']':address.address}:${address.port}`;
  let closePromise;
  return {url,address,core,
    bindExecutor(principal,{teamId,botId}={},runner=executeAI) {
      const authority = core.teamAuthority(checkedPrincipal(principal),{teamId});
      const account={id:authority.accountId};
      if (authority.botId !== botId || typeof runner !== 'function') throw error('HT_EXECUTOR_INVALID');
      const key = grantKey(teamId,botId);bindings.set(key,runner);
      return () => {bindings.delete(key);for (const job of jobs.values()) if(job.run.accountId === account.id && job.run.botId === botId)job.controller.abort();};
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;network.close();grants.clear();for (const job of jobs.values()) job.controller.abort();
      closePromise = (async () => {await teamSpace.close();await Promise.allSettled([...jobs.values()].map(job=>job.promise));await assets?.close();await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});await core.close();bindings.clear();devices.clear();})();
      return closePromise;
    },
  };
}
module.exports = { createHumanTeamServer };
