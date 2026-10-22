'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const envNames = ['OPENBOT_KEYS_PASSPHRASE', 'OPENBOT_GITHUB_CLIENT_ID', 'OPENBOT_WITH_INTEGRATIONS'];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-app-env-'));
  const bin = path.join(dir, 'bin'), home = path.join(dir, 'owned home');
  fs.mkdirSync(bin, { mode: 0o700 }); fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capture = path.join(dir, 'capture.cjs');
  fs.writeFileSync(capture, "const fs=require('node:fs');fs.writeFileSync(process.env.OPENBOT_TEST_RECORD,JSON.stringify({args:process.argv.slice(2),env:Object.fromEntries(['OPENBOT_KEYS_PASSPHRASE','OPENBOT_GITHUB_CLIENT_ID','OPENBOT_WITH_INTEGRATIONS'].map(k=>[k,process.env[k]??null]))}));\n", { mode: 0o600 });
  const shim = '#!/bin/sh\nset -eu\nexec "$OPENBOT_TEST_NODE" "$OPENBOT_TEST_CAPTURE" "$@"\n';
  fs.writeFileSync(path.join(bin, 'docker'), shim, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'node'), shim, { mode: 0o700 });
  const browser = path.join(bin, 'owned-browser');
  fs.writeFileSync(browser, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  // The fixture tests argv/environment forwarding, not a container UID or the
  // kernel lock. Real flock/CLI lifecycle checks live in the existing test.
  fs.writeFileSync(path.join(bin, 'id'), '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = -u ] || exit 91\nprintf "10001\\n"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'flock'), '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = -n ] && [ "$2" = 9 ] && [ -f /dev/fd/9 ]\n', { mode: 0o700 });
  const record = path.join(dir, 'invocation.json');
  const env = { PATH: bin + path.delimiter + '/usr/bin:/bin', OPENBOT_HOME: home,
    OPENBOT_BROWSER_EXECUTABLE: browser, OPENBOT_IMAGE: 'openbot-node:owned-fixture', OPENBOT_DATA_DIR: home,
    OPENBOT_TEST_NODE: process.execPath, OPENBOT_TEST_CAPTURE: capture, OPENBOT_TEST_RECORD: record,
    OPENBOT_TEST_DOCKER: path.join(bin, 'docker'),
    OPENBOT_KEYS_PASSPHRASE: 'owned test passphrase $with spaces', OPENBOT_GITHUB_CLIENT_ID: 'owned-public-client-id',
    OPENBOT_WITH_INTEGRATIONS: '1' };
  return { dir, home, record, env,
    run(script, args = [], extra = {}) {
      fs.rmSync(record, { force: true });
      const childEnv = { ...env, ...extra };
      for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
      const result = spawnSync('/bin/sh', [script, ...args], { env: childEnv, encoding: 'utf8', timeout: 5000 });
      assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
      return JSON.parse(fs.readFileSync(record, 'utf8'));
    }
  };
}

test('the container launcher forwards authorization settings by environment name, never secret argv values', t => {
  const f = fixture(t), original = fs.readFileSync(path.join(root, 'deploy/node/run-container.sh'), 'utf8');
  assert.equal(original.split('/usr/bin/docker').length, 2, 'one fixed Docker executable boundary');
  // Redirect only the absolute external executable to an owned recorder. All
  // shell option construction and filesystem guards are the production text.
  const launcher = path.join(f.dir, 'run-container.sh');
  fs.writeFileSync(launcher, original.replace('/usr/bin/docker', '"$OPENBOT_TEST_DOCKER"'), { mode: 0o600 });
  fs.writeFileSync(path.join(f.dir, 'seccomp_profile.json'), '{}\n', { mode: 0o600 });
  const recorded = f.run(launcher);
  assert.equal(recorded.args[0], 'run');
  for (const name of ['OPENBOT_BROWSER_EXECUTABLE', ...envNames]) {
    assert(recorded.args.some((value, i) => value === '--env' && recorded.args[i + 1] === name), 'missing environment forwarding: ' + name);
  }
  for (const name of envNames) {
    assert.equal(recorded.env[name], f.env[name]);
  }
  for (const name of ['OPENBOT_KEYS_PASSPHRASE', 'OPENBOT_GITHUB_CLIENT_ID']) {
    assert(!recorded.args.some(value => value.includes(f.env[name])), 'only environment names may appear in Docker argv');
  }
  assert(recorded.args.includes('127.0.0.1:4718:4718'));
  assert(recorded.args.includes('no-new-privileges:true'));
  assert.equal(recorded.args.at(-1), f.env.OPENBOT_IMAGE);
});

test('the entrypoint opts into integrations only for explicit 1, preserving browser args and independent lock files', t => {
  const f = fixture(t), entrypoint = path.join(root, 'deploy/node/entrypoint.sh');
  const cliLock = path.join(f.home, '.node-instance.lock'), original = '{"owned":"CLI metadata sentinel"}\n';
  fs.writeFileSync(cliLock, original, { mode: 0o600 });
  for (const value of ['1', '0', 'true', undefined]) {
    const recorded = f.run(entrypoint, ['--no-channels', '--device', 'owned device with spaces'], { OPENBOT_WITH_INTEGRATIONS: value });
    assert.deepEqual(recorded.args, ['/app/node/index.js', 'serve', '--with-browser', '--browser', f.env.OPENBOT_BROWSER_EXECUTABLE,
      '--host', '0.0.0.0', '--port', '4718', ...(value === '1' ? ['--with-integrations'] : []),
      '--no-channels', '--device', 'owned device with spaces']);
    assert.equal(recorded.env.OPENBOT_KEYS_PASSPHRASE, f.env.OPENBOT_KEYS_PASSPHRASE);
    assert.equal(recorded.env.OPENBOT_GITHUB_CLIENT_ID, f.env.OPENBOT_GITHUB_CLIENT_ID);
    assert.equal(fs.readFileSync(cliLock, 'utf8'), original, 'container setup must preserve CLI metadata');
    assert(fs.statSync(path.join(f.home, '.node-container.lock')).isFile());
  }
});

test('the server env template documents the optional settings without embedding credential values', () => {
  const text = fs.readFileSync(path.join(root, 'deploy/node/node.env.example'), 'utf8');
  assert.match(text, /^# OPENBOT_KEYS_PASSPHRASE=$/m);
  assert.match(text, /^# OPENBOT_GITHUB_CLIENT_ID=$/m);
  assert.match(text, /^# OPENBOT_WITH_INTEGRATIONS=1$/m);
});
