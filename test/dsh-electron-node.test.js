'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

test('Electron Node mode runs bundled default DSH for separate BOTs without an external runtime checkout', { timeout: 90000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-electron-dsh-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packaged = process.env.OPENBOT_DSH_PACKAGED_APP;
  const source = packaged ? path.join(packaged, 'Contents/Resources/app.asar') : path.resolve(__dirname, '..');
  const executable = packaged ? path.join(packaged, 'Contents/MacOS/OpenBot') : require('electron');
  const script = path.join(root, 'probe.cjs');
  await fs.writeFile(script, `const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');
const {createDshHost}=require(${JSON.stringify(path.join(source, 'src/dsh-host.js'))});
(async()=>{const root=${JSON.stringify(path.join(root, 'runtime'))};const host=createDshHost({rootDir:root});const results=[];
for(const botId of ['bot_a','bot_b']){let models=0;const value=await host.runAgentTools({botId,context:{botId},messages:[{role:'user',content:'Controlled local DSH fixture.'}],allowedTools:[],maxSteps:1,callModel:async()=>{models++;return{content:'completed '+botId};}});assert.equal(value.engine,'dsh');assert.equal(value.text,'completed '+botId);assert.equal(models,1);results.push(value);}
const profiles=await Promise.all(['bot_a','bot_b'].map(id=>fs.readFile(path.join(root,id,'profile.json'),'utf8').then(JSON.parse)));
for(const key of ['homeDir','dshHome','workDir','profileDir'])assert.notEqual(profiles[0][key],profiles[1][key]);
assert.notEqual(results[0].dsh.sessionId,results[1].dsh.sessionId);
const controller=new AbortController();let entered;const started=new Promise(resolve=>{entered=resolve;});
const cancelled=host.runAgentTools({botId:'bot_cancel',allowedTools:[],messages:[{role:'user',content:'Controlled cancellation.'}],signal:controller.signal,callModel:({signal})=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(Object.assign(new Error('cancelled'),{code:'ABORTED'})),{once:true});entered();})});
await started;controller.abort();await assert.rejects(cancelled,{code:'ABORTED'});await assert.rejects(fs.access(path.join(root,'bot_cancel','run.lock')),{code:'ENOENT'});
console.log(JSON.stringify({ok:true,packaged:${Boolean(packaged)},electron:process.versions.electron,node:process.versions.node,engine:results[0].engine,runtimeVersion:results[0].adapterVersion,separateProfiles:true,separateSessions:true,cancellationDrained:true}));
})().catch(error=>{console.error(error);process.exitCode=1;});`);
  const child = spawn(executable, [script], { cwd: root, env: {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8', ELECTRON_RUN_AS_NODE: '1',
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [], errors = [];
  child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.on('data', chunk => errors.push(chunk));
  const timer = setTimeout(() => child.kill(), 75000);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); }).finally(() => clearTimeout(timer));
  assert.equal(code, 0, Buffer.concat(errors).toString());
  const result = JSON.parse(Buffer.concat(chunks).toString().trim().split('\n').at(-1));
  assert.equal(result.ok, true); assert.equal(result.engine, 'dsh'); assert.equal(result.runtimeVersion, '0.6.0');
  assert.ok(result.electron); assert.equal(result.packaged, Boolean(packaged));
  assert.equal(result.separateProfiles, true); assert.equal(result.separateSessions, true);
  assert.equal(result.cancellationDrained, true);
  console.log(JSON.stringify(result));
});
