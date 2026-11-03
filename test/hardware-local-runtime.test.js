'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { HardwareLocalRuntime } = require('../src/hardware-local-runtime');
const { streamLocalTts } = require('../src/hardware-local-tts');
const integration = process.env.OPENBOT_MLX_TEST === '1';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

function privateLogDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mlx-runtime-logs-'));
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  return directory;
}
function runtimeFixture(t, options = {}, { preserveLogs = false, freshLogParents = false } = {}) {
  const logRoot = privateLogDir();
  const logDir = freshLogParents ? path.join(logRoot, 'Library/Logs/OpenBot/hardware-tts') : logRoot;
  const runtime = new HardwareLocalRuntime({ ...options, logDir });
  if (preserveLogs) t.diagnostic('MLX service logs retained: ' + logDir);
  t.after(async () => { await runtime.close(); if (!preserveLogs) fs.rmSync(logRoot, { recursive: true, force: true }); });
  return runtime;
}

test('log directory accepts an explicit absolute path and preserves the existing default without starting services', () => {
  const runtime = new HardwareLocalRuntime();
  assert.equal(runtime.logDir, path.join(os.homedir(), 'Library/Logs/OpenBot/hardware-tts'));
  assert.equal(runtime.child, null);
  for (const logDir of ['', 'relative/logs', ' ', null, 42, {}, '/tmp/log\0dir', '/tmp/log\ndir']) {
    assert.throws(() => new HardwareLocalRuntime({ logDir }), { code: 'LOCAL_TTS_CONFIG_INVALID' });
  }
});

