'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { exportProfile } = require('../src/meta-profile');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { SCHEMA, readPackageDocument } = require('../src/profile-package');
const { MARKET_DRAFT_SCHEMA, createMarketDraft } = require('../src/profile-package-market');

function portableBot(id, name, overrides = {}) {
  return {
    id,
    name,
    persona: '请完成成员负责的工作。',
    model: '',
    providerId: 'team_model',
    harness: 'dsh',
    avatar: 'pal-peek',
    color: '#7aa2f7',
    skills: [{ id: 'review_notes', name: '复核', desc: '核对记录和结果。' }],
    ...overrides,
  };
}

function workspace(id, name, leaderBotId, members) {
  return {
    id,
    name,
    leaderBotId,
    members,
    profile: { ...defaultProfile(name), goal: '按工作分工完成计划。', roles: [
      { id: 'reader', name: '审阅', instructions: '核对两份记录。' },
    ] },
    bindings: leaderBotId ? { reader: leaderBotId } : {},
  };
}

function profilePackage(bots, workspaces) {
  const profile = exportProfile({
    bots,
    shared: { skills: [{ id: 'team_notes', name: '项目约定', desc: '记录项目问题。' }] },
  }, { profiles: [{ id: 'team_model', name: '团队模型', baseUrl: '', model: 'gpt-4.1-mini' }] });
  return {
    schema: SCHEMA,
    scope: 'custom',
    profile,
    workspaces,
    requirements: [{ kind: 'executor', id: 'dsh' }],
  };
}

test('market draft wraps the same profile and emits validated templates and space bundles', async () => {
  const shared = portableBot('shared_bot', '共用成员');
  const lead = portableBot('lead_bot', '协调成员');
  const config = profilePackage([shared, lead], [
    workspace('research', '研究空间', lead.id, [
      { botId: lead.id },
      { botId: shared.id, patch: { name: '研究审阅', persona: '复核研究结果。' } },
    ]),
    workspace('editing', '出版空间', shared.id, [{ botId: shared.id }]),
  ]);
  const before = structuredClone(config);
  const draft = await createMarketDraft(config);

  assert.equal(draft.schema, MARKET_DRAFT_SCHEMA);
  assert.deepEqual(config, before);
  const savedDraft = JSON.parse(JSON.stringify(draft));
  assert.deepEqual(savedDraft.profilePackage, before);
  assert.deepEqual(readPackageDocument(savedDraft), readPackageDocument(before));
  assert.deepEqual(draft.templates.map(entry => entry.botId), [shared.id, lead.id]);
  assert.deepEqual(draft.bundles.map(entry => entry.workspaceId), ['research', 'editing']);

  const [{ manifest: sharedTemplate }] = draft.templates;
  assert.equal(sharedTemplate.bot.model, 'gpt-4.1-mini');
  assert.deepEqual(sharedTemplate.bot.skills, [{ name: '复核', desc: '核对记录和结果。' }]);
  const [research, editing] = draft.bundles.map(entry => entry.manifest);
  assert.deepEqual(research.templates[1], {
    id: sharedTemplate.id,
    range: sharedTemplate.version,
    role: 'member',
    instanceName: '研究审阅',
  });
  assert.equal(editing.templates[0].id, sharedTemplate.id);
  assert.equal(editing.templates[0].role, 'lead');
  const awesome = await import('../vendor/awesome-bot-engine/src/manifest.mjs');
  const fleet = await import('../vendor/fleet-market/src/manifest.mjs');
  const manifests = [...draft.templates, ...draft.bundles].map(entry => entry.manifest);
  for (const manifest of manifests) {
    assert.deepEqual(manifest.permissions, { tools: false, screen: false, container: false, model: 'any' });
    assert.match(manifest.id, /^profile-draft\//);
    assert.equal(awesome.validateManifest(manifest).ok, true);
    assert.equal(fleet.validateManifest(manifest).ok, true);
  }
  for (const expected of ['METADATA_REQUIRED', 'REQUIREMENTS_REVIEW', 'SHARED_SKILLS_REVIEW', 'WORKSPACE_PROFILE']) {
    assert.ok(draft.notices.some(notice => notice.code === 'MARKET_DRAFT_' + expected));
  }
  assert.deepEqual(await createMarketDraft(config), draft);
});

test('market draft preserves selections with a missing lead or a template requiring edits', async () => {
  const ready = portableBot('ready', '成员');
  const needsPersona = portableBot('stub', '待填人设', { persona: '' });
  const config = profilePackage([ready, needsPersona], [
    workspace('without_lead', '待选负责人', null, [{ botId: ready.id }]),
    workspace('needs_template', '待补模板', ready.id, [{ botId: ready.id }, { botId: needsPersona.id }]),
  ]);

  const draft = await createMarketDraft(config);
  assert.deepEqual(draft.profilePackage, config);
  assert.deepEqual(draft.templates.map(entry => entry.botId), [ready.id]);
  assert.deepEqual(draft.bundles, []);
  const edit = draft.notices.find(notice => notice.code === 'MARKET_DRAFT_BOT_NEEDS_EDIT');
  assert.equal(edit.botId, needsPersona.id);
  assert.match(edit.details.join('\n'), /persona/);
  assert.ok(draft.notices.some(notice => notice.code === 'MARKET_DRAFT_WORKSPACE_LEADER_REQUIRED' &&
    notice.workspaceId === 'without_lead'));
  const missing = draft.notices.find(notice => notice.code === 'MARKET_DRAFT_WORKSPACE_TEMPLATES_REQUIRED');
  assert.equal(missing.workspaceId, 'needs_template');
  assert.deepEqual(missing.details, [needsPersona.id]);
});

test('a single Bot yields a standalone template and unsupported bundle fields produce diagnostics', async () => {
  const bot = portableBot('lead', '协调');
  const oneBot = await createMarketDraft(profilePackage([bot], []));
  assert.equal(oneBot.templates.length, 1);
  assert.deepEqual(oneBot.bundles, []);

  const longName = '完整工作空间'.repeat(9);
  const config = profilePackage([bot], [workspace('long_space', longName, bot.id, [{ botId: bot.id }])]);
  const draft = await createMarketDraft(config);
  assert.equal(draft.profilePackage.workspaces[0].name, longName);
  assert.deepEqual(draft.bundles, []);
  const edit = draft.notices.find(notice => notice.code === 'MARKET_DRAFT_WORKSPACE_NEEDS_EDIT');
  assert.equal(edit.workspaceId, 'long_space');
  assert.match(edit.details.join('\n'), /name/);
});
