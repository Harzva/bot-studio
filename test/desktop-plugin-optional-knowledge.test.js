'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const crypto=require('node:crypto');
const {fixture}=require('./desktop-plugin-fixture');
const {UnifiedWorkspaceService}=require('../src/unified-workspace-service');
const {createDesktopPluginHost}=require('../src/desktop-plugin-host');
const {createSuperterminalHost}=require('../src/superterminal-host');
const {createOptionalKnowledgeBrokers,mediaProjection}=require('../src/desktop-plugin-knowledge-brokers');
const {pack}=require('../scripts/desktop-plugin-release.cjs');
const {assertCompatible,validateValue}=require('../src/desktop-plugin-contract');
const pluginIds=['obsidian','asset-evolution','project-media','team-planner','proactive-review','form-draft'];
const fixturePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGI5NycBAAAA//8cH0x+AAAABklEQVQDAAQWAc8za82bAAAAAElFTkSuQmCC','base64');
const methodId='method_'+'a'.repeat(64);
async function setup(t,options={}){
 const f=await fixture(t),bots=['a','b'].map(id=>({id,name:'Fixture '+id,createdAt:1796900000000,files:[],skills:[],messages:[]}));
 const snapshot={bots,spaces:[],instances:[],legacyTasks:[]};
 const ws=new UnifiedWorkspaceService({dir:path.join(f.root,'workspace'),getSnapshot:()=>snapshot,getBot:({botId})=>bots.find(b=>b.id===botId),getLegacyMessages:()=>[],describeExecution:()=>({}),execute:()=>{},fileOptions:{watch:false}});
 await ws.files.ready();f.cleanup.push(()=>ws.close());
 const request={spaceId:'personal',scopeRevision:1};ws.state(request);
 const command=(action,operationId,values={})=>ws.command({...request,action,operationId,...values});
 const a=ws.botReference('personal','a'),b=ws.botReference('personal','b');
 const p=command('createProject','p',{name:'Authorized media project'}).entity,foreign=command('createProject','q',{name:'Other private project'}).entity;
 const rel=(operationId,subjectRef,predicate,objectRef)=>ws.relate({...request,operationId,subjectRef,predicate,objectRef});
 rel('a-own',a,'bot_owns_project',{type:'Project',id:p.id});rel('b-own',b,'bot_owns_project',{type:'Project',id:foreign.id});
 const task=command('createTask','task-a',{goal:'PRIVATE_TASK_GOAL',ownerBotRef:a,primaryProjectId:p.id}).entity;
 const paths={};for(const key of ['a','b','vault','foreign-vault','project-a','project-b','outside']){paths[key]=path.join(f.root,key);fs.mkdirSync(paths[key],{mode:0o700});}
 const root=ws.bindRoot({...request,projectId:p.id,operationId:'root-a'},paths['project-a']).entity;
 const foreignRoot=ws.bindRoot({...request,projectId:foreign.id,operationId:'root-b'},paths['project-b']).entity;
 rel('a-root',a,'bot_owns_root',{type:'RootBinding',id:root.id});rel('b-root',b,'bot_owns_root',{type:'RootBinding',id:foreignRoot.id});
 const repo=ws.repository,actorRef={sourceType:'human',storeId:'local',nativeId:'owner'};
 for(const [id,rootId,relativePath] of [['media-a',root.id,'poster.png'],['media-v',root.id,'clip.mp4'],['not-media',root.id,'notes.md'],['media-b',foreignRoot.id,'FOREIGN_SECRET.png']]){
  repo.putEntity({spaceId:'personal',operationId:'file-'+id,actorRef,entity:{type:'FileRef',id,rootId,relativePath}});
 }
 for(const dir of [paths.vault,paths['foreign-vault']])fs.mkdirSync(path.join(dir,'.obsidian'),{mode:0o700});
 fs.mkdirSync(path.join(paths.vault,'Notes'),{mode:0o700});
 fs.writeFileSync(path.join(paths.vault,'Notes','技术记录.md'),'# Fixture note\n合成笔记内容',{mode:0o600});
 fs.writeFileSync(path.join(paths.vault,'.obsidian','private.md'),'CONFIG_PRIVATE',{mode:0o600});
 fs.writeFileSync(path.join(paths.outside,'secret.md'),'OUTSIDE_PRIVATE',{mode:0o600});
 fs.symlinkSync(path.join(paths.outside,'secret.md'),path.join(paths.vault,'outside-link.md'));
 fs.symlinkSync(paths.outside,path.join(paths.vault,'linked-directory'),'dir');
 fs.linkSync(path.join(paths.outside,'secret.md'),path.join(paths.vault,'hardlink.md'));
 fs.writeFileSync(path.join(paths['foreign-vault'],'foreign.md'),'FOREIGN_VAULT_PRIVATE',{mode:0o600});
 let current=true,picked=paths.vault,opened=[],readerCalls=0,chooser=null;
 const scope=id=>{if(!current||!['a','b'].includes(id))throw Error('BOT revoked');return {botId:id,cwd:paths[id]};};
 const previews=[];
 const dependencies={home:f.root,getBot:id=>bots.find(bot=>bot.id===id),chooseMediaOutput:options.chooseMediaOutput||(()=>null),previewMedia:(file,name)=>previews.push({file,name}),
  readTrace:options.readTrace||(()=>null),getOrganization:options.getOrganization||(()=>null),
  approveOrganization:options.approveOrganization||(()=>false),verifyCandidate:()=>false,resolveScope:scope,getWorkspace:async()=>ws,assertOpen(){if(!current)throw Error('closed');},pickVault:async args=>chooser?chooser(args):picked,openExternal:async uri=>opened.push(uri),
  readReflections:options.readReflections || (async bound=>{readerCalls++;return bound.botId==='a'?[{id:methodId,title:'Verified fixture',outcome:'completed',draft:true,classRecommendation:{kind:'new-skill'},verification:{kind:'independent',status:'passed'},occurrences:4,recentOccurrences:3,confirmedGaps:0,at:1796900000000,plan:['PRIVATE_PLAN_BODY'],criteria:['PRIVATE_CRITERIA']}]:[];})};
 const brokers=createOptionalKnowledgeBrokers(dependencies);
 const invoke=(name,input={},bot='a',contributionId=name,pluginId=name.split('.')[0])=>{
  const spec=brokers[name];return Promise.resolve().then(()=>spec.invoke(validateValue(spec.input,input),{pluginId,contributionId,scope:scope(bot),epoch:2,releaseDigest:'a'.repeat(64),
   claimApprovedInput(args){assert.deepEqual(args,input);},signal:new AbortController().signal,assertCurrent(){if(!current)throw Error('revoked');}})).then(result=>JSON.parse(validateValue(spec.output,result).json));
 };
 return {...f,ws,p,foreign,previews,task,rootBinding:root,foreignRoot,paths,dependencies,brokers,invoke,scope,opened,readerCalls:()=>readerCalls,choose:value=>{picked=value;},setChooser:fn=>{chooser=fn;},revoke:()=>{current=false;}};
}
test('Obsidian native selection, read/write grants, path safety, immutable export and persistent revocation',async t=>{
 const f=await setup(t),call=f.invoke;
 assert.equal((await call('obsidian.status')).connected,false);
 await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'}),/选择 Vault/);
 assert.equal((await call('obsidian.connect',{mode:'read-only'})).connected,true);
 const found=await call('obsidian.search',{query:''});assert.deepEqual(found.notes.map(x=>x.note),['Notes/技术记录.md']);
 assert.equal((await call('obsidian.read',{note:'Notes/技术记录.md'})).body.includes('合成'),true);
 for(const note of ['../secret.md','.obsidian/private.md','outside-link.md','linked-directory/secret.md','hardlink.md','/etc/test.md','Notes\\技术记录.md'])await assert.rejects(call('obsidian.read',{note}));
 await assert.rejects(call('obsidian.save',{title:'Test',body:'Explicit draft'}),/只读/);
 await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'},'b'),/选择 Vault/);
 await assert.rejects(call('obsidian.disconnect',{},'a','obsidian.connect'),/获批动作/);
 await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'},'a','obsidian.read','contextstudio'),/授权/);
 assert.equal((await call('obsidian.open',{note:'Notes/技术记录.md'})).handedOff,true);
 assert.equal(f.opened[0],'obsidian://open?path='+encodeURIComponent(path.join(f.paths.vault,'Notes','技术记录.md')));
 await call('obsidian.connect',{mode:'read-write'});
 const result=await call('obsidian.save',{title:'Fixture',body:'Explicit draft'});assert.equal(result.status,'created');
 assert.equal((await call('obsidian.save',{title:'Fixture',body:'Explicit draft'})).status,'unchanged');
 const destination=path.join(f.paths.vault,result.note);assert.equal(fs.readFileSync(destination,'utf8'),'# Fixture\n\nExplicit draft\n');
 fs.writeFileSync(destination,'Manually edited');
 await assert.rejects(call('obsidian.save',{title:'Fixture',body:'Explicit draft'}),/不会覆盖/);
 assert.equal(fs.readFileSync(destination,'utf8'),'Manually edited');
 const exportResult=await call('obsidian.export-reflection',{id:methodId});const exported=fs.readFileSync(path.join(f.paths.vault,exportResult.note),'utf8');
 assert(exported.includes(methodId));assert(exported.includes('independent'));assert(!exported.includes('PRIVATE_PLAN_BODY'));assert(!exported.includes('PRIVATE_CRITERIA'));
 await assert.rejects(call('obsidian.export-reflection',{id:'method_'+'b'.repeat(64)}),/找不到/);
 await call('obsidian.disconnect');assert.equal((await call('obsidian.status')).connected,false);
 assert.equal(fs.readFileSync(destination,'utf8'),'Manually edited');
 const reopened=createOptionalKnowledgeBrokers(f.dependencies);
 const raw=await reopened['obsidian.status'].invoke({}, {pluginId:'obsidian',contributionId:'obsidian.status',scope:f.scope('a'),epoch:2,releaseDigest:'a'.repeat(64),claimApprovedInput(args){assert.deepEqual(args,{});},assertCurrent(){}});
 assert.equal(JSON.parse(raw.json).connected,false);
});
test('Obsidian rejects an unmarked vault and a replaced root; disconnect invalidates an outstanding picker',async t=>{
 const f=await setup(t),call=f.invoke;
 f.choose(f.paths.outside);await assert.rejects(call('obsidian.connect',{mode:'read-only'}));
 f.choose(f.paths.vault);await call('obsidian.connect',{mode:'read-only'});
 fs.renameSync(f.paths.vault,f.paths.vault+'-moved');fs.mkdirSync(f.paths.vault,{mode:0o700});fs.mkdirSync(path.join(f.paths.vault,'.obsidian'),{mode:0o700});
 assert.equal((await call('obsidian.status')).connected,false);await assert.rejects(call('obsidian.search',{query:''}),/替换/);
 let release,started;const ready=new Promise(r=>started=r);f.setChooser(()=>{started();return new Promise(r=>release=r);});
 const pending=call('obsidian.connect',{mode:'read-write'});await ready;await call('obsidian.disconnect');release(f.paths.vault);
 await assert.rejects(pending,/授权已变化/);assert.equal((await call('obsidian.status')).connected,false);
});
test('Project Media profile links alone grant neither indexed metadata nor file access, including after revocation', async t => {
 const f=await setup(t), projectId=f.foreign.id, rootId=f.foreignRoot.id;
 const botRef=f.ws.botReference('personal','a');
 const command=(action,operationId,extra)=>f.ws.command({spaceId:'personal',scopeRevision:1,action,operationId,...extra});
 fs.writeFileSync(path.join(f.paths['project-b'],'FOREIGN_SECRET.png'),fixturePng,{mode:0o600});
 command('attachProfileProject','link-foreign',{projectId,botRef,rootIds:[rootId],threadIds:[]});
 const inventory=()=>f.invoke('project-media.snapshot',{projectId},'a','project-media.inventory');
 const browse=()=>f.invoke('project-media.browse',{projectId});
 const assertHidden=async()=>{
  const projects=await f.invoke('project-media.projects');
  assert.deepEqual(projects.projects.map(item=>item.id),[f.p.id]);
  const indexed=await inventory();
  assert.deepEqual(indexed.assets,[]);
  assert.equal(indexed.matching,0);
  assert.deepEqual(indexed.counts,{image:0,video:0,audio:0});
  await assert.rejects(browse(),/尚未获授权/);
 };
 await assertHidden();
 command('relate','grant-foreign',{subjectRef:botRef,predicate:'bot_owns_root',objectRef:{type:'RootBinding',id:rootId}});
 assert.deepEqual((await inventory()).assets.map(item=>item.name),['FOREIGN_SECRET.png']);
 const visible=await browse();
 assert.equal(visible.assets.length,1);
 const id=visible.assets[0].id;
 const grant=f.ws.repository.queryRelations({spaceId:'personal',ref:botRef,predicate:'bot_owns_root'}).find(row=>row.objectRef.id===rootId);
 command('endRelation','revoke-foreign',{relationId:grant.id});
 await assertHidden();
 await assert.rejects(f.invoke('project-media.preview',{projectId,id}),{code:'MEDIA_CHANGED'});
 await assert.rejects(f.invoke('project-media.export',{projectId,id,mode:'poster'}),{code:'MEDIA_CHANGED'});
 await assert.rejects(f.invoke('project-media.workbench',{projectId,ids:[id],target:'html'}),{code:'MEDIA_CHANGED'});
 assert.equal(f.previews.length,0);
});
test('scoped metadata projections exclude foreign project, raw task goals, reflection plans and unauthorized root files',async t=>{
 const f=await setup(t);
 const a=await f.invoke('asset-evolution.snapshot',{},'a','asset-evolution.list');assert.equal(a.records.length,1);assert.equal(a.records[0].at,1796900000000);assert(!JSON.stringify(a).includes('PRIVATE_'));
 assert.equal((await f.invoke('asset-evolution.snapshot',{},'b','asset-evolution.list')).records.length,0);
 const media=await f.invoke('project-media.snapshot',{projectId:f.p.id},'a','project-media.inventory');
 assert.deepEqual(media.assets.map(x=>x.name).sort(),['clip.mp4','poster.png']);assert(!JSON.stringify(media).includes(f.root));
 await assert.rejects(f.invoke('project-media.snapshot',{projectId:f.foreign.id},'a','project-media.inventory'));
 const proactive=await f.invoke('proactive-review.snapshot',{projectId:f.p.id},'a','proactive-review.scan');
 assert(proactive.entities.some(x=>x.id===f.task.id&&x.status==='pending'&&x.sourceStatus==='ready'));assert(!JSON.stringify(proactive).includes('PRIVATE_TASK_GOAL'));
 f.revoke();await assert.rejects(f.invoke('asset-evolution.snapshot',{},'a','asset-evolution.list'));
});
test('all six exact package candidates pass signed catalog admission, isolated workers, real broker calls and disable gates',async t=>{
 const f=await setup(t,{chooseMediaOutput:({ext,harvis})=>harvis?false:path.join(f.root,'output.'+ext)});f.keys[0].pluginIds=pluginIds;
 const oldHost={capabilities:['obsidian.vault.v1','project-media.metadata.v1','proactive-review.metadata.v1']};
 for(const id of ['obsidian','project-media','proactive-review']){
  assert.throws(()=>assertCompatible(require('../plugins/'+id+'/desktop-plugin.json'),oldHost),{code:'DESKTOP_PLUGIN_INCOMPATIBLE'});
 }
 const out=path.join(f.root,'packages');fs.mkdirSync(out);const artifacts=pluginIds.map(id=>pack(path.join(__dirname,'../plugins',id),out,'https://example.org'));
 const catalog=f.sign(artifacts.map(a=>a.release));
 const native=createSuperterminalHost({home:path.join(f.root,'native'),terminalHomeRoot:path.join(f.root,'terminal-homes')});
 const host=await createDesktopPluginHost({home:path.join(f.root,'home-host'),trust:{keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},nativeTerminal:native,resolveTerminalScope:f.scope,resolveBot:id=>['a','b'].includes(id),optionalKnowledgeEntry:f.dependencies,
   teamEntry:{resolveScope:f.scope,getSupervisor:()=>null,approveTeam:async()=>false},
   proactiveEntry:{getBot:id=>({id,executionLocation:'local'}),getBridge:()=>({requireBot:()=>{}}),getProviderSettings:()=>({}),approve:async()=>false},
   fetch:async url=>{
  if(url.endsWith('catalog.json'))return new Response(JSON.stringify(catalog));const artifact=artifacts.find(a=>a.release.artifact.url===url);assert(artifact);return new Response(fs.readFileSync(artifact.file));
 },approve:async()=>true});
 f.cleanup.push(()=>host.close());await host.start();
 for(const id of pluginIds){assert.equal((await host.perform(id,'install')).installed,true);assert.equal(host.manager.status(id).enabled,false);await host.perform(id,'enable');assert.equal(host.manager.status(id).enabled,true);}
 const call=(id,method,input={},opts={})=>host.contributions.invoke({pluginId:id,contributionId:id+'.'+method,input},{scope:f.scope('a'),caller:'app',approve:async()=>true,guard(){},skipResultGuard:true,...opts});
 for(const id of ['obsidian','asset-evolution','project-media','proactive-review'])assert.throws(()=>assertCompatible(require('../plugins/'+id+'/desktop-plugin.json'),{capabilities:[],node:process.versions.node}),/capabilit/i);
 assert.equal((await call('obsidian','connect',{mode:'read-only'},{approve:async detail=>{
  assert.equal(detail.botId,'a');assert(!JSON.stringify(detail).includes(f.paths.a));return true;
 }})).connected,true);
 await assert.rejects(call('obsidian','connect',{mode:'read-write'},{caller:'model'}),/仅限界面/);
 assert((await call('obsidian','search',{query:'技术'})).notes.length);
 assert((await call('obsidian','read',{note:'Notes/技术记录.md'},{caller:'model'})).body.includes('Fixture note'));
 await assert.rejects(call('obsidian','read',{note:'Notes/技术记录.md'},{approve:async()=>false}));
 await call('obsidian','connect',{mode:'read-write'});
 await call('obsidian','export-reflection',{id:methodId});
 await assert.rejects(call('obsidian','export-index',{},{caller:'model'}),/仅限界面/);
 await assert.rejects(call('obsidian','export-index',{},{approve:async()=>false}));
 assert.equal((await call('obsidian','export-index')).status,'created');
 for(const [id,method,args] of [
  ['obsidian','search-notes',{query:'Example'}],['obsidian','sync',{}],['obsidian','auto-sync',{enabled:true}],
  ['project-media','projects',{}],['project-media','export',{projectId:f.p.id,id:'fake',mode:'poster'}],
  ['project-media','workbench',{projectId:f.p.id,ids:['fake'],target:'harvisbar'}],
  ['project-media','browse',{projectId:f.p.id}],['project-media','preview',{projectId:f.p.id,id:'fake'}],
  ['asset-evolution','trace',{id:methodId}],['asset-evolution','workspace',{spaceId:'space'}]
 ]){
  await assert.rejects(call(id,method,args,{caller:'model'}),/仅限界面/);
  await assert.rejects(call(id,method,args,{approve:async()=>false}),/未获批准/);
 }
 assert.equal((await call('obsidian','search-notes',{query:'技术 #x &?'})).handedOff,true);
 assert.equal(f.opened.at(-1),'obsidian://search?vault=vault&query='+encodeURIComponent('技术 #x &?'));
 assert.equal((await call('obsidian','sync')).unchanged,1);
 const event={spaceId:'personal',botId:'a'};
 const reads=f.readerCalls();
 await host.reflectionChanged(event);assert.equal(f.readerCalls(),reads);
 assert.equal((await call('obsidian','auto-sync',{enabled:true})).autoSync,true);
 await host.reflectionChanged({...event,spaceId:'organization'});assert.equal(f.readerCalls(),reads);
 await host.reflectionChanged(event);assert.equal(f.readerCalls(),reads+1);
 assert.equal((await call('obsidian','status')).lastSync.status,'synced');
 await call('obsidian','auto-sync',{enabled:false});
 await host.reflectionChanged(event);assert.equal(f.readerCalls(),reads+1);
 fs.writeFileSync(path.join(f.paths['project-a'],'real.png'),fixturePng);
 const {desktopPluginContributionAction}=require('../src/desktop-plugin-ui');
 const mediaAction=async(method,input={})=>(await desktopPluginContributionAction({action:'invoke',input:{
  pluginId:'project-media',contributionId:'project-media.'+method,input,botId:'a'
 }},{contributions:host.contributions,resolveScope:f.scope,assertOpen(){},approve:async()=>true})).result;
 const projects=await mediaAction('projects');
 assert.deepEqual(projects.projects.map(row=>row.id),[f.p.id]);
 const media=await mediaAction('browse',{projectId:f.p.id});
 assert.equal(media.previewAvailable,true);assert.equal(media.assets.length,1);
 assert.equal((await call('project-media','preview',{projectId:f.p.id,id:media.assets[0].id})).handedOff,true);
 assert.equal(f.previews[0].file,path.join(f.paths['project-a'],'real.png'));
 const params={projectId:f.p.id,id:media.assets[0].id};
 if(require('../src/project-media-exports').mediaTool()){
  const poster=await mediaAction('export',{...params,mode:'poster'});
  assert.equal(poster.status,'saved');
  assert.equal(fs.readFileSync(path.join(f.root,poster.name)).toString('ascii',8,12),'WEBP');
 }
 const workbench=await mediaAction('workbench',{projectId:f.p.id,ids:[params.id],target:'html'});
 assert.equal(workbench.status,'saved');assert.equal(workbench.items,1);
 const page=fs.readFileSync(path.join(f.root,workbench.name),'utf8');
 assert(page.includes('real.png'));assert(!page.includes(f.root));
 await assert.rejects(mediaAction('workbench',{projectId:f.p.id,ids:[params.id,params.id],target:'html'}));
 await assert.rejects(mediaAction('export',{...params,path:f.paths.outside,mode:'poster'}));
 const rows=await call('asset-evolution','list');assert.equal(rows.records[0].status,'reviewed-draft');assert(!JSON.stringify(rows).includes('PRIVATE_PLAN'));
 const filtered=await call('asset-evolution','list',{status:'recheck'});
 assert.equal(filtered.records.length,0);assert.equal(filtered.counts['reviewed-draft'],1);
 const report=await call('asset-evolution','report',{id:methodId});assert(report.markdown.includes(methodId));
 const inv=await call('project-media','inventory',{projectId:f.p.id,kind:'image'});assert.equal(inv.matching,1);assert.equal(inv.assets[0].name,'poster.png');assert.deepEqual(inv.counts,{image:1,video:1,audio:0});
 await assert.rejects(call('project-media','inventory',{projectId:f.foreign.id}));
 const spec={objective:'Review synthetic evidence',criteria:['Receipt exists'],plannerBotIds:['planner'],workerBotIds:['worker1','worker2'],maxRounds:2};
 const draft=await call('team-planner','prepare',{spec});assert.equal(draft.authorized,false);assert.equal(draft.dispatched,false);assert(draft.planningRequests.length);
 const assignments=[{botId:'worker1',instruction:'Check first result'},{botId:'worker2',instruction:'Check second result'}];
 assert.equal((await call('team-planner','validate-assignments',{spec,assignments})).validatedStructure,true);
 await assert.rejects(call('team-planner','validate-assignments',{spec,assignments:[assignments[0],assignments[0]]}));
 const scan=await call('proactive-review','scan',{projectId:f.p.id});assert.equal(scan.dispatched,false);assert.equal(scan.scheduled,false);assert(scan.candidates.some(x=>x.id===f.task.id&&x.status==='pending'));
 const evidenceId=scan.candidates.find(x=>x.id===f.task.id).evidenceId;
 assert.equal((await call('proactive-review','scan',{projectId:f.p.id,evidenceId})).evidenceCurrent,true);
 const proposals=[{botId:'second',proposal:'second idea'},{botId:'planner',proposal:'first idea'}];
 const group={...spec,plannerBotIds:['planner','second']};
 const synthesis=await call('team-planner','prepare',{spec:group,proposals});
 assert.equal(synthesis.stage,'planning');assert.equal(synthesis.dispatched,false);
 assert.deepEqual(JSON.parse(synthesis.planningRequests[0].instruction).plannerProposals,[...proposals].reverse());
 await assert.rejects(call('team-planner','prepare',{spec:group,proposals:[proposals[0],proposals[0]]}));
 await assert.rejects(call('team-planner','prepare',{spec:group,proposals:[proposals[0],{botId:'unlisted',proposal:'no'}]}));
 const form={kind:'task',text:JSON.stringify({goal:'Review',acceptanceCriteria:'Check receipt'})};
 await assert.rejects(call('form-draft','preview',form,{caller:'model'}),/仅限界面/);
 assert.deepEqual((await call('form-draft','preview',form)).fields,JSON.parse(form.text));
 assert.equal((await call('form-draft','prepare',{kind:'task',brief:'Summarize'})).messages.length,2);
 await assert.rejects(call('form-draft','preview',{kind:'task',text:'{"goal":"x","acceptanceCriteria":"y","provider":"z"}'}));
 await call('obsidian','disconnect');await assert.rejects(call('obsidian','read',{note:'Notes/技术记录.md'}));
 await call('obsidian','connect',{mode:'read-write'});
 await call('obsidian','auto-sync',{enabled:true});
 await host.perform('obsidian','disable');
 await host.perform('obsidian','enable');
 assert.equal((await call('obsidian','status')).connected,false);
 await assert.rejects(call('obsidian','sync'));
 await call('obsidian','connect',{mode:'read-only'});
 await host.perform('obsidian','disable');
 await host.perform('obsidian','uninstall');
 await host.perform('obsidian','install');
 await host.perform('obsidian','enable');
 assert.equal((await call('obsidian','status')).connected,false);
 for(const id of pluginIds){await host.perform(id,'disable');assert.equal(host.manager.status(id).enabled,false);}
 await assert.rejects(call('asset-evolution','list'));
 for(const id of ['obsidian','project-media','asset-evolution']){
  await host.perform(id,'uninstall');assert.equal(host.manager.status(id).installed,false);
 }
});

