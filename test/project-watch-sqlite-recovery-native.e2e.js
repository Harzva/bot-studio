'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { restoreWorkspaceArchive } = require('../src/unified-workspace-recovery');
const h = require('./project-watch-native.e2e');
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function run() {
  h.report.boundaryScenario = 'real-hot-rollback-journal-before-native-startup-and-close';
  const file = path.join(h.report.profile.path, 'crash-recovery-fixture.sqlite');
  const child = spawnSync(process.execPath, ['-e', `
    const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;PRAGMA cache_size=2;PRAGMA user_version=7;CREATE TABLE facts(id INTEGER PRIMARY KEY,value INTEGER,padding BLOB);BEGIN');
    const add=db.prepare('INSERT INTO facts VALUES(?,1,zeroblob(4096))');for(let i=0;i<200;i++)add.run(i);
    db.exec('COMMIT;BEGIN IMMEDIATE;UPDATE facts SET value=2;PRAGMA user_version=99');process.kill(process.pid,'SIGKILL');
  `, file], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.signal, 'SIGKILL');
  let raw;assert.throws(() => {raw=new DatabaseSync(file,{readOnly:true});raw.prepare('PRAGMA user_version').get();},error=>error.errcode===776);raw?.close();
  const before=[digest(file),digest(file+'-journal')];
  await h.startModelFixture();await h.launchApp('hot-journal-initial');
  await h.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].hide());
  await h.seedHostFacts();await h.chooseOwnedSpace(h.seeded.space.id);await h.ensureEngineering(h.seeded.alpha.id);
  assert.deepEqual([digest(file),digest(file+'-journal')],before);
  await h.screenshot('hot-journal-native-startup');
  h.check('hot-journal-native-startup-preserves-source-bytes',{childSignal:child.signal,hashes:before,modelCalls:0});
  await h.closeAndArchive('hot-journal-normal-close');
  const receipt=h.report.archiveReceipts.at(-1);
  const restored=await restoreWorkspaceArchive({archiveDirectory:receipt.archiveDirectory,destination:path.join(h.report.evidenceDirectory,'restored-hot-journal')});
  const copy=path.join(restored.roots[0].path,'crash-recovery-fixture.sqlite');
  const db=new DatabaseSync(copy,{readOnly:true});
  try {assert.equal(db.prepare('PRAGMA user_version').get().user_version,7);assert.equal(db.prepare('SELECT count(*) n FROM facts WHERE value=1').get().n,200);assert.equal(db.prepare('SELECT count(*) n FROM facts WHERE value=2').get().n,0);}finally{db.close();}
  assert.equal(fs.existsSync(copy+'-journal'),false);assert.deepEqual([digest(file),digest(file+'-journal')],before);
  h.check('actual-close-archive-restores-only-committed-data',{archiveDirectory:receipt.archiveDirectory,version:7,committedRows:200,uncommittedRows:0});
  await h.launchApp('hot-journal-normal-restart');await h.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].hide());
  await h.chooseOwnedSpace(h.seeded.space.id);await h.ensureEngineering(h.seeded.alpha.id);
  assert.deepEqual([digest(file),digest(file+'-journal')],before);assert.equal(h.modelEntries.length,0);
  await h.screenshot('hot-journal-native-normal-restart');
  h.check('hot-journal-normal-restart-preserves-original-without-models',{hashes:before,modelCalls:0});
}
void h.runHarness(run,{expectedRequests:0});
