'use strict';
const http=require('node:http');
const {fail,fields}=require('./protocol.cjs');
const {openTeamCore,authorityFromCore,moduleAt}=require('./openbot-host.cjs');
const {openAssetStore}=require('./store.cjs');
const path=require('node:path');
const crypto=require('node:crypto');
const {createPeerRelay}=require('./peer-relay.cjs');
const {createWebConsole,decorate}=require('./web-console.cjs');
function samePrincipal(a,b){return a&&b&&a.issuer===b.issuer&&a.id===b.id&&a.sessionId===b.sessionId;}
function checkedPrincipal(p){if(!p||p.emailVerified!==true||!['issuer','id','email','sessionId'].every(key=>typeof p[key]==='string'&&p[key].length>0&&p[key].length<2048))fail('ZW_AUTH_REQUIRED',401);return p;}
function remoteVerifier(origin){
  const u=new URL(origin);
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)fail('ZW_IDENTITY_ORIGIN');
  if(u.protocol!=='https:'&&!['127.0.0.1','localhost','[::1]'].includes(u.hostname))fail('ZW_IDENTITY_HTTPS_REQUIRED');
  return async headers=>{
    const authorization=headers.get('authorization');if(!authorization)return null;
    const response=await fetch(u.origin+'/api/auth/get-session',{headers:{authorization},redirect:'manual',signal:AbortSignal.timeout(5000)});
    if(response.status!==200){await response.body?.cancel();return null;}
    const chunks=[];let size=0;
    for await(const chunk of response.body){size+=chunk.length;if(size>65536)fail('ZW_IDENTITY_UNAVAILABLE',503);chunks.push(chunk);}
    const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!v?.user?.emailVerified||!v.session?.id||!Number.isFinite(Date.parse(v.session.expiresAt))||Date.parse(v.session.expiresAt)<=Date.now())return null;
    return checkedPrincipal({issuer:u.origin,id:v.user.id,email:v.user.email,name:v.user.name||v.user.email,sessionId:v.session.id,emailVerified:true});
  };
}
function readBody(req){
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')||req.headers['content-encoding'])fail('ZW_JSON_REQUIRED',415);
  if(Number(req.headers['content-length'])>1048576)fail('ZW_BODY_TOO_LARGE',413);
  return new Promise((resolve,reject)=>{
    let size=0,chunks=[],done=false;
    const timer=setTimeout(()=>stop('ZW_BODY_TIMEOUT',408),10000);timer.unref();
    function stop(code,status){if(done)return;done=true;chunks=[];clearTimeout(timer);reject(Object.assign(new Error(code),{code,status}));}
    req.on('data',chunk=>{if(done)return;size+=chunk.length;if(size>1048576){stop('ZW_BODY_TOO_LARGE',413);req.resume();}else chunks.push(chunk);});
    req.on('aborted',()=>stop('ZW_ABORTED',400));req.on('error',()=>stop('ZW_ABORTED',400));
    req.on('end',()=>{if(done)return;try{const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));fields(body,Object.keys(body));done=true;clearTimeout(timer);resolve(body);}catch{stop('ZW_INVALID_JSON',400);}});
  });
}
const TEAM_ACTIONS=new Set(['state','messages','createTeam','createDepartment','createInvite','previewInvite','acceptInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin','acceptTransfer','cancelTransfer','sendMessage']);
const CONSOLE_ACTIONS={get:'getConsole',configure:'configureConsole'};
const ACCESS_ACTIONS={get:'getAccessPolicy',guide:'getPermissionGuide',configure:'configureAccessPolicy',enroll:'enrollNode',nodes:'listNodes',check:'checkMachineAccess'};
async function createService({dir,openbotRoot,identityURL,verify,host='127.0.0.1',port=0,allowedOrigins=[],clock,core:providedCore,listen=true,serviceOrigin}){
  if(!['127.0.0.1','::1'].includes(host))fail('ZW_LOOPBACK_ONLY');
  const verifier=verify||(identityURL&&remoteVerifier(identityURL));if(typeof verifier!=='function')fail('ZW_IDENTITY_REQUIRED');
  let core,store,stopped=false;const active=new Set(),relay=createPeerRelay(),botSessions=new Map();
  try{core=providedCore||await openTeamCore(openbotRoot,path.join(dir,'team'));store=await openAssetStore({dir:path.join(dir,'assets'),authorize:authorityFromCore(core),acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock,clock});}
  catch(error){if(!providedCore)await core?.close();throw error;}
  const web=createWebConsole({identityURL,verifier,store,core,readBody});
  const origins=new Set(allowedOrigins);
  const server=http.createServer((req,res)=>{
    const work=(async()=>{
      const send=(status,value)=>{if(res.destroyed)return;res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value));};
      try{
        if(stopped)fail('ZW_CLOSING',503);
        if(req.method==='GET'&&req.url==='/health'){send(200,{ok:true,service:'zhitro-wave-company-assets',version:require('../package.json').version,loopbackOnly:true});return;}
        const serviceURL=serviceOrigin?serviceOrigin():`http://${host==='::1'?'[::1]':host}:${server.address().port}`;
        if(await web.handle(req,res,serviceURL))return;
        const match=/^\/api\/(team|assets|console|access|peer|node)\/([a-zA-Z]+)$/.exec(req.url||'');if(req.method!=='POST'||!match)fail('ZW_NOT_FOUND',404);
        if(req.headers.origin&&req.headers.origin!==serviceURL&&!origins.has(req.headers.origin))fail('ZW_ORIGIN_DENIED',403);
        if(active.size>=32)fail('ZW_BUSY',503);
        const cookieSession=!req.headers.authorization&&['console','access','peer'].includes(match[1])?web.cookieAuthorization(req,serviceURL):null;
        const requestAuthorization=req.headers.authorization||cookieSession?.authorization;
        if(!/^Bearer [^\s]{1,8192}$/.test(requestAuthorization||''))fail('ZW_AUTH_REQUIRED',401);
        if(match[1]==='node'){
          if(!['poll','reply'].includes(match[2]))fail('ZW_NOT_FOUND',404);const input=await readBody(req);
          fields(input,match[2]==='poll'?['teamId','deviceId']:['teamId','deviceId','requestId','result'],['teamId','deviceId']);
          const node=store.verifyNode({...input,secret:req.headers.authorization.slice(7)});node.teamId=input.teamId;
          if(match[2]==='reply'){fields(input.result,['ok','text','bytes','sha256','filtered','executionVerified','entries','truncated','platform','scope','capabilities','code'],['ok']);if(typeof input.result.ok!=='boolean')fail('ZW_INVALID_PEER_RESULT');send(200,await relay.reply(node,input.requestId,input.result));return;}
          const controller=new AbortController();res.once('close',()=>controller.abort());send(200,await relay.poll(node,{signal:controller.signal}));return;
        }
        let auth=requestAuthorization,botId=null,botSession=null;
        if(auth.startsWith('Bearer zwbot_')){
          botSession=botSessions.get(auth.slice(7));if(!botSession||botSession.expiresAt<=Date.now()||match[1]!=='peer')fail('ZW_BOT_AUTH_REQUIRED',401);auth=botSession.authorization;botId=botSession.botId;
        }
        const headers=new Headers({authorization:auth}),first=checkedPrincipal(await verifier(headers));
        const input=await readBody(req),second=checkedPrincipal(await verifier(headers));
        if(!samePrincipal(first,second))fail('ZW_SESSION_CHANGED',401);if(stopped)fail('ZW_CLOSING',503);
        if(cookieSession&&!web.isActive(cookieSession))fail('ZW_AUTH_REQUIRED',401);
        if(cookieSession&&(input.teamId!==cookieSession.teamId||!samePrincipal(second,cookieSession.principal)))fail('ZW_SESSION_SCOPE',403);
        if(match[1]==='console'&&['session','summary'].includes(match[2])){
          fields(input,['teamId'],['teamId']);store.dispatch(second,'getConsole',input);
          if(match[2]==='session'){web.issue(res,auth,second,input.teamId,req);send(200,{ok:true});}
          else{const summary=web.summary(second,input.teamId);for(const node of summary.nodes)node.connected=relay.isConnected(input.teamId,node.deviceId);send(200,summary);}return;
        }
        if(botSession&&(input.teamId!==botSession.teamId||!samePrincipal(second,botSession.principal)||store.authorizeBot(second,input.teamId,botId).policyVersion!==botSession.policyVersion))fail('ZW_BOT_AUTH_REQUIRED',401);
        if(match[1]==='peer'){
          if(match[2]!=='read')fail('ZW_NOT_FOUND',404);
          fields(input,['teamId','sourceDeviceId','targetDeviceId','workspaceId','capability','args'],['teamId','sourceDeviceId','targetDeviceId','workspaceId','capability','args']);
          fields(input.args,input.capability==='device.status'?[]:['path']);
          const accessInput={...input};delete accessInput.args;
          const decision=store.checkMachineAccess(second,accessInput,botId);store.auditMachineAccess(second,accessInput,decision,decision.allowed?'allowed':'denied');
          if(!decision.allowed)fail('ZW_ACCESS_DENIED',403);
          const authorize=async()=>{const principal=checkedPrincipal(await verifier(headers));if(!samePrincipal(second,principal)||cookieSession&&!web.isActive(cookieSession))fail('ZW_AUTH_REQUIRED',401);if(botSession&&botSession.expiresAt<=Date.now())fail('ZW_BOT_AUTH_REQUIRED',401);const current=store.checkMachineAccess(principal,accessInput,botId);if(!current.allowed||current.policyVersion!==decision.policyVersion||current.nodeEpoch!==decision.nodeEpoch)fail('ZW_ACCESS_REVOKED',403);};
          const controller=new AbortController();res.once('close',()=>controller.abort());
          try{const result=await relay.request({teamId:input.teamId,deviceId:input.targetDeviceId},{capability:input.capability,workspaceId:input.workspaceId,args:input.args},authorize,{signal:controller.signal});await authorize();store.auditMachineAccess(second,accessInput,decision,result.ok?'completed':'failed');send(200,{ok:true,result,authorization:{role:decision.role,actor:decision.actor,policyVersion:decision.policyVersion}});}
          catch(error){try{store.auditMachineAccess(second,accessInput,decision,'failed');}catch{}throw error;}return;
        }
        if(match[1]==='access'&&match[2]==='delegateBot'){
          fields(input,['teamId','botId'],['teamId','botId']);const grant=store.authorizeBot(second,input.teamId,input.botId);
          for(const [key,value] of botSessions)if(value.expiresAt<=Date.now())botSessions.delete(key);if(botSessions.size>=100)fail('ZW_BUSY',503);
          const token='zwbot_'+crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+60000;
          botSessions.set(token,{authorization:auth,principal:second,teamId:input.teamId,botId:input.botId,policyVersion:grant.policyVersion,expiresAt});send(200,{ok:true,token,expiresAt});return;
        }
        // When mounted in OpenBot, membership writes use its sole human-team
        // route so takeover cancellation and device revocation are not bypassed.
        if(match[1]==='team'&&providedCore&&match[2]!=='state')fail('ZW_NOT_FOUND',404);
        if(match[1]==='team'&&!TEAM_ACTIONS.has(match[2]))fail('ZW_NOT_FOUND',404);
        if(match[1]==='console'&&!Object.hasOwn(CONSOLE_ACTIONS,match[2]))fail('ZW_NOT_FOUND',404);
        if(match[1]==='access'&&!Object.hasOwn(ACCESS_ACTIONS,match[2]))fail('ZW_NOT_FOUND',404);
        if(match[1]==='assets'&&[...Object.values(CONSOLE_ACTIONS),...Object.values(ACCESS_ACTIONS)].includes(match[2]))fail('ZW_NOT_FOUND',404);
        const action=match[1]==='console'?CONSOLE_ACTIONS[match[2]]:match[1]==='access'?ACCESS_ACTIONS[match[2]]:match[2];
        const result=match[1]==='team'?core.dispatch(second,action,input):store.dispatch(second,action,input);
        if(match[1]==='team'&&action==='removeMember')store.revokeRemovedMemberNodes(second,input.teamId,result.result.memberId);
        send(200,match[1]==='console'&&match[2]==='get'?decorate(result):result);
      }catch(error){
        if(!req.readableEnded)req.resume();
        const known=/^(ZW_|HT_)/.test(error.code||'');
        const code=known?error.code:'ZW_SERVICE_UNAVAILABLE';
        const status=error.status||(/AUTH_REQUIRED/.test(code)?401:/FORBIDDEN|REVIEWER_REQUIRED/.test(code)?403:/NOT_FOUND/.test(code)?404:/CONFLICT|STALE/.test(code)?409:known?400:503);
        send(status,{ok:false,code});
      }
    })();active.add(work);work.finally(()=>active.delete(work));
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=1000;
  try{if(listen)await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve);});}
  catch(error){await store.close();if(!providedCore)await core.close();throw error;}
  return {url:listen?`http://${host==='::1'?'[::1]':host}:${server.address().port}`:null,core,store,relay,
    handleRequest(req,res){server.emit('request',req,res);},
    async close(){if(stopped)return;stopped=true;web.close();relay.close();botSessions.clear();const closed=listen?new Promise(resolve=>server.close(resolve)):Promise.resolve();server.closeAllConnections();await Promise.allSettled([...active]);await closed;try{await store.close();}finally{if(!providedCore)await core.close();}}
  };
}
module.exports={createService,remoteVerifier};
