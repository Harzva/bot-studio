'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {fixture,temporary,openbotRoot}=require('./helpers.cjs');
const {createService}=require('../../vendor/zhitro-wave/src/server.cjs');
const {identityFixture}=require('./identity-fixture.cjs');
const {openAssetStore}=require('../../vendor/zhitro-wave/src/store.cjs');
const {authorityFromCore,moduleAt}=require('../../vendor/zhitro-wave/src/openbot-host.cjs');
const config=()=>JSON.parse(fs.readFileSync(path.join(__dirname,'./fixtures/team-console/console.json'),'utf8'));
test('a team retains one console across many declared workspaces, revisions, retries and restart',async t=>{
  const f=await fixture(t),initial=f.call(f.alice,'getConsole').console;
  assert.equal(initial.version,0);assert.equal(initial.status,'unconfigured');
  const saved=f.call(f.alice,'configureConsole',{expectedVersion:0,config:config(),operationId:'configure'});
  assert.equal(saved.consoleId,initial.id);assert.equal(saved.version,1);
  assert.equal(f.call(f.alice,'configureConsole',{expectedVersion:0,config:config(),operationId:'configure'}).duplicate,true);
  assert.throws(()=>f.call(f.alice,'configureConsole',{expectedVersion:0,config:config()}),{code:'ZW_VERSION_CONFLICT'});
  const changed=config();changed.workspaceRefs.push({id:'sample-third',name:'第三个示例空间'});
  f.call(f.alice,'configureConsole',{expectedVersion:1,config:changed});await f.restart();
  const console=f.call(f.alice,'getConsole').console;
  assert.equal(console.id,initial.id);assert.equal(console.version,2);assert.equal(console.workspaceRefs.length,3);
  assert.equal(console.entry.implemented,false);assert.equal(console.steward.bindingStatus,'unbound');assert.equal(console.steward.executionEnabled,false);
  const db=new DatabaseSync(f.store.file,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM team_consoles WHERE team=?').get(f.teamId).n,1);}finally{db.close();}
});
test('team isolation and member authority survive console configuration and administrator handover',async t=>{
  const f=await fixture(t);f.call(f.alice,'configureConsole',{expectedVersion:0,config:config(),operationId:'old-admin'});
  const team2=f.team(f.alice,'createTeam',{name:'第二团队'}).result.teamId;
  const other=f.call(f.alice,'getConsole',{teamId:team2}).console;
  assert.notEqual(other.id,f.call(f.alice,'getConsole').console.id);assert.equal(other.version,0);
  assert.throws(()=>f.call(f.bob,'configureConsole',{expectedVersion:1,config:config()}),{code:'ZW_REVIEWER_REQUIRED'});
  const memberView=f.call(f.bob,'getConsole').console;assert.deepEqual(memberView.workspaceRefs,[]);assert.equal(memberView.workspaceRefsVisible,false);
  assert.throws(()=>f.call(f.bob,'getConsole',{teamId:team2}),{code:'ZW_FORBIDDEN'});
  const state=f.team(f.alice,'state'),member=state.members.find(row=>row.name==='bob'),team=state.teams.find(row=>row.id===f.teamId);
  const transfer=f.team(f.alice,'transferAdmin',{teamId:f.teamId,targetMemberId:member.id,expectedRevision:team.revision}).result;
  const current=f.team(f.bob,'state').teams.find(row=>row.id===f.teamId);
  f.team(f.bob,'acceptTransfer',{transferId:transfer.transferId,expectedRevision:current.revision});
  assert.throws(()=>f.call(f.alice,'configureConsole',{expectedVersion:0,config:config(),operationId:'old-admin'}),{code:'ZW_REVIEWER_REQUIRED'});
  assert.equal(f.call(f.bob,'getConsole').console.access.canConfigure,true);
});
test('console configuration rejects injected authority, executable entries and duplicate workspace declarations',async t=>{
  const f=await fixture(t),base=config();
  for(const value of [{...base,botId:'pretend-bound-bot'},{...base,workspaceRefs:[base.workspaceRefs[0],base.workspaceRefs[0]]},{...base,pages:{...base.pages,adminEntry:'../admin.html'}},{...base,pages:{...base.pages,adminEntry:'https://elsewhere.test/admin.html'}},{...base,pages:{displayEntry:'index.html',adminEntry:'index.html'}},{...base,pages:{...base.pages,nodeIntegration:true}}])assert.throws(()=>f.call(f.alice,'configureConsole',{expectedVersion:0,config:value}));
  assert.equal(f.call(f.alice,'getConsole').console.version,0);
});
test('console schema upgrade preserves existing source data and future stores fail closed',async t=>{
  const f=await fixture(t),record=f.call(f.alice,'putSource',{record:f.record()});
  await f.store.close();const db=new DatabaseSync(f.store.file);db.exec('DROP TABLE team_consoles;DROP TABLE machine_policies;PRAGMA user_version=1;');db.close();
  await f.restart();assert.equal(f.call(f.alice,'getSource',{recordId:record.recordId}).record.title,'项目需求整理');
  assert.equal(f.call(f.alice,'getConsole').console.version,0);
  await f.store.close();const future=new DatabaseSync(f.store.file);future.exec('PRAGMA user_version=99');future.close();
  await assert.rejects(openAssetStore({dir:path.dirname(f.store.file),authorize:authorityFromCore(f.core),acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock}),{code:'ZW_UNSUPPORTED_STORE'});
});
test('signed HTTP console routes keep one descriptor, require fresh admin authority and serve a login-only web entry',async t=>{
  const dir=temporary(),identity=await identityFixture(path.join(dir,'identity')),service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});
  t.after(async()=>{await service.close();await identity.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  const alice=await identity.login('alice');
  async function request(group,action,input,token=alice.token){return fetch(service.url+'/api/'+group+'/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(input)});}
  const teamId=(await(await request('team','createTeam',{name:'总控台HTTP试验',operationId:'team'})).json()).result.teamId;
  const before=(await(await request('console','get',{teamId})).json()).console;
  const first=await request('console','configure',{teamId,expectedVersion:0,config:config(),operationId:'configure'});assert.equal(first.status,200);
  const repeated=await request('console','configure',{teamId,expectedVersion:0,config:config(),operationId:'configure'});assert.equal((await repeated.json()).duplicate,true);
  assert.equal((await(await request('console','get',{teamId})).json()).console.id,before.id);
  assert.equal((await request('assets','getConsole',{teamId})).status,404);
  assert.equal((await request('console','create',{teamId})).status,404);
  assert.equal(before.entry.implemented,true);const page=await fetch(service.url+before.entry.path);assert.equal(page.status,200);assert.match(page.headers.get('content-type'),/text\/html/);assert.match(await page.text(),/邮箱登录/);
  await identity.request('/sign-out',{},alice.token);assert.equal((await request('console','get',{teamId})).status,401);
});
