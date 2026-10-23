'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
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
module.exports={makeCodex,sourceHashes};
