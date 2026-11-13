'use strict';

const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const semver=require('semver');
const {canonical,digest,assertCompatible,HOST_API_VERSION}=require('./desktop-plugin-contract');
const {openDesktopPluginStore,identity}=require('./desktop-plugin-store');
const {createDesktopPluginService}=require('./desktop-plugin-service');
const {createDesktopPluginDownloads}=require('./desktop-plugin-download');
const failure=(message,code='DESKTOP_PLUGIN_STATE')=>Object.assign(new Error(message),{code});
const copy=value=>JSON.parse(canonical(value));
const ACTIONS=['install','update','rollback','enable','disable','uninstall'];

/** One lifecycle API for native UI and already-authorized host tool adapters.
 * prepare() stages bytes only. commit() consumes an exact short-lived proposal;
 * callers expose commit only to their trusted explicit approval surface. */
async function createDesktopPluginManager({home,trust,broker,fetch,host={osVersion:os.release()},legacy={},assertOpen=()=>{},assertUnreferenced=()=>{},onChanged=()=>{},processOptions={}}={}){
  if(!path.isAbsolute(home||'')||!trust||!Array.isArray(trust.keys)||!Array.isArray(trust.catalogs))throw failure('Invalid plugin manager configuration');
  trust=copy(trust);
  const approvals=new Map(),downloads=new Map(),network=new Set();let queue=Promise.resolve(),closed=false,closing=false,closePromise,refreshError=null,service,manager;
  const emit=()=>{try{onChanged();}catch{}};
  const serial=fn=>{const task=queue.then(()=>{assertOpen();if(closed||closing)throw failure('Plugin manager closed');return fn();});queue=task.catch(()=>{});return task;};
  const transports=new Map(trust.catalogs.map(c=>{
    const key=trust.keys.find(k=>k.publisher===c.publisher&&k.channels.includes(c.channel));
    if(!key)throw failure('Catalog publisher is not trusted');
    const origins=[...new Set([...key.artifactOrigins,new URL(c.url).origin])];
    return [c.publisher+':'+c.channel,createDesktopPluginDownloads({fetch,origins})];
  }));
  const store=await openDesktopPluginStore({home,keys:trust.keys,host});
  service=createDesktopPluginService({store,broker,host,onChanged:emit,processOptions,assertUnreferenced,authorize:async(request,token)=>{
    const approval=approvals.get(token);
    if(!approval||!approval.committing||approval.expiresAt<Date.now()||approval.requestDigest!==digest(request))return false;
    // One operation only, even if another caller knows the UI nonce.
    approvals.delete(token);assertOpen();return true;
  }});
  function releases(id){
    const state=store.view(),found=[];
    for(const c of Object.values(state.catalogs)){
      const p=c.envelope.payload;if(p.expiresAt<=Date.now())continue;
      for(const r of p.releases)if(r.manifest.id===id){
        try{assertCompatible(r.manifest,host);}catch{continue;}
        if(p.minimumVersions[id]&&semver.lt(r.manifest.version,p.minimumVersions[id])||p.revocations.some(x=>x.id===id&&x.version===r.manifest.version&&x.bundleSha256===r.artifact.bundleSha256))continue;
        found.push({release:r,publisher:p.publisher,channel:p.channel});
      }
    }
    found.sort((a,b)=>semver.rcompare(a.release.manifest.version,b.release.manifest.version));return found;
  }
  function selected(id,version){
    const found=releases(id).filter(r=>!version||r.release.manifest.version===version);
    if(!found.length)throw failure('没有可用的兼容签名版本；请先检查插件更新。','DESKTOP_PLUGIN_UNAVAILABLE');
    if(found.some(r=>r.publisher!==found[0].publisher))throw failure('Plugin publisher is ambiguous');
    return found[0];
  }
  async function refresh(signal){
    const results=[],controller=new AbortController();network.add(controller);
    const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    try{
    for(const c of trust.catalogs){
      assertOpen();if(closing)throw failure('Plugin manager is closing');combined.throwIfAborted();try{
        const envelope=await transports.get(c.publisher+':'+c.channel).catalog(c.url,{signal:combined});
        combined.throwIfAborted();assertOpen();
        if(envelope?.payload?.publisher!==c.publisher||envelope?.payload?.channel!==c.channel)throw failure('Catalog endpoint changed publisher');
        await service.acceptCatalog(envelope);results.push({publisher:c.publisher,ok:true});
      }catch(e){combined.throwIfAborted();results.push({publisher:c.publisher,ok:false,message:e.message});}
    }
    refreshError=results.find(r=>!r.ok)?.message||null;emit();return results;
    }finally{network.delete(controller);}
  }
  function rows(){
    const state=store.view(),current=new Map(service.list().plugins.map(p=>[p.id,p]));
    const ids=new Set([...current.keys(),...trust.keys.flatMap(k=>k.pluginIds)]);
    for(const c of Object.values(state.catalogs))for(const r of c.envelope.payload.releases)ids.add(r.manifest.id);
    return [...ids].map(id=>{
      const p=current.get(id),s=state.plugins[id],installed=s?.active&&state.releases[s.active].release.manifest,candidates=releases(id),available=candidates[0]?.release.manifest;
      const d=downloads.get(id);
      return {id,name:installed?.name||available?.name||id,installed:!!p?.installed,version:p?.installed||null,availableVersion:available?.version||null,
        previousVersion:p?.previous||null,enabled:!!p?.enabled&&p.runtime?.phase==='ready',enabledIntent:!!p?.enabled,safeMode:!!p?.safeMode,
        capabilities:installed?.capabilities||available?.capabilities||[],busy:!!(p?.runtime?.pending||p?.runtime?.activeResources),
        changing:!!p?.changing||!!d,state:d?'downloading':p?.safeMode?'safe-mode':p?.enabled&&p.runtime?.phase==='ready'?'enabled':p?.installed?'installed':'not-installed',
        updateAvailable:!!available&&!!p?.installed&&semver.gt(available.version,p.installed),error:p?.error||d?.error||null,
        bytes:0,totalBytes:d?.bytes||0,legacy:!p?.installed&&legacy[id]?copy(legacy[id]):null};
    });
  }
  function prune(){for(const [id,p]of approvals)if(p.expiresAt<Date.now())approvals.delete(id);if(approvals.size>=32)throw failure('Too many pending plugin proposals');}
  async function prepare(id,action,{version,sourcePath,enabled,signal}={}){
    if(typeof id!=='string'||!ACTIONS.includes(action)||version!==undefined&&typeof version!=='string'||enabled!==undefined&&typeof enabled!=='boolean')throw failure('Invalid plugin action');
    const download=['install','update'].includes(action)?new AbortController():null;
    if(download){signal=signal?AbortSignal.any([signal,download.signal]):download.signal;downloads.set(id,{controller:download,bytes:0});emit();}
    try{
    signal?.throwIfAborted();prune();let p=store.view().plugins[id],request;
    if(['install','update'].includes(action)){
      if(!releases(id).length)await refresh(signal);
      const selection=selected(id,version),release=selection.release;
      if(action==='install'&&p?.active||action==='update'&&!p?.active)throw failure('Plugin installation state changed');
      if(action==='update'&&!semver.gt(release.manifest.version,store.view().releases[p.active].release.manifest.version))throw failure('No newer compatible plugin version');
      const combined=signal;downloads.set(id,{controller:download,bytes:release.artifact.bytes});emit();let artifact;
      try{
        const key=identity(release);
        if(!store.view().releases[key]){
          if(!sourcePath)artifact=await transports.get(selection.publisher+':'+selection.channel).artifact(release,home,{signal:combined});
          assertOpen();combined.throwIfAborted();await service.admit({publisher:selection.publisher,channel:selection.channel,id,version:release.manifest.version,sourcePath:sourcePath||artifact.file});
        }
        request={kind:'activate',proposal:service.proposal(id,key),enabled:enabled??!!p?.enabled};
      }finally{artifact?.remove();}
    }else if(action==='rollback'){
      request={kind:'activate',proposal:service.proposal(id,'previous',{rollback:true}),enabled:enabled??!!p?.enabled};
    }else{
      if(!p?.active)throw failure('Plugin is not installed');
      request={kind:action,pluginId:id,revision:store.view().revision,target:p.active};
    }
    signal?.throwIfAborted();const token=crypto.randomUUID(),expiresAt=Date.now()+300000;
    const target=request.proposal?.target||request.target,release=store.view().releases[target].release;
    const display={token,expiresAt,pluginId:id,action,name:release.manifest.name,version:release.manifest.version,releaseDigest:digest(release),capabilities:release.manifest.capabilities,
      enabled:request.enabled??action==='enable',previousVersion:p?.active?store.view().releases[p.active].release.manifest.version:null};
    approvals.set(token,{request:copy(request),requestDigest:digest(request),expiresAt,committing:false});return display;
    }finally{if(download){downloads.delete(id);emit();}}
  }
  return manager=Object.freeze({
    service,
    list:()=>({hostApi:host.api||HOST_API_VERSION,revision:store.view().revision,plugins:rows(),refreshError}),
    status:id=>rows().find(p=>p.id===id)||null,
    refresh:()=>serial(()=>refresh()),
    prepare:(id,action,options)=>serial(()=>prepare(id,action,options)),
    commit:(token,{signal,guard}={})=>serial(async()=>{
      const pending=approvals.get(token);if(!pending||pending.expiresAt<Date.now()||pending.committing)throw failure('Plugin approval expired','DESKTOP_PLUGIN_APPROVAL');
      pending.committing=true;const r=pending.request;
      try{
        signal?.throwIfAborted();guard?.();
        if(r.kind==='activate')await service.activate(r.proposal,{enabled:r.enabled,approval:token,signal,guard});
        else if(r.kind==='uninstall')await service.uninstall(r.pluginId,{approval:token,signal,guard});
        else await service.setEnabled(r.pluginId,r.kind==='enable',{approval:token,signal,guard});
        return manager.list();
      }finally{approvals.delete(token);emit();}
    }),
    discard(token){approvals.delete(token);},
    cancelDownload(id){downloads.get(id)?.controller.abort(failure('Plugin download cancelled','DESKTOP_PLUGIN_CANCELLED'));},
    start:()=>serial(()=>service.startEnabled()),
    busy:()=>!closed&&(network.size>0||downloads.size>0||rows().some(p=>p.busy||p.changing)),
    async close(){
      if(closed)return;if(closePromise)return closePromise;closing=true;approvals.clear();for(const d of downloads.values())d.controller.abort();for(const c of network)c.abort();
      closePromise=(async()=>{await queue;await service.close();closed=true;})();
      try{return await closePromise;}finally{closePromise=null;}
    }
  });
}
module.exports={createDesktopPluginManager};