test('Obsidian index only links unchanged current exports and leaves edited or substituted files alone',async t=>{
 const otherId='method_'+'c'.repeat(64);
 const records=[{id:methodId,title:'[[unsafe]] ![link](file:///foo)',draft:true},{id:otherId,title:'Other'}];
 const f=await setup(t,{readReflections:async scope=>scope.botId==='a'?records:[]});
 const call=f.invoke,index=()=>call('obsidian.export-index');
 await call('obsidian.connect',{mode:'read-only'});
 await assert.rejects(index(),/只读/);
 await call('obsidian.connect',{mode:'read-write'});
 await assert.rejects(call('obsidian.export-index',{},'a','obsidian.save'),/获批动作/);
 await assert.rejects(call('obsidian.export-index',{note:'target.md'}));
 assert.deepEqual(await index(),{status:'empty',linked:0,skipped:2});
 const first=await call('obsidian.export-reflection',{id:methodId});
 const second=await call('obsidian.export-reflection',{id:otherId});
 const full=await index();
 assert.equal(full.linked,2);assert.equal((await index()).status,'unchanged');
 const read=note=>fs.readFileSync(path.join(f.paths.vault,note),'utf8');
 const before=read(full.note);
 assert(read(first.note).includes('[在 Bot Studio 定位复盘](botstudio://evolution/method/'+methodId+')'));
 assert(!read(first.note).includes(f.root));
 assert(!before.includes('[[unsafe]]'));assert.equal(before.match(/\[\[/g).length,2);
 assert(!before.includes('PRIVATE_'));
 const edited=path.join(f.paths.vault,second.note);
 fs.writeFileSync(edited,'personal edit');
 const partial=await index(),body=read(partial.note);
 assert.equal(partial.linked,1);assert.equal(partial.skipped,1);
 assert(body.includes('[['+first.note.slice(0,-3)+'|'));
 assert(!body.includes(second.note.slice(0,-3)));assert.equal(read(second.note),'personal edit');
 assert.equal(read(full.note),before);
 fs.unlinkSync(edited);fs.symlinkSync(path.join(f.paths.outside,'secret.md'),edited);
 assert.equal((await index()).status,'unchanged');
 fs.writeFileSync(path.join(f.paths.vault,partial.note),'edited index');
 await assert.rejects(index(),/不会覆盖/);
 records[0].outcome='failed';
 assert.equal((await index()).status,'empty');
 assert.equal(read(partial.note),'edited index');
 await call('obsidian.connect',{mode:'read-write'},'b');
 assert.deepEqual(await call('obsidian.export-index',{},'b'),{status:'empty',linked:0,skipped:0});
});

test('disconnect during reflection lookup fences the pending index before any write',async t=>{
 let release,started;
 const ready=new Promise(resolve=>{started=resolve;});
 const f=await setup(t,{readReflections:()=>{started();return new Promise(resolve=>{release=resolve;});}});
 await f.invoke('obsidian.connect',{mode:'read-write'});
 const pending=f.invoke('obsidian.export-index');
 await ready;await f.invoke('obsidian.disconnect');release([]);
 await assert.rejects(pending,/选择 Vault/);
 assert(!fs.readdirSync(f.paths.vault).some(name=>name.startsWith('Bot Studio - ')));
});

test('media filtering finds late matches, excludes hidden paths and counts beyond the response cap',async t=>{
 const f=await setup(t);
 const repo=f.ws.repository,original=repo.listEntities.bind(repo);
 const paths=[...Array.from({length:105},(_,i)=>i+'.jpg'),'Final.HEIF','Icon.ico','Proof.tif','.private/leak.jpg','media-workbench/preview.png'];
 const listEntities=input=>input.type!=='FileRef'?original(input):paths.map((relativePath,i)=>({
  type:'FileRef',id:String(i),rootId:f.rootBinding.id,relativePath
 }));
 const workspace={botReference:f.ws.botReference.bind(f.ws),repository:{...repo,listEntities}};
 const inventory=filters=>mediaProjection(workspace,f.scope('a'),f.p.id,filters);
 const all=inventory({});
 assert.equal(all.assets.length,100);assert.equal(all.matching,108);assert.equal(all.truncated,true);
 const target=inventory({kind:'image',query:'ＦＩＮＡＬ'});
 assert.deepEqual(target.assets.map(row=>row.name),['Final.HEIF']);
 assert.equal(target.truncated,false);assert.equal(target.counts.image,108);
 assert.equal(inventory({query:'leak'}).matching,0);
});

test('review fingerprints expire on changes and never turn an uncertain outcome into a retry',async()=>{
 const worker=require('../plugins/proactive-review/worker.cjs').createPlugin();
 const row={type:'Run',id:'sample',title:'Fixture',projectId:'project',revision:1,status:'unknown',sourceStatus:'failed'};
 let entities=[row];
 const scan=(input={})=>worker.invoke('scan',input,{call:async(service,selector)=>{
  assert.equal(service,'proactive-review.snapshot');assert.deepEqual(selector,{});
  return {json:JSON.stringify({revision:3,entities})};
 }});
 const candidate=(await scan()).candidates[0],input={evidenceId:candidate.evidenceId};
 assert.equal(candidate.status,'unknown');assert.equal((await scan(input)).evidenceCurrent,true);
 for(const delta of [{revision:2},{projectId:'other'},{status:'completed'},{sourceStatus:'queued'}]){
  entities=[{...row,...delta}];const result=await scan(input);
  assert.equal(result.evidenceCurrent,false);assert.deepEqual(result.candidates,[]);
  assert.equal(result.dispatched,false);assert.equal(result.scheduled,false);
 }
 entities=[];assert.equal((await scan(input)).evidenceCurrent,false);
});

test('form drafts preview four bounded text schemas and reject extra authority or malformed input',()=>{
 const worker=require('../plugins/form-draft/worker.cjs').createPlugin();
 const context={call(){assert.fail('No broker access');}};
 const prepare=input=>worker.invoke('prepare',input,context);
 const preview=(kind,text)=>worker.invoke('preview',{kind,text},context);
 const request=prepare({kind:'bot',brief:'  会议纪要  ',language:'zh-CN'});
 assert.deepEqual(request.messages[1],{role:'user',content:'会议纪要'});
 for(const brief of [' ','x'.repeat(2001),'bad\0input'])assert.throws(()=>prepare({kind:'bot',brief}));
 for(const [kind,fields] of Object.entries({
  bot:{name:'小助手',persona:'整理'},project:{name:'工程',description:'说明'},
  task:{goal:'检查',acceptanceCriteria:'回执'},delegation:{title:'汇总',instruction:'保留依据'}
 })){
  assert.deepEqual(preview(kind,'```json\n'+JSON.stringify(fields)+'\n```'),{kind,fields,saved:false});
  for(const key of ['executorId','path','permissions','tool_calls']){
   assert.throws(()=>preview(kind,JSON.stringify({...fields,[key]:'untrusted'})),/FORM_DRAFT_INVALID/);
  }
 }
 for(const name of [' ','a'.repeat(21),'\ud800','\0'])assert.throws(()=>preview('bot',JSON.stringify({name,persona:'test'})));
 assert.throws(()=>preview('__proto__','{}'));assert.throws(()=>preview('bot','not JSON'));
});

test('Obsidian sync preserves edited snapshots, reindexes changed evidence, and fences delayed reads',async t=>{
 const records=[{id:methodId,title:'First',draft:true,outcome:'completed'},{id:'method_'+'b'.repeat(64),title:'Second'}];
 let read=async()=>records;
 const f=await setup(t,{readReflections:scope=>read(scope)});
 const call=f.invoke;
 await call('obsidian.connect',{mode:'read-only'});
 for(const action of ['obsidian.sync','obsidian.auto-sync'])await assert.rejects(call(action,action.endsWith('auto-sync')?{enabled:true}:{}),/只读/);
 await call('obsidian.connect',{mode:'read-write'});
 const first=await call('obsidian.sync');
 assert.equal(first.created,2);assert.equal(first.index.linked,2);
 assert.equal((await call('obsidian.sync')).unchanged,2);
 const archived=await call('obsidian.export-reflection',{id:methodId});
 const edited=path.join(f.paths.vault,archived.note);
 fs.writeFileSync(edited,'Human edits');
 const conflict=await call('obsidian.sync');
 assert.equal(conflict.conflicts,1);assert.equal(conflict.index.linked,1);
 assert.equal(fs.readFileSync(edited,'utf8'),'Human edits');
 records[0].outcome='failed';
 const revised=await call('obsidian.sync');
 assert.equal(revised.created,1);assert.equal(revised.index.linked,2);
 assert.notEqual(revised.index.note,first.index.note);
 assert.equal(fs.readFileSync(edited,'utf8'),'Human edits');
 const scope=f.scope('a');
 const known={scope,contributionId:'obsidian.status',pluginId:'obsidian',epoch:2,releaseDigest:'a'.repeat(64),assertCurrent(){},claimApprovedInput(){}};
 for(const change of [{epoch:3},{releaseDigest:'b'.repeat(64)}]){
  const reply=await f.brokers['obsidian.status'].invoke({},{...known,...change});
  assert.equal(JSON.parse(reply.json).connected,false);
 }
 let start,release;
 const started=new Promise(resolve=>{start=resolve;});
 read=()=>new Promise(resolve=>{start();release=resolve;});
 const pending=call('obsidian.sync');await started;
 await call('obsidian.disconnect');release(records);
 await assert.rejects(pending,/选择 Vault/);
 await assert.rejects(call('obsidian.search-notes',{query:'search'}));
 assert.deepEqual(f.opened,[]);
});

test('project media browsing grants only exact files, rejecting links, replacements, stale scopes and direct paths',async t=>{
 const f=await setup(t),dir=f.paths['project-a'],projectId=f.p.id;
 const folder=path.join(dir,'封面'),file=path.join(folder,'主图 #+.png');
 fs.mkdirSync(folder);fs.writeFileSync(file,fixturePng);
 const secret=path.join(f.paths.outside,'secret.png');
 fs.writeFileSync(secret,fixturePng);fs.linkSync(secret,path.join(folder,'hardlink.png'));
 fs.symlinkSync(secret,path.join(folder,'link.png'));fs.symlinkSync(f.paths.outside,path.join(dir,'linked'),'dir');
 for(const label of ['.secret','node_modules','media-workbench']){
  fs.mkdirSync(path.join(dir,label));fs.writeFileSync(path.join(dir,label,'secret.png'),fixturePng);
 }
 fs.writeFileSync(path.join(dir,'empty.jpg'),'');fs.writeFileSync(path.join(dir,'note.md'),'text');
 const browse=(extra={})=>f.invoke('project-media.browse',{projectId,...extra});
 const preview=id=>f.invoke('project-media.preview',{projectId,id});
 const view=await browse();
 assert.equal(view.assets.length,1);assert.equal(view.matching,1);
 assert.deepEqual(view.counts,{image:1,video:0,audio:0});
 assert.equal(view.assets[0].folder,'封面');assert.equal(view.assets[0].size,fixturePng.length);
 assert(!JSON.stringify(view).includes(dir));
 assert.equal((await browse({folder:'封面',query:'主图',kind:'image'})).matching,1);
 assert.equal((await browse({folder:'other'})).matching,0);
 assert.equal((await browse({offset:1})).assets.length,0);
 const id=view.assets[0].id;
 await assert.rejects(browse({path:dir}));
 await assert.rejects(preview(file));
 await assert.rejects(f.invoke('project-media.preview',{projectId,id},'b'));
 await assert.rejects(f.invoke('project-media.preview',{projectId:f.foreign.id,id}));
 await assert.rejects(f.invoke('project-media.preview',{projectId,id},'a','project-media.browse'));
 assert.equal((await preview(id)).handedOff,true);
 assert.deepEqual(f.previews,[{file,name:'主图 #+.png'}]);
 fs.renameSync(file,file+'.backup');fs.writeFileSync(file,fixturePng);
 await assert.rejects(preview(id),/变化/);
 const second=(await browse()).assets[0].id;
 fs.unlinkSync(file);fs.symlinkSync(secret,file);
 await assert.rejects(preview(second),/变化/);
 fs.unlinkSync(file);fs.renameSync(file+'.backup',file);
 const third=(await browse()).assets[0].id;
 fs.renameSync(dir,dir+'-old');fs.mkdirSync(dir);
 await assert.rejects(preview(third));
 assert.equal(f.previews.length,1);
});

test('a pending media save cannot overlap another export or retain access after source replacement',async t=>{
 let resume,begin;
 const started=new Promise(resolve=>{begin=resolve;});
 const f=await setup(t,{chooseMediaOutput:()=>new Promise(resolve=>{begin();resume=resolve;})});
 const projectId=f.p.id,dir=f.paths['project-a'],source=path.join(dir,'owned.png');
 fs.writeFileSync(source,fixturePng);
 const snapshot=await f.invoke('project-media.browse',{projectId});
 const id=snapshot.assets[0].id;
 const save=()=>f.invoke('project-media.export',{projectId,id,mode:'poster'});
 const first=save();await started;
 await assert.rejects(save(),{code:'MEDIA_EXPORT_BUSY'});
 fs.renameSync(source,source+'.old');fs.writeFileSync(source,fixturePng);
 const destination=path.join(f.root,'export.webp');
 resume(destination);
 await assert.rejects(first,{code:'MEDIA_CHANGED'});
 assert.equal(fs.existsSync(destination),false);
 await assert.rejects(save(),{code:'MEDIA_CHANGED'});
});

test('Vault grants pin the live Bot creation and workspace identity, including picker races and old records',async t=>{
 const f=await setup(t),call=f.invoke,get=f.dependencies.getBot;
 const connect=()=>call('obsidian.connect',{mode:'read-write'});
 await connect();
 await call('obsidian.auto-sync',{enabled:true});
 const original=get('a').createdAt;
 const hidden=async()=>{
  const view=await call('obsidian.status');
  assert.equal(view.connected,false);assert.equal(view.reason,'reconnect-required');
  await assert.rejects(call('obsidian.sync'),{code:'OBSIDIAN_GRANT_REQUIRED'});
  await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'}),{code:'OBSIDIAN_GRANT_REQUIRED'});
  await assert.rejects(call('obsidian.open'),{code:'OBSIDIAN_GRANT_REQUIRED'});
 };
 get('a').createdAt++;
 await hidden();
 assert.equal((await connect()).autoSync,false);
 fs.renameSync(f.paths.a,f.paths.a+'-replaced');
 fs.mkdirSync(f.paths.a,{mode:0o700});
 await hidden();
 await connect();
 const file=path.join(f.root,'obsidian-grants-v1',crypto.createHash('sha256').update('a').digest('hex')+'.json');
 const old=JSON.parse(fs.readFileSync(file));
 old.grant.scopeDigest=crypto.createHash('sha256').update(require('../src/desktop-plugin-contract').canonical(f.scope('a'))).digest('hex');
 const legacy=JSON.stringify(old);
 fs.writeFileSync(file,legacy);
 await hidden();
 assert.equal(fs.readFileSync(file,'utf8'),legacy);
 for(const createdAt of [null,undefined,0,'unknown']){
  get('a').createdAt=createdAt;
  await assert.rejects(connect(),{code:'OBSIDIAN_OWNER_INVALID'});
 }
 get('a').createdAt=original;
 f.setChooser(({botId})=>{assert.equal(botId,'a');get('a').createdAt++;return f.paths.vault;});
 await assert.rejects(connect(),/授权已变化/);
 assert.equal(fs.readFileSync(file,'utf8'),legacy);
 assert.deepEqual(f.opened,[]);
});

test('native Vault approval displays the bound Bot and refuses an owner or window change',async t=>{
 const f=await setup(t),owner=f.dependencies.getBot('a');
 const details={pluginId:'obsidian',botId:'a',title:'Connect',capabilities:['obsidian.configure'],input:{mode:'read-only'}};
 let effect=()=>{};
 const ctx={assertExecutionOpen(){},botById:f.dependencies.getBot,validBotId:id=>id==='a',isNodeBot:()=>false,
   store:{ensureSpace:id=>f.paths[id]},win:{isDestroyed:()=>false},
   dialog:{async showMessageBox(win,options){
    assert.equal(win,ctx.win);
    assert.match(options.detail,/Fixture a \(a\)/);
    assert.equal(options.defaultId,0);assert.equal(options.cancelId,0);
    assert(!options.detail.includes(f.root));effect();return {response:1};
   }}};
 const approve=require('../src/main-domains/plugin-hosts').createPluginHostsDomain(ctx).approveDesktopPluginContribution;
 assert.equal(await approve(details),true);
 effect=()=>owner.createdAt++;
 assert.equal(await approve(details),false);
 for(const contributionId of ['project-media.browse','proactive-review.automation']){
  const pluginId=contributionId.split('.')[0];
  assert.equal(await approve({...details,pluginId,contributionId}),false);
 }
 effect=()=>{ctx.win={isDestroyed:()=>false};};
 assert.equal(await approve(details),false);
});

test('legacy Bot can explicitly disconnect its old Vault without inheriting read, write or sync access',async t=>{
 const f=await setup(t),call=f.invoke,owner=f.dependencies.getBot('a');
 const note=path.join(f.paths.vault,'Notes','技术记录.md');
 const contents=fs.readFileSync(note,'utf8');
 const original=owner.createdAt;
 await call('obsidian.connect',{mode:'read-write'});
 const prior=await call('obsidian.auto-sync',{enabled:true});
 const file=path.join(f.root,'obsidian-grants-v1',crypto.createHash('sha256').update('a').digest('hex')+'.json');
 const originalGrant=fs.readFileSync(file,'utf8');
 delete owner.createdAt;
 let effect=()=>{};
 const ctx={assertExecutionOpen(){},botById:f.dependencies.getBot,validBotId:id=>id==='a',isNodeBot:()=>false,
  store:{ensureSpace:id=>f.paths[id]},win:{isDestroyed:()=>false},
  dialog:{async showMessageBox(win,options){
   assert.equal(win,ctx.win);assert.match(options.detail,/Fixture a \(a\)/);
   assert.equal(options.defaultId,0);assert.equal(options.cancelId,0);
   effect();return {response:1};
  }}};
 const approve=require('../src/main-domains/plugin-hosts').createPluginHostsDomain(ctx).approveDesktopPluginContribution;
 const request=action=>approve({pluginId:'obsidian',botId:'a',contributionId:'obsidian.'+action,
  title:action,capabilities:['obsidian.configure'],input:{}});
 await assert.rejects(request('connect'),{code:'OBSIDIAN_OWNER_INVALID'});
 await assert.rejects(request('auto-sync'),{code:'OBSIDIAN_OWNER_INVALID'});
 assert.equal(await request('status'),true);
 assert.deepEqual(await call('obsidian.status'),{connected:false,revision:prior.revision,reason:'reconnect-required'});
 await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'}));
 await assert.rejects(call('obsidian.save',{title:'Legacy',body:'Legacy'}));
 await assert.rejects(call('obsidian.sync'));
 assert.equal(f.readerCalls(),0);
 effect=()=>{ctx.botById=()=>({...owner});};
 assert.equal(await request('disconnect'),false);
 ctx.botById=f.dependencies.getBot;
 effect=()=>{owner.createdAt=original;};
 assert.equal(await request('disconnect'),false);
 delete owner.createdAt;
 assert.equal(fs.readFileSync(file,'utf8'),originalGrant);
 effect=()=>{};
 assert.equal(await request('disconnect'),true);
 assert.deepEqual(await call('obsidian.disconnect'),{connected:false,revision:prior.revision+1});
 assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).grant,null);
 owner.createdAt=original;
 assert.equal((await call('obsidian.status')).connected,false);
 await assert.rejects(call('obsidian.read',{note:'Notes/技术记录.md'}));
 assert.equal(fs.readFileSync(note,'utf8'),contents);
});

