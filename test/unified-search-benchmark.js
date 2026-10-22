#!/usr/bin/env node
'use strict';
// Creates ONLY owned synthetic corpora. Keeps raw files and every timing sample
// beside its receipt. This measures service latency, never renderer latency.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {UnifiedFileService}=require('../src/unified-file-service');
const stress=process.argv.includes('--stress'),count=stress?100000:10000,bytesPerFile=50000;
const outputArg=process.argv.indexOf('--out');
if(outputArg<0||!process.argv[outputArg+1])throw new Error('--out NEW_OWNED_DIRECTORY is required');
const output=path.resolve(process.argv[outputArg+1]);
if(fs.existsSync(output))throw new Error('Output must be new; never overwrite previous evidence');
fs.mkdirSync(output,{recursive:true,mode:0o700});
const actualOutput=fs.realpathSync(output),reuseAt=process.argv.indexOf('--reuse-corpus'),reuse=reuseAt>=0?fs.realpathSync(process.argv[reuseAt+1]):null;
let reusedDataset;
if(reuse){const parent=path.dirname(reuse);reusedDataset=JSON.parse(fs.readFileSync(path.join(parent,'dataset.json')));const report=JSON.parse(fs.readFileSync(path.join(parent,'receipt.json')));if(path.basename(reuse)!=='corpus'||reusedDataset.count!==count||reusedDataset.totalBytes!==count*bytesPerFile||report.scope!=='service-only')throw new Error('Only a matching owned benchmark corpus may be reused');}
const root=reuse||path.join(actualOutput,'corpus'),dir=path.join(actualOutput,'index');if(!reuse)fs.mkdirSync(root);
const raw=[],receipt={schema:1,kind:stress?'stress':'standard',scope:'service-only',count,bytesPerFile,totalBytes:count*bytesPerFile,
  device:{platform:process.platform,arch:process.arch,node:process.version,cpus:os.cpus().map(c=>c.model),totalMemory:os.totalmem()},
  rules:{text:'UTF-8',knownHitFiles:100,duplicateNameFiles:20,duplicateBasenameCount:2,queryCountPerPhase:200,symlinks:'not followed',maxTextBytes:8*1024*1024},
  thresholds:{nameP95Ms:150,contentP95Ms:500,noHitP95Ms:500,indexMs:60000,restartReadyMs:5000,restartFirstContentMs:2000,updateP95Ms:2000,cancelVisibleMs:100,cancelWorkMs:2000,workerExtraRssBytes:512*1024*1024},
  source:Object.fromEntries(['src/unified-file-service.js','src/unified-search-worker.js', 'test/unified-search-benchmark.js'].map(name=>[name,crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'..',name))).digest('hex')])),startedAt:new Date().toISOString()};
const write=(name,value)=>fs.writeFileSync(path.join(actualOutput,name),JSON.stringify(value,null,2)+'\n',{mode:0o600});
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.min(values.length-1,Math.ceil(values.length*p)-1)];
const stats=rows=>({n:rows.length,p50:percentile(rows,.5),p95:percentile(rows,.95),maximum:Math.max(...rows)});
const binding={id:'benchmark-root',spaceId:'owned-benchmark',hostId:'local',path:root,revision:1,status:'online',worktree:stress?'stress-fixture':'standard-fixture'};
const scope={spaceId:binding.spaceId,rootId:binding.id,scopeRevision:1};
let service,peakRss=process.memoryUsage().rss,baselineRss=peakRss;
const config={dir,authorizeRoot:async(spaceId,id)=>spaceId===binding.spaceId&&id===binding.id?binding:null,watch:true,
  onChanged:event=>{if(event.rssBytes)peakRss=Math.max(peakRss,event.rssBytes);}};
