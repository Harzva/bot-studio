'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspaceExperienceOwner } = require('../src/workspace-experience-owner');

function fixture(confirm = async () => true) {
  const candidate = { id: 'candidate', revision: 2, digest: 'accurate-material', status: 'accepted', knowledge: [], skills: [{ id: 'check', name: '核对', desc: '核对结果' }] };
  let closed = false, published = 0, returned;
  const request = { action: 'publish', spaceId: 'a', botId: 'worker', candidateId: candidate.id,
    expectedRevision: 2, expectedDigest: candidate.digest, expectedClassRevision: 0, shareConfirmed: true };
  const service = { experience(input) {
    if (input.action === 'list') return { candidates: [structuredClone(candidate)] };
    if (input.action === 'publish') {
      assert.equal(input.expectedRevision, candidate.revision);
      assert.equal(input.expectedDigest, candidate.digest);
      if (candidate.status !== 'accepted') throw Object.assign(new Error('Changed during confirmation'), { code: 'STALE_REVISION' });
      assert.equal(input.shareConfirmed, true);
      published++; returned = { ...candidate, status: 'published' }; return returned;
    }
    return { action: input.action };
  } };
  const owner = createWorkspaceExperienceOwner({ getService: async () => service,
    assertOpen() { if (closed) throw Object.assign(new Error('Closing'), { code: 'APP_CLOSING' }); },
    confirmPublish: preview => confirm(preview) });
  return { candidate, request, owner, close: () => { closed = true; }, get published() { return published; } };
}

test('a renderer sharing flag cannot bypass native confirmation or cancellation', async () => {
  let confirms = 0;
  const f = fixture(async preview => { confirms++; assert.equal(preview.digest, f.candidate.digest); return false; });
  assert.deepEqual(await f.owner.invoke(f.request), { ok: true, cancelled: true });
  assert.equal(confirms, 1); assert.equal(f.published, 0);
});

test('approval shares only the exact reviewed candidate and backend rechecks changes after the dialog', async () => {
  const accepted = fixture();
  assert.equal((await accepted.owner.invoke(accepted.request)).status, 'published');
  assert.equal(accepted.published, 1);
  const changed = fixture(async () => { changed.candidate.status = 'draft'; return true; });
  await assert.rejects(changed.owner.invoke(changed.request), { code: 'STALE_REVISION' });
  assert.equal(changed.published, 0);
});

test('stale/unreviewed material and app exit do not reach publication', async () => {
  const stale = fixture(); stale.request.expectedDigest = 'other';
  await assert.rejects(stale.owner.invoke(stale.request), { code: 'STALE_REVISION' });
  const draft = fixture(); draft.candidate.status = 'draft';
  await assert.rejects(draft.owner.invoke(draft.request), { code: 'EXPERIENCE_REVIEW_REQUIRED' });
  const closing = fixture(async () => { closing.close(); return true; });
  await assert.rejects(closing.owner.invoke(closing.request), { code: 'APP_CLOSING' });
  assert.equal(closing.published, 0);
});