test('Project Media keeps the historical group priority, newest files and numeric order before pagination',async t=>{
 const f=await setup(t),root=f.paths['project-a'],projectId=f.p.id;
 for(const [rel,at] of [['references/intro.png',500],['posters/shot10.png',200],['posters/shot2.png',200],
   ['posters/shot3.png',300],['exports/final.png',100]]){
  const file=path.join(root,rel);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  fs.writeFileSync(file,fixturePng);fs.utimesSync(file,at,at);
 }
 const browse=extra=>f.invoke('project-media.browse',{projectId,...extra});
 const result=await browse();
 assert.deepEqual(result.assets.map(a=>[a.group,a.name]),[
  ['成片','final.png'],['工程素材','shot3.png'],['工程素材','shot2.png'],['工程素材','shot10.png'],['参考片','intro.png']]);
 assert.equal((await browse({offset:1})).assets[0].name,'shot3.png');
 assert.equal((await browse({folder:'references'})).assets[0].group,'参考片');
});

test('Project Media tickets expire if the Bot or its workspace changes during selection or native save',async t=>{
 let owner;
 const f=await setup(t,{chooseMediaOutput(){owner.createdAt++;return path.join(f.root,'stale.webp');}});
 owner=f.dependencies.getBot('a');
 const projectId=f.p.id;
 fs.writeFileSync(path.join(f.paths['project-a'],'shot.png'),fixturePng);
 const browse=async()=>(await f.invoke('project-media.browse',{projectId})).assets[0].id;
 const preview=id=>f.invoke('project-media.preview',{projectId,id});
 const id=await browse();
 owner.createdAt++;
 await assert.rejects(preview(id),{code:'MEDIA_CHANGED'});
 const fresh=await browse();
 await assert.rejects(f.invoke('project-media.export',{projectId,id:fresh,mode:'poster'}),{code:'MEDIA_CHANGED'});
 assert.equal(fs.existsSync(path.join(f.root,'stale.webp')),false);
 const newer=await browse();
 fs.renameSync(f.paths.a,f.paths.a+'-replaced');fs.mkdirSync(f.paths.a,{mode:0o700});
 await assert.rejects(preview(newer),{code:'MEDIA_CHANGED'});
 assert.deepEqual(f.previews,[]);
 delete owner.createdAt;
 const legacy=await browse();
 assert.equal((await preview(legacy)).handedOff,true);
 owner.createdAt=1796900000001;
 await assert.rejects(preview(legacy),{code:'MEDIA_CHANGED'});
});

