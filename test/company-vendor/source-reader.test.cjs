'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createSourceReader}=require('../../vendor/zhitro-wave/src/source-reader.cjs');
const {temporary,historyRoot,makeCodex,sourceHashes}=require('./helpers.cjs');
function fixture(t){const dir=temporary(),home=makeCodex(dir),before=sourceHashes(home),snapshots=path.join(dir,'snapshots');fs.mkdirSync(snapshots,{mode:0o700});const reader=createSourceReader({sourceRoot:historyRoot,homes:[{runtime:'codex',path:home}],snapshotRoot:snapshots});t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));return{dir,home,before,reader};}
test('existing Codex adapter reads 30 synthetic conversations/3 projects without auth/reasoning or original writes',t=>{
  const f=fixture(t),sources=f.reader.catalog();assert.equal(sources.length,1);assert.equal(sources[0].threadCount,30);
  const projects=f.reader.projects(sources[0].id);assert.equal(projects.projects.length,3);
  const thread=f.reader.threads(sources[0].id,{projectId:projects.projects[0].id,limit:20}).items[0];
  const exported=f.reader.exportThread({sourceId:sources[0].id,threadId:thread.id,deviceId:'owned_device',revision:1});
  assert.deepEqual(exported.record.messages.map(message=>message.role),['user','assistant']);
  assert.doesNotMatch(JSON.stringify(exported),/PRIVATE_SOURCE_CREDENTIAL|PRIVATE_REASONING_DO_NOT_EXPORT|PRIVATE_AUTH_DO_NOT_READ/);
  assert.equal(exported.nativeResume,false);assert.equal(exported.record.coverage.visibleTextOnly,true);assert.equal(exported.record.coverage.toolsVerified,false);
  assert.deepEqual(sourceHashes(f.home),f.before);
});
test('explicit memory/skill documents are filtered and arbitrary credentials/links are refused',t=>{
  const f=fixture(t),memory=f.reader.exportDocument({home:f.home,file:path.join(f.home,'MEMORY.md'),kind:'memory',deviceId:'owned_device',revision:1});
  assert.match(memory.record.messages[0].text,/交付前检查/);assert.doesNotMatch(JSON.stringify(memory),/PRIVATE_MEMORY_CREDENTIAL/);
  const skill=f.reader.exportDocument({home:f.home,file:path.join(f.home,'skills/requirements/SKILL.md'),kind:'skill',deviceId:'owned_device',revision:1});assert.equal(skill.record.kind,'skill');
  assert.throws(()=>f.reader.exportDocument({home:f.home,file:path.join(f.home,'auth.json'),kind:'memory',deviceId:'owned_device',revision:1}),{code:'ZW_DOCUMENT_SCOPE'});
  fs.mkdirSync(path.join(f.home,'memories'));fs.symlinkSync(path.join(f.home,'MEMORY.md'),path.join(f.home,'memories','linked.md'));
  assert.throws(()=>f.reader.exportDocument({home:f.home,file:path.join(f.home,'memories','linked.md'),kind:'memory',deviceId:'owned_device',revision:1}));
  assert.throws(()=>createSourceReader({sourceRoot:historyRoot,homes:[],snapshotRoot:f.dir}),{code:'ZW_EXPLICIT_SOURCES_REQUIRED'});
});
