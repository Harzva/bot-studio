'use strict';

const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {canonical,validateValue}=require('./desktop-plugin-contract');
const {inputs,outputs,capabilities}=require('./desktop-plugin-capture-protocol');
const {createNativeCapture}=require('./desktop-native/capture.cjs');
const {startDesktopNodeHelper}=require('./desktop-plugin-helper');
const PLUGIN='desktop-capture';
const fail=message=>Object.assign(new Error(message),{code:'DESKTOP_PLUGIN_CAPTURE_SCOPE'});
const same=(a,b)=>a.pluginId===b.pluginId&&a.epoch===b.epoch&&a.releaseDigest===b.releaseDigest;
const snapshot=value=>JSON.parse(canonical(value));

function validateExport(request,result){
  if(result?.status!=='completed'||result.source!==request.source||result.output!==path.join(request.outputDir,'film.mp4')||
    result.captions!==path.join(request.outputDir,'captions.srt')||result.narration!==path.join(request.outputDir,'narration.wav')||
    canonical(result.binding)!==canonical(request.binding??null)||canonical(result.segments)!==canonical(request.segments)||
    result.voice!==request.voice||result.rate!==(request.rate??180)||! /^[a-f0-9]{64}$/.test(result.outputSha256)||! /^[a-f0-9]{64}$/.test(result.sourceSha256))throw fail('Narration output differs from the host job');
  const parent=fs.lstatSync(request.outputDir);
  if(!parent.isDirectory()||parent.isSymbolicLink()||parent.uid!==process.getuid()||(parent.mode&0o077)||fs.realpathSync(request.outputDir)!==request.outputDir)throw fail('Narration directory changed');
  for(const file of [result.output,result.captions,result.narration]){
    const s=fs.lstatSync(file);
    if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o022)||s.size<=0||s.size>2000000000)throw fail('Narration output is not a private ordinary file');
  }
  // Existing AppDemo publication re-hashes the completed files and copies with
  // O_NOFOLLOW. No media parser or imported plugin JS is run in the host here.
  return result;
}

/** Host-only compatibility facade. Jobs contain actual windows, native results,
 * approved output locations and guards; IPC receives only declared JSON. */
