'use strict';

// A Claude recovery choice belongs to one personal Bot, one native CLI binding
// and one Magpie installation. It never edits Claude's files or the global
// provider, imports an account or automatically replays the failed turn.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {writeJson, validBotId} = require('./persistence');
const runFile = promisify(execFile);
const isModel = id => typeof id==='string' && id.length<=118 &&
  /^openrouter\/anthropic\/claude-(?:haiku|sonnet|opus)-\d+(?:[.-]\d+)*(?:-[a-z0-9]+)*$/.test(id);
const digest = s => crypto.createHash('sha256').update(JSON.stringify(s)).digest('hex');
const fault = code => Object.assign(new Error({
  CLAUDE_TARGET:'请选择本机使用 Claude Code 的个人 Bot。',
  CLAUDE_BUSY:'此 Bot 有任务正在进行，结束后再更换连接。',
  CLAUDE_REVIEW:'上一轮结果尚未核实，请先回到会话核对。',
  CLAUDE_CHANGED:'Bot 或连接已变化，请刷新后再选择。',
  CLAUDE_ROUTE_STORAGE:'无法核对保存的 Claude 连接，已保留原文件。',
  CLAUDE_GATEWAY:'本机 Magpie 尚未就绪。请打开 Magpie 并确认本机网关已启用。',
  CLAUDE_ACCESS:'Magpie 需要授权。请先在 Magpie 中确认此 Mac 的访问权限。',
  CLAUDE_MODEL:'Magpie 中没有找到所选的 OpenRouter Claude 模型，请刷新目录。',
  CLAUDE_GATEWAY_PROTOCOL:'Magpie 暂时不能处理 Claude 请求，原连接已保留。',
  CLAUDE_NEW_SESSION:'此会话使用原来的连接。请新建会话，或先恢复原连接再继续。',
  CLAUDE_ROUTE_CONFLICT:'此执行环境已指定其他 Claude 提供方。请先恢复原连接。',
  CLAUDE_NATIVE_ONLY:'这个连接仅用于本机 Claude Code，不能用于其他适配器。'
}[code] || 'Claude 连接暂时不可用。'), {code, outcomeUnknown:false});

async function installedGateway(){
  return gatewayForHome(os.homedir(),false);
}

// A portable profile normally sees only its own HOME. With an explicit host
// opt-in, let the signed-in macOS user's installed Magpie report its endpoint.
// Never change the app HOME, propagate a CLI home or accept a path or URL from
// the renderer. Only the status subprocess receives this temporary HOME.
async function macUserGateway(){
  if(process.platform!=='darwin')throw fault('CLAUDE_GATEWAY');
  try{
    const user=os.userInfo();
    if(user.uid!==process.getuid()||!path.isAbsolute(user.homedir))throw fault('CLAUDE_GATEWAY');
    const home=path.resolve(user.homedir);
    if(home===path.parse(home).root)throw fault('CLAUDE_GATEWAY');
    return await gatewayForHome(home,true);
  }catch{throw fault('CLAUDE_GATEWAY');}
}

