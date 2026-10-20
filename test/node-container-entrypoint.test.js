'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const entrypoint = path.join(root, 'deploy/node/entrypoint.sh');
const lockModule = require.resolve('../src/node-instance-lock');
const unavailable = process.platform !== 'linux' ? 'requires Linux and real flock' :
  process.getuid() === 0 ? 'requires the container dedicated non-root user' :
    spawnSync('flock', ['--version'], { stdio: 'ignore' }).status !== 0 ? 'real flock is unavailable' : false;
const options = { skip: unavailable, timeout: 15000 };

// Serialize executable JavaScript rather than nesting source-string escapes.
// This keeps the helper's record delimiters as actual newlines on every host.
function holdCliLock() {
  const fs = require('node:fs'), path = require('node:path');
  const { acquireNodeInstanceLock } = require(process.env.OPENBOT_TEST_LOCK_MODULE);
  const home = process.env.OPENBOT_HOME, file = path.join(home, '.node-instance.lock');
  fs.appendFileSync(process.env.OPENBOT_TEST_INVOCATIONS, process.pid + '\n');
  fs.writeSync(1, 'BEFORE ' + JSON.stringify({ exists: fs.existsSync(file),
    bytes: fs.existsSync(file) ? fs.statSync(file).size : null }) + '\n');
  acquireNodeInstanceLock(home).then(lock => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      lock.release().then(() => process.exit(0), () => process.exit(3));
    };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
    fs.writeSync(1, 'OWNER_READY\n');
  }).catch(error => {
    fs.writeSync(2, String(error.code || 'LOCK_ERROR') + '\n');
    process.exitCode = 1;
  });
}

