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
const { assertClaudeNativeSource, effectiveClaudeConfigDir, locateClaudeNativeSource } = require('../src/claude-native-session');

const nativeThreadId = '4a3b2c1d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const projectDirKey = '-tmp-claude-worktree';
const otherProjectDirKey = '-tmp-claude-other';
const scope = { spaceId: 'personal', scopeRevision: 4 };

function layout(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-native-source-owned-')));
  const before = process.env.CLAUDE_CONFIG_DIR;
  const home = path.join(root, 'running-claude');
  const cwd = path.join(root, 'worktree');
  const projectsDir = path.join(home, 'projects');
  const projectDir = path.join(projectsDir, projectDirKey);
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sessionFile = path.join(projectDir, nativeThreadId + '.jsonl');
  const lines = options.lines || [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-21T01:00:00Z', sessionId: nativeThreadId, cwd: null, content: 'queued prompt' }),
    JSON.stringify({ type: 'attachment', timestamp: '2026-11-21T01:00:01Z', sessionId: nativeThreadId, cwd }),
    JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-11-21T01:00:02Z', sessionId: nativeThreadId, cwd, message: { role: 'user', content: 'Analyze this repo' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-21T01:00:05Z', sessionId: nativeThreadId, cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } })
  ];
  fs.writeFileSync(sessionFile, lines.join('\n') + '\n', { mode: 0o600 });
  const sourceId = 'claude-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);
  const input = { home, sourceId, threadId: sourceId + ':thread:' + nativeThreadId };
  return { root, home, cwd, projectsDir, projectDir, sessionFile, lines, input };
}

