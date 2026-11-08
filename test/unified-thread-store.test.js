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

test('experimental perspective and related-section disclosure persist independently per space', t => {
  const { store, reopen } = setup(t, { authorize: () => true });
  store.savePreferences({
    ...input,
    operationId: 'experimental-perspective',
    patch: {
      experimentalMainPerspective: 'projects',
      experimentalCollapsedSections: { tasks: true, files: false }
    }
  });
  store.savePreferences({
    ...input,
    spaceId: 'team',
    operationId: 'team-experimental-perspective',
    patch: { experimentalMainPerspective: 'files', experimentalCollapsedSections: { bots: true } }
  });

  const opened = reopen();
  assert.equal(opened.preferences(input).experimentalMainPerspective, 'projects');
  assert.deepEqual(opened.preferences(input).experimentalCollapsedSections, { tasks: true, files: false });
  assert.equal(opened.preferences({ spaceId: 'team' }).experimentalMainPerspective, 'files');
  assert.deepEqual(opened.preferences({ spaceId: 'team' }).experimentalCollapsedSections, { bots: true });
  assert.equal(opened.preferences(input).navigationView, 'bots');

  for (const [i, patch] of [
    { experimentalCollapsedSections: { projects: true } },
    { experimentalCollapsedSections: { tasks: 'yes' } },
    { experimentalMainPerspective: 'tasks' }
  ].entries()) {
    assert.throws(() => opened.savePreferences({
      ...input,
      operationId: 'invalid-experimental-' + i,
      patch
    }), { code: 'UW_INVALID_INPUT' });
  }
  assert.equal(opened.preferences(input).experimentalMainPerspective, 'projects');
  assert.deepEqual(opened.preferences({ spaceId: 'team' }).experimentalCollapsedSections, { bots: true });
});

test('interleaved project pins, root and directory disclosure saves survive reopen without replacing sibling categories', t => {
  const { store, reopen } = setup(t, { authorize: () => true });
  const project = { ...input, operationId: 'expand-project', patch: { expanded: { projects: { project1: true } } } };
  store.savePreferences(project);
  store.savePreferences({ ...input, operationId: 'select-files', patch: { navigationView: 'files', selectedRootId: 'root1', queries: { text: 'evidence.txt', kind: 'name' } } });
  store.setProjectPin({ ...input, operationId: 'pin-project', projectId: 'project1', pinned: true });
  store.savePreferences({ ...input, operationId: 'expand-root', patch: { expanded: { roots: { root1: true } } } });
  store.savePreferences({ ...input, operationId: 'expand-directory', patch: { expanded: { dirs: { 'root1:src': true } } } });
  store.savePreferences({ ...input, operationId: 'collapse-root', patch: { expanded: { roots: { root1: false } } } });
  store.savePreferences({ ...input, spaceId: 'team', operationId: 'expand-project', patch: { expanded: { projects: { teamProject: true } } } });
  const opened = reopen();
  assert.deepEqual(opened.preferences(input), {
    navigationView: 'files', selectedRootId: 'root1', queries: { text: 'evidence.txt', kind: 'name' }, codexHistoryEnabled: false, agentHistoryEnabled: false, pinnedProjectIds: ['project1'],
    experimentalMainPerspective: 'bots', experimentalCollapsedSections: {},
    expanded: { projects: { project1: true }, roots: { root1: false }, dirs: { 'root1:src': true } }
  });
  const beforeReplay = opened.preferences(input), revision = opened.revision;
  assert.equal(opened.savePreferences(project).duplicate, true);
  assert.equal(opened.revision, revision);
  assert.deepEqual(opened.preferences(input), beforeReplay, 'an old successful operation must not roll back newer disclosure choices');
  assert.deepEqual(opened.preferences({ spaceId: 'team' }).expanded, { projects: { teamProject: true } });
  assert.deepEqual(opened.preferences({ spaceId: 'team' }).pinnedProjectIds, []);
});

test('explicit category clearing preserves other disclosure categories and legacy empty expansion remains writable', t => {
  const { store, reopen } = setup(t);
  store.savePreferences({ ...input, operationId: 'legacy-empty', patch: { expanded: [] } });
  store.savePreferences({ ...input, operationId: 'expand-all', patch: { expanded: { projects: { project1: true }, roots: { root1: true }, dirs: { 'root1:src': true } } } });
  store.savePreferences({ ...input, operationId: 'clear-directories', patch: { expanded: { dirs: {} } } });
  assert.deepEqual(reopen().preferences(input).expanded, { projects: { project1: true }, roots: { root1: true }, dirs: {} });
});

test('Codex-only opt-in does not silently opt into other agent histories',t=>{
 const {store,reopen}=setup(t);store.savePreferences({...input,operationId:'old-codex-opt-in',patch:{codexHistoryEnabled:true}});
 assert.equal(reopen().preferences(input).agentHistoryEnabled,false);
 store.savePreferences({...input,operationId:'explicit-agents-opt-in',patch:{agentHistoryEnabled:true}});
 assert.equal(reopen().preferences(input).agentHistoryEnabled,true);
 assert.throws(()=>store.savePreferences({...input,operationId:'invalid-agent-pref',patch:{agentHistoryEnabled:'yes'}}),{code:'UW_INVALID_INPUT'});
});
