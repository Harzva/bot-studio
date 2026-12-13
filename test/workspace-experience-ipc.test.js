'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWorkspaceExperienceOwner } = require('../src/workspace-experience-owner');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const begin = main.indexOf("  handle('org-workspaces:experience'");
const end = main.indexOf("  handle('org-workspaces:profile-export'", begin);
assert(begin > 0 && end > begin);

test('actual main handler confirms persisted sharing material and preserves cancellation/uncertain receipts', async () => {
  const saved = { id: 'candidate', revision: 3, digest: 'persisted', status: 'accepted', title: 'Reviewed method',
    knowledge: [{ id: 'units', title: 'Units', text: 'Check original units.' }], skills: [] };
  let response = 0, published = 0, uncertain = false;
  const service = { experience(input) {
    if (input.action === 'list') return { candidates: [saved] };
    assert.equal(input.shareConfirmed, true);
    if (uncertain) throw Object.assign(new Error('Please read back'), { code: 'EXPERIENCE_RECOVERY_REQUIRED', commitUncertain: true, readbackRequired: true });
    published++; return { ...saved, status: 'published' };
  } };
  const registrations = new Map(), confirmations = [];
  const dependencies = { createWorkspaceExperienceOwner, getOrgWorkspaceService: async () => service, assertExecutionOpen() {}, win: {},
    uiText: (zh, en) => en,
    dialog: { async showMessageBox(_win, options) { confirmations.push(options); return { response }; } },
    handle: (name, handler) => registrations.set(name, handler) };
  Function(...Object.keys(dependencies), main.slice(begin, end))(...Object.values(dependencies));
  const invoke = registrations.get('org-workspaces:experience');
  const request = { action: 'publish', spaceId: 'space-a', botId: 'worker', candidateId: saved.id,
    expectedRevision: saved.revision, expectedDigest: saved.digest, expectedClassRevision: 0, shareConfirmed: true };
  assert.deepEqual(await invoke({}, request), { ok: true, cancelled: true });
  assert.equal(published, 0);
  assert.match(confirmations[0].detail, /Check original units/);
  assert.equal(confirmations[0].defaultId, 0);
  response = 1;
  assert.equal((await invoke({}, request)).status, 'published');
  assert.equal(published, 1);
  uncertain = true;
  const result = await invoke({}, request);
  assert.equal(result.ok, false); assert.equal(result.commitUncertain, true); assert.equal(result.readbackRequired, true);
  assert.equal(published, 1);
});

test('experience review/publication is not an Agent owner action and preload only invokes the guarded channel', () => {
  const { OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
  assert.equal(OWNER_SETTING_CHANNELS.has('org-workspaces:experience'), false);
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.match(preload, /orgWorkspaceExperience:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('org-workspaces:experience', input\)/);
});