test('host-only inspect resolves real queue-operation Claude JSONL metadata read-only without mutating files', async t => {
  const { home, cwd, input, sessionFile } = layout(t);
  const history = new CodexHistoryService({
    homes: [{ runtime: 'claude', path: home }],
    authorize: query => {
      if (query.scopeRevision !== scope.scopeRevision) throw Object.assign(new Error('scope revoked'), { code: 'REVOKED' });
    }
  });
  t.after(() => history.close());
  const request = { ...scope, sourceId: input.sourceId, threadId: input.threadId };
  await assert.rejects(history.read({ ...request, action: 'inspectThread' }), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
  await assert.rejects(history.claudeExecutionSource({ ...request, scopeRevision: 1 }), { code: 'REVOKED' });
  const beforeBytes = fs.readFileSync(sessionFile);
  const result = await history.claudeExecutionSource(request);
  assert.deepEqual(Object.keys(result).sort(), [
    'adapterId', 'cwd', 'homeIdentity', 'nativeThreadId',
    'projectDirIdentity', 'projectDirKey', 'sourceId', 'sourceThreadId'
  ]);
  assert.equal(result.adapterId, 'claude');
  assert.equal(result.nativeThreadId, nativeThreadId);
  assert.equal(result.projectDirKey, projectDirKey);
  assert.equal(result.cwd, cwd);
  assert.equal(assertClaudeNativeSource(result, { cwd }), result);
  assert.deepEqual(fs.readFileSync(sessionFile), beforeBytes);
});

test('only the active CLAUDE_CONFIG_DIR source advertises resume while snapshots stay browse-only', t => {
  const { root, home, input } = layout(t);
  const snapshot = path.join(root, 'read-only-claude-snapshot');
  fs.cpSync(home, snapshot, { recursive: true });
  const adapter = createAgentHistoryAdapter({ homes: [{ runtime: 'claude', path: home }, { runtime: 'claude', path: snapshot }] });
  const sources = adapter.discoverSources();
  const active = sources.find(row => row.id === input.sourceId);
  const archivedSnapshot = sources.find(row => row.id !== input.sourceId);
  assert.equal(effectiveClaudeConfigDir({ CLAUDE_CONFIG_DIR: home }, root), home);
  assert.equal(active.capabilities.resume, true);
  assert.equal(archivedSnapshot.capabilities.browse, true);
  assert.equal(archivedSnapshot.capabilities.resume, false);
  assert.throws(
    () => adapter.inspectThread(archivedSnapshot.id, archivedSnapshot.id + ':thread:' + nativeThreadId),
    { code: 'CLAUDE_NATIVE_SOURCE_UNAVAILABLE' }
  );
  assert.ok(defaultAgentHomes({ CLAUDE_CONFIG_DIR: home }, root).some(row => row.runtime === 'claude' && row.path === home));
});

test('rejects duplicate directories, symlinks, unsafe permissions, tampered sessionId, and missing/changed cwd', t => {
  const { root, home, cwd, projectsDir, projectDir, sessionFile, lines, input } = layout(t);

  // Duplicate session in another project folder
  const another = path.join(projectsDir, otherProjectDirKey);
  fs.mkdirSync(another, { mode: 0o700 });
  const duplicateFile = path.join(another, nativeThreadId + '.jsonl');
  fs.copyFileSync(sessionFile, duplicateFile);
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });
  fs.rmSync(duplicateFile);

  // Symlinked project directory is skipped during scan -> unavailable
  const realTarget = path.join(another, 'real-dir');
  fs.mkdirSync(realTarget, { mode: 0o700 });
  fs.copyFileSync(sessionFile, path.join(realTarget, nativeThreadId + '.jsonl'));
  const savedOutside = path.join(root, 'saved-project-dir');
  fs.renameSync(projectDir, savedOutside);
  fs.symlinkSync(realTarget, projectDir, 'dir');
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_UNAVAILABLE' });
  fs.unlinkSync(projectDir);
  fs.renameSync(savedOutside, projectDir);
  fs.rmSync(another, { recursive: true });

  // Symlinked projects root is unsafe
  const projectsAlias = projectsDir + '-alias';
  fs.symlinkSync(projectsDir, projectsAlias, 'dir');
  fs.renameSync(projectsDir, projectsDir + '-owned');
  fs.renameSync(projectsAlias, projectsDir);
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_UNSAFE' });
  fs.unlinkSync(projectsDir);
  fs.renameSync(projectsDir + '-owned', projectsDir);

  // Symlinked session jsonl file is unsafe
  const outsideJsonl = path.join(root, 'outside.jsonl');
  fs.copyFileSync(sessionFile, outsideJsonl);
  fs.unlinkSync(sessionFile);
  fs.symlinkSync(outsideJsonl, sessionFile);
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_UNSAFE' });
  fs.unlinkSync(sessionFile);
  fs.copyFileSync(outsideJsonl, sessionFile);
  fs.chmodSync(sessionFile, 0o600);

  // Unsafe permissions (group/world writable)
  fs.chmodSync(sessionFile, 0o662);
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_UNSAFE' });
  fs.chmodSync(sessionFile, 0o600);

  // Tampered mismatched sessionId in JSONL header
  fs.writeFileSync(sessionFile, [
    lines[0],
    JSON.stringify({ type: 'user', sessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', cwd })
  ].join('\n') + '\n', { mode: 0o600 });
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });

  // Missing valid cwd in JSONL header
  fs.writeFileSync(sessionFile, JSON.stringify({ type: 'queue-operation', sessionId: nativeThreadId, cwd: null }) + '\n', { mode: 0o600 });
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });

  // Cwd deleted / unavailable
  const deadCwd = path.join(root, 'deleted-worktree');
  fs.writeFileSync(sessionFile, JSON.stringify({ type: 'user', sessionId: nativeThreadId, cwd: deadCwd }) + '\n', { mode: 0o600 });
  assert.throws(() => locateClaudeNativeSource(input), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });
});

test('pins homeIdentity and projectDirIdentity while allowing atomic .jsonl replacement and bounded >256KB files', t => {
  const { root, home, cwd, projectDir, sessionFile, lines, input } = layout(t);
  const source = locateClaudeNativeSource(input);

  // Changed env or changed cwd fails
  assert.throws(() => assertClaudeNativeSource(source, { env: { CLAUDE_CONFIG_DIR: root } }), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });
  assert.throws(() => assertClaudeNativeSource(source, { cwd: root }), { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' });

  // Atomic rewrite of .jsonl (new file inode, including >256KB tail) stays valid
  const replacement = sessionFile + '.new';
  const bigTail = JSON.stringify({ type: 'assistant', sessionId: nativeThreadId, cwd, text: 'x'.repeat(300 * 1024) });
  fs.writeFileSync(replacement, [...lines, bigTail].join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(replacement, sessionFile);
  assert.equal(assertClaudeNativeSource(source, { cwd }), source);

  // Replaced project directory (different projectDirIdentity) fails closed
  fs.renameSync(projectDir, projectDir + '-old');
  fs.cpSync(projectDir + '-old', projectDir, { recursive: true });
  assert.throws(
    () => assertClaudeNativeSource(source, { cwd, env: { CLAUDE_CONFIG_DIR: home } }),
    { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' }
  );
});
