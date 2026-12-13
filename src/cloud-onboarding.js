'use strict';
// Desktop-owned SSH onboarding. Never exposed as model tools; no shell text or
// SSH/model credentials supplied by the renderer are ever executed or logged.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), net = require('net');
const { spawn } = require('child_process');
const { NodeClient, normalizeUrl } = require('./remote');
const { readJson, writeJson } = require('./persistence');
const { inventoryVendor, readVendorLayout } = require('./cloud-vendor-layout');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const sameOrigin = (a,b) => {try{return !!a&&!!b&&new URL(a).origin===new URL(b).origin;}catch{return false;}};
const quote = value => "'" + String(value).replace(/'/g,"'\\''") + "'";
function fail(message, code='CLOUD_SETUP_FAILED') { throw Object.assign(new Error(message),{code}); }
function targetOf(raw) {
  const target=String(raw || '').trim();
  if (!/^(?:[A-Za-z_][A-Za-z0-9_-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$/.test(target) || target.includes('..')) fail('请填写 SSH 别名或 user@主机；端口和密钥沿用本机 SSH 配置','INVALID_SSH_TARGET');
  return target;
}
function remotePortOf(value) {
  if(value===undefined)return 4718;
  if(!Number.isInteger(value)||value<1||value>65535)fail('节点远端端口必须是 1 至 65535 的整数','INVALID_NODE_PORT');
  return value;
}
const tunnelKey=(target,remotePort)=>JSON.stringify([targetOf(target),remotePortOf(remotePort)]);
function safeNodeUrl(raw) {
  const n=normalizeUrl(raw); if(!n.ok) fail(n.message,'INVALID_NODE_URL');
  const u=new URL(n.url), h=u.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  const ip=net.isIP(h);
  const local=h==='localhost'||h.endsWith('.local')||(ip===6&&(h==='::1'||h.startsWith('fd')))||(ip===4&&(/^(127|10)\./.test(h)||/^192\.168\./.test(h)||/^172\.(1[6-9]|2\d|3[01])\./.test(h)||/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)));
  if(u.protocol==='http:'&&!local) fail('公网节点请使用 HTTPS；SSH 隧道或局域网节点可使用 HTTP','HTTPS_REQUIRED');
  return n.url;
}
const SSH_OPTIONS=['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','LogLevel=ERROR','-o','PermitLocalCommand=no'];
function sshArgs(target,command) { return [...SSH_OPTIONS,'-o','ClearAllForwardings=yes',targetOf(target),command]; }
function runProcess(program,args,{input,signal,timeout=30000,onLine}={}) {
  return new Promise((resolve,reject)=>{
    let stdout='',stderr='',line='',settled=false,timer,killTimer,stopped;
    const child=spawn(program,args,{stdio:['pipe','pipe','pipe'],shell:false});
    const stop=(code='ABORTED')=>{ if(stopped)return;stopped=code;child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),1500);killTimer.unref?.(); };
    const abort=()=>stop('ABORTED');
    const finish=(error,code)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);error?reject(error):resolve({code,stdout,stderr});};
    child.on('error',error=>finish(error));
    child.stdout.on('data',bytes=>{if(stopped)return;if(stdout.length+bytes.length>1024*1024){stop('OUTPUT_LIMIT');return;}stdout+=bytes;line+=bytes;let i;while((i=line.indexOf('\n'))>=0){const part=line.slice(0,i);line=line.slice(i+1);onLine?.(part);}});
    child.stderr.on('data',bytes=>{stderr=(stderr+bytes).slice(-16000);});
    child.on('close',code=>{if(stopped)return finish(Object.assign(new Error(stopped==='CLOUD_TIMEOUT'?'操作超时；服务器状态需要重新检查':stopped==='OUTPUT_LIMIT'?'服务器输出超出限制；请核查部署状态':'操作已停止；服务器状态需要重新检查'),{code:stopped}));finish(null,code);});
    child.stdin.on('error',()=>{}); child.stdin.end(input);
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    timer=setTimeout(()=>stop('CLOUD_TIMEOUT'),timeout);timer.unref?.();
  });
}
function decode(result) {
  const lines=String(result.stdout||'').trim().split('\n');
  let value;try{value=JSON.parse(lines[lines.length-1]);}catch{}
  if(result.code!==0 || !value?.ok) {
    if(value?.message) fail(String(value.message).slice(0,240));
    const e=String(result.stderr||'');
    if(/Host key verification|REMOTE HOST IDENTIFICATION/i.test(e)) fail('SSH 主机密钥尚未信任或发生变化。请在终端核对指纹后连接；不会跳过核验','SSH_HOST_KEY');
    if(/Permission denied|sudo.*password/i.test(e)) fail('SSH 认证未通过；请先在本机配置密钥或 SSH agent，并确认免密 sudo 权限','SSH_AUTH');
    fail('SSH 操作未完成。检查本机 SSH 配置、网络与服务器权限','SSH_FAILED');
  }
  return value;
}
async function availablePort() {
  const server=net.createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
class CloudOnboarding {
  constructor({root,dir,config,getMaterial=()=>({bots:[],config:{profiles:[]}}),getChoices=()=>[],canReplaceTunnel=()=>true,onConnect,onProgress=()=>{},run=runProcess,spawnImpl=spawn,clientFactory=opts=>new NodeClient(opts)}) {
    Object.assign(this,{root,dir,config,getMaterial,getChoices,canReplaceTunnel,onConnect,onProgress,run,spawnImpl,clientFactory});
    this.file=path.join(dir,'cloud-onboarding.json');this.resources=path.join(root,'cloud-resources');
    this.inspections=new Map();this.plans=new Map();this.reviews=new Map();this.active=null;this.tunnel=null;this.tunnels=new Map();this.closed=false;
    const loaded=readJson(this.file,{version:1,jobs:[]},v=>v?.version===1&&Array.isArray(v.jobs));
    this.saved=loaded.value;this.recoveryWarning=loaded.warning;let dirty=false;
    for(const j of this.saved.jobs)if(j.status==='running'){j.status='interrupted';j.phase='review';dirty=true;}
    if(dirty&&!this.recoveryWarning){try{this.save();}catch{this.recoveryWarning='无法保存部署中断状态，请检查数据目录';}}
  }
  save(){writeJson(this.file,this.saved);}
  status(){return {ok:true,jobs:this.saved.jobs.slice(-8),tunnel:this.tunnel?{target:this.tunnel.target,remotePort:remotePortOf(this.tunnel.remotePort),url:this.tunnel.url,connected:this.tunnel.live}:null,tunnels:[...this.tunnels.values()].map(t=>({target:t.target,remotePort:remotePortOf(t.remotePort),url:t.url,connected:t.live}))};}
  choices(){return {ok:true,bots:this.getChoices(),savedNode:this.config.nodeView(),...this.status()};}
  resource(name){return fs.readFileSync(path.join(this.resources,name),'utf8');}
  event(job,phase){job.phase=phase;this.save();this.onProgress({id:job.id,status:job.status,phase,target:job.target});}
  assertOpen(){if(this.recoveryWarning)fail('云端部署记录需要人工核查，未启动新的操作','CLOUD_RECORDS_UNAVAILABLE');if(this.closed)fail('应用正在退出','APP_CLOSING');if(this.active)fail('已有云端操作正在进行，请先停止或等待','CLOUD_BUSY');}
  async inspect(request={}) {
    this.assertOpen();const target=targetOf(request.target),controller=new AbortController();this.active={controller,target,kind:'inspect'};
    try{
      const data=decode(await this.run('/usr/bin/ssh',sshArgs(target,'python3 -c '+quote(this.resource('desktop/inspect.py'))),{signal:controller.signal,timeout:30000}));
      const id=crypto.randomBytes(16).toString('hex');this.inspections.set(id,{target,data,expires:Date.now()+10*60*1000});
      return {...data,id,target};
    }finally{this.active=null;}
  }
  prepare(request={}) {
    this.assertOpen();const inspected=this.inspections.get(request.inspectionId);
    if(!inspected || inspected.expires<Date.now() || !inspected.data.ready)fail('环境检查未通过或已过期，请重新检查','INSPECTION_REQUIRED');
    if(request.copyModels!==true)fail('需要明确同意把所选 Bot 的模型连接复制到这台服务器','MODEL_COPY_REQUIRED');
    if(!Array.isArray(request.botIds)||request.botIds.length<1||request.botIds.length>50||new Set(request.botIds).size!==request.botIds.length)fail('请选择 1 至 50 个已配置模型与工具权限的执行 Bot','BOT_SELECTION_REQUIRED');
    const material=this.getMaterial(request.botIds),id=crypto.randomBytes(16).toString('hex');
    const plan={id,target:inspected.target,hostId:inspected.data.facts.hostId,expires:Date.now()+10*60*1000,botIds:request.botIds.slice(),material,materialHash:hash(JSON.stringify(material)),consumed:false};
    this.plans.set(id,plan);
    return {ok:true,id,target:plan.target,hostname:inspected.data.facts.hostname,bots:material.bots.bots.map(b=>({id:b.id,name:b.name,model:b.model,harness:b.harness})),changes:['专用 openbot 用户（UID/GID 10001）','共享系统软件与工作目录，每个 Bot 独立虚拟桌面和浏览器资料','原生 Node 服务与一个桌面管理服务，浏览器按需启动','仅服务器 127.0.0.1:4718；本机通过 SSH 隧道连接'],resources:'所有 Bot 共享主机资源；实际并发取决于可用内存与任务负载',modelCredentialsCopied:true};
  }
  async payload() {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-node-source-'));fs.chmodSync(temp,0o700);const stage=path.join(temp,'source');fs.mkdirSync(stage);
    const files={};
    const stageFile=(name,bytes,digest=hash(bytes))=>{
      const target=path.join(stage,name);fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,bytes);files[name]=digest;
    };
    const copy=(source,name)=>{
      const stat=fs.lstatSync(source);
      if(stat.isDirectory()){
        fs.mkdirSync(path.join(stage,name),{recursive:true});
        for(const child of fs.readdirSync(source).sort())copy(path.join(source,child),path.posix.join(name,child));
      }else if(stat.isFile())stageFile(name,fs.readFileSync(source));
      else fail('安装源码只能包含普通文件和目录');
    };
    try {
      let pkg;
      try {
        const layout=readVendorLayout(this.resources);
        copy(path.join(this.resources,'npm-package.json'),'package.json');
        copy(path.join(this.resources,'npm-lock.json'),'package-lock.json');
        pkg=JSON.parse(fs.readFileSync(path.join(stage,'package.json'),'utf8'));
        const lock=JSON.parse(fs.readFileSync(path.join(stage,'package-lock.json'),'utf8'));
        const actual=inventoryVendor(this.root,pkg,lock,stageFile);
        if(actual.fileCount!==layout.fileCount||actual.vendorSha256!==layout.vendorSha256) {
          throw new Error('Cloud vendor inventory does not match the bundled files');
        }
      }catch(error){
        fail('本机云端部署资源不完整或已变更，请重新安装 Bot Studio。'+error.message,'CLOUD_VENDOR_RESOURCES');
      }
      for(const name of ['src','node','desktop-runtime'])copy(path.join(this.root,name),name);
      for(const name of ['LICENSE','THIRD_PARTY_LICENSES.txt'])copy(path.join(this.root,name),name);
      copy(path.join(this.resources,'node'),'deploy/node');copy(path.join(this.resources,'desktop'),'deploy/desktop');
      // BSD tar otherwise emits AppleDouble files for macOS provenance xattrs,
      // which are not source files and must not enter the verified manifest.
      const archive=path.join(temp,'source.tgz'),metadata=process.platform==='darwin'?['--no-mac-metadata','--no-xattrs']:[];
      const made=await this.run('/usr/bin/tar',[...metadata,'-czf',archive,'-C',stage,'.'],{timeout:30000});if(made.code!==0)fail('无法打包节点源码');
      const bytes=fs.readFileSync(archive),digest=hash(bytes);
      return {temp,bytes,files,archiveSha256:digest,release:pkg.version+'-'+digest.slice(0,12)};
    } catch(error) {
      fs.rmSync(temp,{recursive:true,force:true});
      throw error;
    }
  }
  async deploy(request={}) {
    this.assertOpen();const plan=this.plans.get(request.planId);
    if(!plan||plan.consumed||plan.expires<Date.now())fail('部署计划已用过或过期，请重新检查','PLAN_EXPIRED');
    if(hash(JSON.stringify(this.getMaterial(plan.botIds)))!==plan.materialHash)fail('Bot 或模型配置已变化，请重新生成部署计划','PLAN_CHANGED');
    plan.consumed=true;const controller=new AbortController(),job={id:crypto.randomBytes(16).toString('hex'),target:plan.target,status:'running',phase:'upload',startedAt:Date.now()};
    this.saved.jobs.push(job);this.saved.jobs=this.saved.jobs.slice(-20);this.active={controller,target:plan.target,job,kind:'deploy',root:true};this.event(job,'upload');let source;
    try{
      // Recheck identity/readiness before even writing the temporary upload.
      const current=decode(await this.run('/usr/bin/ssh',sshArgs(plan.target,'python3 -c '+quote(this.resource('desktop/inspect.py'))),{signal:controller.signal,timeout:30000}));
      if(!current.ready||current.facts.hostId!==plan.hostId)fail('服务器状态或身份已变化，请重新检查','HOST_CHANGED');
      source=await this.payload();if(controller.signal.aborted)fail('部署已停止','ABORTED');
      const remoteFile='/var/tmp/openbot-'+job.id+'.tgz';
      const uploaded=await this.run('/usr/bin/ssh',sshArgs(plan.target,'umask 077; set -C; cat > '+quote(remoteFile)),{input:source.bytes,signal:controller.signal,timeout:60000});
      if(uploaded.code!==0)fail('上传未完成；没有开始安装','UPLOAD_FAILED');
      this.active.root=current.facts.root;
      const prefix=current.facts.root?'':'sudo -n ';
      const result=decode(await this.run('/usr/bin/ssh',sshArgs(plan.target,prefix+'python3 -c '+quote(this.resource('desktop/install.py'))),{input:JSON.stringify({...source,temp:undefined,bytes:undefined,jobId:job.id,hostId:plan.hostId,...plan.material}),signal:controller.signal,timeout:15*60*1000,onLine:line=>{try{const e=JSON.parse(line);if(e.event==='progress'&&['verify','image','configure','service'].includes(e.phase))this.event(job,e.phase);}catch{}}}));
      job.status='done';this.event(job,'ready');
      if(controller.signal.aborted)fail('部署已停止，请核查服务器','ABORTED');
      const tunnel=await this.startTunnel(plan.target,plan.hostId);
      const review=await this.review({url:tunnel.url,token:result.token});
      return {...review,deployed:true,jobId:job.id};
    }catch(error){job.status=controller.signal.aborted?'interrupted':'failed';this.event(job,'review');throw error;}
    finally{if(source)fs.rmSync(source.temp,{recursive:true,force:true});if(this.active?.controller===controller)this.active=null;}
  }
  async startTunnel(raw,expectedMachine) {
    if(this.closed)fail('应用正在退出','APP_CLOSING');
    const request=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{target:raw};
    const target=targetOf(request.target),remotePort=remotePortOf(request.remotePort),key=tunnelKey(target,remotePort),existing=this.tunnelFor(target,remotePort);
    if(existing?.live){if(expectedMachine&&existing.machine!==expectedMachine)fail('现有 SSH 隧道的服务器身份不符，请重新检查','HOST_CHANGED');this.tunnel=existing;return {ok:true,url:existing.url,target,remotePort};}
    if(!existing&&this.tunnels.size>=50)fail('已达到同时连接的主机数量上限','CLOUD_HOST_LIMIT');
    // Never bind or reuse a caller-supplied local port, including another App's tunnel.
    const identityCode="import pathlib,hashlib,json;print(json.dumps({'ok':True,'machine':hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes()).hexdigest()}))";
    const identity=decode(await this.run('/usr/bin/ssh',sshArgs(target,'python3 -c '+quote(identityCode)),{timeout:20000}));
    if(!/^[a-f0-9]{64}$/.test(identity.machine)||expectedMachine&&identity.machine!==expectedMachine)fail('SSH 服务器身份变化，请重新检查后连接','HOST_CHANGED');
    const reserved=new Set([...(this.saved.tunnels||[this.saved.tunnel].filter(Boolean)).map(t=>t.url),...(this.config.nodeConfigs?.()||[]).map(n=>n.url)]);
    let port,url;
    for(let attempt=0;attempt<30;attempt++){port=await availablePort();url='http://127.0.0.1:'+port;if(!reserved.has(url))break;url=null;}
    if(!url)fail('无法分配新的 SSH 隧道端口，请核查已有连接','TUNNEL_PORT_UNAVAILABLE');
    const child=this.spawnImpl('/usr/bin/ssh',[...SSH_OPTIONS,'-N','-o','ExitOnForwardFailure=yes','-L','127.0.0.1:'+port+':127.0.0.1:'+remotePort,target],{stdio:['ignore','ignore','pipe'],shell:false});
    const tunnel={child,target,remotePort,url,machine:identity.machine,live:false,stderr:''};child.stderr.on('data',b=>{tunnel.stderr=(tunnel.stderr+b).slice(-4000);});
    child.on('error',()=>{tunnel.live=false;});child.on('exit',()=>{tunnel.live=false;this.onProgress({phase:'tunnel-disconnected',status:'interrupted'});});
    for(let n=0;n<60;n++){
      if(child.exitCode!==null)break;
      const reachable=await new Promise(resolve=>{const socket=net.connect({host:'127.0.0.1',port});socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));socket.setTimeout(200,()=>{socket.destroy();resolve(false);});});
      if(reachable){tunnel.live=true;break;}await new Promise(resolve=>setTimeout(resolve,100));
    }
    if(!tunnel.live){child.kill();decode({code:1,stdout:'',stderr:tunnel.stderr});}
    const previous=this.tunnelFor(target,remotePort);if(previous)for(const [oldKey,value]of this.tunnels)if(value===previous)this.tunnels.delete(oldKey);
    this.tunnels.set(key,tunnel);this.tunnel=tunnel;if(previous)previous.child.kill('SIGTERM');
    return {ok:true,url,target,remotePort};
  }
  tunnelFor(target,remotePort){
    const key=tunnelKey(target,remotePort),matches=[...new Set([...this.tunnels.values(),this.tunnel].filter(Boolean))].filter(t=>tunnelKey(t.target,t.remotePort)===key);
    if(matches.length>1)fail('同一节点存在多个 SSH 隧道，请重新核查','TUNNEL_IDENTITY_AMBIGUOUS');
    return matches[0]||null;
  }
  async review(request={}) {
    const url=safeNodeUrl(request.url),matches=(this.config.nodeConfigs?.()||[]).filter(n=>sameOrigin(n.url,url));
    const explicit=typeof request.token==='string'&&request.token.trim();
    const saved=matches.find(n=>n.url===url)||(matches.length===1?matches[0]:null);
    if(matches.length>1&&!saved&&!explicit)fail('同源主机存在多个连接，请明确填写本次节点令牌','NODE_SELECTION_REQUIRED');
    if(saved&&!explicit)this.guard(url,saved.id);
    const n=this.config.nodeConfig({url,token:request.token},saved?.id),client=this.clientFactory(n);
    const ping=await client.ping();if(!ping.ok)fail(ping.message);
    const description=await client.executionDescribe();if(!description.ok)fail(description.message);
    if(!description.available||!description.host?.id||!Array.isArray(description.bots))fail('节点未启用浏览器执行，请用 --with-browser 启动');
    const liveTunnel=[...this.tunnels.values()].find(t=>t.live&&sameOrigin(t.url,url));
    if(liveTunnel){if(liveTunnel.hostId&&liveTunnel.hostId!==description.host.id)fail('隧道内的节点身份发生变化','HOST_CHANGED');liveTunnel.hostId=description.host.id;}
    const id=crypto.randomBytes(16).toString('hex');this.reviews.set(id,{url,token:n.token,...(liveTunnel?{tunnelTarget:liveTunnel.target,tunnelRemotePort:remotePortOf(liveTunnel.remotePort),tunnelMachine:liveTunnel.machine}:{}),hostId:description.host.id,name:description.host.name||'Bot Studio Node',expires:Date.now()+5*60*1000});
    return {ok:true,id,url,host:{id:description.host.id,name:description.host.name||'Bot Studio Node'},bots:description.bots.map(b=>({id:b.id,name:b.name,available:b.available===true,toolsEnabled:b.toolsEnabled===true}))};
  }
  async finish(request={}) {
    this.assertOpen();const review=this.reviews.get(request.reviewId);if(!review||review.expires<Date.now())fail('连接检查已过期，请重新测试','REVIEW_EXPIRED');
    if(!Array.isArray(request.botIds)||request.botIds.length<1||request.botIds.length>50)fail('请选择要连接的机器人');
    if(review.tunnelTarget){const tunnel=this.tunnelFor(review.tunnelTarget,review.tunnelRemotePort);if(!tunnel?.live||!sameOrigin(tunnel.url,review.url)||tunnel.machine!==review.tunnelMachine)fail('检查后的 SSH 隧道已断开或改变，请重新连接','TUNNEL_DISCONNECTED');}
    const description=await this.clientFactory(review).executionDescribe();
    if(!description.ok||description.host?.id!==review.hostId)fail('节点身份已变化，未保存配置','HOST_CHANGED');
    const selected=description.bots.filter(b=>request.botIds.includes(b.id));if(selected.length!==new Set(request.botIds).size||selected.some(b=>!b.available||!b.toolsEnabled))fail('选择的 Bot 目前不可执行');
    const result=await this.onConnect({...review,bots:selected});
    if(result.ok===false)fail(result.message);
    this.reviews.delete(request.reviewId);
    const tunnel=[...this.tunnels.values()].find(t=>t.live&&t.url===review.url);
    const saved=(this.saved.tunnels||[this.saved.tunnel].filter(Boolean)).filter(t=>t.hostId!==review.hostId);
    if(tunnel)saved.push({target:tunnel.target,remotePort:remotePortOf(tunnel.remotePort),url:review.url,hostId:review.hostId,nodeId:result.nodeId||review.hostId,machine:tunnel.machine});
    this.saved.tunnels=saved;delete this.saved.tunnel;this.save();
    return {ok:true,connected:true,url:review.url,host:description.host,bots:selected.map(b=>({id:b.id,name:b.name})),...result};
  }
  async cancel() {
    const active=this.active;if(!active)return {ok:true};
    if(active.job){
      // Cancellation is scoped to this installer job, never a generic remote command.
      const code="import pathlib,sys,json;r=json.load(sys.stdin);p=pathlib.Path('/var/lib/openbot-deploy')/(r['id']+'.cancel');p.parent.exists() and p.touch(mode=0o600);print('{}')";
      await this.run('/usr/bin/ssh',sshArgs(active.target,(active.root?'':'sudo -n ')+'python3 -c '+quote(code)),{input:JSON.stringify({id:active.job.id}),timeout:5000}).catch(()=>{});
    }
    active.controller.abort();return {ok:true,message:'已请求停止；已发生的安装保留，请重新检查服务器，不会自动重试'};
  }
  async restore() {
    const records=this.saved.tunnels||[this.saved.tunnel].filter(Boolean);
    for(const record of records){
      const nodes=this.config.nodeConfigs?.()||[{...this.config.nodeConfig(),id:undefined}];
      const node=nodes.find(n=>(record.nodeId?n.id===record.nodeId:true)&&n.url===record.url);
      if(!node)continue;
      try{
        const result=await this.startTunnel({target:record.target,remotePort:remotePortOf(record.remotePort)},record.machine||'missing');
        const saved=this.config.setNode({id:node.id,url:result.url,token:node.token});
        if(saved.ok===false)fail(saved.message);
        record.url=result.url;record.nodeId=node.id;record.remotePort=remotePortOf(record.remotePort);
        this.saved.tunnels=records;delete this.saved.tunnel;this.save();
      }catch{this.onProgress({phase:'tunnel-disconnected',status:'interrupted',target:record.target});}
    }
  }
  guard(url,nodeId){
    const records=this.saved.tunnels||[this.saved.tunnel].filter(Boolean);
    const node=nodeId?(this.config.nodeConfigs?.()||[]).find(n=>n.id===nodeId):null;
    const relevant=records.filter(r=>nodeId
      ? r.nodeId===nodeId || !r.nodeId&&(r.hostId&&node?.hostId?r.hostId===node.hostId:sameOrigin(r.url,url))
      : sameOrigin(r.url,url));
    const live=[...this.tunnels.values()].filter(t=>t.live&&sameOrigin(t.url,url));
    const failTunnel=()=>fail('SSH 隧道已断开或归属不匹配，请在连接云端中重新核查','TUNNEL_DISCONNECTED');
    if(relevant.length){
      if(relevant.length!==1||live.length!==1)return failTunnel();
      const record=relevant[0],tunnel=live[0];
      if(!sameOrigin(record.url,url)&&!(node?.hostId&&tunnel.hostId===node.hostId)||record.target!==tunnel.target||remotePortOf(record.remotePort)!==remotePortOf(tunnel.remotePort)||!record.machine||record.machine!==tunnel.machine||
          record.hostId&&tunnel.hostId&&record.hostId!==tunnel.hostId)return failTunnel();
    }else if(live.length){
      // A newly reviewed tunnel may connect before its durable record is saved.
      // Its verified Node identity must still match this selected credential.
      if(live.length!==1||!node?.hostId||live[0].hostId!==node.hostId)return failTunnel();
    }else if(records.some(r=>sameOrigin(r.url,url)))return failTunnel();
  }

  async close(){
    this.closed=true;await this.cancel();
    const owned=new Set([...this.tunnels.values(),this.tunnel].filter(Boolean));
    for(const tunnel of owned)tunnel.child.kill('SIGTERM');
    this.tunnels.clear();this.tunnel=null;
  }
}
module.exports={CloudOnboarding,targetOf,remotePortOf,tunnelKey,safeNodeUrl,sshArgs,runProcess,decode};
