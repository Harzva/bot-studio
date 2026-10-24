'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {UnifiedFileService}=require('../src/unified-file-service');
async function fixture(t,options={}) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-unified-files-'))),root=path.join(home,'root');fs.mkdirSync(root);
  const binding={id:'root1',spaceId:'space1',hostId:'local',path:root,status:'online',revision:1,worktree:'owned-test'};
  let allowed=true;
  const config={dir:path.join(home,'db'),watch:false,authorizeRoot:async(spaceId,id)=>allowed&&spaceId===binding.spaceId&&id===binding.id?{...binding}:null,...options};
  let service=new UnifiedFileService(config);await service.ready();
  t.after(async()=>{await service.close();fs.rmSync(home,{recursive:true,force:true});});
  const scope={spaceId:'space1',rootId:'root1',scopeRevision:7};
  return {home,root,binding,scope,get service(){return service;},deny(){allowed=false;},allow(){allowed=true;},
    async restart(){await service.close();service=new UnifiedFileService(config);await service.ready();},
    write(name,content){fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),content);},
    search(query,options={}){return service.search({...scope,rootIds:['root1'],queryId:'q'+Math.random(),query,kind:'content',...options});}};
}
test('real tree, literal bilingual search, line ranges, case and paging',async t=>{
  const f=await fixture(t);f.write('深层/报告.md','first\n中文搜索 Alpha A_%\nlast\n中文搜索 alpha A_%');f.write('other/报告.md','中文搜索');
  await f.service.startIndex(f.scope);
  const tree=await f.service.tree(f.scope);assert.equal(tree.items.length,2);assert.equal(tree.scopeRevision,7);
  const child=await f.service.tree({...f.scope,parentFileId:tree.items.find(x=>x.name==='深层').fileId});assert.equal(child.items[0].name,'报告.md');
  const hit=await f.search('中文搜索',{limit:1});assert.equal(hit.items.length,1);assert(hit.cursor);assert.equal(hit.complete,false);
  const next=await f.search('中文搜索',{limit:1,cursor:hit.cursor});assert.equal(next.items[0].line,2);
  assert.equal((await f.search('Alpha',{caseSensitive:true})).items.length,1);
  assert.equal((await f.search('ALPHA')).items.length,2);
  assert.equal((await f.search('A_%')).items.length,2);
  const none=await f.search('ABSENT_UNIFIED_MARKER');assert.equal(none.items.length,0);assert.equal(none.complete,true);
  const name=await f.search('报告',{kind:'name'});assert.equal(name.items.length,2);
  const preview=await f.service.preview({...f.scope,fileId:child.items[0].fileId,expectedRevision:child.items[0].revision,line:2});assert(preview.text.includes('中文搜索'));assert.equal(preview.line,2);
});
test('rename preserves identity, delete/recreate tombstones, restart preserves references',async t=>{
  const f=await fixture(t);f.write('a.txt','identity marker');await f.service.startIndex(f.scope);
  const first=(await f.search('identity')).items[0];fs.renameSync(path.join(f.root,'a.txt'),path.join(f.root,'renamed.txt'));await f.service.startIndex(f.scope);
  const moved=(await f.search('identity')).items[0];assert.equal(moved.fileId,first.fileId);assert(moved.revision>first.revision);
  await f.restart();assert.equal((await f.search('identity')).items[0].fileId,first.fileId);
  fs.unlinkSync(path.join(f.root,'renamed.txt'));await f.service.startIndex(f.scope);f.write('renamed.txt','identity marker');await f.service.startIndex(f.scope);
  const recreated=(await f.search('identity')).items[0];assert.notEqual(recreated.fileId,first.fileId);
  await assert.rejects(f.service.preview({...f.scope,fileId:first.fileId,expectedRevision:moved.revision}),{code:'FILE_NOT_FOUND'});
});
test('name-only search retains literal order, paging and FileRefs across index upgrade and updates', async t => {
  const f = await fixture(t);
  const names = ['A/报告_A_%.TXT', 'B/报告_A_%.TXT', 'C/报告_A_%.TXT'];
  for (const name of names) f.write(name, 'name projection marker');
  f.write('hidden/报告_A_%.TXT', 'excluded name');
  f.write('.gitignore', 'hidden/');
  await f.service.startIndex(f.scope);
  const original = await f.search('报告_A_%', { kind: 'name' });
  assert.deepEqual(original.items.map(item => item.relativePath), names);
  // Simulate a pre-optimization identity database. Startup must upgrade the
  // derived search index without changing its existing FileRefs or schema.
  await f.service.close();
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(f.home, 'db/file-identities.sqlite'));
  const version = db.prepare('PRAGMA user_version').get().user_version;
  db.exec('DROP INDEX IF EXISTS files_name_search');
  db.close();
  await f.restart();
  const first = await f.search('报告_a_%', { kind: 'name', limit: 1 });
  const second = await f.search('报告_a_%', { kind: 'name', limit: 1, cursor: first.cursor });
  const third = await f.search('报告_a_%', { kind: 'name', limit: 1, cursor: second.cursor });
  assert.deepEqual([first, second, third].map(result => result.items[0].fileId), original.items.map(item => item.fileId));
  assert.equal(third.cursor, null);
  assert.equal((await f.search('报告_a_%', { kind: 'name', caseSensitive: true })).items.length, 0);
  assert.equal((await f.search('报告_A_%', { kind: 'name', caseSensitive: true })).items.length, 3);
  fs.renameSync(path.join(f.root, names[0]), path.join(f.root, 'A/renamed.txt'));
  fs.unlinkSync(path.join(f.root, names[1]));
  await f.service.startIndex(f.scope);
  assert.deepEqual((await f.search('报告_A_%', { kind: 'name' })).items.map(item => item.fileId), [original.items[2].fileId]);
  assert.equal((await f.search('renamed.txt', { kind: 'name' })).items[0].fileId, original.items[0].fileId);
  await assert.rejects(f.search('报告_a_%', { kind: 'name', limit: 1, cursor: first.cursor }), { code: 'CURSOR_STALE' });
  await f.service.close();
  const upgraded = new DatabaseSync(path.join(f.home, 'db/file-identities.sqlite'), { readOnly: true });
  assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, version);
  upgraded.close();
});
test('root-level file notifications reconcile only those leaves; a later full scan repairs missed events', async t => {
  const f = await fixture(t);
  const { DatabaseSync } = require('node:sqlite');
  const fileRow = relativePath => {
    const db = new DatabaseSync(path.join(f.home, 'db/file-identities.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT file_id, revision, seen, updated_at, signature, content_digest FROM files WHERE relative_path=? AND deleted_at IS NULL').get(relativePath); }
    finally { db.close(); }
  };
  f.write('root.txt', 'old root marker');
  f.write('other/deep.txt', 'retained deep marker');
  await f.service.startIndex(f.scope);
  const original = (await f.search('old root marker')).items[0];
  const deep = (await f.search('retained deep marker')).items[0];
  const unrelatedBefore = fileRow('other/deep.txt');
  assert.equal(unrelatedBefore.file_id, deep.fileId);
  // This unrelated write deliberately has no watcher notification in this fixture.
  f.write('other/unannounced.txt', 'missed event marker');
  f.write('root.txt', 'new root marker');
  const changed = await f.service.startIndex({ ...f.scope, changedPaths: ['root.txt'] });
  assert.equal(changed.coverage.discovered, 2, 'a root leaf notification must not traverse unrelated subtrees');
  assert.deepEqual(fileRow('other/deep.txt'), unrelatedBefore, 'a root leaf update must not rewrite an unrelated indexed row');
  assert.equal(fileRow('other/unannounced.txt'), undefined, 'an unannounced sibling must wait for full reconciliation');
  assert.equal((await f.search('missed event marker')).items.length, 0);
  const updated = (await f.search('new root marker')).items[0];
  assert.equal(updated.fileId, original.fileId);
  assert(updated.revision > original.revision);
  assert.equal((await f.search('retained deep marker')).items[0].fileId, deep.fileId);
  fs.renameSync(path.join(f.root, 'root.txt'), path.join(f.root, 'renamed.txt'));
  await f.service.startIndex({ ...f.scope, changedPaths: ['root.txt', 'renamed.txt'] });
  assert.equal((await f.search('new root marker')).items[0].fileId, original.fileId);
  fs.unlinkSync(path.join(f.root, 'renamed.txt'));
  const removed = await f.service.startIndex({ ...f.scope, changedPaths: ['renamed.txt'] });
  assert.equal(removed.coverage.discovered, 1);
  assert.equal((await f.search('new root marker')).items.length, 0);
  assert.equal((await f.search('retained deep marker')).items[0].fileId, deep.fileId);
  await f.service.startIndex(f.scope);
  assert.equal((await f.search('missed event marker')).items.length, 1);
});
test('full reconciliation detects equal-size writes and keeps an unchanged revision stable', async t => {
  const f = await fixture(t);
  f.write('a.txt', 'old same-size marker'); f.write('b.txt', 'other marker');
  await f.service.startIndex(f.scope);
  const original = (await f.search('old same-size marker')).items[0];
  const page = await f.search('marker', { limit: 1 }); assert(page.cursor);
  const signature = () => { const stat = fs.statSync(path.join(f.root, 'a.txt'), { bigint: true }); return [stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':'); };
  const before = signature();
  f.write('a.txt', 'new same-size marker');
  t.diagnostic('equal-size filesystem signatures collided: ' + (before === signature()));
  const changed = await f.service.startIndex(f.scope);
  const updated = (await f.search('new same-size marker')).items[0];
  assert.equal(updated.fileId, original.fileId); assert(updated.revision > original.revision);
  assert.equal((await f.search('old same-size marker')).items.length, 0);
  await assert.rejects(f.search('marker', { limit: 1, cursor: page.cursor }), { code: 'CURSOR_STALE' });
  const stable = await f.service.startIndex(f.scope);
  assert.equal(stable.coverage.indexRevision, changed.coverage.indexRevision);
  assert.equal((await f.search('new same-size marker')).items[0].revision, updated.revision);
});
test('root directory and ignore notifications retain full reconciliation and stable descendant identities', async t => {
  const f = await fixture(t);
  f.write('folder/child.txt', 'directory rename marker');
  f.write('folder/deep/grandchild.txt', 'nested directory marker');
  f.write('folder-extra/keep.txt', 'old prefix sibling marker');
  f.write('moved-extra/keep.txt', 'new prefix sibling marker');
  await f.service.startIndex(f.scope);
  const original = (await f.search('directory rename marker')).items[0];
  const nested = (await f.search('nested directory marker')).items[0];
  const oldPrefixSibling = (await f.search('old prefix sibling marker')).items[0];
  const newPrefixSibling = (await f.search('new prefix sibling marker')).items[0];
  fs.renameSync(path.join(f.root, 'folder'), path.join(f.root, 'moved'));
  await f.service.startIndex({ ...f.scope, changedPaths: ['folder', 'moved'] });
  const moved = (await f.search('directory rename marker')).items[0];
  assert.equal(moved.fileId, original.fileId);
  assert.equal(moved.relativePath, 'moved/child.txt');
  assert.equal((await f.search('nested directory marker')).items[0].fileId, nested.fileId);
  assert.equal((await f.search('nested directory marker')).items[0].relativePath, 'moved/deep/grandchild.txt');
  assert.equal((await f.search('old prefix sibling marker')).items[0].fileId, oldPrefixSibling.fileId);
  assert.equal((await f.search('new prefix sibling marker')).items[0].fileId, newPrefixSibling.fileId);
  f.write('.gitignore', 'moved/\n');
  await f.service.startIndex({ ...f.scope, changedPaths: ['.gitignore'] });
  assert.equal((await f.search('directory rename marker')).items.length, 0);
  assert.equal((await f.search('nested directory marker')).items.length, 0);
  assert.equal((await f.search('new prefix sibling marker')).items[0].fileId, newPrefixSibling.fileId);
  f.write('.gitignore', '');
  await f.service.startIndex({ ...f.scope, changedPaths: ['.gitignore'] });
  assert.equal((await f.search('directory rename marker')).items[0].fileId, original.fileId);
  assert.equal((await f.search('nested directory marker')).items[0].fileId, nested.fileId);
  fs.rmSync(path.join(f.root, 'moved'), { recursive: true });
  const removed = await f.service.startIndex({ ...f.scope, changedPaths: ['moved'] });
  assert.equal(removed.coverage.discovered, 3, 'the root .gitignore and both prefix siblings remain indexed');
  assert.equal((await f.search('directory rename marker')).items.length, 0);
  assert.equal((await f.search('nested directory marker')).items.length, 0);
  assert.equal((await f.search('old prefix sibling marker')).items[0].fileId, oldPrefixSibling.fileId);
  assert.equal((await f.search('new prefix sibling marker')).items[0].fileId, newPrefixSibling.fileId);
});
test('paged reconciliation excludes, restores, and deletes a large literal-prefix subtree without touching siblings', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const target = '目录%_甲';
  for (let i = 0; i < 1201; i++) f.write(`${target}/文件-${String(i).padStart(4, '0')}.txt`, `PAGE_MARKER_${String(i).padStart(4, '0')}`);
  f.write('目录AB甲/keep.txt', 'wildcard-like sibling marker');
  f.write(`${target}-extra/keep.txt`, 'prefix sibling marker');
  await f.service.startIndex(f.scope);
  const markers = ['PAGE_MARKER_0000', 'PAGE_MARKER_0600', 'PAGE_MARKER_1200'];
  const original = await Promise.all(markers.map(async marker => (await f.search(marker)).items[0]));
  assert(original.every(Boolean), 'files from the first, middle, and last reconciliation pages must be indexed');
  const wildcardSibling = (await f.search('wildcard-like sibling marker')).items[0];
  const prefixSibling = (await f.search('prefix sibling marker')).items[0];
  const siblingsRemain = async () => {
    assert.equal((await f.search('wildcard-like sibling marker')).items[0].fileId, wildcardSibling.fileId);
    assert.equal((await f.search('prefix sibling marker')).items[0].fileId, prefixSibling.fileId);
  };
  f.write('.gitignore', `${target}/\n`);
  await f.service.startIndex({ ...f.scope, changedPaths: ['.gitignore'] });
  for (const marker of markers) assert.equal((await f.search(marker)).items.length, 0);
  assert.equal((await f.service.tree(f.scope)).items.some(item => item.name === target), false);
  await siblingsRemain();
  f.write('.gitignore', '');
  await f.service.startIndex({ ...f.scope, changedPaths: ['.gitignore'] });
  for (let i = 0; i < markers.length; i++) assert.equal((await f.search(markers[i])).items[0].fileId, original[i].fileId);
  await siblingsRemain();
  const targetDirectory = (await f.service.tree(f.scope)).items.find(item => item.name === target);
  assert(targetDirectory);
  for (let i = 0; i < 1201; i++) fs.unlinkSync(path.join(f.root, target, `文件-${String(i).padStart(4, '0')}.txt`));
  await f.service.startIndex({ ...f.scope, changedPaths: [`${target}/文件-0000.txt`] });
  for (const marker of markers) assert.equal((await f.search(marker)).items.length, 0);
  const stillPresent = (await f.service.tree(f.scope)).items.find(item => item.name === target);
  assert.equal(stillPresent.fileId, targetDirectory.fileId, 'scoped deletion must keep the empty target directory');
  assert.equal((await f.service.tree({ ...f.scope, parentFileId: stillPresent.fileId })).items.length, 0);
  await siblingsRemain();
  fs.rmSync(path.join(f.root, target), { recursive: true });
  await f.service.startIndex({ ...f.scope, changedPaths: [target] });
  for (const marker of markers) assert.equal((await f.search(marker)).items.length, 0);
  assert.equal((await f.service.tree(f.scope)).items.some(item => item.name === target), false);
  await siblingsRemain();
});
test('root leaf replacement and excluded notifications keep accurate coverage and tombstones', async t => {
  const f = await fixture(t);
  f.write('entry', 'original leaf marker');
  f.write('stable/deep.txt', 'unchanged sibling marker');
  await f.service.startIndex(f.scope);
  const original = (await f.search('original leaf marker')).items[0];
  fs.unlinkSync(path.join(f.root, 'entry'));
  f.write('entry/child.txt', 'replacement directory marker');
  await f.service.startIndex({ ...f.scope, changedPaths: ['entry'] });
  assert.equal((await f.search('original leaf marker')).items.length, 0);
  assert.equal((await f.search('replacement directory marker')).items.length, 1);
  fs.rmSync(path.join(f.root, 'entry'), { recursive: true });
  f.write('entry', 'replacement leaf marker');
  const replaced = await f.service.startIndex({ ...f.scope, changedPaths: ['entry'] });
  assert.equal(replaced.coverage.discovered, 2);
  assert.equal((await f.search('replacement directory marker')).items.length, 0);
  assert.notEqual((await f.search('replacement leaf marker')).items[0].fileId, original.fileId);
  f.write('.env', 'excluded credential marker');
  const ignored = await f.service.startIndex({ ...f.scope, changedPaths: ['.env'] });
  assert.equal(ignored.coverage.ignored, 1);
  assert.equal((await f.search('excluded credential marker')).items.length, 0);
  fs.unlinkSync(path.join(f.root, '.env'));
  const removed = await f.service.startIndex({ ...f.scope, changedPaths: ['.env'] });
  assert.equal(removed.coverage.ignored, 0);
  assert.equal((await f.search('unchanged sibling marker')).items.length, 1);
});
test('authorization is rechecked, scope and host identities cannot alias',async t=>{
  const f=await fixture(t);f.write('a.txt','private marker');await f.service.startIndex(f.scope);f.deny();
  await assert.rejects(f.search('private'),{code:'ROOT_ACCESS_DENIED'});
  f.allow();await f.service.startIndex(f.scope);
  await assert.rejects(f.service.tree({...f.scope,spaceId:'elsewhere'}),{code:'ROOT_ACCESS_DENIED'});
  f.binding.hostId='remote';await assert.rejects(f.service.tree(f.scope),{code:'ROOT_REMOTE_UNSUPPORTED'});
  f.binding.hostId='local';f.binding.status='offline';await assert.rejects(f.service.tree(f.scope),{code:'ROOT_OFFLINE'});
});
test('symlink escapes, unsupported content, ignores, stale previews and file permissions',async t=>{
  const f=await fixture(t);f.write('normal.txt','visible text');f.write('.env','hidden-secret');f.write('node_modules/a.js','ignored');f.write('.gitignore','skip/\n');f.write('skip/a.txt','ignored');f.write('bad.bin',Buffer.from([0,1,2]));f.write('encoding.txt',Buffer.from([0xff]));
  fs.writeFileSync(path.join(f.home,'outside.txt'),'outside-secret');fs.symlinkSync(path.join(f.home,'outside.txt'),path.join(f.root,'escape.txt'));fs.symlinkSync(f.root,path.join(f.root,'loop'));
  const indexed=await f.service.startIndex(f.scope);assert.equal(indexed.coverage.binary,1);assert.equal(indexed.coverage.unsupportedEncoding,1);assert.equal(indexed.coverage.symlinkCount,2);assert(indexed.coverage.ignored>=3);
  assert.equal((await f.search('secret')).items.length,0);
  const first=(await f.search('visible')).items[0];f.write('normal.txt','new value');
  await assert.rejects(f.service.preview({...f.scope,fileId:first.fileId,expectedRevision:first.revision}),{code:'FILE_REVISION_CHANGED'});
  assert.equal((await f.search('visible')).items.length,0);
  await f.service.startIndex(f.scope);const changed=(await f.search('new value')).items[0];assert.equal(changed.fileId,first.fileId);
  fs.chmodSync(path.join(f.root,'normal.txt'),0);assert.equal((await f.search('new value')).items.length,0);fs.chmodSync(path.join(f.root,'normal.txt'),0o600);
});
test('changed root identity is refused even when its path is unchanged',async t=>{
  const f=await fixture(t);f.write('a.txt','original');await f.service.startIndex(f.scope);fs.renameSync(f.root,f.root+'-old');fs.mkdirSync(f.root);f.write('a.txt','replacement');
  await assert.rejects(f.service.startIndex(f.scope),{code:'ROOT_REPLACED'});
});
test('cancel suppresses results and pagination rejects a changed index revision',async t=>{
  const f=await fixture(t);for(let i=0;i<150;i++)f.write('file-'+i+'.txt','marker '+i);await f.service.startIndex(f.scope);
  const first=await f.search('marker',{limit:2});f.write('z.txt','marker');await f.service.startIndex(f.scope);
  await assert.rejects(f.search('marker',{limit:2,cursor:first.cursor}),{code:'CURSOR_STALE'});
  const promise=f.service.search({...f.scope,rootIds:['root1'],queryId:'cancel-me',query:'marker',kind:'content'});assert.equal(f.service.cancel('cancel-me').cancelled,true);
  await assert.rejects(promise,{code:'CANCELLED'});
});
test('watcher updates additions and periodic rescan repairs a missed event',async t=>{
  const f=await fixture(t,{watch:true,rescanIntervalMs:1000});f.write('a.txt','initial');await f.service.startIndex(f.scope);f.write('a.txt','watcher_new_marker');
  const begin=Date.now();let result;
  do {await new Promise(r=>setTimeout(r,40));result=await f.search('watcher_new_marker');}while(!result.items.length&&Date.now()-begin<2200);
  assert.equal(result.items.length,1);assert(Date.now()-begin<2000);
});
test('corrupt rebuildable index does not recreate stable file IDs',async t=>{
  const f=await fixture(t);f.write('a.txt','recover_marker');await f.service.startIndex(f.scope);const id=(await f.search('recover_marker')).items[0].fileId;
  await f.service.close();fs.writeFileSync(path.join(f.home,'db/file-content-index.sqlite'),'owned corrupt index');await f.restart();await f.service.startIndex(f.scope);assert.equal((await f.search('recover_marker')).items[0].fileId,id);
});
test('restart reauthorizes, reconciles changed files, and restores live updates',async t=>{
  const f=await fixture(t,{watch:true,rescanIntervalMs:1000});f.write('deep/a.txt','old marker');await f.service.startIndex(f.scope);
  await f.service.close();f.write('deep/a.txt','changed while stopped');await f.restart();assert.equal((await f.search('changed while stopped')).items.length,1);
  f.write('deep/a.txt','restart_watch_marker');const begin=Date.now();let found=false;
  while(Date.now()-begin<2000){await new Promise(r=>setTimeout(r,30));if((await f.search('restart_watch_marker')).items.length){found=true;break;}}
  assert(found);
});
test('pause prevents further index work and resume preserves completed FileRefs',async t=>{
  const f=await fixture(t);for(let i=0;i<300;i++)f.write('deep/'+i+'.txt','pause marker '+i);
  const pending=f.service.startIndex(f.scope);assert.equal(f.service.pauseIndex(f.scope).paused,true);
  await assert.rejects(pending,{code:'INDEX_PAUSED'});assert.equal((await f.service.status(f.scope)).coverage.status,'paused');
  await f.service.startIndex(f.scope);assert.equal((await f.service.status(f.scope)).coverage.contentCovered,300);
});
test('ignore changes hide content without deleting file identity; nested rules apply',async t=>{
  const f=await fixture(t);f.write('deep/a.txt','stable private marker');f.write('deep/.gitignore','*.secret');f.write('deep/hidden.secret','never indexed');await f.service.startIndex(f.scope);
  const first=(await f.search('stable private marker')).items[0];assert.equal((await f.search('never indexed')).items.length,0);
  f.write('.gitignore','deep/a.txt');await f.service.startIndex(f.scope);assert.equal((await f.search('stable private marker')).items.length,0);assert.equal((await f.search('a.txt',{kind:'name'})).items.length,0);
  f.write('.gitignore','');await f.service.startIndex(f.scope);assert.equal((await f.search('stable private marker')).items[0].fileId,first.fileId);
});
test('metadata resolution follows a stable rename, allows newer content, and rejects replacement/deletion',async t=>{
  const f=await fixture(t);f.write('old.txt','historical context');await f.service.startIndex(f.scope);
  const first=(await f.search('historical context')).items[0];
  fs.renameSync(path.join(f.root,'old.txt'),path.join(f.root,'new.txt'));
  const renamed=await f.service.resolve({...f.scope,fileId:first.fileId});assert.equal(renamed.relativePath,'new.txt');assert.equal(renamed.identityVerified,true);assert(!('text' in renamed));
  f.write('new.txt','new source content');const updated=await f.service.resolve({...f.scope,fileId:first.fileId});assert(updated.revision>renamed.revision);assert.equal(updated.fileId,first.fileId);
  fs.unlinkSync(path.join(f.root,'new.txt'));f.write('new.txt','same name replacement');await assert.rejects(f.service.resolve({...f.scope,fileId:first.fileId}),{code:'FILE_NOT_FOUND'});
  const replaced=(await f.search('same name replacement')).items[0];fs.unlinkSync(path.join(f.root,'new.txt'));await assert.rejects(f.service.resolve({...f.scope,fileId:replaced.fileId}),{code:'FILE_NOT_FOUND'});
});
test('pausing a completed index stops watcher and compensation until explicit resume, including restart',async t=>{
  const f=await fixture(t,{watch:true,rescanIntervalMs:1000});f.write('a.txt','before pause');await f.service.startIndex(f.scope);const old=(await f.search('before pause')).items[0];
  assert.equal(f.service.pauseIndex(f.scope).paused,true);assert.equal((await f.service.status(f.scope)).coverage.status,'paused');
  f.write('a.txt','changed during pause');await new Promise(r=>setTimeout(r,1200));
  await assert.rejects(f.service.resolve({...f.scope,fileId:old.fileId}),{code:'INDEX_PAUSED'});
  assert.equal((await f.service.status(f.scope)).coverage.status,'paused');assert.equal((await f.search('changed during pause')).items.length,0);
  await f.restart();assert.equal((await f.service.status(f.scope)).coverage.status,'paused');
  assert.equal((await f.search('before pause')).items.length,0);await new Promise(r=>setTimeout(r,200));
  assert.equal((await f.service.status(f.scope)).coverage.status,'paused');
  await f.service.startIndex(f.scope);assert.equal((await f.search('changed during pause')).items.length,1);
});

