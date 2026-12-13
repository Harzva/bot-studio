'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {fixture} = require('./desktop-plugin-fixture');
const {createOptionalKnowledgeBrokers} = require('../src/desktop-plugin-knowledge-brokers');
const {createDesktopPluginHost} = require('../src/desktop-plugin-host');
const {createSuperterminalHost} = require('../src/superterminal-host');
const {validateValue} = require('../src/desktop-plugin-contract');
const {inputs} = require('../src/portable-session-knowledge');
const {pack} = require('../scripts/desktop-plugin-release.cjs');
const note = {source:'CLI', sessionId:'private/id', title:'Sample', summary:'Summary\n\n## 原文\nOne.'};
async function setup(t) {
  const f = await fixture(t);
  const vault = path.join(f.root,'Vault');
  for (const name of ['a','b','Vault','Vault/.obsidian']) fs.mkdirSync(path.join(f.root,name),{mode:0o700});
  const scope = botId => ({botId, cwd:path.join(f.root,botId)});
  const bots = ['a','b'].map(id=>({id,createdAt:1796900000000}));
  const deps = {home:f.root, getBot:id=>bots.find(bot=>bot.id===id), resolveScope:scope, getWorkspace:()=>null, readReflections:()=>[],
    pickVault:()=>vault, openExternal:()=>{throw Error('unexpected external call');}};
  const brokers = createOptionalKnowledgeBrokers(deps);
  async function invoke(name, input={}, botId='a',extra={}) {
    const id = 'obsidian.' + name;
    const spec = brokers[id];
    const response = await spec.invoke(validateValue(spec.input,input),{pluginId:'obsidian', contributionId:id,
      scope:scope(botId), epoch:2, releaseDigest:'b'.repeat(64), claimApprovedInput(args){assert.deepEqual(args,input);},
      signal:new AbortController().signal, assertCurrent(){}, ...extra});
    return JSON.parse(validateValue(spec.output,response).json);
  }
  const connect = (mode='read-write',id='a') => invoke('connect',{mode},id);
  return {...f,vault,scope,invoke,deps,connect};
}
test('session revisions keep previous Markdown and enforce exact grant and approval',async t=>{
  const {invoke,connect,vault} = await setup(t);
  await assert.rejects(invoke('session-save',note), /选择 Vault/);
  await connect('read-only');
  await assert.rejects(invoke('session-save',note), /只读/);
  await connect();
  await assert.rejects(invoke('session-save',note,'a',{claimApprovedInput(){throw Error('changed args');}}), /changed args/);
  assert.deepEqual(fs.readdirSync(vault),['.obsidian']);
  const saved = await invoke('session-save',note);
  const original = path.join(vault,saved.file);
  const bytes = fs.readFileSync(original);
  assert.equal(saved.status,'created');
  const {id,revision} = saved;
  const read = await invoke('session-read',{id});
  assert.equal(read.summary,note.summary);
  assert.equal(read.revision,revision);
  assert.equal(read.origin,'untrusted-vault-note');
  await assert.rejects(invoke('session-save',note),/版本冲突/);
  await assert.rejects(invoke('session-save',{...note,expectedRevision:'0'.repeat(64)}),/版本冲突/);
  const next = {...note,expectedRevision:revision,mode:'full',transcript:'Line 1\n![[sample]]\nSecond TOKEN',summary:'Edited'};
  const update = await invoke('session-save',next);
  assert.equal(update.status,'updated');
  assert.deepEqual(bytes,fs.readFileSync(original));
  assert.notEqual(update.file,saved.file);
  assert.equal((await invoke('session-read',{id})).revision,update.revision);
  const found = await invoke('session-search',{query:'token'});
  assert.equal(found.notes.length,1);
  assert.equal(found.notes[0].summary,'Edited');
  assert.equal(JSON.stringify(found).includes('Second TOKEN'),false);
  await connect('read-write','b');
  assert.deepEqual((await invoke('session-search',{query:'token'},'b')).notes,[]);
  await assert.rejects(invoke('session-read',{id},'b'));
  await assert.rejects(invoke('session-read',{id},'a',{epoch:3}),/选择 Vault/);
  await invoke('disconnect');
  await assert.rejects(invoke('session-read',{id}),/选择 Vault/);
  assert.equal(fs.existsSync(original),true);
});
test('malformed, edited, hard-linked and symlinked notes cannot be adopted',async t=>{
  const {invoke,connect,vault,root} = await setup(t);
  await connect();
  for (const edit of [{transcript:'unexpected'}, {mode:'full'}, {sourceUrl:'https://u:p@example.org'}, {title:' '}, {title:'x\ny'}, {source:'bad\0key'}]) {
    await assert.rejects(invoke('session-save',{...note,...edit}));
  }
  const {id,file,revision} = await invoke('session-save',note);
  const target = path.join(vault,file);
  fs.appendFileSync(target,'hand edit');
  await assert.rejects(invoke('session-read',{id}),/修改/);
  await assert.rejects(invoke('session-save',{...note,expectedRevision:revision}),/修改/);
  assert(fs.readFileSync(target,'utf8').endsWith('hand edit'));
  const outside = path.join(root,'external');
  fs.renameSync(target,outside);
  fs.linkSync(outside,target);
  await assert.rejects(invoke('session-read',{id}));
  fs.unlinkSync(target); fs.symlinkSync(outside,target);
  await assert.rejects(invoke('session-read',{id}));
  fs.unlinkSync(target);fs.rmdirSync(path.dirname(target));
  fs.symlinkSync(root,path.dirname(target),'dir');
  await assert.rejects(invoke('session-save',note));
});
test('isolated signed installation exposes approved session tools to real worker and revokes on disable',async t=>{
  const f = await setup(t);
  f.keys[0].pluginIds = ['obsidian'];
  const {release,file} = pack(path.resolve(__dirname,'../plugins/obsidian'),f.root,'https://example.org');
  for (const [method,schema] of Object.entries(inputs)) {
    const item = release.manifest.contributions.tools.find(t=>t.method===method);
    assert.deepEqual(item.input,schema);
    assert.deepEqual(item.visibility,['model','app']);
  }
  const catalog = f.sign([release]);
  const nativeTerminal = createSuperterminalHost({home:path.join(f.root,'native'),terminalHomeRoot:path.join(f.root,'terminal')});
  const host = await createDesktopPluginHost({home:path.join(f.root,'host'), nativeTerminal,
    trust:{keys:f.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},
    resolveTerminalScope:f.scope, resolveBot:id=>id==='a', optionalKnowledgeEntry:f.deps, approve:async()=>true,
    fetch:async url=>new Response(url===release.artifact.url?fs.readFileSync(file):JSON.stringify(catalog))});
  f.cleanup.push(()=>host.close());
  await host.start(); await host.perform('obsidian','install'); await host.perform('obsidian','enable');
  const call = (name,input,approve=async()=>true)=>host.contributions.invoke({
    pluginId:'obsidian',contributionId:'obsidian.'+name,input
  },{scope:f.scope('a'),caller:name==='connect'?'app':'model',approve,guard(){}});
  await call('connect',{mode:'read-write'});
  await assert.rejects(call('session-save',note,async()=>false));
  const result = await call('session-save',note,async details=>{
    assert.deepEqual(details.input,note); assert.deepEqual(details.capabilities,['obsidian.write']); return true;
  });
  const found = await call('session-search',{query:'Summary'});
  assert.equal(found.notes[0].id,result.id);
  assert.equal((await call('session-read',{id:result.id})).summary,note.summary);
  await host.perform('obsidian','disable');
  await assert.rejects(call('session-read',{id:result.id}));
  await host.perform('obsidian','enable');
  await assert.rejects(call('session-read',{id:result.id}));
  await host.perform('obsidian','disable');
  await host.perform('obsidian','uninstall');
  assert(fs.existsSync(path.join(f.vault,result.file)));
});

