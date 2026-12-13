'use strict';

const { digest, canonical, assertCompatible } = require('./desktop-plugin-contract');
const { identity } = require('./desktop-plugin-store');
const { launchDesktopPlugin } = require('./desktop-plugin-process');
const semver = require('semver');
const fail=(message,code='DESKTOP_PLUGIN_STATE')=>Object.assign(new Error(message),{code});

/** Single host-owned lifecycle coordinator. Public callers use a scoped adapter;
 * store, approval proofs, broker registry and instance handles stay in the host. */
function createDesktopPluginService({store,broker={},host={},launch=launchDesktopPlugin,authorize,
  processOptions={},onChanged=()=>{},assertUnreferenced=()=>{}}={}){
  if(!store||typeof authorize!=='function')throw fail('Store and host authorization are required');
  const instances=new Map(),blocked=new Map();let queue=Promise.resolve(),closed=false,closing=false,closePromise,service;
  const emit=()=>{try{onChanged();}catch{}};
  const serial=fn=>{const task=queue.then(()=>{if(closed||closing)throw fail('Plugin host is closed');return fn();});queue=task.catch(()=>{});return task;};
  function permitted(state,key){
    const record=state.releases[key];if(!record)return false;
    const m=record.release.manifest,c=state.catalogs[record.publisher+':'+record.channel]?.envelope.payload;
    return !!c&&(!c.minimumVersions[m.id]||!semver.lt(m.version,c.minimumVersions[m.id]))&&!c.revocations.some(r=>r.id===m.id&&r.version===m.version&&r.bundleSha256===record.release.artifact.bundleSha256);
  }
  function current(id,key,epoch){const state=store.view(),p=state.plugins[id];return !closed&&!closing&&!blocked.has(id)&&p?.enabled&&!p.safeMode&&!p.pending&&p.active===key&&p.epoch===epoch&&permitted(state,key);}
  function boot(record,epoch){
    const id=record.release.manifest.id,key=identity(record.release);
    return launch({...processOptions,record,epoch,broker,isCurrent:()=>current(id,key,epoch),onFailure:({error})=>{
      try{store.recordCrash(id,key,epoch,error.code||'process-exit');}catch{}
      emit();
    }});
  }
  async function stop(id){
    const entry=instances.get(id);if(!entry)return;
    try{await entry.worker.stop();if(instances.get(id)===entry)instances.delete(id);}
    catch(e){blocked.set(id,'Resource cleanup incomplete; restart the host after inspecting its plugin error');throw e;}
  }
  async function start(id){
    if(blocked.has(id))throw fail(blocked.get(id),'DESKTOP_PLUGIN_CLEANUP');
    const p=store.view().plugins[id];if(!p?.enabled||p.safeMode||p.pending||!p.active)return;
    await stop(id);
    const record=store.verify(p.active),worker=boot(record,p.epoch);instances.set(id,{key:p.active,worker});
    try{await worker.ready;}catch(e){try{await stop(id);}catch{}throw e;}
  }
  function selected(id,target){
    const state=store.view(),p=state.plugins[id];
    if(!p||p.pending)throw fail('Plugin version has not been admitted or is changing');
    const key=target==='previous'?p.previous:target;
    if(!key)throw fail('No previous plugin version');const record=store.verify(key);
    if(record.release.manifest.id!==id)throw fail('Plugin identity differs');
    return {state,p,key,record};
  }
  function proposal(id,target,{rollback=false}={}){
    if(typeof rollback!=='boolean')throw fail('Rollback selection must be explicit');
    const {state,p,key,record}=selected(id,target);
    return {pluginId:id,target:key,previous:p.active,revision:state.revision,digest:digest(record.release),capabilities:[...record.release.manifest.capabilities],rollback};
  }
  return service=Object.freeze({
    // Host adapters only: this verified generation must never cross renderer IPC.
    binding(id){
      const p=store.view().plugins[id];
      if(!p?.active||!current(id,p.active,p.epoch)||instances.get(id)?.worker.status().phase!=='ready')throw fail('Plugin is disabled','DESKTOP_PLUGIN_DISABLED');
      const record=store.verify(p.active);
      return {pluginId:id,epoch:p.epoch,releaseDigest:digest(record.release),record};
    },
    list(){
      const state=store.view();
      return {revision:state.revision,plugins:Object.entries(state.plugins).map(([id,p])=>{
        const installed=p.active&&state.releases[p.active].release,available=[];
        for(const catalog of Object.values(state.catalogs))if(catalog.envelope.payload.expiresAt>Date.now())for(const r of catalog.envelope.payload.releases)if(r.manifest.id===id){try{assertCompatible(r.manifest,host);available.push({version:r.manifest.version,digest:digest(r)});}catch{}}
        return {id,installed:installed?.manifest.version||null,previous:p.previous?state.releases[p.previous].release.manifest.version:null,enabled:p.enabled,safeMode:p.safeMode,
          runtime:instances.get(id)?.worker.status()||null,error:blocked.get(id)||(p.active&&!permitted(state,p.active)?'Installed version was revoked by its publisher':null),available,changing:!!p.pending};
      })};
    },
    contributions(){const state=store.view();return Object.entries(state.plugins).flatMap(([id,p])=>{
      if(!p.active||!current(id,p.active,p.epoch)||instances.get(id)?.worker.status().phase!=='ready')return [];
      return Object.entries(state.releases[p.active].release.manifest.contributions).flatMap(([kind,items])=>items.map(item=>({pluginId:id,kind,...item})));
    });},
    acceptCatalog:envelope=>serial(async()=>{
      const result=store.acceptCatalog(envelope),state=store.view();
      // Revocation fences broker calls immediately; then close affected native
      // resources. Other publishers/plugins continue without interruption.
      try{for(const [id,p]of Object.entries(state.plugins))if(p.active&&!permitted(state,p.active))await stop(id);}finally{emit();}return result;
    }),
    admit:input=>serial(async()=>{const r=await store.admit(input);emit();return {id:r.release.manifest.id,target:identity(r.release),version:r.release.manifest.version};}),
    proposal,
    activate(request,{enabled,approval,signal,guard}={}){request=JSON.parse(canonical(request));return serial(async()=>{
      const check=()=>{signal?.throwIfAborted();guard?.();};
      check();
      const {pluginId:id,target,rollback}=request||{};
      if(canonical(proposal(id,target,{rollback}))!==canonical(request))throw fail('Update proposal changed','DESKTOP_PLUGIN_APPROVAL');
      if(typeof enabled!=='boolean'||!await authorize({kind:'activate',proposal:JSON.parse(canonical(request)),enabled},approval))throw fail('Plugin update was not approved','DESKTOP_PLUGIN_APPROVAL');
      check();
      const {p,record}=selected(id,target),old=instances.get(id);
      // Do not interrupt an active recording/terminal behind a generic Update
      // click. Stop/disable is a separate explicit operation, then update.
      if(old&&(old.worker.status().pending||old.worker.status().activeResources))throw fail('Stop this plugin’s active work before updating','DESKTOP_PLUGIN_BUSY');
      const j=store.begin(id,target,{expectedRevision:request.revision,approvedDigest:request.digest,capabilities:request.capabilities,rollback});
      let staged;
      try{
        staged=boot(record,j.epoch);await staged.ready;
        check();
        await stop(id);
        check();
        if(closing||staged.status().phase!=='ready')throw fail('Activation stopped before commit');
        store.commit(id,j.nonce,{enabled});
        // Preparation only proves health. No user command runs until the durable
        // transaction is complete and the epoch fence admits the new worker.
        if(!enabled){await staged.stop();staged=null;}
        store.finish(id,j.nonce);
        if(staged)instances.set(id,{key:target,worker:staged});emit();return service.list();
      }catch(error){
        if(staged)try{await staged.stop();}catch(e){blocked.set(id,'Candidate cleanup failed');error=new AggregateError([error,e],'Activation and cleanup failed');}
        try{store.abort(id,j.nonce,error.code||'activation-failed');}catch(e){blocked.set(id,'Update journal requires recovery');throw new AggregateError([error,e],'Plugin activation was not recovered');}
        // Restore only the old idle runtime, never replay a prior invocation.
        if(p.enabled&&!blocked.has(id))try{await start(id);}catch(e){error=new AggregateError([error,e],'Previous plugin could not restart');}
        emit();throw error;
      }
    });},
    setEnabled(id,enabled,{approval,signal,guard}={}){return serial(async()=>{
      const check=()=>{signal?.throwIfAborted();guard?.();};check();
      const p=store.view().plugins[id];if(!p?.active)throw fail('Plugin is not installed');
      const request={kind:enabled?'enable':'disable',pluginId:id,revision:store.view().revision,target:p.active};
      if(!await authorize(request,approval))throw fail('Plugin state change was not approved','DESKTOP_PLUGIN_APPROVAL');
      check();
      // Repeated Enable must not restart a healthy worker or close its live PTY.
      if(enabled&&p.enabled&&!p.safeMode&&instances.get(id)?.worker.status().phase==='ready')return service.list();
      store.setEnabled(id,enabled);
      try{enabled?await start(id):await stop(id);}finally{emit();}return service.list();
    });},
    uninstall(id,{approval,signal,guard}={}){return serial(async()=>{
      const check=()=>{signal?.throwIfAborted();guard?.();};check();
      const state=store.view(),p=state.plugins[id];if(!p?.active)throw fail('Plugin is not installed');
      if(!await authorize({kind:'uninstall',pluginId:id,revision:state.revision,target:p.active},approval))throw fail('Plugin removal was not approved','DESKTOP_PLUGIN_APPROVAL');
      check();
      if(store.view().revision!==state.revision)throw fail('Plugin removal approval became stale','DESKTOP_PLUGIN_APPROVAL');
      // Do not yield between the live reference/busy check and the epoch fence.
      assertUnreferenced(id);
      const runtime=instances.get(id)?.worker.status();
      if(runtime?.pending||runtime?.activeResources)throw fail('请先结束此插件的运行任务，再卸载。','DESKTOP_PLUGIN_BUSY');
      store.setEnabled(id,false);
      try{await stop(id);store.uninstall(id,store.view().revision);}finally{emit();}return service.list();
    });},
    startEnabled(){return serial(async()=>{
      const results=[];for(const [id,p]of Object.entries(store.view().plugins)){if(p.enabled&&!p.safeMode)try{await start(id);results.push({id,started:true});}catch(e){results.push({id,started:false,code:e.code||'DESKTOP_PLUGIN_FAILED'});}}
      emit();return results;
    });},
    async invoke(id,contribution,input,context){
      if(closed||closing||blocked.has(id))throw fail('Plugin host is unavailable');
      const entry=instances.get(id);if(!entry)throw fail('Plugin is disabled','DESKTOP_PLUGIN_DISABLED');
      return entry.worker.invoke(contribution,input,context);
    },
    async close(){
      if(closed)return;if(closePromise)return closePromise;closing=true;
      closePromise=(async()=>{await queue;
        const results=await Promise.allSettled([...instances.keys()].map(stop));
        if(results.some(r=>r.status==='rejected'))throw new AggregateError(results.filter(r=>r.status==='rejected').map(r=>r.reason),'Plugin host cleanup incomplete');
        await store.close();closed=true;
      })();try{return await closePromise;}finally{closePromise=null;}
    }
  });
}
module.exports={createDesktopPluginService};
