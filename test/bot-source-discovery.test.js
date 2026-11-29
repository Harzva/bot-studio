'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BotSourceDiscovery, STATUS, projectDiscoveredBotSourcesForReport } = require('../src/bot-source-discovery');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-source-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('discovers only explicit source manifests and projects safe portable fields', t => {
  const home = fixture(t);
  const root = path.join(home, '.grokbot');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'bots.json'), JSON.stringify({ bots: [{ id: 'g1', name: 'Grok helper', persona: 'Do useful work', apiKey: 'do-not-export' }] }));
  fs.mkdirSync(path.join(home, 'random')); fs.writeFileSync(path.join(home, 'random', 'bots.json'), JSON.stringify({ bots: [{ id: 'ignored' }] }));
  const service = new BotSourceDiscovery({ home, getState: () => ({ bots: [] }), now: () => 100 });
  const result = service.snapshot();
  const grok = result.sources.find(row => row.id === 'grokbot');
  assert.equal(grok.status, STATUS.AVAILABLE);
  assert.equal(grok.candidates.length, 1);
  assert.equal(grok.candidates[0].name, 'Grok helper');
  assert.equal(grok.candidates[0].profile.persona, 'Do useful work');
  assert.equal(Object.hasOwn(grok.candidates[0], 'apiKey'), false);
  assert.equal(result.generatedAt, 100);
  assert.equal(result.sources.find(row => row.id === 'muse').status, STATUS.NOT_DETECTED);
});

test('reports unsupported source when an allowlisted root exists without a supported manifest', t => {
  const home = fixture(t);
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'Muse'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Library', 'Application Support', 'Muse', 'secrets.db'), 'opaque');
  const row = new BotSourceDiscovery({ home }).snapshot().sources.find(value => value.id === 'muse');
  assert.equal(row.status, STATUS.UNSUPPORTED);
  assert.deepEqual(row.candidates, []);
});

test('portable import request never includes source paths or credentials', t => {
  const home = fixture(t);
  const root = path.join(home, '.openbot'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({ id: 'o1', name: 'Open helper', model: 'fixture', command: '/private/bin', token: 'secret' }));
  const service = new BotSourceDiscovery({ home });
  const source = service.snapshot().sources.find(value => value.id === 'openbot');
  const request = service.importRequest('openbot', source.candidates[0].id);
  assert.equal(request.request.executorId, 'auto');
  assert.equal(request.request.name, 'Open helper');
  assert.equal(Object.hasOwn(request.request, 'command'), false);
  assert.equal(Object.hasOwn(request.request, 'token'), false);
  assert.equal(Object.hasOwn(request, 'root'), false);
});

test('marks a source imported only for BOTs carrying the matching origin', t => {
  const home = fixture(t);
  const root = path.join(home, '.openmanusbot'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'bot.json'), JSON.stringify({ id: 'm1', name: 'Manus helper' }));
  const state = { bots: [{ id: 'local', name: 'Manus helper', externalSource: { sourceId: 'openmanusbot', candidateId: 'm1' } }] };
  const row = new BotSourceDiscovery({ home, getState: () => state }).snapshot().sources.find(value => value.id === 'openmanusbot');
  assert.equal(row.status, STATUS.IMPORTED);
  assert.equal(row.importedCount, 1);
});

test('ignores a manifest symlink that resolves outside the explicitly allowlisted root', t => {
  const home = fixture(t);
  const root = path.join(home, '.muse'); fs.mkdirSync(root);
  const outside = path.join(home, 'outside.json'); fs.writeFileSync(outside, JSON.stringify({ id: 'escape', name: 'Escaped' }));
  fs.symlinkSync(outside, path.join(root, 'manifest.json'));
  const row = new BotSourceDiscovery({ home }).snapshot().sources.find(value => value.id === 'muse');
  assert.equal(row.status, STATUS.UNSUPPORTED);
  assert.deepEqual(row.candidates, []);
});

