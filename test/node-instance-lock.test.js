'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { acquireNodeInstanceLock, LOCK_NAME } = require('../src/node-instance-lock');

const helper = require.resolve('../src/node-instance-lock');
function owner(home) {
  const code = `const {acquireNodeInstanceLock}=require(${JSON.stringify(helper)});
    acquireNodeInstanceLock(process.argv[1]).then(lock=>{
      process.on('SIGTERM',()=>lock.release().then(()=>process.exit(0),e=>{
        process.stderr.write(e.message);process.exit(2);
      }));
      process.stdout.write('LOCKED\\n');
    }).catch(e=>{process.stderr.write(e.message);process.exit(1)});`;
  const child = spawn(process.execPath, ['-e', code, home], { stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { child, output: '', ended: false };
  child.stdout.on('data', value => { result.output += value; });
  child.stderr.on('data', value => { result.output += value; });
  result.exit = new Promise(resolve => child.on('exit', (code, signal) => {
    result.ended = true; resolve({ code, signal });
  }));
  return result;
}
async function until(check) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error('child process did not reach expected state');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-lock-'));
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(async p => { if (!p.ended) { p.child.kill('SIGKILL'); await p.exit; } }));
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, start() { const p = owner(home); children.push(p); return p; } };
}

test('kernel gate rejects a live child owner and clean release allows a new owner', async t => {
  const f = fixture(t);
  const first = f.start();
  await until(() => first.output.includes('LOCKED'));
  assert.equal(fs.statSync(path.join(f.home, LOCK_NAME)).mode & 0o777, 0o600);
  const second = f.start();
  assert.equal((await second.exit).code, 1);
  assert.match(second.output, /already in use|already owned/);
  first.child.kill('SIGTERM');
  assert.equal((await first.exit).code, 0);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)));
  const next = await acquireNodeInstanceLock(f.home);
  await next.release();
});

test('SIGKILL leaves recoverable metadata; concurrent recovery admits exactly one writer', async t => {
  const f = fixture(t);
  const first = f.start();
  await until(() => first.output.includes('LOCKED'));
  first.child.kill('SIGKILL');
  await first.exit;
  assert(fs.existsSync(path.join(f.home, LOCK_NAME)));
  const contenders = Array.from({ length: 5 }, () => f.start());
  await until(() => contenders.every(p => p.ended || p.output.includes('LOCKED')));
  const winners = contenders.filter(p => !p.ended && p.output.includes('LOCKED'));
  assert.equal(winners.length, 1);
  for (const loser of contenders.filter(p => p !== winners[0])) assert.equal((await loser.exit).code, 1);
  winners[0].child.kill('SIGTERM');
  assert.equal((await winners[0].exit).code, 0);
});

test('release checks the nonce and does not delete another owner metadata', async t => {
  const f = fixture(t);
  const first = f.start();
  await until(() => first.output.includes('LOCKED'));
  const file = path.join(f.home, LOCK_NAME);
  const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  metadata.nonce = 'a'.repeat(48);
  fs.writeFileSync(file, JSON.stringify(metadata), { mode: 0o600 });
  first.child.kill('SIGTERM');
  assert.equal((await first.exit).code, 2);
  assert.match(first.output, /ownership changed/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).nonce, metadata.nonce);
});

test('symlink, malformed metadata, foreign scope and unreadable owner are rejected without mutation', async t => {
  const f = fixture(t);
  const file = path.join(f.home, LOCK_NAME);
  const target = path.join(f.home, 'target');
  fs.writeFileSync(target, 'preserve');
  fs.symlinkSync(target, file);
  await assert.rejects(acquireNodeInstanceLock(f.home), /cannot safely read/);
  assert(fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserve');
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{bad', { mode: 0o600 });
  await assert.rejects(acquireNodeInstanceLock(f.home), /cannot safely read/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
  fs.unlinkSync(file);
  const first = f.start();
  await until(() => first.output.includes('LOCKED'));
  first.child.kill('SIGKILL'); await first.exit;
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const change of [{ hostname: 'another-machine' }, { scope: { boot: 'another-boot' } }, { started: '' }]) {
    const text = JSON.stringify({ ...original, ...change });
    fs.writeFileSync(file, text);
    await assert.rejects(acquireNodeInstanceLock(f.home), /cannot be verified/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('a reused PID is distinguished by process start identity', async t => {
  const f = fixture(t);
  const first = f.start();
  await until(() => first.output.includes('LOCKED'));
  first.child.kill('SIGKILL'); await first.exit;
  const file = path.join(f.home, LOCK_NAME);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const differentStart = process.platform === 'linux' ? '1' : 'Mon Jan  1 00:00:00 2001';
  fs.writeFileSync(file, JSON.stringify({ ...old, pid: process.pid, started: differentStart }));
  const next = await acquireNodeInstanceLock(f.home);
  await next.release();
});

test('canonical home aliases contend for the same gate', async t => {
  const f = fixture(t);
  const alias = path.join(f.home, 'alias');
  fs.symlinkSync(f.home, alias);
  const lock = await acquireNodeInstanceLock(f.home);
  try { await assert.rejects(acquireNodeInstanceLock(alias), /already in use/); }
  finally { await lock.release(); }
});

test('an unrelated listener occupying the fixed port refuses acquisition without fallback', async t => {
  const f = fixture(t);
  const home = fs.realpathSync(f.home);
  const port = 20000 + crypto.createHash('sha256').update(home).digest().readUInt32BE(0) % 25000;
  const listener = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(port, '127.0.0.1', resolve);
  });
  try {
    await assert.rejects(acquireNodeInstanceLock(home), /fixed loopback gate/);
    assert(!fs.existsSync(path.join(home, LOCK_NAME)));
  } finally { await new Promise(resolve => listener.close(resolve)); }
});