test('Project Media restores local workbench source groups, order, exclusions and scoped previews', async t => {
 const f=await setup(t), projectId=f.p.id, project=f.paths['project-a'];
 const directory=path.join(project,'.project-media-workbench');
 fs.mkdirSync(directory,{mode:0o700});
 const file=path.join(directory,'instance.json');
 for(const relative of ['unlisted.png','footage/misc.png','footage/reel/private/raw.png','footage/reel/final.png','photos/ref.png']){
   const target=path.join(project,relative);fs.mkdirSync(path.dirname(target),{recursive:true});
   fs.writeFileSync(target,fixturePng);
 }
 const state={project,id:crypto.createHash('sha256').update(project).digest('hex').slice(0,12),
   sources:[{id:'footage',directory:path.join(project,'footage'),label:'Camera',group:'Raw',rules:[
     {prefix:'reel/',group:'Final',excludeSegments:['private']}]},
     {id:'photos',directory:path.join(project,'photos'),label:'Photos',group:'Reference'}],
   groupPriority:['Reference','Final','Raw']};
 fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});
 const browse=(more={})=>f.invoke('project-media.browse',{projectId,...more});
 const view=await browse();
 assert.equal(view.matching,4);
 assert.deepEqual(view.assets.slice(0,2).map(a=>[a.name,a.group,a.source,a.folder]),
   [['ref.png','Reference','Photos','/'],['final.png','Final','Camera','reel']]);
 assert(view.assets.slice(2).every(a=>a.group==='Raw'));
 assert.equal((await browse({folder:'reel/private'})).matching,1);
 assert(!JSON.stringify(view).includes(project));
 const id=view.assets[0].id;
 assert.equal((await f.invoke('project-media.preview',{projectId,id})).handedOff,true);
 fs.writeFileSync(file,JSON.stringify({...state,sources:state.sources.slice(0,1)}));
 await assert.rejects(f.invoke('project-media.preview',{projectId,id}),{code:'MEDIA_CHANGED'});
});

