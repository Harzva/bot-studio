'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

test('failed native Web startup rolls back to the preview launcher without losing isolated task state', {timeout: 20000}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'botstudio-web-process-rollback-')));
  const home = path.join(root, 'empty-home');
  await fs.mkdir(home, {mode: 0o700});
  const profile = 'rollback-fixture';
  const args = [path.resolve(__dirname, '../bin/botstudio-web.js'), '--host', '127.0.0.1', '--port', '0', '--profile', profile, '--no-open'];
  const baseline = {HOME: home, PATH: '/usr/bin:/bin', BOTSTUDIO_WEB_RUNTIME_ROOT: root};
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    await fs.rm(root, {recursive: true, force: true});
  });
  function launch(env) {
    const child = spawn(process.execPath, args, {env, stdio: ['ignore', 'pipe', 'pipe']});
    children.add(child);
    let output = '', error = '';
    child.stderr.on('data', data => { error = (error + data).slice(-4096); });
    const closed = once(child, 'close').then(([code]) => ({code, output, error}));
    const listening = new Promise(resolve => child.stdout.on('data', data => {
      output = (output + data).slice(-4096);
      const m = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+) mode=ISOLATED_PROFILE profileHash=(\S+)/);
      if (m) resolve({url: m[1], profileHash: m[2]});
    }));
    return {
      child, closed,
      async bound() {
        const timer = AbortSignal.timeout(6000);
        return Promise.race([
          listening, closed.then(({code}) => {throw Error('Web startup exited: '+code);}),
          new Promise((_, reject) => timer.addEventListener('abort', () => reject(Error('Web startup timed out')), {once: true})),
        ]);
      },
      async stop() {
        assert.equal(child.kill('SIGTERM'), true);
        assert.equal((await closed).code, 0);
      },
    };
  }
  const readiness = '/api/v1/workspace/native-handoff/status';
  const taskList = '/api/v1/tasks';
  const first = launch(baseline);
  const original = await first.bound();
  const secret = JSON.parse(await fs.readFile(path.join(root, 'state', profile, 'web-secret.json'), 'utf8')).secret;
  async function api(instance, route, {method = 'GET', body, auth = true} = {}) {
    const result = await fetch(instance.url + route, {
      signal: AbortSignal.timeout(3000), method,
      headers: {...(auth ? {Authorization: 'Bearer '+secret} : {}), 'Content-Type': 'application/json'},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    return {status: result.status, body: await result.json()};
  }
  assert.deepEqual((await api(original, readiness)).body, {ok: true, enabled: false, reason: 'HOST_REQUIRED'});
  const seededBot = await api(original, '/api/v1/bots', {method:'POST', body:{name:'Rollback fixture Bot'}});
  assert.ok(seededBot.body.bot?.id);
  const dispatch = {bot:seededBot.body.bot.id,text:'Local rollback fixture only',workspace:path.join(root,'work'),requestId:'rollback-preview-01'};
  const saved = await api(original, '/api/v1/tasks/dispatch', {method:'POST',body:dispatch});
  assert.equal(saved.status, 200);
  assert.equal(saved.body.deliveryMode, 'preview-only');
  assert.ok(saved.body.task?.id);
  await first.stop();
  const fault = await launch({...baseline,BOTSTUDIO_WEB_NATIVE_LANE:'1'}).closed;
  assert.equal(fault.code, 1);
  assert.doesNotMatch(fault.output, /listening on/);
  assert.match(fault.error, /requires an explicit private owner configuration/);
  const restored = launch(baseline);
  const current = await restored.bound();
  assert.equal(current.profileHash, original.profileHash);
  assert.notEqual(restored.child.pid, first.child.pid);
  for (const route of [readiness, taskList]) {
    assert.ok([401,403].includes((await api(current, route, {auth:false})).status));
  }
  assert.deepEqual((await api(current, readiness)).body, {ok:true,enabled:false,reason:'HOST_REQUIRED'});
  assert.equal((await api(current, '/api/v1/fixture/alternate/confirm', {method:'POST',body:{confirmed:true}})).status,404);
  const reloaded = await api(current, taskList);
  assert.equal(reloaded.status, 200);
  const matching = reloaded.body.tasks.filter(task => task.id === saved.body.task.id);
  assert.equal(matching.length, 1);
  assert.equal(matching[0].instruction, dispatch.text);
  const duplicate = await api(current, '/api/v1/tasks/dispatch', {method:'POST',body:dispatch});
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.task.id, saved.body.task.id);
  const denied = await api(current, '/api/v1/workspace/native-handoff', {method:'POST',body:{action:'prepare'}});
  assert.equal(denied.status,409);
  assert.equal(denied.body.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
  await restored.stop();
  console.log('WEB_ROLLBACK_RECEIPT',JSON.stringify({
    launcherRollback:true,failedBeforeListening:true,independentProcesses:true,profilePreserved:true,
    anonymousDenied:true,retainedTask:true,crossRestartDuplicateDenied:true,nativeUnavailable:true,
  }));
});
