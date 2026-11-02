'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {openTeamCore,authorityFromCore,moduleAt}=require('../../vendor/zhitro-wave/src/openbot-host.cjs');
const {openAssetStore}=require('../../vendor/zhitro-wave/src/store.cjs');
const workspace=path.resolve(__dirname,'../..');
const openbotRoot=process.env.ZHITRO_OPENBOT_ROOT||workspace;
const historyRoot=process.env.ZHITRO_HISTORY_ROOT||workspace;
const person=name=>({issuer:'https://identity.example.test',id:'subject-'+name,name,email:name+'@example.test',sessionId:'session-'+name,emailVerified:true});
function temporary(){const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'zhitro-wave-')));fs.chmodSync(dir,0o700);return dir;}
async function fixture(t,{clock}={}){
  const dir=temporary();let core=await openTeamCore(openbotRoot,path.join(dir,'team')),store;
  const options=()=>({dir:path.join(dir,'assets'),authorize:authorityFromCore(core),acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock,clock});
  store=await openAssetStore(options());let seq=0;
  const [alice,bob,charlie]=['alice','bob','charlie'].map(person);
  const team=(p,action,value={})=>core.dispatch(p,action,{...value,...(['state','messages','previewInvite'].includes(action)?{}:{operationId:value.operationId||'team_op_'+ ++seq})});
  const teamId=team(alice,'createTeam',{name:'智拓巨浪实验公司'}).result.teamId;
  const join=(p,departmentIds=[])=>team(p,'acceptInvite',{code:team(alice,'createInvite',{teamId,departmentIds}).result.code}).result;
  join(bob);
  const call=(p,action,value={})=>store.dispatch(p,action,{teamId,...value,...(['getAccessPolicy','checkMachineAccess','listNodes','getConsole','heartbeat','overview','getSource','search','suggestProfile','listAssets','getAsset','listPlugins','audit'].includes(action)?{}:{operationId:value.operationId||'asset_op_'+ ++seq})});
  const deviceId=call(alice,'registerDevice',{deviceId:'alice_mac_01'}).deviceId;
  const record=(extra={})=>({schema:'openbot.company-source/1',deviceId,sourceId:'codex-source',nativeId:'thread_1',revision:1,kind:'chat',title:'项目需求整理',visibility:'private',messages:[{id:'msg1',role:'user',text:'先确认需求和资料来源，再起草方案。'},{id:'msg2',role:'assistant',text:'将范围、来源与待确认项分别整理，交由负责人验收。'}],coverage:{status:'complete'},...extra});
  const payload=()=>({title:'需求核查方法',summary:'先核对需求和资料来源，保留待确认项。',tags:['需求分析'],steps:['确认输入范围','核对资料来源','交由人工验收'],output:'需求清单与待确认项',validation:'业务负责人逐项确认'});
  async function close(){await store.close();await core.close();}
  if(t)t.after(async()=>{await close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  return {dir,alice,bob,charlie,teamId,team,join,call,deviceId,record,payload,get core(){return core;},get store(){return store;},
    async restart(){await close();core=await openTeamCore(openbotRoot,path.join(dir,'team'));store=await openAssetStore(options());},close};
}
function sourceHashes(home){
  const out={};function visit(dir){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())visit(file);else out[path.relative(home,file)]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}}visit(home);return out;
}
function makeCodex(dir,count=30){
  const {DatabaseSync}=require('node:sqlite'),home=path.join(dir,'codex-source');fs.mkdirSync(home,{mode:0o700});fs.mkdirSync(path.join(home,'sessions'));
  const state=new DatabaseSync(path.join(home,'state_5.sqlite'));
  state.exec('CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER);INSERT INTO _sqlx_migrations VALUES(61,1);CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);');
  for(let p=0;p<3;p++){state.prepare('INSERT INTO projects VALUES(?,?,?)').run('project_'+p,'合成项目'+p,p);state.prepare('INSERT INTO project_roots VALUES(?,?,?)').run('project_'+p,0,path.join(dir,'synthetic-project-'+p));}
  const history=new DatabaseSync(path.join(home,'thread_history_1.sqlite'));
  history.exec('CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER);INSERT INTO _sqlx_migrations VALUES(8,1);CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER);CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);');
  for(let i=0;i<count;i++){
    const tid='thread_'+i,rollout=path.join(home,'sessions',tid+'.jsonl');fs.writeFileSync(rollout,JSON.stringify({type:'session_meta',payload:{id:tid}})+'\n',{mode:0o600});
    state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tid,rollout,'project_'+i%3,'合成需求会话'+i,'合成需求会话'+i,1700000000,1700000001,null,null,path.join(dir,'synthetic-project-'+i%3),'cli','paginated',0);
    for(const [ordinal,type,body] of [[1,'userMessage',{content:[{type:'text',text:'先确认需求和资料来源，再起草方案。\napi_key="PRIVATE_SOURCE_CREDENTIAL"'}]}],[2,'agentMessage',{text:'将范围、来源与待确认项分别整理，交由负责人验收。'}],[3,'reasoning',{text:'PRIVATE_REASONING_DO_NOT_EXPORT'}]])history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(tid,'turn_1','item_'+ordinal,ordinal,1700000000000+ordinal,JSON.stringify({type,...body}),type,ordinal);
    history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(tid,fs.statSync(rollout).size,4);
  }
  state.close();history.close();
  fs.writeFileSync(path.join(home,'auth.json'),'{"token":"PRIVATE_AUTH_DO_NOT_READ"}',{mode:0o600});
  fs.writeFileSync(path.join(home,'MEMORY.md'),'交付前检查引用来源。\ntoken="PRIVATE_MEMORY_CREDENTIAL"',{mode:0o600});
  fs.mkdirSync(path.join(home,'skills','requirements'),{recursive:true});fs.writeFileSync(path.join(home,'skills','requirements','SKILL.md'),'# 需求核查\n先确认范围，再提出待确认项。',{mode:0o600});
  return home;
}
const plugin=()=>({schema:'openbot.workspace-plugin/1',id:'com.zhitro.wave.requirements',version:'0.1.0',hostApi:'workspace-plugin/1',entry:'workspace.json',capabilities:[{name:'knowledge.search',scope:'installed-space'},{name:'assets.list',scope:'installed-space'}],dataNamespace:'requirements',migrations:[],dependencies:[]});
const workRecord=(deviceId,extra={})=>({...JSON.parse(fs.readFileSync(path.join(__dirname,'./fixtures/work-report.json'),'utf8')),deviceId,...extra});
module.exports={fixture,temporary,person,workspace,openbotRoot,historyRoot,sourceHashes,makeCodex,plugin,workRecord};