test('legacy media preferences cannot authorize a directory or redirect the host', async t => {
 const f=await setup(t), projectId=f.p.id, project=f.paths['project-a'];
 const directory=path.join(project,'.project-media-workbench');
 fs.mkdirSync(directory,{mode:0o700});
 const file=path.join(directory,'instance.json');
 const id=crypto.createHash('sha256').update(project).digest('hex').slice(0,12);
 const source={id:'project',directory:project,label:'Project',group:'Default'};
 fs.writeFileSync(path.join(f.paths.outside,'forbidden.png'),fixturePng);
 const browse=()=>f.invoke('project-media.browse',{projectId});
 const save=value=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
 save({id,project,sources:[{...source,directory:f.paths.outside}]});
 await assert.rejects(browse(),{code:'PROJECT_MEDIA_SOURCE_UNBOUND'});
 const link=path.join(project,'redirect');
 fs.symlinkSync(f.paths.outside,link,'dir');
 save({id,project,sources:[{...source,directory:link}]});
 await assert.rejects(browse(),{code:'PROJECT_MEDIA_SOURCE_UNBOUND'});
 save({id:'wrong',project,sources:[source]});
 await assert.rejects(browse(),{code:'PROJECT_MEDIA_INVALID_STATE'});
 save({id,project,sources:[{...source,rules:[{prefix:'out/',group:'Export',excludeSegments:[{}]}]}]});
 await assert.rejects(browse(),{code:'PROJECT_MEDIA_INVALID_STATE'});
 fs.unlinkSync(file);
 fs.symlinkSync(path.join(f.paths.outside,'forbidden.png'),file);
 await assert.rejects(browse(),{code:'PROJECT_MEDIA_INVALID_STATE'});
});
