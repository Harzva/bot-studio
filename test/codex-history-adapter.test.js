'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { createCodexHistoryAdapter } = require('../src/codex-history/index.cjs');
const { CodexHistoryService } = require('../src/codex-history-service');
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t, { wal = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-history-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
    INSERT INTO projects VALUES('p1','Actual project',0); INSERT INTO project_roots VALUES('p1',0,'/private/repo');`);
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  fs.mkdirSync(path.join(home, 'sessions'));
  const rollout = path.join(home, 'sessions', 'rollout-t1.jsonl');
  fs.writeFileSync(rollout, '{"type":"session_meta","payload":{"id":"t1"}}\n');
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('t1',rollout,null,'Old title','Named conversation',1,2,'model-evidence','provider','/private/repo','cli','paginated',0);
  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run('t1',fs.statSync(rollout).size,100);
  fs.writeFileSync(path.join(home,'.codex-global-state.json'),JSON.stringify({
    'local-projects':{old:{id:'old',name:'Legacy label',rootPaths:['/private/repo']}},
    'thread-project-assignments':{t1:{projectKind:'local',projectId:'old'}},
    'app-server-project-id-by-legacy-project-id-by-host':{['local:'+home]:{old:'p1'}},
    'irrelevant_secret':'MUST_NOT_EXPORT',
  }));
  function item(id,type,body={},thread='t1',ordinal=Number(id.replace(/\D/g,''))) {
    history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(thread,'turn1',id,ordinal,1000,JSON.stringify({type,...body}),type,ordinal);
  }
  item('i1','userMessage',{content:[{type:'text',text:'hello'}]});
  item('i2','agentMessage',{text:'answer'});
  if (wal) { state.exec('PRAGMA journal_mode=WAL; INSERT INTO projects VALUES(\'p2\',\'WAL project\',1)'); history.exec('PRAGMA journal_mode=WAL; UPDATE thread_items SET created_at_ms=1001'); }
  const adapter = createCodexHistoryAdapter({homes:[{path:home,label:'Test'}]});
  const sourceId = adapter.discoverSources()[0].id;
  t.after(() => { state.close(); history.close(); });
  return {home,state,history,adapter,sourceId,item,rollout,threadId:sourceId+':thread:t1',projectId:sourceId+':project:p1'};
}
function snapshot(home) { return Object.fromEntries(fs.readdirSync(home).filter(p=>fs.statSync(path.join(home,p)).isFile()).map(p=>[p,hash(fs.readFileSync(path.join(home,p)))])); }
test('native project and desktop legacy membership merge once without cwd inference',t=>{
 const f=fixture(t); f.state.prepare('INSERT INTO threads SELECT ?,rollout_path,NULL,?,NULL,created_at,updated_at,NULL,NULL,cwd,source,history_mode,archived FROM threads WHERE id=?').run('t2','Unknown','t1');
 const p=f.adapter.listProjects(f.sourceId); assert.equal(p.projects.length,1); assert.equal(p.projects[0].threadCount,1);assert.equal(p.projects[0].name,'Actual project');assert.equal(p.unassigned.unknownCount,1);
 const threads=f.adapter.listThreads(f.sourceId,{projectId:f.projectId});assert.equal(threads.items[0].title,'Named conversation');assert.equal(threads.items[0].modelEvidence,'thread-metadata');
 assert.equal(f.adapter.listThreads(f.sourceId,{}).items[0].membership,'unknown');assert.ok(!JSON.stringify(p).includes('MUST_NOT_EXPORT'));
});
test('reads paginated real DTOs and does not expose hidden/system/reasoning/tool output',t=>{
 const f=fixture(t); f.item('i3','reasoning',{text:'PRIVATE_REASONS'});f.item('i4','systemMessage',{text:'SYSTEM_SECRET'});f.item('i5','commandExecution',{command:'AUTH_SECRET',aggregatedOutput:'TOKEN_SECRET'});f.item('i6','newType',{text:'UNKNOWN_SECRET'});
 const before=snapshot(f.home);const r=f.adapter.readThread(f.sourceId,f.threadId); const serialized=JSON.stringify(r);
 assert.deepEqual(r.items.map(x=>x.kind),['user','assistant','event','unsupported']);assert.equal(r.coverage.status,'complete');for(const secret of ['PRIVATE_REASONS','SYSTEM_SECRET','AUTH_SECRET','TOKEN_SECRET','UNKNOWN_SECRET'])assert.ok(!serialized.includes(secret));assert.deepEqual(snapshot(f.home),before);
 assert.equal(r.items[1].model,null);assert.equal(r.thread.model,'model-evidence');
});
test('existing WAL source remains byte unchanged and WAL-only project is visible',t=>{
 const f=fixture(t,{wal:true});const before=snapshot(f.home);assert.equal(f.adapter.listProjects(f.sourceId).projects.length,2);assert.equal(f.adapter.readThread(f.sourceId,f.threadId).items.length,2);assert.deepEqual(snapshot(f.home),before);
});
test('missing source SHM does not create sidecars',t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.home,'state_5.sqlite-wal'),'invalid-owned-fixture');const before=snapshot(f.home);assert.ok(['available','unsupported'].includes(f.adapter.discoverSources()[0].status));assert.deepEqual(snapshot(f.home),before);
});
test('missing source is explicit, duplicate canonical homes collapse',t=>{
 const f=fixture(t);const alias=path.join(f.home,'alias');fs.symlinkSync(f.home,alias);const adapter=createCodexHistoryAdapter({homes:[f.home,alias,path.join(f.home,'missing')]});const sources=adapter.discoverSources();assert.equal(sources.length,2);assert.equal(sources[1].status,'unavailable');
});
test('source and thread identities prevent cross-home mixing',t=>{
 const a=fixture(t),b=fixture(t);assert.notEqual(a.sourceId,b.sourceId);assert.throws(()=>a.adapter.readThread(a.sourceId,b.threadId),{code:'CODEX_HISTORY_INVALID_ARGUMENT'});assert.throws(()=>a.adapter.listProjects(b.sourceId),{code:'CODEX_HISTORY_SOURCE_NOT_FOUND'});
});
test('host project directories group local assigned and unassigned CWDs before applying bounds', async t => {
  const f = fixture(t);
  const other = fixture(t);
  const service = new CodexHistoryService({ homes: [{ path: f.home }, { path: other.home }], authorize: () => {} });
  t.after(() => service.close());
  const insert = f.state.prepare(`INSERT INTO threads
    SELECT ?, rollout_path, ?, 'PRIVATE_TITLE', NULL, 1, ?, NULL, NULL, ?, source, history_mode, ?
    FROM threads WHERE id = 't1'`);
  f.state.exec('BEGIN');
  for (let i = 0; i < 740; i++) insert.run('duplicate-' + i, null, 100 + i, '/busy/repo', 0);
  f.state.exec('COMMIT');
  insert.run('assigned', 'p1', 24, '/assigned/repo', 0);
  insert.run('other-cwd', null, 20, '/older/local', 0);
  insert.run('remote-host', null, 1000, '/remote/host', 0);
  insert.run('remote-project', 'p1', 1000, '/remote/project', 0);
  insert.run('archived', null, 1000, '/archived/local', 1);
  const desktop = path.join(f.home, '.codex-global-state.json');
  const metadata = JSON.parse(fs.readFileSync(desktop));
  metadata['thread-project-membership-host-ids'] = { 'remote-host': 'remote' };
  metadata['thread-project-assignments']['remote-project'] = { projectKind: 'remote', projectId: 'p1' };
  fs.writeFileSync(desktop, JSON.stringify(metadata));
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const before = snapshot(f.home);
  const result = await service.projectDirectories({ ...scope, sourceIds: [f.sourceId] });
  assert.deepEqual(result.directories.map(row => row.canonicalPath), ['/busy/repo', '/assigned/repo', '/older/local', '/private/repo']);
  assert.ok(result.directories.every(row => row.sourceId === f.sourceId && row.runtime === 'codex'));
  assert.equal(result.directories[0].threadCount, 740);
  assert.equal(result.directories[3].registered, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TITLE|rollout|threadId|remote\/|archived\//);
  assert.deepEqual(snapshot(f.home), before);
  await assert.rejects(service.read({ ...scope, action: 'projectDirectories' }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  await assert.rejects(service.projectDirectories({ ...scope, spaceId: 'team' }), { code: 'CODEX_HISTORY_SCOPE_DENIED' });
  fs.writeFileSync(desktop, '{damaged');
  const partial = await service.projectDirectories({ ...scope, sourceIds: [f.sourceId] });
  assert.equal(partial.truncated, true);
  assert.deepEqual(partial.directories.map(row => row.canonicalPath), ['/private/repo']);
});
test('project sessions read only exact local, nonarchived Codex metadata through the host worker', async t => {
  const first = fixture(t, { wal: true });
  const second = fixture(t);
  const cwd = '/private/repo';
  const scope = { spaceId: 'personal', scopeRevision: 1, cwd };
  const service = new CodexHistoryService({
    homes: [{ path: first.home }, { path: second.home }, { path: path.join(second.home, 'missing') }],
    authorize: () => {}
  });
  t.after(() => service.close());

  const insert = first.state.prepare(`INSERT INTO threads
    SELECT ?, rollout_path, NULL, ?, NULL, 1, 100, NULL, NULL, ?, source, history_mode, ?
    FROM threads WHERE id = 't1'`);
  for (let i = 0; i < 40; i++) insert.run('other-' + i, 'OUT_OF_SCOPE_TITLE', cwd + '/nested', 0);
  insert.run('archived', 'ARCHIVED_TITLE', cwd, 1);
  insert.run('remote', 'REMOTE_TITLE', cwd, 0);
  insert.run('projectless', 'PRIVATE_FIRST_USER_MESSAGE', cwd, 0);
  first.state.prepare('UPDATE threads SET name = ? WHERE id = ?')
    .run('check /Volumes/private-account/test, api_key=fixture-private-value', 't1');
  const configPath = path.join(first.home, '.codex-global-state.json');
  const desktop = JSON.parse(fs.readFileSync(configPath));
  desktop['thread-project-membership-host-ids'] = { remote: 'remote-host' };
  desktop['projectless-thread-ids'] = ['projectless'];
  fs.writeFileSync(configPath, JSON.stringify(desktop));

  const before = [snapshot(first.home), snapshot(second.home)];
  const result = await service.projectSessions(scope);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.sessions.map(session => session.nativeId), ['projectless', 't1', 't1']);
  assert.equal(new Set(result.sessions.map(session => session.threadId)).size, 3);
  assert.deepEqual(Object.keys(result.sessions[0]).sort(), ['nativeId', 'sourceId', 'threadId', 'title', 'updatedAt']);
  assert.equal(result.sessions[0].title, 'Codex 会话');
  assert.ok(!JSON.stringify(result).match(/PRIVATE_FIRST_USER_MESSAGE|OUT_OF_SCOPE_TITLE|ARCHIVED_TITLE|REMOTE_TITLE|private-account|fixture-private-value|\/private\/repo/));
  assert.deepEqual([snapshot(first.home), snapshot(second.home)], before);
});

test('project sessions apply a global limit after matching cwd and report incomplete coverage', t => {
  const { state, adapter } = fixture(t);
  const insert = state.prepare(`INSERT INTO threads
    SELECT ?, rollout_path, NULL, NULL, NULL, 1, ?, NULL, NULL, cwd, source, history_mode, 0
    FROM threads WHERE id = 't1'`);
  for (let i = 0; i < 40; i++) insert.run('project-' + i, i + 10);
  const result = adapter.projectSessions('/private/repo');
  assert.equal(result.status, 'partial');
  assert.equal(result.sessions.length, 32);
  assert.equal(result.sessions[0].nativeId, 'project-39');
  assert.deepEqual(adapter.projectSessions('/wrong-directory'), { status: 'available', sessions: [] });
  assert.deepEqual(createCodexHistoryAdapter().projectSessions('/private/repo'), { status: 'unavailable', sessions: [] });
});
test('thread pagination query binds cursor and models remain unknown when absent',t=>{
 const f=fixture(t);for(let i=2;i<5;i++)f.state.prepare('INSERT INTO threads SELECT ?,rollout_path,project_id,?,NULL,created_at,updated_at,NULL,NULL,cwd,source,history_mode,archived FROM threads WHERE id=?').run('t'+i,'Unknown '+i,'t1');
 const first=f.adapter.listThreads(f.sourceId,{limit:1});assert.ok(first.nextCursor);assert.equal(first.items[0].model,null);assert.throws(()=>f.adapter.listThreads(f.sourceId,{query:'changed',cursor:first.nextCursor}),{code:'CODEX_HISTORY_INVALID_CURSOR'});
 const second=f.adapter.listThreads(f.sourceId,{limit:1,cursor:first.nextCursor});assert.notEqual(first.items[0].id,second.items[0].id);
});
test('history cursor is bound to thread/index revision and handles append safely',t=>{
 const f=fixture(t);const first=f.adapter.readThread(f.sourceId,f.threadId,{limit:1});assert.ok(first.nextCursor);const second=f.adapter.readThread(f.sourceId,f.threadId,{limit:1,cursor:first.nextCursor});assert.equal(second.items[0].kind,'assistant');
 f.item('i3','agentMessage',{text:'later'});assert.throws(()=>f.adapter.readThread(f.sourceId,f.threadId,{cursor:first.nextCursor}),{code:'CODEX_HISTORY_INVALID_CURSOR'});
});
test('unindexed and lagging histories are partial, not falsely empty/complete',t=>{
 const f=fixture(t);fs.appendFileSync(f.rollout,'more bytes');assert.equal(f.adapter.readThread(f.sourceId,f.threadId).coverage.reason,'CODEX_HISTORY_INDEX_LAG');f.history.exec('DELETE FROM thread_history_projection_state');assert.equal(f.adapter.readThread(f.sourceId,f.threadId).coverage.reason,'CODEX_HISTORY_NOT_INDEXED');
});
test('schema mismatch refuses unknown versions/columns',t=>{
 const f=fixture(t);f.state.exec('UPDATE _sqlx_migrations SET version=999');assert.equal(f.adapter.discoverSources()[0].status,'unsupported');assert.throws(()=>f.adapter.listProjects(f.sourceId),{code:'CODEX_HISTORY_UNSUPPORTED_SCHEMA'});
});
test('symlinked database is refused',t=>{
 const f=fixture(t);const file=path.join(f.home,'state_5.sqlite');fs.renameSync(file,file+'.real');fs.symlinkSync(file+'.real',file);assert.equal(f.adapter.discoverSources()[0].errorCode,'CODEX_HISTORY_UNSAFE_SOURCE');
});
test('explicit projectless differs from unknown and archived filtering is exact',t=>{
 const f=fixture(t);const file=path.join(f.home,'.codex-global-state.json'),state=JSON.parse(fs.readFileSync(file));state['projectless-thread-ids']=['t1'];fs.writeFileSync(file,JSON.stringify(state));f.state.exec('UPDATE threads SET archived=1');const p=f.adapter.listProjects(f.sourceId);assert.equal(p.unassigned.unknownCount,0);assert.equal(p.unassigned.archivedThreadCount,1);assert.equal(f.adapter.listThreads(f.sourceId,{}).items.length,0);assert.equal(f.adapter.listThreads(f.sourceId,{archived:true}).items[0].membership,'projectless');
});
test('remote membership is not silently assigned to a local project',t=>{
 const f=fixture(t);const file=path.join(f.home,'.codex-global-state.json'),state=JSON.parse(fs.readFileSync(file));state['thread-project-membership-host-ids']={t1:'remote-host'};fs.writeFileSync(file,JSON.stringify(state));assert.equal(f.adapter.listProjects(f.sourceId).unassigned.unknownCount,1);
});
test('legacy stream pages only human-visible messages and exact turn model evidence',t=>{
 const f=fixture(t);f.state.exec("UPDATE threads SET history_mode='legacy'");const records=[{type:'session_meta',payload:{id:'t1'}},{type:'turn_context',payload:{turn_id:'turn1',model:'turn-model'}},{type:'response_item',payload:{type:'message',role:'system',content:[{type:'input_text',text:'SYSTEM_SECRET'}]}},{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Human'}]}},{type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Response'}]}}];fs.writeFileSync(f.rollout,records.map(r=>JSON.stringify(r)).join('\n')+'\n');
 const r=f.adapter.readThread(f.sourceId,f.threadId,{limit:1});assert.equal(r.items[0].text,'Human');assert.equal(r.items[0].modelEvidence,'turn-metadata');assert.ok(!JSON.stringify(r).includes('SYSTEM_SECRET'));const r2=f.adapter.readThread(f.sourceId,f.threadId,{limit:1,cursor:r.nextCursor});assert.equal(r2.items[0].text,'Response');assert.equal(r2.coverage.status,'complete');
});
test('rollout escape is rejected for legacy and marked unsafe for indexed coverage',t=>{
 const f=fixture(t);f.state.prepare('UPDATE threads SET rollout_path=?').run('/etc/passwd');assert.equal(f.adapter.readThread(f.sourceId,f.threadId).coverage.reason,'CODEX_HISTORY_UNSAFE_SOURCE');f.state.exec("UPDATE threads SET history_mode='legacy'");assert.throws(()=>f.adapter.readThread(f.sourceId,f.threadId),{code:'CODEX_HISTORY_UNSAFE_SOURCE'});
});
test('malformed/oversized indexed content stays bounded with unsupported marker',t=>{
 const f=fixture(t);f.item('i3','agentMessage',{text:'x'.repeat(2200000)});const r=f.adapter.readThread(f.sourceId,f.threadId);assert.equal(r.items[2].kind,'unsupported');assert.ok(JSON.stringify(r).length<5000);
});
test('legacy hidden analysis is excluded and valid EOF without newline is read',t=>{
 const f=fixture(t);f.state.exec("UPDATE threads SET history_mode='legacy'");const records=[{type:'session_meta',payload:{id:'t1'}},{type:'response_item',payload:{type:'message',role:'assistant',channel:'analysis',content:[{type:'output_text',text:'HIDDEN_REASONING'}]}},{type:'response_item',payload:{type:'message',role:'assistant',channel:'final',content:[{type:'output_text',text:'Final answer'}]}}];fs.writeFileSync(f.rollout,records.map(r=>JSON.stringify(r)).join('\n'));const r=f.adapter.readThread(f.sourceId,f.threadId);assert.deepEqual(r.items.map(i=>i.text),['Final answer']);assert.equal(r.coverage.status,'complete');
});
test('legacy clipped text is explicit and incomplete tail is never complete',t=>{
 const f=fixture(t);f.state.exec("UPDATE threads SET history_mode='legacy'");fs.writeFileSync(f.rollout,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'x'.repeat(40000)}]}})+'\n{"partial');const r=f.adapter.readThread(f.sourceId,f.threadId);assert.equal(r.items[0].text.length,32768);assert.equal(r.items[0].truncated,true);assert.equal(r.coverage.reason,'CODEX_HISTORY_INCOMPLETE_RECORD');assert.equal(r.coverage.status,'partial');
});
test('legacy pagination reconstructs exact preceding turn evidence from source bytes',t=>{
 const f=fixture(t);f.state.exec("UPDATE threads SET history_mode='legacy'");const records=[{type:'turn_context',payload:{turn_id:'real-turn',model:'real-model'}},...['user','assistant'].map(role=>({type:'response_item',payload:{type:'message',role,content:[{type:'input_text',text:role}]}}))];fs.writeFileSync(f.rollout,records.map(r=>JSON.stringify(r)).join('\n')+'\n');const r=f.adapter.readThread(f.sourceId,f.threadId,{limit:1});const c=JSON.parse(Buffer.from(r.nextCursor,'base64url'));c.model='FORGED_MODEL';c.turnId='FORGED_TURN';const r2=f.adapter.readThread(f.sourceId,f.threadId,{limit:1,cursor:Buffer.from(JSON.stringify(c)).toString('base64url')});assert.equal(r2.items[0].model,'real-model');assert.equal(r2.items[0].turnId,'real-turn');
});
test('native same-item revision update invalidates old cursor',t=>{
 const f=fixture(t);const first=f.adapter.readThread(f.sourceId,f.threadId,{limit:1});f.history.prepare('UPDATE thread_items SET item_json=?, updated_at_ordinal=100 WHERE item_id=?').run(JSON.stringify({type:'agentMessage',text:'replacement'}),'i2');assert.throws(()=>f.adapter.readThread(f.sourceId,f.threadId,{cursor:first.nextCursor}),{code:'CODEX_HISTORY_INVALID_CURSOR'});
});
test('all private snapshot directories are removed after success and error',t=>{
 const f=fixture(t);const root=fs.mkdtempSync(path.join(os.tmpdir(),'history-snapshot-root-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const a=createCodexHistoryAdapter({homes:[f.home],snapshotRoot:root});a.readThread(f.sourceId,f.threadId);assert.deepEqual(fs.readdirSync(root),[]);f.history.exec('UPDATE _sqlx_migrations SET version=999');assert.throws(()=>a.readThread(f.sourceId,f.threadId),{code:'CODEX_HISTORY_UNSUPPORTED_SCHEMA'});assert.deepEqual(fs.readdirSync(root),[]);
});
test('unrelated thread writes do not invalidate current history cursor',t=>{
 const f=fixture(t);const first=f.adapter.readThread(f.sourceId,f.threadId,{limit:1});f.item('i3','agentMessage',{text:'other thread'},'other-thread');const next=f.adapter.readThread(f.sourceId,f.threadId,{cursor:first.nextCursor});assert.equal(next.items[0].kind,'assistant');
});
test('unknown legacy role is a placeholder without unknown payload',t=>{
 const f=fixture(t);f.state.exec("UPDATE threads SET history_mode='legacy'");fs.writeFileSync(f.rollout,JSON.stringify({type:'response_item',payload:{type:'message',role:'future-role',content:[{type:'input_text',text:'UNKNOWN_PRIVATE_PAYLOAD'}]}})+'\n');const r=f.adapter.readThread(f.sourceId,f.threadId);assert.equal(r.items[0].kind,'unsupported');assert.ok(!JSON.stringify(r).includes('UNKNOWN_PRIVATE_PAYLOAD'));
});
test('nonempty rollback journal refuses source snapshot, including uncommitted spills',t=>{
 const f=fixture(t);f.state.exec('PRAGMA journal_mode=DELETE; PRAGMA cache_size=5;');for(let i=0;i<70;i++)f.state.prepare('INSERT INTO projects VALUES(?,?,?)').run('p'+(i+10),'C'.repeat(2000),i+10);f.state.exec('BEGIN IMMEDIATE');f.state.prepare('UPDATE projects SET name=?').run('UNCOMMITTED_FIXTURE'.repeat(150));assert.equal(f.adapter.discoverSources()[0].errorCode,'CODEX_HISTORY_READONLY_UNAVAILABLE');assert.throws(()=>f.adapter.listProjects(f.sourceId),{code:'CODEX_HISTORY_READONLY_UNAVAILABLE'});f.state.exec('ROLLBACK');assert.equal(f.adapter.discoverSources()[0].status,'available');
});

test('schema 62 reads projects, threads and indexed messages without changing source', t => {
 const f = fixture(t);
 f.state.exec('UPDATE _sqlx_migrations SET version=62; ALTER TABLE threads ADD COLUMN attached_thread_parent_id TEXT');
 const before = snapshot(f.home);
 assert.equal(f.adapter.discoverSources()[0].status, 'available');
 assert.equal(f.adapter.listProjects(f.sourceId).projects.length, 1);
 assert.equal(f.adapter.listThreads(f.sourceId, {projectId:f.projectId}).items[0].nativeId, 't1');
 assert.deepEqual(f.adapter.readThread(f.sourceId, f.threadId).items.map(x => x.kind), ['user','assistant']);
 assert.deepEqual(snapshot(f.home), before);
});
test('schema 62 still rejects missing required fields and failed migrations', t => {
 const f = fixture(t);
 f.state.exec('UPDATE _sqlx_migrations SET version=62,success=0');
 assert.equal(f.adapter.discoverSources()[0].status, 'unsupported');
 f.state.exec('UPDATE _sqlx_migrations SET success=1; ALTER TABLE threads DROP COLUMN history_mode');
 assert.equal(f.adapter.discoverSources()[0].status, 'unsupported');
});

test('state schema 64 and history schema 9 read indexed messages without changing source', t => {
 const f = fixture(t);
 f.state.exec('INSERT INTO _sqlx_migrations VALUES(62,1),(63,1),(64,1)');
 f.history.exec('INSERT INTO _sqlx_migrations VALUES(9,1)');
 const before = snapshot(f.home);
 assert.equal(f.adapter.discoverSources()[0].status, 'available');
 assert.deepEqual(f.adapter.readThread(f.sourceId, f.threadId).items.map(item => item.text), ['hello', 'answer']);
 assert.deepEqual(snapshot(f.home), before);
 f.history.exec('INSERT INTO _sqlx_migrations VALUES(10,1)');
 assert.throws(() => f.adapter.readThread(f.sourceId, f.threadId), {code:'CODEX_HISTORY_UNSUPPORTED_SCHEMA'});
});

test('native resume locates exactly one owned thread without reading the transcript index', t => {
 const f = fixture(t);
 f.history.exec('UPDATE _sqlx_migrations SET version=999');
 const before = snapshot(f.home);
 assert.deepEqual(f.adapter.inspectThread(f.sourceId, f.threadId), {
  readOnly: true, thread: { id: f.threadId, sourceId: f.sourceId, nativeId: 't1', cwd: '/private/repo', model: 'model-evidence' },
 });
 assert.throws(() => f.adapter.inspectThread(f.sourceId, f.sourceId + ':thread:missing'), {code:'CODEX_HISTORY_THREAD_NOT_FOUND'});
 assert.deepEqual(snapshot(f.home), before);
 fs.unlinkSync(f.rollout);
 assert.throws(() => f.adapter.inspectThread(f.sourceId, f.threadId), {code:'CODEX_HISTORY_SOURCE_MISSING'});
});

test('native history reports actual recorded turns separately from message count when the schema permits', t => {
 const f = fixture(t);
 f.history.exec("CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT); INSERT INTO thread_turns VALUES('t1','turn1'),('t1','turn2'),('t2','other')");
 const partial = f.adapter.readThread(f.sourceId, f.threadId, { limit: 1 });
 assert.equal(partial.coverage.nativeTurnCount, undefined);
 const last = f.adapter.readThread(f.sourceId, f.threadId, { limit: 1, cursor: partial.nextCursor });
 assert.equal(last.coverage.nativeTurnCount, 2);
 assert.equal(last.coverage.nativeTurnEvidence, 'codex-thread-turns');
});

test('cross-volume snapshot falls back to bounded copying and remains source-read-only', t => {
 const f=fixture(t);const before=snapshot(f.home);
 const copy=fs.copyFileSync;
 t.mock.method(fs,'copyFileSync',(src,dst,flags)=>{if(flags===fs.constants.COPYFILE_FICLONE_FORCE)throw Object.assign(new Error('cross volume'),{code:'EXDEV'});return copy(src,dst,flags);});
 t.mock.method(require('node:child_process'),'execFileSync',()=>{throw new Error('cross volume clone unavailable');});
 delete require.cache[require.resolve('../src/codex-history/index.cjs')];
 const a=require('../src/codex-history/index.cjs').createCodexHistoryAdapter({homes:[f.home]});
 assert.equal(a.discoverSources()[0].status,'available');
 assert.equal(a.readThread(f.sourceId,f.threadId).items.length,2);
 assert.deepEqual(snapshot(f.home),before);
});

test('snapshot I/O failure is unavailable rather than unsupported schema', t => {
 const f=fixture(t);
 t.mock.method(fs,'copyFileSync',()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});});
 t.mock.method(require('node:child_process'),'execFileSync',()=>{throw new Error('denied');});
 delete require.cache[require.resolve('../src/codex-history/index.cjs')];
 const a=require('../src/codex-history/index.cjs').createCodexHistoryAdapter({homes:[f.home]});
 const source=a.discoverSources()[0];assert.equal(source.status,'unavailable');
 assert.equal(source.errorCode,'CODEX_HISTORY_READONLY_UNAVAILABLE');
});

test('resolveNativeThread resolves unique match across homes and fails closed on ambiguity or missing', t => {
  const a = fixture(t), b = fixture(t);
  const both = createCodexHistoryAdapter({ homes: [{ path: a.home, label: 'A' }, { path: b.home, label: 'B' }] });
  assert.deepEqual(both.resolveNativeThread('t1'), { parent: null });
  a.state.prepare('INSERT INTO threads SELECT ?,rollout_path,project_id,title,name,created_at,updated_at,model,model_provider,cwd,source,history_mode,archived FROM threads WHERE id=?')
    .run('unique-native', 't1');
  assert.deepEqual(both.resolveNativeThread('unique-native'), {
    parent: { sourceId: a.sourceId, threadId: a.sourceId + ':thread:unique-native', nativeThreadId: 'unique-native' },
  });
  assert.deepEqual(both.resolveNativeThread('missing'), { parent: null });
  assert.deepEqual(both.resolveNativeThread(''), { parent: null });
  a.state.exec('UPDATE _sqlx_migrations SET version=999');
  b.state.prepare('INSERT INTO threads SELECT ?,rollout_path,project_id,title,name,created_at,updated_at,model,model_provider,cwd,source,history_mode,archived FROM threads WHERE id=?')
    .run('second-unique', 't1');
  assert.deepEqual(both.resolveNativeThread('second-unique'), {
    parent: { sourceId: b.sourceId, threadId: b.sourceId + ':thread:second-unique', nativeThreadId: 'second-unique' },
  });
});

test('CodexHistoryService.resolveNativeThread validates UUID format and resolves via worker', async t => {
  const a = fixture(t), b = fixture(t);
  const uuid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const dupUuid = 'bbbbbbbb-2222-4222-8222-222222222222';
  const insert = (state, id) => state.prepare('INSERT INTO threads SELECT ?,rollout_path,project_id,title,name,created_at,updated_at,model,model_provider,cwd,source,history_mode,archived FROM threads WHERE id=?').run(id, 't1');
  insert(a.state, uuid);
  insert(a.state, dupUuid);
  insert(b.state, dupUuid);
  const service = new CodexHistoryService({ homes: [{ path: a.home, label: 'A' }, { path: b.home, label: 'B' }], authorize: () => {} });
  t.after(() => service.close());
  for (const invalid of ['t1', 'not-a-uuid', uuid.toUpperCase(), '11111111-1111-4111-8111-11111111111g', null]) {
    assert.equal(await service.resolveNativeThread(invalid), null);
  }
  assert.equal(service.worker, null);
  assert.deepEqual(await service.resolveNativeThread(uuid), {
    sourceId: a.sourceId, threadId: a.sourceId + ':thread:' + uuid, nativeThreadId: uuid,
  });
  assert.equal(await service.resolveNativeThread(dupUuid), null);
});

test('sidebar preview matches the former bounded project pages and keeps clean thread DTOs', t => {
  const f = fixture(t);
  const project = f.state.prepare('INSERT INTO projects VALUES(?,?,?)');
  const thread = f.state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 9; i++) {
    project.run('project-' + i, 'Project ' + i, i + 1);
    for (let j = 0; j < 13; j++) {
      thread.run('t-' + i + '-' + j, f.rollout, 'project-' + i, 'Task', 'Task', 1, j + 1, null, null, '/private/repo', 'cli', 'paginated', 0);
    }
  }
  for (let i = 0; i < 23; i++) {
    thread.run('unassigned-' + i, f.rollout, null, 'Unassigned', null, 1, i + 1, null, null, '/private/repo', 'cli', 'paginated', Number(i === 22));
  }
  const before = snapshot(f.home);
  const [candidate] = f.adapter.previewSources();
  assert.equal(candidate.id, f.sourceId);
  assert.equal(candidate.threadCount, undefined, 'Source enumeration does not load the catalog');
  const projects = f.adapter.listProjects(f.sourceId).projects.sort((left, right) => right.threadCount - left.threadCount).slice(0, 8);
  const expected = projects.flatMap(project => f.adapter.listThreads(f.sourceId, { projectId: project.id, limit: 12 }).items
    .map(thread => ({ thread, projectName: project.name })));
  expected.push(...f.adapter.listThreads(f.sourceId, { limit: 20 }).items.map(thread => ({ thread, projectName: null })));
  const preview = f.adapter.listSessionPreview(f.sourceId);
  const byId = (left, right) => left.thread.id.localeCompare(right.thread.id);
  assert.equal(preview.total, 140);
  assert.equal(preview.items.length, 116);
  assert.equal(preview.truncated, true);
  assert.deepEqual(preview.items.sort(byId), expected.sort(byId));
  assert.deepEqual(snapshot(f.home), before);
});

test('Phase 1: Codex paginates 1,000 sessions with 10,000 projected events without changing the source', {timeout:60000}, t => {
  const f=fixture(t);
  const insertThread=f.state.prepare(`INSERT INTO threads
    SELECT ?,rollout_path,'p1',?,NULL,created_at,?,model,model_provider,cwd,source,history_mode,0
    FROM threads WHERE id='t1'`);
  const insertItem=f.history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  f.state.exec('BEGIN');
  f.history.exec('BEGIN');
  for(let n=1;n<=1000;n++){
    const id='t'+n;
    if(n>1) insertThread.run(id,'synthetic '+id,n+10);
    for(let i=n===1?3:1;i<=10;i++){
      const type=i%2===1?'userMessage':'agentMessage';
      const item=type==='userMessage'?{type,content:[{type:'text',text:id+' '+i}]}:{type,text:id+' '+i};
      insertItem.run(id,'turn-'+Math.ceil(i/2),'item-'+i,i,1700000000000+i,JSON.stringify(item),type,i);
    }
  }
  f.state.exec('COMMIT');
  f.history.exec('COMMIT');
  assert.equal(f.history.prepare('SELECT COUNT(*) AS n FROM thread_items').get().n,10000);
  const readOnlySnapshot=snapshot(f.home);
  // Use a new adapter to exclude fixture preparation time and compare a repeat traversal.
  const adapter=createCodexHistoryAdapter({homes:[f.home]});
  const start=performance.now();
  const [source]=adapter.discoverSources();
  const projects=adapter.listProjects(source.id);
  assert.equal(projects.projects[0].threadCount,1000);
  const discoveredMs=Math.round(performance.now()-start);
  const walk=()=>{
    const t0=performance.now(), timings=[], ids=[];
    let cursor;
    do {
      const p0=performance.now();
      const result=adapter.listThreads(source.id,{projectId:projects.projects[0].id,limit:100,...(cursor?{cursor}:{})});
      timings.push(Math.round(performance.now()-p0));ids.push(...result.items.map(row=>row.id));cursor=result.nextCursor;
      assert.ok(timings.length<=12);
    } while(cursor);
    assert.equal(ids.length,1000);assert.equal(new Set(ids).size,1000);
    return {ids,timings,totalMs:Math.round(performance.now()-t0)};
  };
  const first=walk(),again=walk();
  assert.deepEqual(first.ids,again.ids);
  assert.equal(adapter.readThread(source.id,first.ids[0],{limit:20}).items.length,10);
  assert.deepEqual(snapshot(f.home),readOnlySnapshot);
  console.log('PHASE1_CODEX_SCALE',JSON.stringify({sessions:1000,events:10000,discoveredMs,firstTotalMs:first.totalMs,
    repeatedTotalMs:again.totalMs,firstPagesMs:first.timings,repeatedPagesMs:again.timings,processPeakRssMiB:Math.round(process.resourceUsage().maxRSS/1024)}));
});