function createDesktopCaptureHost({getService,resolveBot,nativeOptions={},createNative=createNativeCapture,startHelper=startDesktopNodeHelper,execPath=process.execPath}={}){
  if(typeof getService!=='function'||typeof resolveBot!=='function')throw new TypeError('Host service and BOT resolver required');
  const jobs=new Map(),generations=new Map();
  const binding=()=>getService().binding(PLUGIN);
  function generation(b){
    const key=b.epoch+':'+b.releaseDigest;
    if(!generations.has(key))generations.set(key,{key,binding:b,native:createNative({...nativeOptions,record:b.record}),registered:false});
    return generations.get(key);
  }
  function check(b,botId){
    if(typeof botId!=='string'||!botId||!resolveBot(botId)||!same(binding(),b))throw fail('Capture BOT or package generation changed');
  }
  async function call(operation,input,options,run){
    const {botId,guard,signal}=options||{};
    if(typeof guard!=='function')throw fail('Capture requires a current host approval guard');
    const b=binding(),id=crypto.randomUUID(),life=new AbortController();
    const abortSignal=signal?AbortSignal.any([signal,life.signal]):life.signal;
    const job={b,botId,operation,input:snapshot(input),state:'new',result:undefined,pending:null,life,signal:abortSignal,run};
    job.fence=()=>{if(abortSignal.aborted)throw fail('Capture job cancelled');check(b,botId);};
    job.guard=async()=>{job.fence();await guard();job.fence();};
    await job.guard();jobs.set(id,job);
    let delivered=false;
    try{
      const workerResult=await getService().invoke(PLUGIN,'capture.'+operation,job.input,{scope:{botId,jobId:id},capabilities:[capabilities[operation]],signal:abortSignal,timeoutMs:operation==='narrate'?300000:operation==='voices'?45000:30000,guard:job.fence});
      await job.guard();
      if(job.state!=='done')throw fail('Plugin returned without completing its host operation');
      const response=validateValue(outputs[operation],workerResult);
      if(operation==='applications'){
        const original=new Map(job.result.applications.map(a=>[a.targetId,canonical(a)])),seen=new Set();
        if(response.ok!==job.result.ok||response.applications.some(a=>seen.has(a.targetId)||!original.has(a.targetId)||original.get(a.targetId)!==canonical(a)||(seen.add(a.targetId),false)))throw fail('Plugin invented or changed an application');
        delivered=true;return response;
      }
      delivered=true;return job.result;
    }finally{
      jobs.delete(id);
      if(!delivered){life.abort();await job.pending?.catch(()=>{});if(operation==='record'&&job.result)await job.result.cancel();}
    }
  }
  const broker=Object.fromEntries(Object.keys(inputs).map(operation=>['capture.'+operation,{
    capability:capabilities[operation],input:inputs[operation],output:outputs[operation],async invoke(input,ctx){
      ctx.assertCurrent();const job=jobs.get(ctx.scope.jobId);
      if(!job||job.state!=='new'||ctx.pluginId!==PLUGIN||ctx.scope.botId!==job.botId||ctx.contributionId!=='capture.'+operation||ctx.releaseDigest!==job.b.releaseDigest||ctx.epoch!==job.b.epoch||job.operation!==operation)throw fail('Capture job is absent, consumed or belongs to another call');
      // Consume before any await. Two concurrent requests cannot use one grant.
      const expected=operation==='applications'?{}:job.input;
      if(canonical(input)!==canonical(expected))throw fail('Plugin changed the authorized operation');
      job.state='running';
      job.pending=(async()=>{
        await job.guard();ctx.assertCurrent();const g=generation(job.b);
        if(!g.registered){
          g.registered=true;
          ctx.own(async()=>{await g.native.close();generations.delete(g.key);},{busy:()=>g.native.busy});
        }
        const live=async()=>{await job.guard();};
        // The native recorder keeps this host guard after the short start call
        // returns. It must not depend on the worker's completed IPC call id.
        job.result=await job.run(g.native,{signal:job.signal,guard:live},ctx,job.b);
        await live();ctx.assertCurrent();job.state='done';
        return operation==='applications'?validateValue(outputs.applications,job.result):{completed:true};
      })();
      return job.pending;
    }
  }]));
  const native=()=>generation(binding()).native;
  const facade={
    broker,
    get busy(){return [...generations.values()].some(g=>g.native.busy)||jobs.size>0;},
    capture:{
      status:()=>native().capture.status(),
      listApplications(options={}){const input=options.query===undefined?{}:{query:options.query};return call('applications',input,options,(n,o)=>n.capture.listApplications(o));},
      capture(source,options={}){const {targetId}=options;return call('screenshot',{source,...(targetId!==undefined?{targetId}:{})},options,(n,o)=>n.capture.capture(source,{...o,...(targetId!==undefined?{targetId}:{})}));},
      // Internal identity resolution only; no worker receives this capability.
      resolveRecordingTarget:(id,options)=>native().capture.resolveRecordingTarget(id,options),
      resolveOwnedWindow:(window,options)=>native().capture.resolveOwnedWindow(window,options)
    },
    captureSelf(window,options){return call('screenshot',{source:'app'},options,(n,o)=>n.captureSelf(window,o));},
    recording:{
      status:()=>native().recording.status(),
      get active(){return [...generations.values()].some(g=>g.native.recording.active);},
      get blocked(){return [...generations.values()].some(g=>g.native.recording.blocked);},
      start(options={}){
        const {source,targetId,audioMode='system-and-microphone',maxDurationSeconds=180}=options;
        const input={source,...(targetId!==undefined?{targetId}:{}),audioMode,maxDurationSeconds};
        return call('record',input,options,(n,o)=>n.recording.start({...options,...o,...input}));
      },
      startOwnedWindow(window,options={}){
        const {audioMode='system-and-microphone',maxDurationSeconds=180,botId,...rest}=options;
        return call('record',{source:'application',audioMode,maxDurationSeconds},options,(n,o)=>n.recording.startOwnedWindow(window,{...rest,...o,audioMode,maxDurationSeconds}));
      }
    },
    async demoRuntime(options){
      const b=binding();
      const result=await call('demo-prepare',{},options,(n)=>n.loadDemoComponents());
      const guard=()=>{check(b,options.botId);if(options.signal?.aborted)throw fail('Demo cancelled');};
      return {capture:facade.capture,helperPath:result.helperPath,guard,components:{...result.components,
        discoverTools:({signal}={})=>call('voices',{}, {...options,signal:signal||options.signal},async(n,o,ctx,b)=>{
          const value=await startHelper({record:b.record,id:'narration',input:{schema:1,operation:'voices',request:null},signal:o.signal,guard,own:ctx.own,timeoutMs:40000,execPath}).done;
          if(!Array.isArray(value?.voices)||value.voices.length>1000||value.voices.some(v=>typeof v!=='string'||v.length>100))throw fail('Invalid voice inventory');return value;
        }),
        exportNarration:(request,{signal}={})=>{
          const frozen=snapshot(request);
          return call('narrate',{}, {...options,signal:signal||options.signal},async(n,o,ctx,b)=>{
            const result=await startHelper({record:b.record,id:'narration',input:{schema:1,operation:'narrate',request:frozen},signal:o.signal,guard,own:ctx.own,execPath}).done;
            return validateExport(frozen,result);
          });
        }
      }};
    },
    async close(){
      for(const job of jobs.values())job.life.abort();
      const results=await Promise.allSettled([...generations.values()].map(g=>g.native.close()));
      const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(errors.length)throw new AggregateError(errors,'Capture cleanup incomplete');generations.clear();
    }
  };
  return facade;
}
module.exports={createDesktopCaptureHost,validateExport};
