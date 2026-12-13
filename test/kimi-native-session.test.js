'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');
const { defaultAgentHomes } = require('../src/agent-history-catalog');
const { CodexHistoryService } = require('../src/codex-history-service');
const { assertKimiNativeSource, locateKimiNativeSource } = require('../src/kimi-native-session');

const nativeThreadId = 'session_6c3411af-a93f-4d97-9a8a-f9bc72ab6d8b';
const workDirKey = 'wd_worktree_alg_1c50fb91d0a2';
const otherWorkDirKey = 'wd_other_bcd1210a4d60';
const scope = { spaceId: 'personal', scopeRevision: 3 };

function layout(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-native-source-owned-')));
  const before = process.env.KIMI_CODE_HOME;
  const home = path.join(root, 'running-kimi');
  const cwd = path.join(root, 'worktree');
  const sessions = path.join(home, 'sessions');
  const session = path.join(sessions, workDirKey, nativeThreadId);
  const main = path.join(session, 'agents', 'main');
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(main, { recursive: true, mode: 0o700 });
  process.env.KIMI_CODE_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = { id: nativeThreadId, cwd, agents: { main: {} }, archived: false };
  const stateFile = path.join(session, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
  const wireFile = path.join(main, 'wire.jsonl');
  fs.writeFileSync(wireFile, 'unparseable transcript sentinel\n', { mode: 0o600 });
  const sourceId = 'kimi-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);
  const input = { home, sourceId, threadId: sourceId + ':thread:' + nativeThreadId };
  return { root, home, cwd, sessions, session, state, stateFile, wireFile, input };
}

test('host-only inspect resolves exact active Kimi metadata without reading transcript bodies', async t => {
  const { home, cwd, input, wireFile, stateFile } = layout(t);
  const history = new CodexHistoryService({ homes: [{ runtime: 'kimi', path: home }], authorize: (query) => {
    if (query.scopeRevision !== scope.scopeRevision) throw Object.assign(new Error('scope revoked'), { code: 'REVOKED' });
  } });
  t.after(() => history.close());
  const request = { ...scope, sourceId: input.sourceId, threadId: input.threadId };
  await assert.rejects(history.read({ ...request, action: 'inspectThread' }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  await assert.rejects(history.kimiExecutionSource({ ...request, scopeRevision: 1 }), { code: 'REVOKED' });
  const before = fs.readFileSync(stateFile);
  const result = await history.kimiExecutionSource(request);
  assert.deepEqual(Object.keys(result).sort(), ['adapterId', 'cwd', 'homeIdentity', 'nativeThreadId', 'sessionDirectoryIdentity',
    'sourceId', 'sourceThreadId', 'workDirKey']);
  assert.equal(result.adapterId, 'kimi');
  assert.equal(result.nativeThreadId, nativeThreadId);
  assert.equal(result.workDirKey, workDirKey);
  assert.equal(result.cwd, cwd);
  assert.equal(assertKimiNativeSource(result, { cwd }), result);
  assert.deepEqual(fs.readFileSync(stateFile), before);
  assert.equal(fs.readFileSync(wireFile, 'utf8'), 'unparseable transcript sentinel\n');
});

test('only the active Kimi Code source advertises resume and snapshots remain browse-only', t => {
  const { root, home, input } = layout(t);
  const snapshot = path.join(root, 'read-only-snapshot');
  fs.cpSync(home, snapshot, { recursive: true });
  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'kimi', path: home }, { runtime: 'kimi', path: snapshot }] });
  const sources = adapter.discoverSources();
  const active = sources.find(row => row.id === input.sourceId);
  const archivedSnapshot = sources.find(row => row.id !== input.sourceId);
  assert.equal(active.capabilities.resume, true);
  assert.equal(archivedSnapshot.capabilities.browse, true);
  assert.equal(archivedSnapshot.capabilities.resume, false);
  assert.throws(() => adapter.inspectThread(archivedSnapshot.id, archivedSnapshot.id + ':thread:' + nativeThreadId),
    { code: 'KIMI_NATIVE_SOURCE_UNAVAILABLE' });
  assert.ok(defaultAgentHomes({ KIMI_CODE_HOME: home }, root).some(row => row.runtime === 'kimi' && row.path === home));
});

test('exact native source rejects duplicate session folders and aliases', t => {
  const { input, sessions, session } = layout(t);
  const another = path.join(sessions, otherWorkDirKey);
  fs.mkdirSync(another, { mode: 0o700 });
  const duplicate = path.join(another, nativeThreadId);
  fs.cpSync(session, duplicate, { recursive: true });
  assert.throws(() => locateKimiNativeSource(input), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
  fs.rmSync(duplicate, { recursive: true });
  fs.renameSync(session, duplicate);
  fs.symlinkSync(duplicate, session, 'dir');
  assert.throws(() => locateKimiNativeSource(input), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
  fs.rmSync(session);
  fs.renameSync(duplicate, session);
  const alias = sessions + '-alias';
  fs.symlinkSync(sessions, alias, 'dir');
  fs.renameSync(sessions, sessions + '-owned');
  fs.renameSync(alias, sessions);
  assert.throws(() => locateKimiNativeSource(input), { code: 'KIMI_NATIVE_SOURCE_UNSAFE' });
});

test('runtime proof pins the home and session directory while allowing a legitimate state-file replacement', t => {
  const { input, cwd, root, home, session, stateFile, state, wireFile } = layout(t);
  const source = locateKimiNativeSource(input);
  assert.throws(() => assertKimiNativeSource(source, { env: { KIMI_CODE_HOME: root } }), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
  assert.throws(() => assertKimiNativeSource(source, { cwd: root }), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
  const replacement = stateFile + '.new';
  fs.writeFileSync(replacement, JSON.stringify({ ...state, lastTurnReason: 'end_turn' }), { mode: 0o600 });
  fs.renameSync(replacement, stateFile);
  assert.equal(assertKimiNativeSource(source, { cwd }), source);
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, archived: true }));
  assert.throws(() => assertKimiNativeSource(source, { cwd }), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.chmodSync(wireFile, 0o662);
  assert.throws(() => assertKimiNativeSource(source, { cwd }), { code: 'KIMI_NATIVE_SOURCE_UNSAFE' });
  fs.chmodSync(wireFile, 0o600);
  fs.renameSync(session, session + '-old');
  fs.cpSync(session + '-old', session, { recursive: true });
  assert.throws(() => assertKimiNativeSource(source, { cwd, env: { KIMI_CODE_HOME: home } }), { code: 'KIMI_NATIVE_SOURCE_MISMATCH' });
});