async function gatewayForHome(home,verifyInstallation){
  // Ask the installed app for its own endpoint. A remote address, user-supplied
  // URL, redirect, guessed port or environment variable is never a candidate.
  try {
    const bin=path.join(home,'Applications','magpie.app','Contents','MacOS','magpie');
    const stat=fs.lstatSync(bin);
    if(!stat.isFile() || stat.isSymbolicLink())throw fault('CLAUDE_GATEWAY');
    if(verifyInstallation){
      for(let p=bin;p!==home;p=path.dirname(p)){
        const entry=fs.lstatSync(p);
        if(entry.isSymbolicLink()||!(entry.uid===process.getuid()||entry.uid===0)||(entry.mode&0o022)!==0)
          throw fault('CLAUDE_GATEWAY');
      }
    }
    const {stdout}=await runFile(bin,['status','--json'],{timeout:5000,maxBuffer:32768,encoding:'utf8',
      env:{HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
    const info=JSON.parse(stdout);
    if(info.running!==true || !Number.isSafeInteger(info.pid) || info.pid<=0 ||
       !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{2,4}\/?$/.test(info.url))throw fault('CLAUDE_GATEWAY');
    const endpoint=new URL(info.url);
    if(Number(endpoint.port)<1024)throw fault('CLAUDE_GATEWAY');
    return {origin:endpoint.origin,instance:digest([info.pid,info.started,info.version,stat.dev,stat.ino,stat.mtimeMs])};
  } catch {throw fault('CLAUDE_GATEWAY');}
}

async function readJSON(origin,pathname,payload){
  const bytes=payload ? Buffer.from(JSON.stringify(payload)) : null;
  return new Promise((resolve,reject)=>{
    const req=http.request(origin+pathname,{method:bytes?'POST':'GET',agent:false,
      signal:AbortSignal.timeout(8000),headers:{'anthropic-version':'2023-06-01',
      ...(bytes?{'content-type':'application/json','content-length':bytes.length}:{})}}, res=>{
      if(res.statusCode!==200){
        res.resume();return reject(fault([401,403].includes(res.statusCode)?'CLAUDE_ACCESS':'CLAUDE_GATEWAY_PROTOCOL'));
      }
      const chunks=[];let length=0;
      res.on('error',()=>reject(fault('CLAUDE_GATEWAY')));
      res.on('data',part=>{
        length+=part.length;
        if(length>4*1024*1024){res.destroy();reject(fault('CLAUDE_GATEWAY_PROTOCOL'));return;}
        chunks.push(part);
      });
      res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks)))}catch{reject(fault('CLAUDE_GATEWAY_PROTOCOL'))}});
    });
    req.on('error',()=>reject(fault('CLAUDE_GATEWAY')));
    req.end(bytes);
  });
}

// The CLI gets a random, single-run credential accepted only on this loopback
// listener. Only Messages requests for the selected model can reach Magpie.
// No provider keys, Claude login or other client headers are forwarded.
async function openRoute({gateway, verify, model, signal, guard}){
  const secret=crypto.randomBytes(32).toString('hex');
  const requests=new Set();
  let closing=false, messages=0, completed=0, lastError='';
  function evidence(){return {messages,completed,lastError};}
  const server=http.createServer({maxHeaderSize:16384,requestTimeout:60000},async(req,res)=>{
    const fail=(status,code)=>{
      lastError=code;
      if(res.headersSent||res.destroyed)return res.destroy();
      res.writeHead(status,{'content-type':'application/json','connection':'close'});
      res.end(JSON.stringify({type:'error',error:{type:'api_error',message:code}}));
    };
    const bodyLimit=24*1024*1024;
    if(closing || signal?.aborted || req.socket.remoteAddress!=='127.0.0.1' ||
      req.method!=='POST' || !/^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/.test(req.url) ||
      req.headers.authorization!=='Bearer '+secret ||
      !/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type']||'') ||
      req.headers['content-encoding'])return fail(403,'CLAUDE_ROUTE_DENIED');
    try{
      const chunks=[];let length=0;
      for await(const chunk of req){
        length+=chunk.length;if(length>bodyLimit)return fail(413,'CLAUDE_ROUTE_SIZE');
        chunks.push(chunk);
      }
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!body || body.model!==model || !Array.isArray(body.messages))return fail(400,'CLAUDE_MODEL');
      await verify();
      guard();
      if(closing||signal?.aborted||res.destroyed)return fail(409,'CLAUDE_CHANGED');
      const content=Buffer.from(JSON.stringify(body));
      const isMessage=req.url.split('?')[0]==='/v1/messages';
      if(isMessage)messages++;
      const upstream=http.request(gateway.origin+req.url,{method:'POST',agent:false,signal,
        headers:{'content-type':'application/json','content-length':content.length,'anthropic-version':'2023-06-01',
          ...(req.headers['anthropic-beta']?{'anthropic-beta':req.headers['anthropic-beta']}:{})}},reply=>{
          if(reply.statusCode!==200){
            reply.resume();
            const code=[401,403].includes(reply.statusCode)?'CLAUDE_ACCESS':
              reply.statusCode===429?'CLAUDE_RATE_LIMIT':'CLAUDE_GATEWAY_REJECTED';
            return fail(reply.statusCode>=400?reply.statusCode:502,code);
          }
          const type=String(reply.headers['content-type']||'').split(';')[0];
          if(!['application/json','text/event-stream'].includes(type)){reply.resume();return fail(502,'CLAUDE_GATEWAY_PROTOCOL');}
          res.writeHead(200,{'content-type':type,'cache-control':'no-store'});
          reply.on('error',()=>res.destroy());
          reply.on('end',()=>{if(isMessage&&reply.complete)completed++;});
          reply.pipe(res);
        });
      requests.add(upstream);
      upstream.on('close',()=>requests.delete(upstream));
      upstream.setTimeout(120000,()=>upstream.destroy());
      upstream.on('error',()=>fail(502,'CLAUDE_GATEWAY'));
      res.once('close',()=>upstream.destroy());
      upstream.end(content);
    } catch { fail(409,'CLAUDE_CHANGED'); }
  });
  server.on('clientError',(_e,socket)=>socket.destroy());
  await new Promise((resolve,reject)=>{
    server.once('error',()=>reject(fault('CLAUDE_GATEWAY')));
    server.listen(0,'127.0.0.1',resolve);
  });
  const close=()=>{
    if(closing)return;
    closing=true;
    signal?.removeEventListener('abort',close);
    for(const req of requests)req.destroy();
    server.close();
    server.closeAllConnections();
  };
  const base='http://127.0.0.1:'+server.address().port;
  signal?.addEventListener('abort',close,{once:true});
  if(signal?.aborted){close();throw fault('CLAUDE_CHANGED');}
  return {close, evidence, env:{ANTHROPIC_BASE_URL:base,ANTHROPIC_AUTH_TOKEN:secret,ANTHROPIC_API_KEY:'',
    ANTHROPIC_MODEL:model,ANTHROPIC_DEFAULT_SONNET_MODEL:model,ANTHROPIC_DEFAULT_OPUS_MODEL:model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL:model,CLAUDE_CODE_SUBAGENT_MODEL:model,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}};
}