const filenames=[],corpusAdjustments=[];
async function query(query,kind='content',extra={}) {
  const t=performance.now();const result=await service.search({...scope,rootIds:[binding.id],queryId:'bench-'+crypto.randomUUID(),query,kind,...extra});
  return {ms:performance.now()-t,result};
}
async function main(){
  const generated=performance.now();
  const fill=Buffer.from('Owned synthetic module source: const value = calculate(index); return value; 文本目录 搜索验证\n');
  const body=Buffer.alloc(bytesPerFile,32);for(let i=0;i+fill.length<body.length;i+=fill.length)fill.copy(body,i);
  for(let i=0;i<count;i++){
    const duplicateOrdinal=(count-1-i)/100,duplicate=Number.isInteger(duplicateOrdinal)&&duplicateOrdinal>=0&&duplicateOrdinal<20;
    const name=path.join('项目-'+Math.floor(i/1000),'deep','layer-'+Math.floor(i/100),duplicate?'同名-'+duplicateOrdinal%2+'.txt':'文件-'+i+'.txt');const filename=path.join(root,name);
    if(reuse&&!fs.existsSync(filename)){
      const oldName=reusedDataset.files[i];if(typeof oldName!=='string'||path.isAbsolute(oldName)||oldName.split(/[\\/]/).some(part=>part==='..'||!part))throw new Error('Unsafe prior corpus manifest');
      const oldFile=path.join(root,oldName),oldStat=fs.lstatSync(oldFile);if(!oldStat.isFile()||oldStat.isSymbolicLink()||oldStat.size!==bytesPerFile||!duplicate)throw new Error('Unexpected prior corpus difference');
      fs.renameSync(oldFile,filename);corpusAdjustments.push({fileOrdinal:i,from:oldName,to:name,bytes:oldStat.size,reason:'Required duplicate basename fixture; content unchanged'});
    }
    fs.mkdirSync(path.dirname(filename),{recursive:true});const content=Buffer.from(body);
    const prefix='File '+i+'\n'+(i<100?'UWHIT_'+String(i).padStart(4,'0')+' 证据命中_'+String(i).padStart(4,'0')+'\n':'');Buffer.from(prefix).copy(content);
    if(!reuse||i<10)fs.writeFileSync(filename,content);else if(fs.lstatSync(filename).isSymbolicLink()||fs.statSync(filename).size!==bytesPerFile)throw new Error('Reused corpus changed unexpectedly');filenames.push(name);
    if(i%1000===0){const volume=fs.statfsSync(actualOutput);if(volume.bavail*volume.bsize<2*1024**3)throw new Error('Stopped to preserve 2GiB free disk safety margin');}
  }
  receipt.generationMs=performance.now()-generated;write('dataset.json',{corpusPath:root,reused:!!reuse,count,bytesPerFile,totalBytes:count*bytesPerFile,files:filenames,knownHits:filenames.slice(0,100),duplicateBasenames:['同名-0.txt','同名-1.txt'],duplicateNameFiles:20});write('corpus-adjustments.json',corpusAdjustments);
  console.log('Generated '+count+' files / '+receipt.totalBytes+' bytes');
  const ready=performance.now();service=new UnifiedFileService(config);await service.ready();receipt.initialReadyMs=performance.now()-ready;
  const cpu=process.cpuUsage(),indexStarted=performance.now();await service.startIndex(scope);receipt.indexMs=performance.now()-indexStarted;receipt.indexCpuMicros=process.cpuUsage(cpu);
  console.log('Indexed in '+receipt.indexMs.toFixed(1)+' ms');
  for(const phase of ['cold-distinct','warm-repeat'])for(let i=0;i<200;i++){
    const hit=i%2===0,number=Math.floor(i/2),needle=hit?'UWHIT_'+String(number).padStart(4,'0'):'ABSENT_UNIFIED_'+String(number).padStart(4,'0');
    const measured=await query(needle);
    if(hit?measured.result.items.length!==1:measured.result.items.length!==0||!measured.result.complete)throw new Error('Incorrect content query '+needle);
    raw.push({phase,kind:hit?'content-hit':'content-nohit',query:needle,ms:measured.ms,count:measured.result.items.length,complete:measured.result.complete});
    const name=await query('文件-'+number+'.txt','name');if(name.result.items.length!==1)throw new Error('Incorrect name query');
    raw.push({phase,kind:'name',query:'文件-'+number+'.txt',ms:name.ms,count:name.result.items.length});
  }
  receipt.latency={};for(const phase of ['cold-distinct','warm-repeat'])for(const kind of ['content-hit','content-nohit','name'])receipt.latency[phase+'/'+kind]=stats(raw.filter(r=>r.phase===phase&&r.kind===kind).map(r=>r.ms));
  await service.close();const restart=performance.now();service=new UnifiedFileService(config);await service.ready();receipt.restartReadyMs=performance.now()-restart;
  receipt.restartFirstContentMs=(await query('UWHIT_0000')).ms;
  const updates=[];
  for(let i=0;i<10;i++){
    const begin=performance.now(),needle='UPDATE_MARKER_'+i;fs.writeFileSync(path.join(root,filenames[i]),needle+'\n');
    let found=false;while(performance.now()-begin<4000){await new Promise(r=>setTimeout(r,25));if((await query(needle)).result.items.length){found=true;break;}}
    updates.push({i,ms:performance.now()-begin,found});
  }
  receipt.update=stats(updates.map(u=>u.ms));receipt.updateAllFound=updates.every(u=>u.found);write('update-samples.json',updates);
  const cancellationId='cancel-benchmark',started=performance.now(),pending=service.search({...scope,rootIds:[binding.id],queryId:cancellationId,query:'unlikely',kind:'name'});
  service.cancel(cancellationId);receipt.cancelVisibleMs=performance.now()-started;
  try{await pending;throw new Error('cancel failed');}catch(error){if(error.code!=='CANCELLED')throw error;}
  receipt.cancelWorkMs=performance.now()-started;
  receipt.coverage=(await service.status(scope)).coverage;peakRss=Math.max(peakRss,(await service.status(scope)).rssBytes);
  receipt.peakProcessRssBytes=peakRss;receipt.baselineProcessRssBytes=baselineRss;receipt.workerExtraRssUpperBound=peakRss-baselineRss;
  await service.close();service=null;
  receipt.indexDiskBytes=fs.readdirSync(dir).reduce((sum,name)=>sum+fs.statSync(path.join(dir,name)).size,0);
  receipt.servicePass={name:receipt.latency['warm-repeat/name'].p95<=150,content:receipt.latency['warm-repeat/content-hit'].p95<=500,nohit:receipt.latency['warm-repeat/content-nohit'].p95<=500,
    firstIndex:stress?null:receipt.indexMs<=60000,restart:stress?null:receipt.restartReadyMs<=5000,restartFirstContent:stress?null:receipt.restartFirstContentMs<=2000,
    update:receipt.updateAllFound&&receipt.update.p95<=2000,cancel:receipt.cancelVisibleMs<=100&&receipt.cancelWorkMs<=2000,memory:receipt.workerExtraRssUpperBound<=512*1024*1024};
  receipt.endToEnd='not_measured_requires_actual_renderer_and_final_package';receipt.finishedAt=new Date().toISOString();
  write('query-samples.json',raw);write('receipt.json',receipt);console.log(JSON.stringify(receipt.servicePass));
}
main().catch(async error=>{receipt.error={message:error.message,stack:error.stack};write('query-samples.json',raw);write('receipt.json',receipt);console.error(error);process.exitCode=1;}).finally(async()=>{if(service)await service.close();});