test('unchanged periodic reconciliation preserves searchable revision and pagination while real updates invalidate it', { timeout: 10000 }, async t => {
  const f = await fixture(t, { watch: false, rescanIntervalMs: 1000 });
  for (let i = 0; i < 65; i++) f.write('deep/file-' + i + '.txt', 'periodic stable marker ' + i);
  f.write('binary.bin', Buffer.from([0, 1, 2]));
  const events = []; f.service.on('changed', event => events.push(event));
  const initial = await f.service.startIndex(f.scope), first = await f.search('periodic stable marker', { limit: 2 });
  assert(first.cursor); events.length = 0;
  const deadline = Date.now() + 4000;
  while (!events.some(event => event.type === 'indexed') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  const completed = events.find(event => event.type === 'indexed'); assert(completed, 'the actual periodic timer must reconcile');
  assert.equal(completed.changed, false); assert.equal(completed.coverage.indexRevision, initial.coverage.indexRevision);
  assert(events.filter(event => event.type === 'progress').every(event => event.changed === false));
  const second = await f.search('periodic stable marker', { limit: 2, cursor: first.cursor });
  assert.equal(second.items.length, 2); assert.notEqual(second.items[0].fileId, first.items[0].fileId);
  const tree = await f.service.tree(f.scope); const directory = tree.items.find(item => item.kind === 'directory');
  assert.equal(directory.indexRevision, initial.coverage.indexRevision);
  f.write('deep/file-0.txt', 'periodic revised marker');
  const revised = await f.service.startIndex(f.scope); assert(revised.coverage.indexRevision > initial.coverage.indexRevision);
  await assert.rejects(f.search('periodic stable marker', { limit: 2, cursor: first.cursor }), { code: 'CURSOR_STALE' });
  assert.equal((await f.search('periodic revised marker')).items.length, 1);
});
