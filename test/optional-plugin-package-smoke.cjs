// Run against the actual offline candidate archives, with synthetic data only.
// This is worker-level portability evidence, not a production host admission.
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const ids=['obsidian','asset-evolution','project-media','team-planner','proactive-review','form-draft'];
const dir=path.resolve(process.argv[2]||'.');
const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
(async()=>{
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'optional-worker-'));
 const results=[];
 try{
  const sums=new Map(fs.readFileSync(path.join(dir,'SHA256SUMS'),'utf8').trim().split(/\r?\n/).map(row=>{const m=/^([a-f0-9]{64})  ([a-z0-9.-]+\.tgz)$/.exec(row);assert(m);return [m[2],m[1]];}));
  for(const id of ids){
   const version=id==='form-draft'?'0.1.0':'0.1.1';
   const name='openbot-'+id+'-'+version+'.tgz',archive=path.join(dir,name);
   assert.equal(digest(archive),sums.get(name));
   const dest=path.join(root,id);fs.mkdirSync(dest);
   execFileSync('tar',['-xzf',archive,'-C',dest]);
   const pkg=path.join(dest,'package'),manifest=JSON.parse(fs.readFileSync(path.join(pkg,'desktop-plugin.json'),'utf8'));
   assert.equal(manifest.id,id);assert.equal(manifest.version,version);
   const worker=await require(path.join(pkg,manifest.entry)).createPlugin();
   let checks=0;const signal=new AbortController().signal;
   const envelope=json=>({json:JSON.stringify(json)});
   if(id==='obsidian'){
    const call=async(service,input)=>{assert.equal(service,'obsidian.status');assert.deepEqual(input,{});return envelope({connected:false,revision:0});};
    assert.equal((await worker.invoke('status',{}, {signal,call})).connected,false);checks++;
    await assert.rejects(worker.invoke('arbitrary',{},{signal,call}));checks++;
    const index=await worker.invoke('export-index',{}, {signal,call:async service=>{assert.equal(service,'obsidian.export-index');return envelope({status:'empty'});}});
    assert.equal(index.status,'empty');checks++;
   }else if(id==='asset-evolution'){
    const record={id:'method_'+'b'.repeat(64),title:'Synthetic',outcome:'completed',draft:true,review:'passed',verification:'independent',recommendation:'new-skill',occurrences:2};
    const call=async(service,input)=>{assert.equal(service,'asset-evolution.snapshot');assert.deepEqual(input,{});return envelope({records:[record],coverage:'fixture'});};
    assert.equal((await worker.invoke('list',{}, {signal,call})).records[0].status,'reviewed-draft');checks++;
    assert((await worker.invoke('report',{id:record.id},{signal,call})).markdown.includes(record.id));checks++;
    await assert.rejects(worker.invoke('report',{id:'other'},{signal,call}));checks++;
    record.outcome='unknown';
    assert.equal((await worker.invoke('list',{status:'pending-review'},{signal,call})).records.length,1);checks++;
   }else if(id==='project-media'){
    const call=async(service,input)=>{assert.equal(service,'project-media.snapshot');assert.deepEqual(input,{projectId:'fixture',kind:'video'});return envelope({projectId:'fixture',matching:1,counts:{image:1,video:1,audio:0},assets:[{id:'2',name:'b.mov',kind:'video'}]});};
    const inventory=await worker.invoke('inventory',{projectId:'fixture',kind:'video'},{signal,call});
    assert.equal(inventory.matching,1);assert.deepEqual(inventory.counts,{image:1,video:1,audio:0});checks+=2;
    assert.equal(inventory.previewAvailable,false);checks++;
   }else if(id==='team-planner'){
    const spec={objective:'Synthetic planning',criteria:['Receipt required'],plannerBotIds:['planner'],workerBotIds:['worker1','worker2'],maxRounds:2};
    const context={signal,call(){assert.fail('Pure policy cannot call broker');}};
    const draft=await worker.invoke('prepare',{spec},context);assert.equal(draft.dispatched,false);assert.equal(draft.authorized,false);checks++;
    const assignments=[{botId:'worker1',instruction:'Check A'},{botId:'worker2',instruction:'Check B'}];
    assert.equal((await worker.invoke('validate-assignments',{spec,assignments},context)).validatedStructure,true);checks++;
    await assert.rejects(worker.invoke('validate-assignments',{spec,assignments:[assignments[0],assignments[0]]},context));checks++;
    const proposals=[{botId:'planner',proposal:'A'},{botId:'second',proposal:'B'}];
    const next=await worker.invoke('prepare',{spec:{...spec,plannerBotIds:['planner','second']},proposals},context);
    assert.deepEqual(JSON.parse(next.planningRequests[0].instruction).plannerProposals,proposals);checks++;
   }else if(id==='form-draft'){
    const context={signal,call(){assert.fail('No broker');}};
    assert.equal((await worker.invoke('prepare',{kind:'bot',brief:'Example'},context)).messages.length,2);checks++;
    const draft=await worker.invoke('preview',{kind:'bot',text:'{"name":"Example","persona":"Review"}'},context);
    assert.equal(draft.saved,false);assert.equal(draft.fields.name,'Example');checks++;
   }else{
    const call=async(service)=>{assert.equal(service,'proactive-review.snapshot');return envelope({revision:1,entities:[{id:'a',type:'WorkTask',status:'pending',title:'Check'},{id:'b',type:'Run',status:'completed',title:'Done'}]});};
    const review=await worker.invoke('scan',{}, {signal,call});
    assert.deepEqual(review.candidates.map(x=>x.id),['a']);checks++;
    assert.equal((await worker.invoke('scan',{evidenceId:review.candidates[0].evidenceId},{signal,call})).evidenceCurrent,true);checks++;
    assert.equal(review.dispatched,false);assert.equal(review.scheduled,false);checks++;
   }
   results.push({id,archive:name,sha256:digest(archive),checks});
  }
  console.log(JSON.stringify({schema:'botstudio.optional-worker-smoke/1',status:'PASS',platform:process.platform,arch:process.arch,node:process.version,scope:'exact archive workers, synthetic broker; not full App',results,checks:results.reduce((n,r)=>n+r.checks,0)}));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