test('aggregates multiple roots and Bot Studio Vaults without short-circuiting or double-counting within a vault', t => {
  const home = fixture(t);
  // First root ~/.openbot exists with only non-bot integrations/ subdir (must NOT short-circuit!)
  fs.mkdirSync(path.join(home, '.openbot', 'integrations'), { recursive: true });

  // Main OpenBot root has bots.json + connection-profile config.json (must NOT become fake BOTs)
  const mainRoot = path.join(home, 'Library', 'Application Support', 'OpenBot');
  fs.mkdirSync(mainRoot, { recursive: true });
  fs.writeFileSync(path.join(mainRoot, 'bots.json'), JSON.stringify({
    bots: [{
      id: 'b-shared',
      name: '共享助手',
      avatar: 'pal-watermelon',
      executorId: 'codex',
      model: 'gpt-5',
      skills: ['s1', 's2', 's3'],
      persona: 'Handle tasks safely sk-secret1234567890abcdef at /Users/alice/private',
    }],
  }));
  fs.writeFileSync(path.join(mainRoot, 'config.json'), JSON.stringify({
    profiles: [{ id: 'conn-1', name: 'OpenAI Proxy', baseUrl: 'https://api.example.com', apiKey: 'sk-proxy1234567890abcdef', model: 'gpt-5' }],
  }));

  // Bot Studio Vaults with same BOT id/name in a separate vault + fallback Meta Profile in same vault
  const vaultsDir = path.join(home, 'Library', 'Application Support', 'Bot Studio Vaults');
  const engVault = path.join(vaultsDir, 'engineering');
  fs.mkdirSync(path.join(engVault, 'data'), { recursive: true });
  fs.writeFileSync(path.join(engVault, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'engineering', name: '工程运维' }));
  fs.writeFileSync(path.join(engVault, 'data', 'bots.json'), JSON.stringify({
    bots: [
      { id: 'b-shared', name: '共享助手', avatar: 'studio-t1', skills: ['code'] },
      { id: 'b-ops', name: '运维专员', avatar: 'studio-t2' },
    ],
  }));
  // Same vault fallback Meta Profile must NOT double-count when data/bots.json succeeded
  fs.writeFileSync(path.join(engVault, 'Bot Studio Meta Profile.json'), JSON.stringify({
    profiles: [{ id: 'fallback-ignored', name: 'Should Not Double Count' }],
  }));

  // Vault with only Bot Studio Meta Profile.json
  const resVault = path.join(vaultsDir, 'research');
  fs.mkdirSync(resVault, { recursive: true });
  fs.writeFileSync(path.join(resVault, 'vault.json'), JSON.stringify({ vaultId: 'research', name: '研究内容' }));
  fs.writeFileSync(path.join(resVault, 'Bot Studio Meta Profile.json'), JSON.stringify({
    profiles: [{ id: 'b-paper', name: '科研助手', description: 'Literature review' }],
  }));

  // Symlinked vault escape must be ignored
  const outsideVault = path.join(home, 'outside-vault');
  fs.mkdirSync(outsideVault, { recursive: true });
  fs.writeFileSync(path.join(outsideVault, 'bots.json'), JSON.stringify({ bots: [{ id: 'evil', name: 'Evil' }] }));
  fs.symlinkSync(outsideVault, path.join(vaultsDir, 'escaped'));

  const snap = new BotSourceDiscovery({ home, now: () => 42 }).snapshot();
  const openbot = snap.sources.find(s => s.id === 'openbot');
  assert.equal(openbot.status, STATUS.AVAILABLE);
  assert.equal(openbot.candidates.length, 4);
  assert.equal(openbot.vaults.length, 3);
  assert.deepEqual(openbot.vaults.map(v => [v.name, v.count]), [
    ['Bot Studio 主资料库', 1],
    ['资料库 · 工程运维', 2],
    ['资料库 · 研究内容', 1],
  ]);

  const sharedCands = openbot.candidates.filter(c => c.id === 'b-shared');
  assert.equal(sharedCands.length, 2);
  assert.equal(sharedCands[0].skillCount, 3);
  assert.equal(sharedCands[0].avatar, 'pal-watermelon');
  assert.doesNotMatch(sharedCands[0].description, /sk-secret|\/Users\/alice/);

  const reportProj = projectDiscoveredBotSourcesForReport(snap);
  assert.equal(reportProj.generatedAt, 42);
  assert.equal(reportProj.counts.candidates, 4);
  const projOpenbot = reportProj.sources.find(s => s.id === 'openbot');
  assert.equal(Object.hasOwn(projOpenbot, 'root'), false);
  assert.equal(Object.hasOwn(projOpenbot, 'roots'), false);
  assert.equal(Object.hasOwn(projOpenbot, 'files'), false);
  assert.equal(Object.hasOwn(projOpenbot.candidates[0], 'profile'), false);
  assert.equal(JSON.stringify(reportProj).includes(home), false);
});

test('detects GrokBot desktop status without reading secrets, plus Hermes SOUL.md, TeamBot, and WeChatBot', t => {
  const home = fixture(t);

  // GrokBot: ~/.grokbot has settings.json, Application Support/Grok Bot has desktop-status.json + sand-secrets.json
  fs.mkdirSync(path.join(home, '.grokbot'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grokbot', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  const grokApp = path.join(home, 'Library', 'Application Support', 'Grok Bot');
  fs.mkdirSync(grokApp, { recursive: true });
  fs.writeFileSync(path.join(grokApp, 'desktop-status.json'), JSON.stringify({ appVersion: '1.3.0', signedIn: true }));
  fs.writeFileSync(path.join(grokApp, 'sand-secrets.json'), JSON.stringify({ token: 'SUPER_SECRET_DO_NOT_READ' }));

  // Hermes with SOUL.md
  fs.mkdirSync(path.join(home, '.hermes'), { recursive: true });
  fs.writeFileSync(path.join(home, '.hermes', 'SOUL.md'), '# Hermes Persona\nConcise technical assistant.\n');

  // TeamBot & WeChatBot directories
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'team-bot'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'WeChatBot'), { recursive: true });

  const snap = new BotSourceDiscovery({ home }).snapshot();
  const grok = snap.sources.find(s => s.id === 'grokbot');
  assert.equal(grok.status, STATUS.UNSUPPORTED);
  assert.equal(grok.appVersion, '1.3.0');
  assert.equal(grok.signedIn, true);
  assert.match(grok.note, /v1\.3\.0.*已登录/);
  assert.equal(JSON.stringify(snap).includes('SUPER_SECRET_DO_NOT_READ'), false);

  const hermes = snap.sources.find(s => s.id === 'hermes');
  assert.equal(hermes.status, STATUS.AVAILABLE);
  assert.equal(hermes.candidates.length, 1);
  assert.equal(hermes.candidates[0].name, 'Hermes');
  assert.match(hermes.candidates[0].description, /Concise technical assistant/);

  assert.equal(snap.sources.find(s => s.id === 'teambot').status, STATUS.UNSUPPORTED);
  assert.equal(snap.sources.find(s => s.id === 'wechatbot').status, STATUS.UNSUPPORTED);

  const projected = projectDiscoveredBotSourcesForReport(snap);
  assert.equal(projected.counts.detected, 4);
  assert.equal(projected.counts.candidates, 1);
});
