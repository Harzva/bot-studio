'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFile}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const {promisify}=require('node:util');
const {temporary}=require('./helpers.cjs');
const {acquireNodeInstanceLock}=require('../../src/node-instance-lock.js');

test('machine setup preserves the writer lock and exits cleanly when its asset service cannot open',async()=>{
  const dir=temporary();
  let lock;
  try {
    const home=path.join(dir,'business','assets');
    lock=await acquireNodeInstanceLock(home);
    // A separate event loop proves that a rejected setup did not leave the
    // temporary identity server running. The child must exit on its own.
    const probe=`
      const assert=require('node:assert/strict');
      const {machineFixture}=require('./machine-fixture.cjs');
      assert.rejects(machineFixture(null,{dir:process.argv[1]}),{code:'NODE_HOME_LOCKED'})
        .then(()=>console.log('expected rejection'))
        .catch(error=>{console.error(error.code || error.name,error.actual?.code || 'unexpected setup result');process.exitCode=1;});
    `;
    const {stdout}=await promisify(execFile)(process.execPath,['-e',probe,dir],
      {cwd:__dirname,timeout:15000,encoding:'utf8'});
    assert.match(stdout,/^expected rejection$/m);
    assert.equal(fs.existsSync(path.join(home,'company-assets.sqlite')),false);
    await assert.rejects(acquireNodeInstanceLock(home),{code:'NODE_HOME_LOCKED'});
    await lock.release();
    lock=await acquireNodeInstanceLock(home);
  } finally {
    try { await lock?.release(); }
    finally { fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}); }
  }
});
