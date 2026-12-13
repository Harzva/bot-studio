'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTwoFilesPatch } = require('diff');
const {
  normalizeDisplayPath,
  parseUnifiedDiffFiles,
  composeSequentialPatches,
  createTurnFileDiffAggregator,
} = require('../src/turn-file-diff-aggregator');
const { createRuntimeAguiProjector } = require('../src/runtime-agui-projector');

test('normalizeDisplayPath strips cwd prefix, git prefixes, and bidi controls safely', () => {
  assert.equal(normalizeDisplayPath('/tmp/ws/src/index.js', '/tmp/ws'), 'src/index.js');
  assert.equal(normalizeDisplayPath('a/src\\utils\\calc.js', '', { stripGitPrefix: true }), 'src/utils/calc.js');
  assert.equal(normalizeDisplayPath('/tmp/ws/\u202esecret/app.js', '/tmp/ws'), 'secret/app.js');
  assert.equal(normalizeDisplayPath('/dev/null', '/tmp/ws'), '');
});

test('composeSequentialPatches computes exact net diff A -> B -> C across single and shifted hunks', () => {
  const base = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const step1 = base
    .replace('line 2\n', 'line 2\ninserted A\ninserted B\n')
    .replace('line 10\n', 'line 10 old\n');
  const step2 = step1
    .replace('inserted B\n', 'inserted B revised\n')
    .replace('line 10 old\n', 'line 10 final\n');

  const p1 = createTwoFilesPatch('a/app.js', 'b/app.js', base, step1, '', '', { context: 3 });
  const p2 = createTwoFilesPatch('a/app.js', 'b/app.js', step1, step2, '', '', { context: 3 });

  const composed = composeSequentialPatches([p1, p2], { path: 'app.js' });
  assert.equal(composed.path, 'app.js');
  assert.equal(composed.status, 'modified');
  assert.match(composed.patch, /\+inserted A/);
  assert.match(composed.patch, /\+inserted B revised/);
  assert.doesNotMatch(composed.patch, /\+inserted B\n/);
  assert.match(composed.patch, /-line 10\b/);
  assert.match(composed.patch, /\+line 10 final/);
  assert.doesNotMatch(composed.patch, /line 10 old/);
});

test('composeSequentialPatches and aggregator drop files on full revert (A -> B -> A) and add + delete', () => {
  const base = 'alpha\nbeta\ngamma\n';
  const mid = 'alpha\nbeta-edited\ngamma\n';
  const p1 = createTwoFilesPatch('a/f.js', 'b/f.js', base, mid, '', '', { context: 3 });
  const p2 = createTwoFilesPatch('a/f.js', 'b/f.js', mid, base, '', '', { context: 3 });

  const reverted = composeSequentialPatches([p1, p2], { path: 'f.js' });
  assert.equal(reverted.added, 0);
  assert.equal(reverted.deleted, 0);
  assert.equal(reverted.patch, '');

  const agg = createTurnFileDiffAggregator({ cwd: '/repo' });
  agg.recordIncremental('add-1', [{ path: '/repo/temp.txt', kind: 'add', oldText: '', newText: 'one\ntwo\n' }]);
  agg.recordIncremental('edit-1', [{ path: '/repo/temp.txt', kind: 'update', oldText: 'one\ntwo\n', newText: 'one\nthree\n' }]);
  const beforeDelete = agg.getSummary();
  assert.equal(beforeDelete.files.length, 1);
  assert.equal(beforeDelete.files[0].status, 'added');
  assert.equal(beforeDelete.files[0].added, 2);

  agg.recordIncremental('del-1', [{ path: '/repo/temp.txt', kind: 'delete', oldText: 'one\nthree\n', newText: '' }]);
  const afterDelete = agg.getSummary();
  assert.equal(afterDelete.files.length, 0);
  assert.equal(afterDelete.stats.filesChanged, 0);
});

