'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('../bin/botstudio-web');
const { runtimeRoot } = require('../shared/runtime-root');

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'web-launch-')));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('the launcher resolves user-local storage and retains the original private runtime only in its managed installation', t => {
  const base = fixture(t);
  const root = path.join(base, 'botstudio-web-20261207');
  const legacy = path.join(root, 'runtime');
  const home = path.join(base,'home');
  const normal = runtimeRoot({}, home, root);
  assert(normal.startsWith(home + path.sep));
  assert(!fs.existsSync(root));
  fs.mkdirSync(legacy, {recursive:true,mode:0o700});
  assert.equal(runtimeRoot({}, home, root),legacy);
  assert.equal(runtimeRoot({}, home, base),normal);
  assert.equal(runtimeRoot({BOTSTUDIO_WEB_RUNTIME_ROOT:base}, home, root),base);
  fs.chmodSync(legacy,0o755);
  assert.throws(()=>runtimeRoot({},home,root),/private directory/);
  fs.rmdirSync(legacy);
  fs.symlinkSync(base,legacy);
  assert.throws(()=>runtimeRoot({},home,root),/private directory/);
  for (const name of ['.', '..']) assert.throws(()=>parseArgs(['--profile', name]),/Invalid --profile/);
});

test('Finder launcher starts a private Web server once, checks profile identity and keeps its bearer out of process output', {timeout:25000}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'web-finder-')));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const stateDir = path.join(dir,'runtime','state','finder');
  const stateFile = path.join(stateDir,'web-secret.json');
  const expectedDataDir = path.join(dir,'runtime','profiles','finder');
  const script = path.resolve(__dirname, '../scripts/BotStudio-Web.command');
  const env = { HOME:dir, TMPDIR:dir, PATH:'/usr/bin:/bin', BOTSTUDIO_WEB_RUNTIME_ROOT:path.join(dir,'runtime'),
    BOTSTUDIO_WEB_PORT:String(port),BOTSTUDIO_WEB_NODE:process.execPath, BOTSTUDIO_WEB_NO_OPEN:'1',
    BOTSTUDIO_WEB_EXTRA_ARGS:'--profile finder --test-echo-llm' };
  const launch = (overrides={}) => promisify(execFile)('/bin/bash',[script],{cwd:dir,env:{...env,...overrides},timeout:14000});
  const health = async () => (await fetch('http://127.0.0.1:' + port + '/api/v1/healthz', {signal:AbortSignal.timeout(1500)})).json();
  t.after(async () => {
    if (fs.existsSync(stateFile)) {
      const state = JSON.parse(fs.readFileSync(stateFile));
      const actual = await health().catch(()=>null);
      if (actual && actual.pid === state.pid && actual.app === 'bot-studio-web' && actual.profileHash === state.profileHash &&
          actual.mode === 'ISOLATED_PROFILE' && state.dataDir === expectedDataDir && state.pid > 1) {
        process.kill(state.pid,'SIGTERM');
        for (let i=0;i<50 && await health().catch(()=>null);i++) await delay(100);
        assert.equal(await health().catch(()=>null),null);
      }
    }
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const first = await launch();
  const live = await health();
  assert.equal(live.mode,'ISOLATED_PROFILE');
  assert.equal(first.stdout,'PID=' + live.pid + '\n');
  const second = await launch();
  assert.equal(second.stdout, first.stdout);
  const state = JSON.parse(fs.readFileSync(stateFile));
  assert.equal(state.dataDir,expectedDataDir);
  assert.equal(state.pid, live.pid);
  assert.equal(fs.statSync(stateFile).mode & 0o777,0o600);
  const logged = fs.readFileSync(path.join(stateDir,'web-startup.log'),'utf8');
  assert(!logged.includes(state.secret) && !logged.includes('ticket='));
  const third = await launch({BOTSTUDIO_WEB_PRINT_URL:'1'});
  assert(!third.stdout.includes(state.secret) && !third.stderr.includes(state.secret));
  const ticket = third.stdout.match(/TICKET_URL=([^\s]+)/)?.[1];
  assert(ticket && new URL(ticket).origin === 'http://127.0.0.1:' + port);
  assert.equal((await fetch(ticket,{redirect:'manual'})).status,302);
  assert.equal((await fetch(ticket,{redirect:'manual'})).status,401);
  await assert.rejects(launch({BOTSTUDIO_WEB_EXTRA_ARGS:'--profile another',BOTSTUDIO_WEB_STATE_DIR:stateDir}),/does not match/);
  assert.equal((await health()).pid,live.pid);
});
