'use strict';
const fs=require('node:fs'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
function makeAgentFixture(root,runtime,cwd='/owned/project') {
 const home=path.join(root,runtime);fs.mkdirSync(home,{recursive:true,mode:0o700});
 const write=(relative,object,jsonl=false)=>{const file=path.join(home,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,jsonl?object.map(x=>JSON.stringify(x)).join('\n')+'\n':JSON.stringify(object),{mode:0o600});return file;};
 const user='HISTORY_CONFIRMATION_MARKER '+runtime+' original user decision',answer='HISTORY_PRIOR_ASSISTANT '+runtime+' earlier answer',secret='DO_NOT_EXPORT_REASONING_OR_AUTH';
 let file,db;
 const messages=[{id:'u1',type:'message',role:'user',content:[{type:'input_text',text:user}],sessionId:'native-1',cwd,timestamp:1700000000000},{id:'a1',type:'message',role:'assistant',content:[{type:'output_text',text:answer}],sessionId:'native-1',cwd,timestamp:1700000001000}];
 if(['workbuddy','codebuddy'].includes(runtime)) {
  file=write('projects/owned/native-1.jsonl',[messages[0],{type:'reasoning',text:secret},{type:'function_call_result',output:secret},messages[1]],true);
  if(runtime==='workbuddy') {db=new DatabaseSync(path.join(home,'workbuddy.db'));db.exec('CREATE TABLE sessions(id TEXT,cwd TEXT,title TEXT,custom_title TEXT,created_at INTEGER,updated_at INTEGER,deleted_at INTEGER,model TEXT)');db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)').run('native-1',cwd,'WorkBuddy 原始项目会话',null,1700000000000,1700000001000,null,'original-model');db.close();}
 }else if(runtime==='kimi') {
  write('sessions/workspace/native-1/state.json',{id:'native-1',version:1,cwd,createdAt:1700000000000,updatedAt:1700000001000,archived:false,agents:{main:{}},custom:{title:'Kimi 原始项目会话'}});
  const wrap=(role,text,time)=>({type:'agent.message.appended',time,message:{message:{role,content:[{type:'think',text:secret},{type:'text',text}]},meta:{createdAt:time}}});
  file=write('sessions/workspace/native-1/agents/main/wire.jsonl',[{type:'profile.bind',systemPrompt:secret},wrap('user',user,1700000000000),{type:'context.append_message',message:{role:'user',content:[{type:'text',text:secret}]}},wrap('assistant',answer,1700000001000)],true);
 }else if(runtime==='pi') {
  file=write('sessions/owned/session.jsonl',[{type:'session',id:'native-1',version:3,cwd,timestamp:1700000000000},...messages.map(m=>({type:'message',id:m.id,parentId:m.id==='u1'?null:'u1',timestamp:m.timestamp,message:{role:m.role,content:[{type:'thinking',thinking:secret},{type:'text',text:m.role==='user'?user:answer}]}}))],true);
 }else if(runtime==='claude') {
  file=write('projects/owned/native-1.jsonl',messages.map(m=>({type:m.role,uuid:m.id,sessionId:m.sessionId,cwd,timestamp:m.timestamp,message:{role:m.role,content:[{type:'thinking',thinking:secret},{type:'text',text:m.role==='user'?user:answer}]}})),true);
 }else if(runtime==='hermes') {
  file=path.join(home,'state.db');db=new DatabaseSync(file);db.exec('CREATE TABLE sessions(id TEXT,cwd TEXT,title TEXT,started_at REAL,model TEXT,archived INTEGER); CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp REAL)');
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)').run('native-1',cwd,'Hermes conversation',1700000000,'original-model',0);
  for(const [i,role,body] of [[1,'user',user],[2,'system',secret],[3,'assistant',answer]]) db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run(i,'native-1',role,body,1700000000+i);
  db.close();
 }else if(['zcode','opencode'].includes(runtime)) {
  file=path.join(home,runtime==='zcode'?'cli/db/db.sqlite':'opencode.db');fs.mkdirSync(path.dirname(file),{recursive:true});db=new DatabaseSync(file);
  db.exec('CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_created INTEGER,time_updated INTEGER,time_archived INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,data TEXT,time_created INTEGER); CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,data TEXT,time_created INTEGER)');
  db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?)').run('native-1',cwd,runtime+' conversation',1700000000000,1700000001000,null);
  for(const m of messages){db.prepare('INSERT INTO message VALUES(?,?,?,?)').run(m.id,'native-1',JSON.stringify({role:m.role,modelID:'original-model'}),m.timestamp);db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run(m.id+'-text',m.id,'native-1',JSON.stringify({type:'text',text:m.role==='user'?user:answer}),m.timestamp);db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run(m.id+'-reasoning',m.id,'native-1',JSON.stringify({type:'reasoning',text:secret}),m.timestamp);}
  db.close();
 }else if(runtime==='gemini') {
  write('projects.json',{projects:{[cwd]:'owned-proj'}});
  write('tmp/owned-proj/.project_root',cwd);
  file=write('tmp/owned-proj/chats/session-2026-11-20T10-00-00-native1.jsonl',[
   {kind:'main',sessionId:'native-1',startTime:'2026-11-20T10:00:00.000Z',lastUpdated:'2026-11-20T10:00:05.000Z'},
   {id:'u1',type:'user',timestamp:'2026-11-20T10:00:01.000Z',content:user},
   {$set:{lastUpdated:'2026-11-20T10:00:02.000Z'}},
   {id:'a1',type:'gemini',timestamp:'2026-11-20T10:00:03.000Z',content:answer,thoughts:[{text:secret}],model:'gemini-2.5-pro'},
   {id:'i1',type:'info',timestamp:'2026-11-20T10:00:04.000Z',content:secret}
  ],true);
 }else if(runtime==='agy') {
  file=path.join(home,'conversation_summaries.db');db=new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,preview TEXT,step_count INTEGER,last_modified_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,project_id TEXT,agent_name TEXT,last_user_input_time TEXT); CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED,chunk_index UNINDEXED,chunk_first_step UNINDEXED,chunk_last_step UNINDEXED,last_modified_time UNINDEXED,step_count UNINDEXED,last_step_created_at UNINDEXED,archived UNINDEXED,title,workspace,project,user_body,agent_body);');
  const uri='file://'+cwd;
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('native-1','AGY conversation',user,2,'2026-11-20T10:00:03.000Z',JSON.stringify([uri]),'COMPLETED','IDE','owned','antigravity','2026-11-20T10:00:01.000Z');
  db.prepare('INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('native-1',0,0,1,'2026-11-20T10:00:03.000Z',2,'2026-11-20T10:00:03.000Z',0,'AGY conversation',cwd,'owned',user,answer);
  db.close();
 }
 return {home,file,user,answer,secret,source:{runtime,path:home,label:runtime}};
}
module.exports={makeAgentFixture};
