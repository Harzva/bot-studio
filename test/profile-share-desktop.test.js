'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { project, previewPackage } = require('../src/profile-package');
const { createProfileShareDesktop } = require('../src/profile-share-desktop');

const base = 'https://studio.example.test/account';
const selection = { scope: 'custom', botIds: ['writer'] };
const id = 'f1172014-e1a0-4412-91fd-b90371db272e';
const token = 'A'.repeat(43);
const link = `${base}/s/${id}#token=${token}`;
const expiresAt = 7 * 24 * 60 * 60 * 1000 + 1;

function profile(name, now) {
  return project({ selection, now, spaces: [], config: {}, state: { bots: [{ id: 'writer', name,
    messages: [{ text: 'private synthetic conversation' }], files: [], skills: [], harness: 'dsh',
    memory: { profile: 'private synthetic memory' } }], shared: { skills: [] } } });
}

function fixture() {
  let now = 1;
  let canonical = profile('Writer', now);
  let revoked = false;
  let afterConfirm;
  const calls = [], imports = [];
  const result = shareId => ({ id: shareId, createdAt: 1, expiresAt, summary: previewPackage(canonical).summary });
  const desktop = createProfileShareDesktop({
    getClient: () => ({ url: base, async profileShare(action, body) {
      calls.push({ action, body });
      if (action === 'create') return { share: result(body.id) };
      if (action !== 'read' || revoked) throw Object.assign(new Error('unavailable'), { code: 'UNAVAILABLE' });
      assert.deepEqual(body, { id, token });
      return { share: result(id), profilePackage: canonical };
    } }),
    project: (requested, timestamp) => { assert.deepEqual(requested, selection); return profile(canonical.profile.bots[0].name, timestamp); },
    async importCurrent(value, source) { imports.push({ value, source }); return { ok: true }; },
    async importNew(name, value, source, verify) { await afterConfirm?.(); await verify(); imports.push({ name, value, source }); return { ok: true }; },
    readVaults: () => ({ canCreate: true }), validateVaultName: name => name.trim(), assertOpen: () => {}, now: () => now
  });
  return { desktop, calls, imports, get digest() { return previewPackage(canonical).digest; }, advance(ms) { now += ms; },
    replace() { canonical = profile('Revised Writer', now); }, revoke() { revoked = true; }, afterConfirm(callback) { afterConfirm = callback; } };
}

test('publishing retries keep the same share identity and credential and require the selected preview digest', async () => {
  const f = fixture();
  const request = { selection, digest: f.digest, days: 7, attemptId: randomUUID() };
  const first = await f.desktop('create', request);
  f.advance(10000);
  const again = await f.desktop('create', request);
  assert.equal(again.link, first.link);
  assert.equal(first.share.id, request.attemptId);
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /private synthetic/);
  assert.equal(f.calls[0].body.token, f.calls[1].body.token);
  f.replace();
  await assert.rejects(f.desktop('create', request), { code: 'PROFILE_PREVIEW_STALE' });
  assert.equal(f.calls.length, 2);
});

test('paste targets only the configured authority and preview returns descriptions without the download token', async () => {
  const f = fixture();
  for (const bad of [`https://exfil.example/s/${id}#token=${token}`, `${base}.example/s/${id}#token=${token}`]) {
    await assert.rejects(f.desktop('preview', { link: bad }), { code: 'PROFILE_SHARE_ORIGIN' });
  }
  for (const bad of [`${base}/s/${id}?token=${token}`, link + '&x=1']) {
    await assert.rejects(f.desktop('preview', { link: bad }), { code: 'PROFILE_SHARE_INVALID' });
  }
  assert.equal(f.calls.length, 0);
  const result = await f.desktop('preview', { link });
  assert.deepEqual(result.botNames, ['Writer']);
  assert.equal(result.expiresAt, expiresAt);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  assert.equal(f.imports.length, 0);
  await f.desktop('import', { receiptId: result.receiptId });
  await assert.rejects(f.desktop('import', { receiptId: result.receiptId }), { code: 'PROFILE_SHARE_PREVIEW_EXPIRED' });
  assert.equal(f.imports.length, 1);
  assert.deepEqual(f.imports[0].source, { shareId: id, publisherName: 'Bot Studio', authority: base });
});

test('a changed package or a revoked link after confirmation cannot enter either Vault', async () => {
  const current = fixture();
  const preview = await current.desktop('preview', { link });
  current.replace();
  await assert.rejects(current.desktop('import', { receiptId: preview.receiptId }), { code: 'PROFILE_SHARE_PREVIEW_EXPIRED' });
  assert.equal(current.imports.length, 0);

  const fresh = fixture();
  const receipt = await fresh.desktop('preview', { link });
  fresh.afterConfirm(() => fresh.revoke());
  await assert.rejects(fresh.desktop('import', { receiptId: receipt.receiptId, vaultName: 'Friend' }), { code: 'UNAVAILABLE' });
  assert.equal(fresh.imports.length, 0);
  assert.equal(fresh.calls.length, 3);
});
