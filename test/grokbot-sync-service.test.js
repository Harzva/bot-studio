'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GrokBotSyncService } = require('../src/grokbot-sync-service');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-grok-sync-'));
const manifest = (description = '负责研究') => ({ version: '1.1.0', naming_standard: 'v4', bots: [
  { name: 'ResearchBot', title: 'Research Lead', description, section: 'Research', skills_refs: [] },
  { name: 'MissingHub', title: 'Missing Role', description: '远端声明', section: 'Research', skills_refs: [] }
], groups: [], sections: [], skills: [], routines: [] });

function fakeFetch(sequence) {
  return async url => {
    if (url.includes('/commits/')) {
      const sha = sequence.shift() || 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      return { ok: true, status: 200, json: async () => ({ sha, html_url: `https://github.com/Harzva/grokbot-fleet-config/commit/${sha}` }) };
    }
    return { ok: true, status: 200, json: async () => ({ content: Buffer.from(JSON.stringify(manifest(sequence.length ? '新职责' : '职责'))).toString('base64'), encoding: 'base64' }) };
  };
}

test('defaults to GrokBot manifest source and keeps first check read-only', async () => {
  const service = new GrokBotSyncService({ dir: tmp(), fetchImpl: fakeFetch(['a'.repeat(40)]), getBots: () => [{ id: 'r', name: 'ResearchBot', title: 'Old', persona: '旧', section: 'Research' }], intervalMs: 3600000 });
  const initial = service.statusSnapshot();
  assert.equal(initial.sources[0].url, 'https://github.com/Harzva/grokbot-fleet-config');
  assert.equal(initial.sources[0].path, 'fleet.manifest.json');
  const checked = await service.checkSource('grokbot-fleet-config');
  assert.equal(checked.state, 'ok');
  assert.equal(checked.pending, null);
  assert.equal(checked.lastSha, 'a'.repeat(40));
  service.close();
});

test('detects SHA changes with safe added/changed/missing summary and confirms explicitly', async () => {
  const applied = [];
  const service = new GrokBotSyncService({ dir: tmp(), fetchImpl: fakeFetch(['a'.repeat(40), 'b'.repeat(40)]),
    getBots: () => [{ id: 'r', name: 'ResearchBot', title: 'Old', persona: '旧', section: 'Research' }, { id: 'l', name: 'LocalBot' }],
    applyBundle: async payload => { applied.push(payload); return { ok: true, report: { updated: ['r'] } }; }, intervalMs: 3600000 });
  await service.checkSource('grokbot-fleet-config');
  const pending = await service.checkSource('grokbot-fleet-config');
  assert.equal(pending.state, 'pending_confirmation');
  assert.equal(pending.pending.sha, 'b'.repeat(40));
  assert.deepEqual(pending.pending.added, ['MissingHub']);
  assert.deepEqual(pending.pending.missing, ['LocalBot']);
  assert.deepEqual(pending.pending.changed, [{ name: 'ResearchBot', fields: ['title', 'persona'] }]);
  assert.equal(applied.length, 0);
  const result = await service.confirmChange({ id: 'grokbot-fleet-config', changeId: pending.pending.id, expectedSha: 'b'.repeat(40), confirmed: true });
  assert.equal(result.applied, true);
  assert.equal(applied[0].kind, 'manifest');
  assert.equal(service.statusSnapshot().sources[0].state, 'ok');
  service.close();
});

test('failed/private source is explicit and never auto-applies', async () => {
  const service = new GrokBotSyncService({ dir: tmp(), fetchImpl: async () => ({ ok: false, status: 404 }), intervalMs: 3600000 });
  const status = await service.checkSource('grokbot-fleet-config');
  assert.equal(status.state, 'error');
  assert.match(status.lastError, /GitHub/);
  service.close();
});

test('configure persists interval and enabled detect-only mode', async () => {
  const service = new GrokBotSyncService({ dir: tmp(), fetchImpl: fakeFetch(['c'.repeat(40)]), intervalMs: 3600000 });
  const result = service.configure({ action: 'set', id: 'grokbot-fleet-config', enabled: false, intervalMs: 900000, mode: 'detect-only' });
  assert.equal(result.autoApply, false);
  assert.equal(result.intervalMs, 900000);
  assert.equal(result.sources[0].enabled, false);
  service.close();
  const reopened = new GrokBotSyncService({ dir: service.dir, fetchImpl: fakeFetch(['d'.repeat(40)]), autoStartGrokBotSync: false });
  assert.equal(reopened.statusSnapshot().intervalMs, 900000);
  assert.equal(reopened.statusSnapshot().sources[0].enabled, false);
  reopened.close();
});
