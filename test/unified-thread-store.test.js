'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openUnifiedThreadStore, atomicWrite } = require('../src/unified-thread-store');
function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uw-transcripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { dir, authorize: ({ spaceId }) => spaceId === 'personal', ...options };
  return { store: openUnifiedThreadStore(config), reopen: () => openUnifiedThreadStore(config), dir };
}
const input = { spaceId: 'personal', threadId: 'one', operationId: 'op-1' };
const message = { id: 'msg1', role: 'user', text: '重复内容', ts: 123 };
test('two threads retain separate drafts; one source stores duplicate text under distinct message ids', t => {
  const { store, reopen } = setup(t);
  store.append({ ...input, messages: [message, { ...message, id: 'msg2' }] });
  store.saveDraft({ ...input, operationId: 'draft1', draft: { text: '中文一', selectionStart: 1, selectionEnd: 2, scrollTop: 5 } });
  store.saveDraft({ ...input, threadId: 'two', operationId: 'draft2', draft: { text: '另一个', selectionStart: 3, selectionEnd: 3 } });
  const opened = reopen();
  assert.equal(opened.read(input).messages.length, 2);
  assert.deepEqual(opened.read(input).drafts.text, { text: '中文一', selectionStart: 1, selectionEnd: 2, scrollTop: 5 });
  assert.equal(opened.read({ ...input, threadId: 'two' }).drafts.text.text, '另一个');
  assert.throws(() => opened.read({ ...input, spaceId: 'other' }), { code: 'UW_FORBIDDEN' });
});
test('durable request id prevents duplicate append and conflicting retry after reopen', t => {
  const { store, reopen } = setup(t);
  store.append({ ...input, messages: [message] });
  const opened = reopen();
  assert.equal(opened.append({ ...input, messages: [message] }).duplicate, true);
  assert.equal(opened.read(input).messages.length, 1);
  assert.throws(() => opened.append({ ...input, messages: [{ ...message, text: 'changed' }] }), { code: 'UW_OPERATION_CONFLICT' });
});
test('ambiguous post-rename failure seals writer; reopen reads receipt without another action', t => {
  const { store, dir } = setup(t, { write: (file, data) => { atomicWrite(file, data); throw new Error('fault after durable rename'); } });
  assert.throws(() => store.append({ ...input, messages: [message] }), { code: 'UW_COMMIT_UNCERTAIN' });
  assert.throws(() => store.append({ ...input, operationId: 'op2', messages: [message] }), { code: 'UW_RECOVERY_REQUIRED' });
  const reopened = openUnifiedThreadStore({ dir, authorize: () => true });
  assert.equal(reopened.append({ ...input, messages: [message] }).duplicate, true);
  assert.equal(reopened.read(input).messages.length, 1);
});
test('authorization revocation invalidates a previously readable transcript and preferences', t => {
  let allowed = true;
  const { store } = setup(t, { authorize: () => allowed });
  store.append({ ...input, messages: [message] });
  store.savePreferences({ ...input, operationId: 'pref1', patch: { navigationView: 'files' } });
  allowed = false;
  assert.throws(() => store.read(input), { code: 'UW_FORBIDDEN' });
  assert.throws(() => store.preferences(input), { code: 'UW_FORBIDDEN' });
});
test('Codex history opt-in persists explicit booleans, stays scope-local, and defaults off for legacy preferences', t => {
  const { store, reopen, dir } = setup(t, { authorize: () => true });
  assert.equal(store.preferences(input).codexHistoryEnabled, false);
  store.savePreferences({ ...input, operationId: 'old-navigation', patch: { navigationView: 'projects' } });
  const legacyPath = path.join(dir, 'transcripts.json');
  const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
  delete legacy.preferences[JSON.stringify(['personal', ''])].codexHistoryEnabled;
  fs.writeFileSync(legacyPath, JSON.stringify(legacy));
  assert.equal(reopen().preferences(input).codexHistoryEnabled, false);
  store.savePreferences({ ...input, operationId: 'history-on', patch: { codexHistoryEnabled: true } });
  const opened = reopen();
  assert.equal(opened.preferences(input).codexHistoryEnabled, true);
  assert.equal(opened.preferences({ spaceId: 'team' }).codexHistoryEnabled, false);
  for (const [i, value] of ['true', 1, null, {}].entries()) {
    assert.throws(() => opened.savePreferences({ ...input, operationId: 'invalid-history-' + i, patch: { codexHistoryEnabled: value } }), { code: 'UW_INVALID_INPUT' });
  }
  assert.equal(opened.preferences(input).codexHistoryEnabled, true);
  opened.savePreferences({ ...input, operationId: 'history-off', patch: { codexHistoryEnabled: false } });
  assert.equal(reopen().preferences(input).codexHistoryEnabled, false);
  assert.equal(reopen().preferences(input).navigationView, 'projects');
});
