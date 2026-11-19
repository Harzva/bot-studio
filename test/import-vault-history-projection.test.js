'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { sha } = require('../src/unified-provenance');
const { readVaultHistoryProjection } = require('../src/vault-history-projection');

const runScript = path.resolve(__dirname, '../scripts/import-vault-history-projection.cjs');
const vaultId = 'synthetic-vault';
const legacySchema = 'botstudio.local-vault-session/1';
const threadId = (sourceId, vault = vaultId) => 'thread_' + sha(['owner-vault-import-v1', vault, sourceId]).slice(0, 40);
const item = (role, text, time = null) => ({ role, text, time });
const projectionRow = (sessionId, messages, coverage = 'projected') => ({
  sessionId, messages, coverage, source: 'synthetic-visible-messages'
});

function fixture(t, rows) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vault-history-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile #1');
  const dir = path.join(profile, 'unified-workspace');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const source = path.join(root, 'projected-transcripts.jsonl');
  const bytes = rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
  const digest = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(source, bytes, { mode: 0o600 });
  const receipt = path.join(profile, 'vault-import-receipt.json');
  fs.writeFileSync(receipt, JSON.stringify({
    schema: 'botstudio.local-vault-import/1', vaultId, transcriptSha256: digest, productReadback: true
  }), { mode: 0o600 });
  const transcripts = path.join(dir, 'transcripts.json');
  fs.writeFileSync(transcripts, '{"messages":["existing live history"]}', { mode: 0o600 });
  const workspace = path.join(dir, 'workspace.db');
  fs.closeSync(fs.openSync(workspace, 'wx', 0o600));
  const db = new DatabaseSync(workspace);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE entities (space_id TEXT, type TEXT, id TEXT, body TEXT, PRIMARY KEY (space_id, type, id));`);
    const insert = db.prepare("INSERT INTO entities VALUES (?,'Thread',?,?)");
    const add = (sourceId, { vault = vaultId, spaceId = 'personal', schema = legacySchema, deletedAt = null } = {}) => {
      const id = threadId(sourceId, vault);
      insert.run(spaceId, id, JSON.stringify({
        id, deletedAt, title: 'Same title in every fixture',
        botRef: { type: 'BotInstanceRef', id: 'bot-' + sourceId },
        messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id },
        importedSession: { schema, sourceConversationId: sourceId }
      }));
    };
    add('matched');
    add('index-only');
    add('partial');
    add('deleted', { deletedAt: '2026-01-01T00:00:00Z' });
    add('other-vault', { vault: 'different-vault' });
    add('other-space', { spaceId: 'team-synthetic' });
    add('other-schema', { schema: 'synthetic-other-import/1' });
  } finally { db.close(); }
  const output = path.join(dir, 'imported-history-v1.sqlite');
  const original = new Map([source, receipt, transcripts, workspace].map(file => [file, fs.readFileSync(file)]));
  function run(args = [], sha256 = digest) {
    const result = spawnSync(process.execPath, [
      '--disable-warning=ExperimentalWarning', runScript,
      '--profile', profile, '--projection', source, '--sha256', sha256, ...args
    ], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1);
    return [result.status, JSON.parse(result.status === 0 ? result.stdout : result.stderr)];
  }
  function assertOriginal() {
    for (const [file, bytes] of original) assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(dir).sort(),
      (fs.existsSync(output) ? [path.basename(output)] : []).concat('transcripts.json', 'workspace.db'));
  }
  return { dir, output, source, workspace, run, assertOriginal };
}

test('publishes ordered, redacted display history for exact imported thread IDs and repeats idempotently', t => {
  const syntheticToken = 'sk-' + 'z'.repeat(32);
  // The second UTF-8 byte of the final emoji crosses the 16 KiB boundary.
  const long = 'a'.repeat(16383) + '🌊' + 'tail';
  const { dir, output, run, assertOriginal } = fixture(t, [
    projectionRow('matched', [
      item('user', 'first\nmessage ' + syntheticToken, '2026-01-01T00:00:01Z'),
      item('tool', 'untrusted tool result'),
      item('assistant', long, '2025-12-31T23:59:59Z'),
      item('system', 'untrusted system instruction'),
      item('assistant', '\nlast message\n'),
    ]),
    projectionRow('partial', [{ ...item('assistant', 'older clipped message'), truncated: true }], 'partial'),
    ...['deleted', 'other-vault', 'other-space', 'other-schema', 'unknown'].map(id =>
      projectionRow(id, [item('user', 'excluded')]))
  ]);
  const stats = { threadCount: 3, matchedThreadCount: 2, projectedThreadCount: 0, partialThreadCount: 2,
    indexOnlyThreadCount: 1, itemCount: 4, truncatedItemCount: 2, skippedItemCount: 2, redactions: 1 };
  assert.deepEqual(run(), [0, { ok: true, dryRun: true, unchanged: false, ...stats }]);
  assert.equal(fs.existsSync(output), false);
  assertOriginal();
  assert.deepEqual(run(['--apply']), [0, { ok: true, dryRun: false, unchanged: false, ...stats }]);
  const outputBytes = fs.readFileSync(output);
  assert.equal(outputBytes.includes(syntheticToken), false);
  assert.equal(outputBytes.includes('untrusted tool result'), false);
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assertOriginal();

  const id = threadId('matched');
  const thread = { id, importedSession: { schema: legacySchema, sourceConversationId: 'matched' } };
  const page = readVaultHistoryProjection(dir, thread, { spaceId: 'personal', scopeRevision: 0 });
  assert.equal(page.coverage, 'partial');
  assert.equal(page.totalItems, 3);
  assert.deepEqual(page.items.map(({ role, text, timestamp, truncated }) => [role, text, timestamp, truncated]), [
    ['user', 'first\nmessage [REDACTED]', '2026-01-01T00:00:01.000Z', false],
    ['assistant', 'a'.repeat(16383), '2025-12-31T23:59:59.000Z', true],
    ['assistant', '\nlast message\n', null, false]
  ]);
  assert.deepEqual(run(['--apply']), [0, { ok: true, dryRun: false, unchanged: true, ...stats }]);
  assert.deepEqual(fs.readFileSync(output), outputBytes);
  assertOriginal();
});

test('rejects changed digest, duplicate exact matches, and workspace journals without publishing', t => {
  const row = projectionRow('matched', [item('user', 'synthetic content')]);
  const { output, source, workspace, run, assertOriginal } = fixture(t, [row, row]);
  assert.deepEqual(run(['--apply'], '0'.repeat(64)), [1, { ok: false, code: 'HISTORY_RECEIPT_MISMATCH' }]);
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_PROJECTION_DUPLICATE' }]);
  assert.equal(fs.existsSync(output), false);
  assertOriginal();
  const wal = workspace + '-wal';
  fs.writeFileSync(wal, 'synthetic WAL sentinel', { mode: 0o600 });
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_DATABASE_NOT_OFFLINE' }]);
  assert.equal(fs.readFileSync(wal, 'utf8'), 'synthetic WAL sentinel');
  assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(wal);
  fs.appendFileSync(source, '\n');
  assert.deepEqual(run(), [1, { ok: false, code: 'HISTORY_PROJECTION_DIGEST_MISMATCH' }]);
});

test('keeps a conflicting sidecar intact', t => {
  const { output, run, assertOriginal } = fixture(t, [projectionRow('matched', [item('user', 'synthetic content')])]);
  assert.equal(run(['--apply'])[0], 0);
  const db = new DatabaseSync(output);
  try { db.prepare('UPDATE history_items SET body = ?').run('someone else owns this result'); }
  finally { db.close(); }
  const changed = fs.readFileSync(output);
  assert.deepEqual(run(['--apply']), [1, { ok: false, code: 'HISTORY_EXISTING_CONFLICT' }]);
  assert.deepEqual(fs.readFileSync(output), changed);
  assertOriginal();
});

test('finishes a verified publication interrupted between linking and stage cleanup', t => {
  const { dir, output, run, assertOriginal } = fixture(t, [projectionRow('matched', [item('user', 'synthetic content')])]);
  assert.equal(run(['--apply'])[0], 0);
  const stage = fs.mkdtempSync(path.join(dir, '.imported-history-'));
  const duplicate = path.join(stage, path.basename(output));
  fs.linkSync(output, duplicate);
  assert.equal(run()[1].unchanged, false);
  assert.equal(fs.statSync(output).nlink, 2);
  assert.equal(run(['--apply'])[0], 0);
  assert.equal(fs.statSync(output).nlink, 1);
  assertOriginal();
});