test('session keyset pagination preserves Unicode and refuses line break injection', async t => {
  const {invoke,connect}=await setup(t);
  await connect();
  for (const summary of ['a\r![[embed]]','a\u2028external','a\u000bexternal']) {
    await assert.rejects(invoke('session-save',{...note,summary}));
  }
  const summary='x'.repeat(1999)+'🎵'.repeat(4)+' paged';
  const saved=[];
  for (const key of ['one','two','three']) saved.push((await invoke('session-save',{...note,sessionId:key,summary})).id);
  const found=[];
  let afterId;
  do {
    const page=await invoke('session-search',{query:'paged',limit:1,...(afterId?{afterId}:{})});
    assert.equal(page.notes.length,1);
    found.push(page.notes[0].id);
    assert.equal(page.truncated,Boolean(page.nextAfterId));
    afterId=page.nextAfterId;
  } while (afterId && found.length<=saved.length);
  assert.deepEqual(found,saved.sort());
  await assert.rejects(invoke('session-search',{query:'paged',afterId:'../outside'}));
  const first=await invoke('session-read',{id:found[0]});
  const last=await invoke('session-read',{id:found[0],offset:first.nextOffset});
  assert.equal(first.summary+last.summary,summary);
  assert.equal(last.nextOffset,null);
});

test('rebinding the same Vault after a Bot replacement never adopts the previous or legacy session directory', async t => {
  const {invoke,connect,vault,deps} = await setup(t);
  await connect();
  const saved = await invoke('session-save',note);
  const original = path.join(vault,saved.file);
  const bytes = fs.readFileSync(original);
  const legacy = 'Bot Studio Sessions - ' + require('node:crypto').createHash('sha256').update('a').digest('hex').slice(0,24);
  const oldDir = path.join(vault,legacy);
  fs.mkdirSync(oldDir,{mode:0o700});
  fs.writeFileSync(path.join(oldDir,path.basename(original)),bytes,{mode:0o600});
  deps.getBot('a').createdAt++;
  await assert.rejects(invoke('session-read',{id:saved.id}),{code:'OBSIDIAN_GRANT_REQUIRED'});
  await connect();
  await assert.rejects(invoke('session-read',{id:saved.id}),{code:'SESSION_KNOWLEDGE_NOT_FOUND'});
  assert.deepEqual((await invoke('session-search',{query:'Summary'})).notes,[]);
  const next = await invoke('session-save',{...note,summary:'New owner'});
  assert.notEqual(next.file,saved.file);
  assert.equal((await invoke('session-read',{id:next.id})).summary,'New owner');
  assert.deepEqual(fs.readFileSync(original),bytes);
  assert.deepEqual(fs.readFileSync(path.join(oldDir,path.basename(original))),bytes);
});
