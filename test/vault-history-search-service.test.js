'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');

test('Vault search authorizes the original Thread and current Bot before grouping, then opens the exact anchor', async t => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-vault-search-'));
  const dir = path.join(home, 'unified-workspace');
  const bots = [{ id: 'a', name: 'Fixture Bot A' }, { id: 'b', name: 'Fixture Bot B' }];
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const owner = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => ({ bots, spaces: [{ id: 'fixture-team', name: 'Test', memberBotIds: ['a', 'b'] }] }),
    getBot: ({ botId }) => bots.find(item => item.id === botId),
    getLegacyMessages: () => assert.fail('Search only includes owned conversations'),
    describeExecution: () => assert.fail('Search only reads the workspace'),
    execute: () => assert.fail('Search and history are local reads') });
  t.after(async () => { await owner.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await owner.files.ready();
  owner.state(scope);

  function add(title, bot, imported) {
    const thread = owner.command({ ...scope, action: 'createThread', operationId: title, title,
      botRef: owner.botReference(scope.spaceId, bot) }).entity;
    return imported ? owner.put(scope.spaceId, 'import-' + title, { ...fields(thread), importedSession: {
      schema: 'botstudio.local-vault-session/1', sourceConversationId: 'source-' + title
    } }, thread) : thread;
  }
  const eligible = add('eligible', 'a', true);
  const revoked = add('revoked', 'b', true);
  const mismatched = add('mismatched', 'a', true);
  const ordinary = add('ordinary', 'a', false);
  const file = path.join(dir, 'imported-history-v1.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA user_version = 2;
    CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL, snapshot TEXT NOT NULL,
      coverage TEXT NOT NULL, item_count INTEGER NOT NULL);
    CREATE TABLE history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL,
      body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY (thread_id, position));
    CREATE VIRTUAL TABLE history_fts USING fts5(body, content='history_items', tokenize='trigram case_sensitive 1');`);
  const messageId = (thread, pos) => 'vault-history-' + createHash('sha256').update(thread.id + ':' + pos).digest('hex').slice(0, 40);
  for (const thread of [eligible, revoked, mismatched, ordinary]) {
    const source = thread === mismatched ? 'different-source' : thread.importedSession?.sourceConversationId || 'arbitrary';
    db.prepare('INSERT INTO history_threads VALUES (?, ?, ?, ?, ?)').run(thread.id, source, 'snapshot-v2', 'projected', 3);
    for (const [pos, body] of ['🍉 搜索会话记录', '苹果和梨', '可继续搜索会话记录'].entries()) {
      db.prepare('INSERT INTO history_items VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(thread.id, pos, 'user', body, null, 0, messageId(thread, pos));
    }
  }
  db.exec("INSERT INTO history_fts(history_fts) VALUES ('rebuild')");
  db.close();
  fs.chmodSync(file, 0o600);

  bots.pop();
  assert.throws(() => owner.searchImportedHistory({ ...scope, query: '搜索', spaceId: 'fixture-team' }),
    { code: 'UW_IMPORTED_HISTORY_SCOPE_DENIED' });
  assert.throws(() => owner.searchImportedHistory({ ...scope, query: '搜索', threads: { [revoked.id]: 'source-revoked' } }),
    { code: 'UW_INVALID_INPUT' });
  const { results, hasMore } = owner.searchImportedHistory({ ...scope, query: '搜索', limit: 1 });
  assert.equal(hasMore, false);
  assert.equal(results.length, 1);
  const [match] = results;
  assert.equal(match.threadId, eligible.id);
  assert.equal(match.botName, 'Fixture Bot A');
  assert.deepEqual(match.botRef, eligible.botRef);
  assert.equal(match.matchCount, 2);
  assert.equal(match.snippet.slice(match.matchStart, match.matchEnd), '搜索');
  assert.equal('sourceConversationId' in match, false);
  assert.equal('sourceStoreRef' in match, false);

  owner.put(scope.spaceId, 'rename-search-thread', { ...fields(eligible), title: 'renamed' }, eligible);
  const [{ title, messageId: resolved }] = owner.searchImportedHistory({ ...scope, query: '会话记录' }).results;
  assert.equal(title, 'renamed');
  const page = owner.readImportedHistory({ ...scope, threadId: eligible.id, anchor: resolved });
  assert.equal(page.anchorMessageId, resolved);
  assert(page.items.some(item => item.id === resolved && item.text.includes('会话记录')));
  assert.throws(() => owner.readImportedHistory({ ...scope, threadId: eligible.id, anchor: messageId(revoked, 0) }),
    { code: 'UW_IMPORTED_HISTORY_ANCHOR_MISSING' });
  assert.throws(() => owner.readImportedHistory({ ...scope, threadId: revoked.id }),
    { code: 'SCOPE_DENIED' });
  assert.deepEqual(owner.messages(scope.spaceId, eligible), []);
});

test('host-bound Vault lookup searches the admitted Bot and project before selecting results', async t => {
  const {serviceFixture}=require('./fixtures/native-handoff-workspace.cjs');
  const f=await serviceFixture(t), ws=f.service;
  const spaceId='personal', scopeRevision=1;
  const rootFor=(tag,folder)=>{
    const project=f.command('createProject','bound-project-'+tag,{name:tag}).entity;
    const root=ws.bindRoot({spaceId,scopeRevision,projectId:project.id,operationId:'bound-root-'+tag},folder).entity;
    return {primaryProjectId:project.id,rootId:root.id,locatorRevision:root.locatorRevision,filesystemIdentity:root.filesystemIdentity};
  };
  const alpha=rootFor('alpha',f.rootPath), beta=rootFor('beta',f.secondRootPath);
  const add=(label,bot,spot,imported)=>{
    const thread=f.createThread(label,bot,{botRef:undefined,participatingBotRef:f.bot(bot),primaryProjectId:spot.primaryProjectId,
      rootId:spot.rootId,executionChoice:'codex-appserver'});
    return imported ? ws.put(spaceId,'bound-import-'+label,{...fields(thread),importedSession:{
      schema:'botstudio.local-vault-session/1',sourceConversationId:'bound-source-'+label,
    }},thread) : thread;
  };
  const caller=add('caller','b1',alpha,false);
  const visible=add('visible','b1',alpha,true);
  const otherBot=add('other-bot','b2',alpha,true);
  const otherProject=add('other-project','b1',beta,true);
  const file=path.join(ws.dir,'imported-history-v1.sqlite');
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA user_version = 2;
    CREATE TABLE history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL, snapshot TEXT NOT NULL,
      coverage TEXT NOT NULL, item_count INTEGER NOT NULL);
    CREATE TABLE history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL,
      body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY (thread_id, position));
    CREATE VIRTUAL TABLE history_fts USING fts5(body, content='history_items', tokenize='trigram case_sensitive 1');`);
  for(const [index,thread] of [otherBot,otherProject,visible].entries()){
    db.prepare('INSERT INTO history_threads VALUES (?, ?, ?, ?, ?)').run(thread.id,thread.importedSession.sourceConversationId,'snapshot-v2','projected',1);
    db.prepare('INSERT INTO history_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(thread.id,0,'user','release decision '+index,null,0,'vault-history-'+createHash('sha256').update(thread.id+':0').digest('hex').slice(0,40));
  }
  db.exec("INSERT INTO history_fts(history_fts) VALUES ('rebuild')");
  db.close();fs.chmodSync(file,0o600);
  const binding={schema:'openbot.bound-history-read/1',spaceId,threadId:caller.id,botRefId:f.bot('b1').id,
    projectId:alpha.primaryProjectId,rootId:alpha.rootId,locatorRevision:alpha.locatorRevision,filesystemIdentity:alpha.filesystemIdentity};
  const req={spaceId,scopeRevision,query:'release decision',limit:1};
  const hit=ws.searchBoundImportedHistory(req,binding);
  assert.deepEqual(hit.results.map(x=>x.threadId),[visible.id]);
  assert.equal(hit.hasMore,false);
  assert.equal(hit.results[0].botRef.id,binding.botRefId);
  assert.throws(()=>ws.searchBoundImportedHistory({...req,botId:'b2'},binding),{code:'UW_INVALID_INPUT'});
  assert.throws(()=>ws.searchBoundImportedHistory(req,{...binding,botRefId:f.bot('b2').id}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  assert.throws(()=>ws.searchBoundImportedHistory(req,{...binding,locatorRevision:99}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const anchor=thread=>'vault-history-'+createHash('sha256').update(thread.id+':0').digest('hex').slice(0,40);
  const request={spaceId,scopeRevision,threadId:visible.id,anchor:hit.results[0].messageId};
  assert.deepEqual(ws.readBoundImportedHistoryAnchor(request,binding),
    {ok:true,threadId:visible.id,messageId:anchor(visible),role:'user',text:'release decision 2',truncated:false,sourceType:'untrusted-history-data'});
  for (const outside of [otherProject,otherBot]) {
    assert.throws(()=>ws.readBoundImportedHistoryAnchor({...request,threadId:outside.id,anchor:anchor(outside)},binding),
      {code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  }
  assert.throws(()=>ws.readBoundImportedHistoryAnchor({...request,anchor:anchor(otherBot)},binding),
    {code:'UW_IMPORTED_HISTORY_ANCHOR_MISSING'});
  assert.throws(()=>ws.readBoundImportedHistoryAnchor({...request,cursor:'replace-with-page'},binding),
    {code:'UW_INVALID_INPUT'});
  const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport}=require('@modelcontextprotocol/sdk/inMemory.js');
  const {createBoundVaultHistoryAuthority}=require('../src/bound-vault-history-authority');
  const authority=createBoundVaultHistoryAuthority(ws);
  const authorization={spaceId,threadId:caller.id,scopeRevision,historyRead:true};
  assert.throws(()=>authority.approve({...authorization,historyRead:false}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  assert.throws(()=>authority.open({}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const approved=authority.approve(authorization);
  let stamp=1000;
  const server=authority.open(approved,{now:()=>stamp});
  assert.throws(()=>authority.open(approved),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const client=new Client({name:'fixture-vault',version:'1.0.0'});
  t.after(async()=>{await client.close();await server.close();});
  const [localTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(localTransport);
  const list=await client.listTools();
  assert.deepEqual(list.tools.map(x=>x.name).sort(),['read_session_anchor','search_sessions']);
  assert.ok(list.tools.every(x=>x.annotations?.readOnlyHint===true));
  const call=(name,args)=>client.callTool({name,arguments:args});
  const body=reply=>JSON.parse(reply.content[0].text);
  const toolFound=body(await call('search_sessions',{query:req.query,limit:1}));
  assert.deepEqual(toolFound.results.map(x=>x.threadId),[visible.id]);
  assert.equal(toolFound.sourceType,'untrusted-history-data');
  const viaMcp=body(await call('read_session_anchor',{threadId:visible.id,messageId:anchor(visible)}));
  assert.equal(viaMcp.text,'release decision 2');
  assert.equal((await call('read_session_anchor',{threadId:otherBot.id,messageId:anchor(otherBot)})).isError,true);
  assert.equal((await call('read_session_anchor',{threadId:otherProject.id,messageId:anchor(otherProject)})).isError,true);
  assert.equal((await call('search_sessions',{query:req.query,botId:'b2'})).isError,true);
  for(let i=0;i<26;i++)assert.equal(body(await call('search_sessions',{query:req.query})).ok,true);
  const capped=await call('search_sessions',{query:req.query});
  assert.equal(capped.isError,true);
  assert.equal(body(capped).code,'HISTORY_READ_RATE_LIMITED');
  stamp+=60000;
  assert.equal(body(await call('search_sessions',{query:req.query})).ok,true);
  const {createBoundVaultHistoryTurn}=require('../src/bound-vault-history-turn');
  const turn=Object.freeze({...binding,scopeRevision,executionId:'fixture-turn',controlEpoch:caller.controlEpoch||0});
  let active=turn;
  const perTurn=createBoundVaultHistoryTurn(ws,{resolveActiveTurn:id=>active?.executionId===id?active:null});
  assert.throws(()=>perTurn.approve({turn,historyRead:false}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  assert.throws(()=>perTurn.approve({turn:Object.freeze({...turn}),historyRead:true}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  active=Object.freeze({...turn,locatorRevision:999});
  assert.throws(()=>perTurn.approve({turn:active,historyRead:true}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const expired=Object.freeze({...turn,executionId:'ended-before-mount'});
  active=expired;
  const expiredKey=perTurn.approve({turn:expired,historyRead:true});
  active=null;
  await assert.rejects(perTurn.mount(expiredKey,{transport:InMemoryTransport.createLinkedPair()[1]}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  active=turn;
  const turnKey=perTurn.approve({turn,historyRead:true});
  assert.throws(()=>perTurn.approve({turn,historyRead:true}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const [tc,ts]=InMemoryTransport.createLinkedPair();
  const lease=await perTurn.mount(turnKey,{transport:ts});
  const turnClient=new Client({name:'fixture-single-turn',version:'1.0.0'});
  t.after(async()=>{await turnClient.close();await lease.close();});
  await turnClient.connect(tc);
  await assert.rejects(perTurn.mount(turnKey,{transport:ts}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  const ask=()=>turnClient.callTool({name:'search_sessions',arguments:{query:req.query}});
  assert.deepEqual(body(await ask()).results.map(x=>x.threadId),[visible.id]);
  active=Object.freeze({...turn});
  assert.equal(body(await ask()).code,'HISTORY_READ_UNAVAILABLE');
  active=turn;
  assert.equal(body(await ask()).code,'HISTORY_READ_UNAVAILABLE');
  await lease.close();
  await lease.close();
  await assert.rejects(ask());
  const closedTurn=Object.freeze({...turn,executionId:'peer-closed'});
  active=closedTurn;
  const [cc,cs]=InMemoryTransport.createLinkedPair();
  const disconnected=await perTurn.mount(perTurn.approve({turn:closedTurn,historyRead:true}),{transport:cs});
  const peer=new Client({name:'fixture-close',version:'1.0.0'});
  await peer.connect(cc);
  await peer.close();
  assert.throws(()=>perTurn.approve({turn:closedTurn,historyRead:true}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  await disconnected.close();
  // A momentarily missing directory must kill the grant, not suspend it.
  const originalRoot=f.rootPath, movedRoot=originalRoot+'-over-revocation-test';
  fs.renameSync(originalRoot,movedRoot);
  try {
    const offline=await call('search_sessions',{query:req.query});
    assert.equal(body(offline).code,'HISTORY_READ_UNAVAILABLE');
  } finally {fs.renameSync(movedRoot,originalRoot);}
  const stale=await call('search_sessions',{query:req.query});
  assert.equal(body(stale).code,'HISTORY_READ_UNAVAILABLE');

  const abort=new AbortController();
  active=Object.freeze({...turn,executionId:'abort-before-mount'});
  const pendingKey=perTurn.approve({turn:active,historyRead:true,signal:abort.signal});
  abort.abort();
  await assert.rejects(perTurn.mount(pendingKey,{transport:InMemoryTransport.createLinkedPair()[1]}),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});

  const liveAbort=new AbortController();
  active=Object.freeze({...turn,executionId:'abort-while-mounted'});
  const [ac,as]=InMemoryTransport.createLinkedPair();
  const abortLease=await perTurn.mount(perTurn.approve({turn:active,historyRead:true,signal:liveAbort.signal}),{transport:as});
  const abortClient=new Client({name:'fixture-abort',version:'1.0.0'});
  t.after(async()=>{await abortClient.close();await abortLease.close();});
  await abortClient.connect(ac);
  const askAbort=()=>abortClient.callTool({name:'search_sessions',arguments:{query:req.query}});
  assert.equal(body(await askAbort()).ok,true);
  liveAbort.abort();
  await new Promise(setImmediate);
  await assert.rejects(askAbort());
  await abortLease.close();

  const beforeSwitch=ws.thread(spaceId,caller.id);
  ws.put(spaceId,'bound-caller-control-change',{...fields(beforeSwitch),controlEpoch:(beforeSwitch.controlEpoch||0)+1},beforeSwitch);
  assert.equal((await call('search_sessions',{query:req.query})).isError,true);
  assert.equal(authority.revoke(approved),false);
  assert.equal((await call('read_session_anchor',{threadId:visible.id,messageId:anchor(visible)})).isError,true);
  assert.equal((await call('search_sessions',{query:req.query})).isError,true);
  assert.throws(()=>authority.open(approved),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
  assert.equal(f.calls.length,0);
});
