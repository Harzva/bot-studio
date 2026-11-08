'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { runCodexWorkspaceTurn, prewarmCodexWorkspaceThread } = require('../src/codex-workspace-executor');

const directHost = {
  probe: async () => ({ backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: { code: 'TEST_DIRECT' } }),
  ensureDaemon: async () => null
};

function fixture(t, mode = 'normal') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-warm-direct-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'codex-cli');
  const bin = path.join(runtime, 'CodexCLI.app/Contents/MacOS/codex');
  const wrapper = path.join(runtime, 'bin/codex');
  const helper = path.join(runtime, 'bin/codex-code-mode-host');
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  const startsFile = path.join(root, 'starts.jsonl');
  const requestFile = path.join(root, 'requests.jsonl');
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o700 });
  };
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const fake = path.join(__dirname, 'fixtures/codex-app-server.cjs');
  write(bin, `#!${process.execPath}\nconst fs=require('node:fs');\n` +
    `fs.appendFileSync(process.env.START_LOG, JSON.stringify({pid:process.pid,args:process.argv.slice(2)})+'\\n');\n` +
    `require(${JSON.stringify(fake)});\n`);
  write(wrapper, '#!/bin/sh\nexec "$(dirname "$0")/../CodexCLI.app/Contents/MacOS/codex" "$@"\n');
  write(helper, '#!/bin/sh\nexit 0\n');
  const stat = fs.statSync(home);
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}` };
  const env = { PATH: '/usr/bin:/bin', CODEX_HOME: '/ambient-unused',
    START_LOG: startsFile, FAKE_LOG: requestFile, FAKE_MODE: mode };
  const read = file => fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const warmIdentity = { spaceId: 'space-1', threadId: 'thread-1', botRefId: 'bot-1',
    sessionIdentitySha256: 'a'.repeat(64) };
  return {
    root, bin, home, cwd, codexHome, env, warmIdentity,
    host: directHost,
    starts: () => read(startsFile),
    requests: () => read(requestFile)
  };
}

function baseOptions(fx, pool, extra = {}) {
  return {
    bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    sessionPool: pool, appServerHost: fx.host, warmIdentity: fx.warmIdentity,
    prompt: 'synthetic warm turn', beforeExecute: () => true, visible: true,
    ...extra
  };
}

test('prewarm attaches with zero turns and the first send reuses that process', async t => {
  const fx = fixture(t);
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  let sideEffects = 0;
  const prewarmed = await prewarmCodexWorkspaceThread(baseOptions(fx, pool, {
    onSession: () => { sideEffects++; }, onDispatch: () => { sideEffects++; }
  }));
  assert.equal(prewarmed.status, 'attached');
  assert.equal(sideEffects, 0, 'prewarm must not invoke session/dispatch callbacks');
  assert.equal(fx.starts().length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'thread/start').length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'turn/start').length, 0);

  const sequence = [];
  const result = await runCodexWorkspaceTurn(baseOptions(fx, pool, {
    onSession: value => { sequence.push('session'); assert.ok(value.sessionId); },
    onDispatch: () => { sequence.push('dispatch'); }
  }));
  assert.deepEqual(sequence, ['session', 'dispatch']);
  assert.equal(result.text, 'hello');
  assert.equal(fx.starts().length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'thread/start').length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'turn/start').length, 1);
  assert.equal(pool.snapshot().sessions.length, 1);
  assert.equal(pool.snapshot().sessions[0].bound, true);
});

test('two turns reuse one attach and one child process', async t => {
  const fx = fixture(t);
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  const first = await runCodexWorkspaceTurn(baseOptions(fx, pool));
  const second = await runCodexWorkspaceTurn(baseOptions(fx, pool, {
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity }
  }));
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(fx.starts().length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'thread/start').length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'thread/resume').length, 0);
  assert.equal(fx.requests().filter(item => item.method === 'turn/start').length, 2);
});

test('cancel after dispatch interrupts despite the revoked host guard and releases a known outcome', async t => {
  const fx = fixture(t, 'hang');
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  await prewarmCodexWorkspaceThread(baseOptions(fx, pool));
  const controller = new AbortController();
  const run = runCodexWorkspaceTurn(baseOptions(fx, pool, { signal: controller.signal }));
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(run, error => error.code === 'ABORTED' && error.outcomeUnknown === false &&
    error.nativeTurnStatus === 'interrupted');
  const methods = fx.requests().map(item => item.method);
  assert.equal(methods.filter(method => method === 'turn/interrupt').length, 1);
  const detachIndex = methods.indexOf('thread/unsubscribe');
  assert.ok(detachIndex === -1 || methods.indexOf('turn/interrupt') < detachIndex,
    'interrupt must be delivered before any detach');
  assert.equal(detachIndex, -1, 'a known interruption keeps the warm connection attached');
  assert.equal(pool.snapshot().sessions[0]?.state, 'idle', 'known interruption keeps the warm thread usable');
});

test('A/B/A reuses only the matching warm attach', async t => {
  const fx = fixture(t);
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  const identityA = fx.warmIdentity;
  const identityB = { ...fx.warmIdentity, threadId: 'thread-2', sessionIdentitySha256: 'b'.repeat(64) };
  await prewarmCodexWorkspaceThread(baseOptions(fx, pool, { warmIdentity: identityA }));
  await prewarmCodexWorkspaceThread(baseOptions(fx, pool, { warmIdentity: identityB }));
  const first = await runCodexWorkspaceTurn(baseOptions(fx, pool, { warmIdentity: identityA }));
  assert.equal(fx.starts().length, 2);
  const again = await runCodexWorkspaceTurn(baseOptions(fx, pool, { warmIdentity: identityA,
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity } }));
  assert.equal(again.sessionId, first.sessionId);
  assert.equal(fx.starts().length, 2);
  assert.equal(fx.requests().filter(item => item.method === 'thread/start').length, 2);
  assert.equal(fx.requests().filter(item => item.method === 'thread/resume').length, 0);
  assert.equal(fx.requests().filter(item => item.method === 'turn/start').length, 2);
});

test('a prewarmed session receives the current turn approval callback on every send', async t => {
  const fx = fixture(t, 'approval');
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  await prewarmCodexWorkspaceThread(baseOptions(fx, pool));

  const firstCalls = [];
  const first = await runCodexWorkspaceTurn(baseOptions(fx, pool, {
    onPermission: async (request, operation) => {
      firstCalls.push({ request, hasSignal: !!operation?.signal });
      return 'accept';
    }
  }));
  assert.equal(first.text, 'accept');
  assert.equal(firstCalls.length, 1);
  assert.equal(firstCalls[0].request.toolCall.kind, 'item/commandExecution/requestApproval');
  assert.equal(firstCalls[0].request.options[0].kind, 'allow_once');
  assert.equal(firstCalls[0].hasSignal, true);

  const secondCalls = [];
  const second = await runCodexWorkspaceTurn(baseOptions(fx, pool, {
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity },
    onPermission: async request => { secondCalls.push(request); return 'decline'; }
  }));
  assert.equal(second.text, 'decline');
  assert.equal(secondCalls.length, 1);
  assert.equal(firstCalls.length, 1, 'the new turn must not reuse the previous callback');
  assert.equal(fx.starts().length, 1);
  assert.equal(fx.requests().filter(item => item.method === 'turn/start').length, 2);
});

test('warmIdentity is part of the key; omitting it leaves the legacy path untouched', async t => {
  const fx = fixture(t);
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  const first = await runCodexWorkspaceTurn(baseOptions(fx, pool, { warmIdentity: undefined }));
  await runCodexWorkspaceTurn(baseOptions(fx, pool, { warmIdentity: undefined,
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity } }));
  assert.equal(pool.snapshot().sessions.length, 0);
  assert.equal(fx.starts().length, 2, 'no warm key means a fresh direct process per turn');
  assert.equal(fx.requests().filter(item => item.method === 'thread/resume').length, 1);
});

test('a default CODEX_HOME project thread gets a stable synthetic warm Home id', async t => {
  const fx = fixture(t);
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));
  const options = {
    bin: fx.bin, cwd: fx.cwd, env: { ...fx.env, CODEX_HOME: fx.home },
    sessionPool: pool, appServerHost: fx.host, warmIdentity: fx.warmIdentity,
    prompt: 'default home turn', beforeExecute: () => true, visible: true
  };
  const prewarmed = await prewarmCodexWorkspaceThread(options);
  assert.equal(prewarmed.status, 'attached');
  const sessions = pool.snapshot().sessions;
  assert.equal(sessions.length, 1);
  assert.match(sessions[0].homeId, /^[a-f0-9]{12}$/);
  assert.notEqual(sessions[0].homeId, fx.codexHome.id);
  const result = await runCodexWorkspaceTurn(options);
  assert.equal(result.text, 'hello');
  assert.equal(fx.starts().length, 1);
});