function createClaudeGatewayRepair({dir,botById,inspect,assertWrite,assertRead,resolveGateway=installedGateway}){
  const file=path.join(dir,'claude-routes.json');
  const empty={version:1,entries:{}};
  function load(){
    try{
      if(!fs.existsSync(file))return empty;
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error();
      const data=JSON.parse(fs.readFileSync(file,'utf8'));
      if(data.version!==1||!data.entries||Object.getPrototypeOf(data.entries)!==Object.prototype)throw Error();
      for (const [key,r] of Object.entries(data.entries)) {
        if(!validBotId(key)||!r||!Number.isSafeInteger(r.revision)||r.revision<1 ||
           !(r.model===null || isModel(r.model)) || !/^[a-f0-9]{64}$/.test(r.identity) ||
           !(r.origin===null || /^http:\/\/127\.0\.0\.1:[1-9][0-9]{2,4}$/.test(r.origin)))throw Error();
      }
      return data;
    } catch {throw fault('CLAUDE_ROUTE_STORAGE');}
  }
  function target(botId,writing){
    assertRead();
    const bot=validBotId(botId)&&botById(botId);
    const binding=bot?.executorBinding;
    if(!bot || bot.id!==botId || bot.temporary || bot.orgSpaceId || bot.workspaceBinding ||
       (bot.spaceId&&bot.spaceId!=='personal') || bot.workspaceInstanceId || bot.orgScoped ||
       (bot.executionLocation && bot.executionLocation!=='local') ||
       (binding?.executorId && binding.executorId!=='agent:claude') || bot.agent?.id!=='claude' ||
       (binding?.transport && binding.transport!=='cli') || (bot.agent.transport && bot.agent.transport!=='cli'))
      throw fault('CLAUDE_TARGET');
    if(writing){
      assertWrite();
      const runtime=inspect(botId)||{};
      if(runtime.busy)throw fault('CLAUDE_BUSY');
      if(runtime.review)throw fault('CLAUDE_REVIEW');
    }
    // A completed turn advances the binding revision. Only the generation
    // and actual binding fields identify a different executor.
    return digest([botId,bot.createdAt,binding?.generation,binding?.executorId,
      binding?.transport,binding?.model,bot.agent.transport,bot.agent.id,bot.agent.model,bot.model,bot.providerId,
      bot.executionLocation,bot.nodeHostId,bot.agentWorkspaceProfile]);
  }
  async function discover(){
    const gateway=await resolveGateway();
    if(!gateway||!/^http:\/\/127\.0\.0\.1:[1-9]\d{2,4}$/.test(gateway.origin)||!gateway.instance)throw fault('CLAUDE_GATEWAY');
    const body=await readJSON(gateway.origin,'/v1/models');
    if(!Array.isArray(body?.data))throw fault('CLAUDE_GATEWAY_PROTOCOL');
    const models=[...new Set(body.data.map(row=>row?.id).filter(isModel))].sort();
    return {gateway,models};
  }
  // Include the name shown to the user in the short-lived choice. Renaming
  // after a successful choice does not detach an otherwise unchanged Bot.
  const offer=(identity,revision,gateway,botId)=>digest([identity,revision,gateway?.origin||null,gateway?.instance||null,
    botById(botId)?.name||null]);
  function currentRoute(botId){
    const identity=target(botId,false);
    const entry=load().entries[botId];
    return {ok:true,botId,configured:!!entry?.model,revision:entry?.revision||0,
      current:entry?.model&&entry.identity===identity?entry.model:null,
      issue:entry?.model&&entry.identity!==identity?'CLAUDE_CHANGED':''};
  }
  async function status(botId){
    const identity=target(botId,false);
    let gateway=null, models=[],issue='';
    try {({gateway,models}=await discover());if(!models.length)issue='CLAUDE_MODEL';}
    catch(e){issue=e.code?.startsWith('CLAUDE_')?e.code:'CLAUDE_GATEWAY';}
    if(identity!==target(botId,false))throw fault('CLAUDE_CHANGED');
    const entry=load().entries[botId];
    const current=entry?.model&&entry.identity===identity?entry.model:null;
    if(entry?.model&&!current)issue='CLAUDE_CHANGED';
    if(current&&gateway&&entry.origin!==gateway.origin)issue='CLAUDE_CHANGED';
    else if(current&&!models.includes(current)&&!issue)issue='CLAUDE_MODEL';
    const revision=entry?.revision||0;
    // An account may be absent while the user's local provider is usable.
    // Report only fixed advice. Never forward gateway response bodies.
    const guidance=issue ? fault(issue).message : current
      ? '已选择 Magpie 中的 OpenRouter 模型。检查目录不会发送消息，也不能证明模型已回复。相同连接无需重复保存。'
      : '请从 Magpie 的 OpenRouter 目录选择 Claude 模型并让用户确认。无需在聊天里输入密钥。';
    return {ok:true,botId,current,configured:!!entry?.model,models,issue,revision,guidance,modelReplyVerified:false,
      selection:offer(identity,revision,gateway,botId),restore:offer(identity,revision,null,botId)};
  }
  async function select({botId,modelId,selection}){
    const identity=target(botId,true);
    const restoring=modelId==='native';
    if(!restoring&&!isModel(modelId))throw fault('CLAUDE_MODEL');
    let gateway=null;
    const previous=load().entries[botId]?.revision||0;
    if(!restoring){
      const found=await discover();
      gateway=found.gateway;
      if(identity!==target(botId,true)||selection!==offer(identity,previous,gateway,botId))throw fault('CLAUDE_CHANGED');
      if(!found.models.includes(modelId))throw fault('CLAUDE_MODEL');
      const body=await readJSON(gateway.origin,'/v1/messages/count_tokens',{model:modelId,messages:[{role:'user',content:'OK'}]});
      if(!Number.isSafeInteger(body?.input_tokens)||body.input_tokens<0)throw fault('CLAUDE_GATEWAY_PROTOCOL');
      const live=await resolveGateway();
      if(live.origin!==gateway.origin||live.instance!==gateway.instance)throw fault('CLAUDE_CHANGED');
    }
    const data=load(),old=data.entries[botId];
    const revision=old?.revision||0;
    if(identity!==target(botId,true)||selection!==offer(identity,revision,gateway,botId))throw fault('CLAUDE_CHANGED');
    // Revision is part of Claude's continuation identity. Re-check the live
    // gateway and owner selection above, but do not break a valid conversation
    // when a second repair request selects the same Bot, endpoint and model.
    const unchanged=restoring ? !old?.model :
      old?.model===modelId && old.identity===identity && old.origin===gateway.origin;
    if(unchanged)return {ok:true,botId,modelId,revision,changed:false,modelReplyVerified:false};
    const entry={revision:revision+1,model:restoring?null:modelId,origin:gateway?.origin||null,identity};
    writeJson(file,{version:1,entries:{...data.entries,[botId]:entry}});
    const saved=load().entries[botId];
    if(saved?.revision!==entry.revision||saved.model!==entry.model)throw fault('CLAUDE_ROUTE_STORAGE');
    return {ok:true,botId,modelId,revision:entry.revision,changed:true,modelReplyVerified:false};
  }
  async function begin(opts){
    if(opts.spec?.id!=='claude'||!validBotId(opts.botId)||(opts.spaceId&&opts.spaceId!=='personal'))return null;
    const id=opts.botId;
    const entry=load().entries[id];
    if(!entry?.model){
      if (opts.claudeTextOnly) throw fault('CLAUDE_CHANGED');
      return null;
    }
    if(opts.spec.adapter||(opts.transport||opts.spec.defaultTransport||'cli')!=='cli')throw fault('CLAUDE_NATIVE_ONLY');
    // Imported native histories were authorized for a specific account and
    // provider. A route change never silently copies them to a new provider.
    if(opts.nativeResume)throw fault('CLAUDE_NEW_SESSION');
    const originEnv=opts.env||process.env;
    if(['CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'].some(k=>originEnv[k]==='1'))throw fault('CLAUDE_ROUTE_CONFLICT');
    const guard=()=>{
      const fresh=load().entries[id];
      if(fresh?.revision!==entry.revision||fresh?.model!==entry.model||target(id,false)!==entry.identity)throw fault('CLAUDE_CHANGED');
      require('./agents').checkBeforeExecute(opts);
    };
    guard();
    const {gateway,models}=await discover();
    if(gateway.origin!==entry.origin)throw fault('CLAUDE_CHANGED');
    if(!models.includes(entry.model))throw fault('CLAUDE_MODEL');
    guard();
    const verify=async()=>{
      const current=await resolveGateway();
      if(current.origin!==gateway.origin||current.instance!==gateway.instance)throw fault('CLAUDE_CHANGED');
    };
    const bridge=await openRoute({gateway,verify,model:entry.model,signal:opts.signal,guard});
    try{
      guard();
      const env={...originEnv,...bridge.env};
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
      delete env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR;
      const context=digest([entry.identity,entry.origin,entry.model,entry.revision]);
      return {close:bridge.close,evidence:bridge.evidence,context,model:entry.model,env,guard};
    }catch(e){bridge.close();throw e;}
  }
  return Object.freeze({currentRoute,status,select,begin});
}

function desktopClaudeGateway(ctx){
  const useMacApps=process.platform==='darwin'&&process.env.OPENBOT_MACOS_CLAUDE_APPS==='1';
  return createClaudeGatewayRepair({dir:ctx.app.getPath('userData'),botById:id=>ctx.botById(id),
    resolveGateway:useMacApps?macUserGateway:installedGateway,
    inspect:id=>{
      const runtime=ctx.executorService?.inspect(id);
      return {busy:!!(runtime?.busy||runtime?.state?.status==='running'||ctx.multiCodexBotBusy(id)),
        review:runtime?.state?.status==='unknown'||!!runtime?.fault||ctx.botById(id)?.executorState?.status==='unknown'};
    },
    assertRead:()=>ctx.assertExecutionOpen(),
    assertWrite:()=>ctx.settingsCommitContext.assertCurrent()});
}
module.exports={createClaudeGatewayRepair,desktopClaudeGateway,installedGateway};