test('explicit startup log preparation creates missing private parents without changing existing files or modes', t => {
  const root = privateLogDir(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const existing = path.join(root, 'Library'); fs.mkdirSync(existing, { mode: 0o750 });
  const keep = path.join(existing, 'unrelated.txt'); fs.writeFileSync(keep, 'keep this file');
  const originalMode = fs.statSync(existing).mode;
  const logDir = path.join(existing, 'Logs/OpenBot/hardware-tts');
  const runtime = new HardwareLocalRuntime({ logDir });
  assert.equal(fs.existsSync(logDir), false, 'construction remains passive');
  runtime.prepareLogDirectory(); runtime.prepareLogDirectory();
  for (const part of ['Logs', 'Logs/OpenBot', 'Logs/OpenBot/hardware-tts']) {
    assert.equal(fs.statSync(path.join(existing, part)).mode & 0o777, 0o700);
  }
  assert.equal(fs.statSync(existing).mode, originalMode);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep this file');
  assert.equal(runtime.child, null);
});

test('a file blocking the log path is retained and startup preparation fails with a stable reason', t => {
  const root = privateLogDir(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blocked = path.join(root, 'Logs'); fs.writeFileSync(blocked, 'do not replace');
  for (const logDir of [blocked, path.join(blocked, 'OpenBot/hardware-tts')]) {
    const runtime = new HardwareLocalRuntime({ logDir });
    assert.throws(() => runtime.prepareLogDirectory(), { code: 'LOCAL_TTS_LOG_DIR_UNAVAILABLE' });
    assert.equal(runtime.child, null);
    assert.equal(fs.readFileSync(blocked, 'utf8'), 'do not replace');
  }
});

test('local runtime rejects invalid endpoints and reports missing installation without spawning', async t => {
  assert.throws(() => new HardwareLocalRuntime({ port: 80 }), { code: 'LOCAL_TTS_CONFIG_INVALID' });
  assert.throws(() => new HardwareLocalRuntime({ voice: 'arbitrary' }), { code: 'LOCAL_TTS_CONFIG_INVALID' });
  const runtime = runtimeFixture(t, { python: '/nonexistent/openbot-runtime/bin/python' });
  assert(path.isAbsolute(runtime.logDir));
  assert.equal(path.dirname(runtime.logDir), os.tmpdir());
  await assert.rejects(runtime.start(), { code: 'LOCAL_TTS_RUNTIME_MISSING' });
  assert.equal(runtime.child, null); await runtime.close(); await runtime.close();
  assert.equal(runtime.phase, 'stopped');
  assert.deepEqual(fs.readdirSync(runtime.logDir), []);
});

test('installed upstream service warms, streams real Opus, and exits with its owner', { skip: !integration, timeout: 150000 }, async t => {
  const runtime = runtimeFixture(t, { port: 18803 }, { preserveLogs: true, freshLogParents: true });
  assert.equal(fs.existsSync(runtime.logDir), false, 'exercise the first-start parent creation path');
  const phases = []; runtime.on('changed', s => phases.push(s.phase));
  await runtime.start(); const pid = runtime.child.pid;
  assert.equal(fs.statSync(runtime.logDir).mode & 0o777, 0o700);
  let first, packets = 0; const started = performance.now();
  for await (const packet of streamLocalTts('我在呢，你慢慢说。', { port: 18803, onFirstAudio: event => { first = event.elapsedMs; } })) {
    assert(packet.length > 0 && packet.length <= 1276); packets++;
  }
  assert(packets > 5); assert(Number.isFinite(first));
  console.log(JSON.stringify({ actualLocalTts: { firstPacketMs: first, totalMs: Math.round(performance.now() - started), packets, phases } }));
  await runtime.close(); assert.equal(alive(pid), false); assert.equal(runtime.phase, 'stopped');
});

test('occupied port is rejected and the unrelated listener survives', { skip: !integration }, async t => {
  const foreign = net.createServer(); await new Promise(resolve => foreign.listen(18803, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => foreign.close(resolve)));
  const runtime = runtimeFixture(t, { port: 18803 }, { preserveLogs: true });
  await assert.rejects(runtime.start(), { code: 'LOCAL_TTS_PORT_BUSY' }); await runtime.close();
  assert.equal(runtime.child, null); assert.equal(foreign.listening, true);
});

test('installed runtime rejects a blocked log parent before spawning a service', { skip: !integration }, async t => {
  const root = privateLogDir(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blocked = path.join(root, 'Library'); fs.writeFileSync(blocked, 'preserve this file');
  const runtime = new HardwareLocalRuntime({ port: 18803, logDir: path.join(blocked, 'Logs/OpenBot/hardware-tts') });
  t.after(() => runtime.close());
  await assert.rejects(runtime.start(), { code: 'LOCAL_TTS_LOG_DIR_UNAVAILABLE' });
  assert.equal(runtime.child, null);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'preserve this file');
});

test('closing during warmup cancels startup and reaps the owned service', { skip: !integration, timeout: 30000 }, async t => {
  const runtime = runtimeFixture(t, { port: 18803 }, { preserveLogs: true });
  let pid; let closing;
  runtime.on('changed', s => { if (s.phase === 'warming') { pid = runtime.child.pid; closing = runtime.close(); } });
  await assert.rejects(runtime.start(), { code: 'ABORT_ERR' }); await closing;
  assert(pid); assert.equal(alive(pid), false); assert.equal(runtime.phase, 'stopped');
});

test('an abruptly exited App does not orphan its MLX service', { skip: !integration, timeout: 30000 }, async t => {
  const file = require.resolve('../src/hardware-local-runtime');
  const logDir = privateLogDir();
  t.diagnostic('MLX owner-watchdog service logs retained: ' + logDir);
  const source = `const {HardwareLocalRuntime}=require(${JSON.stringify(file)});
    const r=new HardwareLocalRuntime({port:18803,logDir:${JSON.stringify(logDir)}});
    r.on('changed',s=>{if(s.phase==='warming')process.send({pid:r.child.pid});});
    r.start().catch(()=>{});`;
  const owner = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let servicePid;
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) { const exited = once(owner, 'exit'); owner.kill('SIGKILL'); await exited; }
    for (let i = 0; servicePid && alive(servicePid) && i < 60; i++) await wait(100);
  });
  const [message] = await once(owner, 'message'); servicePid = message.pid;
  assert(Number.isInteger(servicePid)); assert.equal(alive(servicePid), true);
  const exited = once(owner, 'exit'); owner.kill('SIGKILL'); await exited;
  for (let i = 0; i < 60 && alive(servicePid); i++) await wait(100);
  assert.equal(alive(servicePid), false, 'upstream process detects parent exit within six seconds');
});
