'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { executorFileIdentity, assertExecutorExecutable } = require('../src/executor-file-identity');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('physical launch identity detects replacement and preserves ordinary .asar directories', t => {
  const dir = fixture(t), parent = path.join(dir, 'ordinary.asar');
  fs.mkdirSync(parent);
  const file = path.join(parent, 'launch.js');
  fs.writeFileSync(file, 'same bytes');
  const identity = executorFileIdentity(file);
  assert.equal(identity.path, fs.realpathSync(file));
  assertExecutorExecutable(identity);
  fs.writeFileSync(file + '.next', 'same bytes');
  fs.renameSync(file + '.next', file);
  assert.throws(() => assertExecutorExecutable(identity), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
});

test('real Electron ASAR launch identity stays stable and rejects archive replacement', async t => {
  const dir = fixture(t), source = path.join(dir, 'source'), archive = path.join(dir, 'fixture.asar');
  fs.mkdirSync(source);
  fs.copyFileSync(path.join(__dirname, '../src/executor-file-identity.js'), path.join(source, 'identity.js'));
  fs.writeFileSync(path.join(source, 'component.js'), 'module.exports = 1;');
  const asar = await import('@electron/asar');
  await asar.createPackage(source, archive);
  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `
    const assert = require('node:assert/strict'), fs = require('node:fs'), native = require('original-fs');
    const archive = process.argv[2], inner = archive + '/component.js';
    const {executorFileIdentity, assertExecutorExecutable} = require(archive + '/identity.js');
    const firstVirtual = fs.statSync(inner), secondVirtual = fs.statSync(inner);
    assert.notEqual(firstVirtual.ino, secondVirtual.ino, 'exercise observed Electron synthetic inode behavior');
    const first = executorFileIdentity(inner), second = executorFileIdentity(inner);
    assert.deepEqual(first, second);
    assert.equal(first.path, native.realpathSync(archive));
    assert.equal(first.ino, native.statSync(archive).ino);
    assertExecutorExecutable(first);
    native.copyFileSync(archive, archive + '.next');
    native.renameSync(archive + '.next', archive);
    assert.throws(() => assertExecutorExecutable(first), {code: 'EXECUTOR_EXECUTABLE_CHANGED'});
    console.log('stable-ASAR-identity-and-retarget-rejection');
  `);
  const electron = process.env.OPENBOT_TEST_ELECTRON || require('electron');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  const result = spawnSync(electron, [probe, archive], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /stable-ASAR-identity-and-retarget-rejection/);
});

test('packaged AgentRuntime retains authentication and two turns in one ACP session', async t => {
  const dir = fixture(t), source = path.join(dir, 'source'), archive = path.join(dir, 'runtime.asar');
  fs.symlinkSync(fs.realpathSync(path.join(__dirname, '../node_modules')), path.join(dir, 'node_modules'), 'dir');
  fs.mkdirSync(source);
  fs.cpSync(path.join(__dirname, '../src'), path.join(source, 'src'), { recursive: true });
  fs.cpSync(path.join(__dirname, '../vendor/codexhost-workbuddy-bootstrap'), path.join(source, 'vendor/codexhost-workbuddy-bootstrap'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(source, 'package.json'));
  const asar = await import('@electron/asar');
  await asar.createPackage(source, archive);
  const app = path.join(dir, 'WorkBuddy.app'), cli = path.join(app, 'Contents/Resources/app.asar.unpacked/cli');
  const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, { mode: 0o755 }); };
  write(path.join(app, 'Contents/MacOS/Electron'), 'inert runtime');
  write(path.join(cli, 'bin/codebuddy'), 'inert entry');
  write(path.join(cli, 'dist/codebuddy-lite-wb.mjs'), 'inert bundle');
  write(path.join(cli, 'package.json'), JSON.stringify({ name: '@genie/agent-cli', version: '2.165.0' }));
  write(path.join(cli, 'product.json'), JSON.stringify({ productName: 'WorkBuddy', dataFolderName: '.workbuddy' }));
  const probe = path.join(dir, 'runtime-probe.cjs');
  fs.writeFileSync(probe, `
    const assert = require('node:assert/strict');
    const [archive, app, dir] = process.argv.slice(2);
    const {AgentRuntime} = require(archive + '/src/agent-runtime.js');
    const {getSpec} = require(archive + '/src/agents.js');
    const calls = {starts:0, auth:0, sessions:0, prompts:0, closes:0};
    class InertACP {
      constructor(opts) { this.onUpdate=opts.onUpdate; this.started=false; this.closed=false; this.capabilities={}; }
      async start() { calls.starts++; this.started=true; }
      async initialize() { return {agentCapabilities:{}}; }
      async authenticate() { calls.auth++; this.authenticated=true; }
      async newSession() { if(!this.authenticated) throw Object.assign(Error('Authentication required'),{code:'ACP_AUTH_REQUIRED'}); calls.sessions++; return 'inert-session'; }
      snapshot() { return {authMethods:[{id:'inert'}],session:{id:this.authenticated?'inert-session':null,configOptions:[]}}; }
      async prompt() { calls.prompts++; this.onUpdate({text:'turn-' + calls.prompts}); return {stopReason:'end_turn'}; }
      cancel() {}
      async close() { calls.closes++; this.closed=true; }
    }
    (async()=>{
      const runtime = new AgentRuntime({dir:dir+'/sessions', AcpClient:InertACP});
      const opts = {sessionKey:'stable',spec:getSpec('workbuddy'),transport:'acp',cwd:dir,env:{...process.env,OPENBOT_WORKBUDDY_APP:app}};
      try {
        assert.equal((await runtime.initialize(opts)).authentication,'required');
        const provider = runtime.sessions.get('stable').provider;
        await runtime.authenticate({...opts,authMethodId:'inert'});
        const first=await runtime.run({...opts,prompt:'one'}),second=await runtime.run({...opts,prompt:'two'});
        assert.equal(runtime.sessions.get('stable').provider,provider);
        assert.equal(first.sessionId,second.sessionId);
        assert.equal(second.sessionMode,'reused');
        assert.deepEqual(calls,{starts:1,auth:1,sessions:1,prompts:2,closes:0});
      } finally { await runtime.closeAll(); }
      assert.equal(calls.closes,1);
      console.log('packaged-provider-authentication-and-session-stable');
    })().catch(error=>{console.error(error);process.exitCode=1;});
  `);
  const electron = process.env.OPENBOT_TEST_ELECTRON || require('electron');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  const result = spawnSync(electron, [probe, archive, app, dir], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /packaged-provider-authentication-and-session-stable/);
});
