'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {createAgentHistoryAdapter}=require('../src/agent-history-adapter');
const {defaultAgentHomes}=require('../src/agent-history-catalog');
const {CodexHistoryService}=require('../src/codex-history-service');

test('project directory metadata reports active agent CWDs without archived-only candidates or message fields', async t => {
  const base = root(t);
  const claude = makeAgentFixture(base, 'claude', '/owned/active');
  const kimi = makeAgentFixture(base, 'kimi', '/owned/archived');
  const statePath = path.join(kimi.home, 'sessions/workspace/native-1/state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  fs.writeFileSync(statePath, JSON.stringify({ ...state, archived: true }));
  const adapter = createAgentHistoryAdapter({ homes: [claude.source, kimi.source] });
  const grouped = adapter.projectDirectories();
  assert.deepEqual(grouped.directories.map(row => row.canonicalPath), ['/owned/active']);
  assert.equal(grouped.directories[0].threadCount, 1);
  assert.doesNotMatch(JSON.stringify(grouped), /title|content|HISTORY_CONFIRMATION_MARKER/);
  assert.deepEqual(adapter.projectDirectories(undefined, Date.now() - 1), { directories: [], truncated: true });
});
const {makeAgentFixture}=require('./agent-history-fixtures');
function root(t){const p=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agent-history-owned-')));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
function snapshot(dir){const result={};function visit(p){for(const e of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,e.name);if(e.isDirectory())visit(f);else result[path.relative(dir,f)]=crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');}}visit(dir);return result;}
function setup(t,runtime='workbuddy'){const f=makeAgentFixture(root(t),runtime);const adapter=createAgentHistoryAdapter({homes:[f.source]});const source=adapter.discoverSources()[0];const catalog=adapter.listProjects(source.id);const thread=adapter.listThreads(source.id,{projectId:catalog.projects[0].id}).items[0];return {...f,adapter,source,catalog,thread};}
for(const runtime of ['workbuddy','codebuddy','kimi','pi','claude','hermes','zcode','opencode','gemini','agy'])test(runtime+': native visible messages retain role/source/project, no private internals or source writes',t=>{
 const f=setup(t,runtime),before=snapshot(f.home),page=f.adapter.readThread(f.source.id,f.thread.id);
 assert.equal(f.source.status,'available');assert.equal(f.source.capabilities.resume,false);assert.equal(f.source.capabilities.handoff,true);
 assert.equal(f.thread.sourceType,runtime);assert.equal(f.catalog.projects[0].membershipSource,'native-cwd');
 assert.deepEqual(page.items.map(m=>m.kind),['user','assistant']);assert.equal(page.items[0].text,f.user);assert.equal(page.items[1].text,f.answer);
 assert.equal(page.readOnly,true);assert(!JSON.stringify(page).includes(f.secret));assert.deepEqual(snapshot(f.home),before);
});
test('history cursor rejects another source, thread or changed source revision',t=>{
 const f=setup(t),a=f.adapter.readThread(f.source.id,f.thread.id,{limit:1});assert(a.nextCursor);assert.equal(f.adapter.readThread(f.source.id,f.thread.id,{cursor:a.nextCursor}).items[0].kind,'assistant');
 fs.appendFileSync(f.file,JSON.stringify({type:'message',id:'later',role:'user',sessionId:'native-1',content:'more'})+'\n');assert.throws(()=>f.adapter.readThread(f.source.id,f.thread.id,{cursor:a.nextCursor}),{code:'AGENT_HISTORY_INVALID_CURSOR'});
 assert.throws(()=>f.adapter.readThread(f.source.id,'unrelated:thread:native-1'),{code:'AGENT_HISTORY_THREAD_NOT_FOUND'});
});
test('malformed tail and nontext content are partial, never silently complete',t=>{
 const f=setup(t,'kimi');fs.appendFileSync(f.file,'{incomplete');assert.equal(f.adapter.readThread(f.source.id,f.thread.id).coverage.status,'partial');
});
test('source directory, nested directory, file symlink and hardlink are refused',t=>{
 const f=setup(t);const original=f.file,dir=path.dirname(original);const moved=path.join(path.dirname(f.home),'moved-transcript-dir');fs.renameSync(dir,moved);fs.symlinkSync(moved,dir);
 assert.equal(f.adapter.discoverSources()[0].status,'partial');assert.equal(f.adapter.listProjects(f.source.id).projects.length,0);
 fs.unlinkSync(dir);fs.renameSync(moved,dir);fs.renameSync(original,original+'.actual');fs.symlinkSync(original+'.actual',original);assert.equal(f.adapter.listProjects(f.source.id).projects.length,0);
 fs.unlinkSync(original);fs.linkSync(original+'.actual',original);assert.equal(f.adapter.listProjects(f.source.id).projects.length,0);
 const alias=f.home+'-alias';fs.symlinkSync(f.home,alias);assert.equal(createAgentHistoryAdapter({homes:[{runtime:'workbuddy',path:alias}]}).discoverSources()[0].status,'unavailable');
});
test('WAL-only rows are visible without modifying DB, WAL or SHM',t=>{
 const f=setup(t,'hermes'),db=new DatabaseSync(f.file);t.after(()=>db.close());db.exec('PRAGMA journal_mode=WAL');db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run(4,'native-1','assistant','WAL-only reply',1700000004);
 const before=snapshot(f.home),page=f.adapter.readThread(f.source.id,f.thread.id);assert.equal(page.items.at(-1).text,'WAL-only reply');assert.deepEqual(snapshot(f.home),before);
});
test('metadata detection never promises browse for unsupported native format',t=>{
 const home=root(t),adapter=createAgentHistoryAdapter({homes:[{runtime:'cursor-agent',path:home}]});const source=adapter.discoverSources()[0];assert.equal(source.status,'unsupported');assert.equal(source.capabilities.browse,false);assert.equal(source.capabilities.handoff,false);assert.throws(()=>adapter.listProjects(source.id),{code:'AGENT_HISTORY_UNSUPPORTED_FORMAT'});
});
test('source registry includes named agents and supports only host absolute overrides',t=>{
 const rows=defaultAgentHomes({},'/owned');for(const name of ['codex','workbuddy','kimi','codebuddy','pi','hermes','zcode','opencode','gemini','agy'])assert(rows.some(r=>r.runtime===name));
 assert.throws(()=>defaultAgentHomes({OPENBOT_AGENT_HISTORY_SOURCES:'[{"runtime":"kimi","path":"relative"}]'}),{code:'AGENT_HISTORY_INVALID_SOURCES'});
 const custom=defaultAgentHomes({OPENBOT_AGENT_HISTORY_SOURCES:'[{"runtime":"kimi","path":"/owned/kimi"}]'});assert.equal(custom.length,1);assert.equal(custom[0].reader,'kimi');
});
test('worker uses native adapter and rechecks owner authorization after source read',async t=>{
 const f=setup(t,'kimi');let count=0;const service=new CodexHistoryService({homes:[{runtime:'kimi',path:f.home}],authorize:()=>{count++;}});t.after(()=>service.close());
 const sources=await service.read({spaceId:'personal',scopeRevision:1,action:'sources'});assert.equal(sources.sources[0].sourceType,'kimi');assert.equal(count,2);
 await assert.rejects(service.read({spaceId:'team',scopeRevision:1,action:'sources'}),{code:'CODEX_HISTORY_SCOPE_DENIED'});
 await service.close();assert.equal(service.worker,null);
});
test('Pi continuation follows active parent chain and excludes an abandoned answer',t=>{
 const f=setup(t,'pi');fs.appendFileSync(f.file,JSON.stringify({type:'message',id:'new-leaf',parentId:'u1',timestamp:1700000002000,message:{role:'assistant',content:[{type:'text',text:'Branch replacement'}]}})+'\n');
 const p=f.adapter.readThread(f.source.id,f.thread.id);assert.deepEqual(p.items.map(m=>m.text),[f.user,'Branch replacement']);
});
test('persisted updates replace earlier message text without duplicating history',t=>{
 const f=setup(t);fs.appendFileSync(f.file,JSON.stringify({type:'message',id:'a1',role:'assistant',sessionId:'native-1',content:[{type:'output_text',text:'Final updated answer'}]})+'\n');
 const p=f.adapter.readThread(f.source.id,f.thread.id);assert.equal(p.items.length,2);assert.equal(p.items[1].text,'Final updated answer');
});
test('OpenCode synthetic prompt context is excluded from selected user-visible history',t=>{
 const f=setup(t,'opencode'),db=new DatabaseSync(f.file);db.prepare('INSERT INTO part VALUES(?,?,?,?,?)').run('synthetic','u1','native-1',JSON.stringify({type:'text',text:'PRIVATE_AUTOMATIC_CONTEXT',synthetic:true}),1700000000001);db.close();
 assert(!JSON.stringify(f.adapter.readThread(f.source.id,f.thread.id)).includes('PRIVATE_AUTOMATIC_CONTEXT'));
});
test('multiple homes of one runtime have distinct human-readable source labels',t=>{
 const dir=root(t),a=makeAgentFixture(path.join(dir,'one'),'workbuddy'),b=makeAgentFixture(path.join(dir,'two'),'workbuddy');
 const sources=createAgentHistoryAdapter({homes:[a.source,b.source]}).discoverSources();assert.equal(sources.length,2);assert.notEqual(sources[0].label,sources[1].label);assert(sources[0].label.endsWith('#1'));assert(sources[1].label.endsWith('#2'));
});

test('defaultAgentHomes includes all three Antigravity SSOT sources, deduplicates by realpath/dev/ino, and handles space-containing desktop path', t => {
 const dir = root(t);
 const prevHome = process.env.HOME;
 process.env.HOME = dir;
 t.after(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
 });
 const desktopHome = path.join(dir, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity');
 const geminiHome = path.join(dir, '.gemini', 'antigravity');
 const cliHome = path.join(dir, '.gemini', 'antigravity-cli');
 const proj = path.join(dir, 'repo');
 fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
 const sid = '11111111-2222-3333-4444-555555555555';
 const seedAgy = (targetHome, title) => {
  fs.mkdirSync(path.join(targetHome, 'conversations'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(targetHome, 'conversation_summaries.db'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,title TEXT,preview TEXT,step_count INTEGER,last_modified_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,project_id TEXT,agent_name TEXT,last_user_input_time TEXT); CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED,chunk_index UNINDEXED,chunk_first_step UNINDEXED,chunk_last_step UNINDEXED,last_modified_time UNINDEXED,step_count UNINDEXED,last_step_created_at UNINDEXED,archived UNINDEXED,title,workspace,project,user_body,agent_body);');
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(sid, title, 'preview', 2, '2026-12-01T00:00:00Z', JSON.stringify(['file://' + proj]), 'COMPLETED', 'IDE', 'p', 'antigravity', '2026-12-01T00:00:00Z');
  db.prepare('INSERT INTO conversations_fts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(sid, 0, 0, 1, '2026-12-01T00:00:00Z', 2, '2026-12-01T00:00:00Z', 0, title, proj, 'p', 'hi', 'hello');
  db.close();
  const cdb = new DatabaseSync(path.join(targetHome, 'conversations', sid + '.db'));
  cdb.exec('CREATE TABLE trajectory_meta(cascade_id TEXT);');
  cdb.prepare('INSERT INTO trajectory_meta VALUES(?)').run(sid);
  cdb.close();
 };
 seedAgy(desktopHome, 'Desktop Conv');
 seedAgy(cliHome, 'CLI Conv');
 fs.mkdirSync(path.dirname(geminiHome), { recursive: true, mode: 0o700 });
 fs.symlinkSync(desktopHome, geminiHome, 'dir');

 const rows = defaultAgentHomes({}, dir, 'darwin').filter(r => r.runtime === 'agy');
 assert.deepEqual(rows.map(r => r.path), [desktopHome, cliHome]);
 const adapter = createAgentHistoryAdapter({ homes: rows });
 const sources = adapter.discoverSources();
 assert.equal(sources.length, 2);
 assert.ok(sources.every(s => s.capabilities.resume === true));
 const deskSource = sources.find(s => s.label === 'Antigravity Desktop');
 const inspected = adapter.inspectThread(deskSource.id, deskSource.id + ':thread:' + sid);
 assert.equal(inspected.readOnly, true);
 assert.equal(inspected.nativeSource.nativeThreadId, sid);
 assert.equal(inspected.nativeSource.appDataLeaf, 'antigravity');
 assert.equal(inspected.nativeSource.cwd, proj);
});