async function until(check, explanation) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(explanation);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function fixture(t) {
  // A hardened container can mount /tmp with noexec. In that case the caller
  // supplies a dedicated executable scratch volume, without weakening /tmp.
  const scratch = process.env.OPENBOT_ENTRYPOINT_TEST_TMPDIR || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(scratch, 'openbot-container-lock-'));
  const home = path.join(dir, 'home'), bin = path.join(dir, 'bin');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(bin, { mode: 0o700 });
  const helper = path.join(dir, 'node-owner.cjs');
  const invocations = path.join(dir, 'node-invocations');
  // Only the fixed /app CLI path is redirected. sh, id and flock are real OS
  // programs, and the helper acquires/releases the actual CLI lock module.
  const shim = path.join(bin, 'node');
  fs.writeFileSync(shim, ['#!/bin/sh', 'set -eu',
    '[ "$1" = /app/node/index.js ] || exit 91', 'shift',
    'exec "$OPENBOT_TEST_NODE" "$OPENBOT_TEST_HELPER" "$@"', ''].join('\n'), { mode: 0o700 });
  fs.writeFileSync(helper, "'use strict';\n(" + holdCliLock.toString() + ')();\n', { mode: 0o600 });
  const children = [];
  t.after(async () => {
    for (const p of children) {
      if (!p.ended) {
        p.child.kill('SIGTERM');
        const timer = setTimeout(() => p.child.kill('SIGKILL'), 2000);
        try { await p.exit; } finally { clearTimeout(timer); }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, home, invocations, shim,
    cliLock: path.join(home, '.node-instance.lock'),
    containerLock: path.join(home, '.node-container.lock'),
    startHelper() { return this.start(helper, 'helper'); },
    startShim(firstArg = '/app/node/index.js') { return this.start(shim, 'shim', [firstArg, 'serve']); },
    startFromPath() { return this.start(null, 'path'); },
    start(script = entrypoint, mode = 'entrypoint', shimArgs = []) {
      const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
          OPENBOT_HOME: home, OPENBOT_BROWSER_EXECUTABLE: '/bin/true', OPENBOT_WITH_INTEGRATIONS: '0',
          OPENBOT_TEST_NODE: process.execPath, OPENBOT_TEST_HELPER: helper,
          OPENBOT_TEST_LOCK_MODULE: lockModule,
          OPENBOT_TEST_INVOCATIONS: invocations };
      if (mode === 'entrypoint') {
        const probe = spawnSync(shim, ['/unexpected-test-path'], { env, encoding: 'utf8', timeout: 2000 });
        assert.equal(probe.status, 91, 'node shim cannot execute (' + (probe.error?.code || probe.status) +
          '); set OPENBOT_ENTRYPOINT_TEST_TMPDIR to an owned executable scratch volume, retaining container noexec protections');
      }
      const executable = mode === 'helper' ? process.execPath : mode === 'shim' ? shim : '/bin/sh';
      const args = mode === 'helper' ? [script] : mode === 'shim' ? shimArgs :
        mode === 'path' ? ['-c', 'exec node /app/node/index.js serve'] : [script, '--no-channels'];
      const child = spawn(executable, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const p = { child, stdout: '', stderr: '', ended: false };
      child.stdout.on('data', data => { p.stdout += data; });
      child.stderr.on('data', data => { p.stderr += data; });
      child.on('error', error => { p.stderr += 'spawn failed: ' + error.code + '\n'; });
      p.exit = new Promise(resolve => child.on('close', (code, signal) => {
        p.ended = true; resolve({ code, signal });
      }));
      children.push(p);
      return p;
    }
  };
}

async function ready(p) {
  try { await until(() => p.ended || p.stdout.includes('OWNER_READY\n'), 'entrypoint owner did not become ready'); }
  catch (error) {
    error.message += ': stdout=' + JSON.stringify(p.stdout) + ', stderr=' + JSON.stringify(p.stderr);
    throw error;
  }
  assert.equal(p.ended, false, p.stdout + p.stderr);
}
async function stop(p) {
  assert.equal(p.child.kill('SIGTERM'), true);
  assert.deepEqual(await p.exit, { code: 0, signal: null });
}
function before(p) {
  const line = p.stdout.split('\n').find(line => line.startsWith('BEFORE '));
  assert(line, 'helper observation missing: stdout=' + JSON.stringify(p.stdout) + ', stderr=' + JSON.stringify(p.stderr));
  return JSON.parse(line.slice(7));
}

test('the generated lock helper emits real record delimiters and preserves refusal diagnostics',
  { skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000 }, async t => {
    const f = fixture(t), first = f.startHelper();
    await ready(first);
    assert.deepEqual(before(first), { exists: false, bytes: null });
    assert.equal(first.stdout.includes('\\n'), false);
    await stop(first);
    fs.writeFileSync(f.cliLock, '', { mode: 0o600 });
    const refused = f.startHelper();
    assert.deepEqual(await refused.exit, { code: 1, signal: null });
    assert.deepEqual(before(refused), { exists: true, bytes: 0 });
    assert.match(refused.stderr, /^NODE_HOME_LOCKED\n$/);
    assert.equal(fs.readFileSync(f.cliLock).length, 0);
  });

test('the generated node shim is executable through PATH and redirects only the fixed CLI entry',
  { skip: !['darwin', 'linux'].includes(process.platform), timeout: 15000 }, async t => {
    const f = fixture(t), text = fs.readFileSync(f.shim, 'utf8');
    assert.match(text, /^#!\/bin\/sh\nset -eu\n/);
    assert.equal(text.includes('\\n'), false);
    const wrongEntry = f.startShim('/unexpected-test-path');
    assert.deepEqual(await wrongEntry.exit, { code: 91, signal: null }, wrongEntry.stderr);
    assert.equal(fs.existsSync(f.invocations), false);
    const direct = f.startShim();
    await ready(direct);
    assert.deepEqual(before(direct), { exists: false, bytes: null });
    await stop(direct);
    const viaPath = f.startFromPath();
    await ready(viaPath);
    assert.deepEqual(before(viaPath), { exists: false, bytes: null });
    assert.equal(fs.readFileSync(f.invocations, 'utf8').trim().split('\n').length, 2);
    await stop(viaPath);
  });

test('container flock does not pre-create or truncate CLI JSON metadata before real acquisition', options, async t => {
  const f = fixture(t), first = f.start();
  await ready(first);
  assert.deepEqual(before(first), { exists: false, bytes: null });
  const owner = JSON.parse(fs.readFileSync(f.cliLock, 'utf8'));
  assert.equal(owner.kind, 'openbot-node-home');
  assert.equal(owner.pid, first.child.pid);
  assert.equal(owner.home, fs.realpathSync(f.home));
  assert.equal(fs.statSync(f.cliLock).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.containerLock).mode & 0o777, 0o600);
  await stop(first);
});

test('a second container entry is refused by real flock without reaching or altering CLI metadata', options, async t => {
  const f = fixture(t), first = f.start();
  await ready(first);
  const contents = fs.readFileSync(f.cliLock), inode = fs.statSync(f.cliLock).ino;
  const second = f.start();
  assert.deepEqual(await second.exit, { code: 1, signal: null });
  assert.match(second.stderr, /another instance is using this data directory/);
  assert.equal(second.stdout, '');
  assert.equal(fs.readFileSync(f.invocations, 'utf8').trim().split('\n').length, 1);
  assert.deepEqual(fs.readFileSync(f.cliLock), contents);
  assert.equal(fs.statSync(f.cliLock).ino, inode);
  assert.equal(first.ended, false);
  await stop(first);
});

test('normal stop releases both locks and the same container entry can acquire again', options, async t => {
  const f = fixture(t), first = f.start();
  await ready(first);
  const old = JSON.parse(fs.readFileSync(f.cliLock, 'utf8'));
  await stop(first);
  assert.equal(fs.existsSync(f.cliLock), false);
  // An empty persistent flock file is harmless; ownership is in the kernel FD.
  assert.equal(fs.readFileSync(f.containerLock).length, 0);
  const second = f.start();
  await ready(second);
  const next = JSON.parse(fs.readFileSync(f.cliLock, 'utf8'));
  assert.notEqual(next.nonce, old.nonce);
  assert.equal(next.pid, second.child.pid);
  assert.deepEqual(before(second), { exists: false, bytes: null });
  await stop(second);
  assert.equal(fs.existsSync(f.cliLock), false);
});

test('existing unverifiable CLI JSON is preserved and refused after the container flock is acquired', options, async t => {
  const f = fixture(t);
  const original = JSON.stringify({ version: 1, kind: 'openbot-node-home', home: f.home,
    pid: process.pid, started: '1', platform: 'linux', hostname: 'unverifiable-host',
    scope: { boot: 'unknown' }, nonce: 'a'.repeat(48) }) + '\n';
  fs.writeFileSync(f.cliLock, original, { mode: 0o600 });
  const stat = fs.statSync(f.cliLock), first = f.start();
  assert.deepEqual(await first.exit, { code: 1, signal: null });
  assert.match(first.stderr, /NODE_HOME_LOCKED/);
  assert.deepEqual(before(first), { exists: true, bytes: Buffer.byteLength(original) });
  assert.equal(fs.readFileSync(f.cliLock, 'utf8'), original);
  assert.equal(fs.statSync(f.cliLock).ino, stat.ino);
  assert.equal(fs.statSync(f.cliLock).mtimeMs, stat.mtimeMs);
  assert.equal(fs.existsSync(f.containerLock), true);
});

test('regression control: sharing the CLI filename pre-creates an empty file and real acquisition refuses', options, async t => {
  const f = fixture(t), current = fs.readFileSync(entrypoint, 'utf8');
  const declaration = 'lock_file=$data_dir/.node-container.lock';
  assert.equal(current.split(declaration).length, 2);
  // Reproduce the pre-92b706c filename collision in a fixture, without relying
  // on private Git history or replacing sh/flock with an implementation mock.
  const legacy = path.join(f.dir, 'same-filename-entrypoint.sh');
  fs.writeFileSync(legacy, current.replace(declaration, 'lock_file=$data_dir/.node-instance.lock'), { mode: 0o600 });
  const first = f.start(legacy);
  assert.deepEqual(await first.exit, { code: 1, signal: null });
  assert.deepEqual(before(first), { exists: true, bytes: 0 });
  assert.match(first.stderr, /NODE_HOME_LOCKED/);
  assert.equal(fs.readFileSync(f.cliLock).length, 0);
});