test('projector aggregates Codex turn/diff/updated, fileChange items, and strips failed edits with secret redaction', () => {
  const secretToken = 'sk-' + 'testsecret9876543210abcdef';
  const projector = createRuntimeAguiProjector({
    engine: 'codex-app-server',
    threadId: 'th-1',
    runId: 'run-codex-1',
    cwd: '/ws/proj',
  });

  projector.project({ method: 'turn/started', params: {} });

  // Incremental fileChange completed with a synthetic secret that must be redacted
  projector.project({
    method: 'item/completed',
    params: {
      item: {
        id: 'fc-1',
        type: 'fileChange',
        status: 'completed',
        changes: [
          {
            path: '/ws/proj/src/config.js',
            kind: 'update',
            oldText: 'export const key = "";\n',
            newText: `export const key = "${secretToken}";\n`,
          },
        ],
      },
    },
  });

  // A started then failed fileChange item must NOT linger in net summary
  projector.project({
    method: 'item/started',
    params: {
      item: {
        id: 'fc-bad',
        type: 'fileChange',
        changes: [{ path: '/ws/proj/src/bad.js', kind: 'add', oldText: '', newText: 'bad line\n' }],
      },
    },
  });
  let summary = projector.getDiffSummary();
  assert.equal(summary.files.length, 2);

  projector.project({
    method: 'item/completed',
    params: {
      item: {
        id: 'fc-bad',
        type: 'fileChange',
        status: 'failed',
        error: 'permission denied',
        changes: [{ path: '/ws/proj/src/bad.js', kind: 'add', oldText: '', newText: 'bad line\n' }],
      },
    },
  });
  summary = projector.getDiffSummary();
  assert.equal(summary.files.length, 1);
  assert.equal(summary.files[0].path, 'src/config.js');
  assert.doesNotMatch(summary.files[0].diff, new RegExp(secretToken));
  assert.match(summary.files[0].diff, /\[REDACTED\]/);

  // Authoritative turn/diff/updated replaces cumulative snapshot cleanly without double counting
  const netUnified = createTwoFilesPatch(
    'a/src/config.js',
    'b/src/config.js',
    'export const a = 1;\n',
    'export const a = 2;\nexport const b = 3;\n',
    '',
    ''
  );
  const events = projector.project({
    method: 'turn/diff/updated',
    params: { diff: netUnified },
  });
  const snap = events.find(e => e.type === 'ACTIVITY_SNAPSHOT' && e.activityType === 'file_diff');
  assert.ok(snap);
  assert.equal(snap.content.files.length, 1);
  assert.equal(snap.content.files[0].path, 'src/config.js');
  assert.equal(snap.content.stats.added, 2);
  assert.equal(snap.content.stats.deleted, 1);
});

test('projector handles ACP diff blocks, failed call pruning, tool fallback, and excludes read-only tools', () => {
  const projector = createRuntimeAguiProjector({
    engine: 'acp',
    threadId: 'th-acp',
    runId: 'run-acp-1',
    cwd: '/app',
  });

  projector.project({ method: 'session/prompt' });

  // Sequential ACP diff edits on same file
  projector.project({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'edit_file',
      content: [{ type: 'diff', path: '/app/index.js', oldText: 'const x = 1;\n', newText: 'const x = 2;\n' }],
    },
  });
  projector.project({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
    },
  });
  projector.project({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-2',
      status: 'completed',
      title: 'edit_file',
      content: [{ type: 'diff', path: '/app/index.js', oldText: 'const x = 2;\n', newText: 'const x = 3;\nconst y = 4;\n' }],
    },
  });

  // Failed tool call must be removed from net diff
  projector.project({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-fail',
      title: 'write_file',
      content: [{ type: 'diff', path: '/app/drop.js', oldText: '', newText: 'nope\n' }],
    },
  });
  projector.project({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-fail',
      status: 'failed',
    },
  });

  // Read-only tool must never produce diff
  projector.project({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-read',
      title: 'read_file',
      rawInput: { path: '/app/README.md', content: 'should ignore' },
    },
  });
  projector.project({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-read',
      status: 'completed',
    },
  });

  // Fallback mutating tool without native diff block
  projector.project({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-fb',
      title: 'write_file',
      rawInput: { path: '/app/notes.md', content: '# Notes\nReady\n' },
    },
  });
  const fbEvents = projector.project({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-fb',
      status: 'completed',
      rawOutput: 'ok',
    },
  });

  const latestSnap = fbEvents.find(e => e.type === 'ACTIVITY_SNAPSHOT' && e.activityType === 'file_diff');
  assert.ok(latestSnap);
  assert.deepEqual(latestSnap.content.files.map(f => f.path), ['index.js', 'notes.md']);
  assert.match(latestSnap.content.files[0].diff, /-const x = 1;/);
  assert.match(latestSnap.content.files[0].diff, /\+const x = 3;/);
  assert.equal(latestSnap.content.files[1].status, 'added');
});

test('projector preserves structured { files, stats } within 64 KiB budget on large diffs', () => {
  const projector = createRuntimeAguiProjector({
    engine: 'codex-app-server',
    threadId: 'th-big',
    runId: 'run-big-1',
    cwd: '/big',
  });
  const bigLine = 'x'.repeat(240);
  const files = Array.from({ length: 10 }, (_, idx) => {
    const oldText = 'start\n';
    const newText = 'start\n' + Array.from({ length: 45 }, (__, j) => `${idx}-${j}:${bigLine}`).join('\n') + '\n';
    return createTwoFilesPatch(`a/f${idx}.js`, `b/f${idx}.js`, oldText, newText, '', '');
  }).join('\n');

  const events = projector.project({ method: 'turn/diff/updated', params: { diff: files } });
  const snap = events.find(e => e.type === 'ACTIVITY_SNAPSHOT' && e.activityType === 'file_diff');
  assert.ok(snap);
  assert.equal(Array.isArray(snap.content.files), true);
  assert.equal(snap.content.files.length, 10);
  assert.equal(snap.content.stats.filesChanged, 10);
  assert.equal(snap.content.stats.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(snap.content), 'utf8') <= 65536, true);
  assert.equal(parseUnifiedDiffFiles(files).length, 10);
});
