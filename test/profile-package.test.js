'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const meta = require('../src/meta-profile');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { snapshotBotSettings } = require('../src/workspace-bot-instance');
const { catalog, project, previewPackage, readPackageDocument, isPackageDocument, MARKET_DRAFT_SCHEMA } = require('../src/profile-package');

function fixture() {
  const make = (id, name, providerId) => ({ id, name, providerId, model: 'owned-model', harness: 'dsh',
    color: '#1769a6', avatar: 'pal-peek', toolsEnabled: true, containerEnabled: true,
    persona: 'Read /Users/owner/PRIVATE_LOCAL\napi_key = PRIVATE_CREDENTIAL',
    messages: [{ text: 'PRIVATE_CHAT' }], files: [{ path: 'PRIVATE_FILE' }],
    memory: { profile: 'PRIVATE_MEMORY' }, channels: { telegram: { token: 'PRIVATE_CHANNEL' } }, skills: [] });
  const state = { bots: [make('main', 'Main', 'editor'), make('writer', 'Writer', ''),
    make('reviewer', 'Reviewer', 'editor'), make('other', 'Other', 'unselected')],
  primaryBotId: 'main', hiddenBotIds: ['other'], showProgress: false, shared: { skills: [{ id: 'basic', name: 'Basic', desc: '' }] } };
  state.bots[1].agent = { id: 'codex', transport: 'cli', accountId: 'PRIVATE_ACCOUNT' };
  const models = ['editor', 'default', 'space-model', 'unselected'].map(id =>
    ({ id, name: id, baseUrl: 'http://PRIVATE_ENDPOINT.invalid', apiKey: 'PRIVATE_KEY', model: 'owned-model' }));
  const spaces = [{ id: 'articles', name: 'Articles', leaderBotId: 'writer', memberBotIds: ['writer', 'reviewer'] },
    { id: 'reviews', name: 'Reviews', leaderBotId: 'reviewer', memberBotIds: ['reviewer', 'main'] }];
  const config = { profiles: models, activeProfileId: 'default' };
  return {
    state, config, spaces,
    readWorkspace: spaceId => ({
      profile: { ...defaultProfile(spaceId), dataRequirements: 'Read /Volumes/PRIVATE_ASSET\nThen check quality.',
        roles: [{ id: 'author', name: 'Author', instructions: '' }] },
      bindings: { author: spaceId === 'articles' ? 'writer' : 'reviewer' }
    }),
    readInstance: (spaceId, botId) => {
      const profile = snapshotBotSettings(state.bots.find(bot => bot.id === botId), { includeSkills: true });
      if (spaceId === 'reviews' && botId === 'reviewer') Object.assign(profile, { persona: 'Only review', providerId: 'space-model' });
      return { profile, execution: { kind: 'api' } };
    },
    readRequirements: botId => botId === 'reviewer' ? [{ kind: 'plugin', id: 'workbench-published', version: '1.0.0' }] : [],
    now: 123
  };
}

test('scoped selection deduplicates shared members and includes their model and executor dependencies', () => {
  const value = fixture();
  const selection = { scope: 'custom', spaceIds: ['articles', 'reviews'], botIds: [] };
  const output = project({ ...value, selection });
  assert.deepEqual(output.profile.bots.map(bot => bot.id), ['main', 'writer', 'reviewer']);
  assert.deepEqual(output.profile.profiles.map(model => model.id), ['editor', 'default', 'space-model']);
  assert.equal(output.profile.primaryBotId, null);
  assert.deepEqual(output.workspaces[0].bindings, { author: 'writer' });
  assert.deepEqual(output.workspaces[1].members[0], { botId: 'reviewer', patch: { persona: 'Only review', providerId: 'space-model' } });
  assert.deepEqual(output.requirements, [{ kind: 'executor', id: 'codex' }, { kind: 'plugin', id: 'workbench-published', version: '1.0.0' }]);
  assert.deepEqual(previewPackage(output).summary, { bots: 3, workspaces: 2, models: 3, requirements: 2, unboundRoles: 0 });
  assert.equal(catalog(value.state, value.spaces).workspaces[0].id, 'articles');
  assert.doesNotMatch(JSON.stringify(output), /PRIVATE_|filePath|accountId/);
});

test('custom selection supports excluding members and adding standalone templates', () => {
  const value = fixture();
  const selection = { scope: 'custom', spaceIds: ['articles'], botIds: ['other'], excludedBotIds: ['writer'] };
  const output = project({ ...value, selection });
  assert.deepEqual(output.profile.bots.map(bot => bot.id), ['reviewer', 'other']);
  assert.deepEqual(output.workspaces[0].members, [{ botId: 'reviewer' }]);
  assert.equal(output.workspaces[0].leaderBotId, null);
  assert.deepEqual(output.workspaces[0].bindings, {});
  assert.match(previewPackage(output).warnings[0], /1 个空间角色/);
  assert.throws(() => project({ ...value, selection: { ...selection, excludedBotIds: ['writer', 'reviewer'] } }), /至少需要保留/);
  assert.throws(() => project({ ...value, selection: { ...selection, spaceIds: ['removed'] } }), { code: 'PROFILE_SCOPE_CHANGED' });
});

test('Vault preserves profile preferences while one Bot has only its referenced model', () => {
  const value = fixture();
  const all = project({ ...value, selection: { scope: 'vault' } });
  assert.equal(all.profile.primaryBotId, 'main');
  assert.equal(all.profile.preferences.showProgress, false);
  assert.deepEqual(all.profile.preferences.hiddenBotIds, ['other']);
  assert.deepEqual(all.profile.shared.skills.map(skill => skill.id), ['basic']);
  assert.equal(all.workspaces.length, 2);
  const single = project({ ...value, selection: { scope: 'custom', botIds: ['reviewer'] } });
  assert.deepEqual(single.profile.profiles.map(model => model.id), ['editor']);
  assert.deepEqual(single.profile.shared.skills, []);
  assert.deepEqual(single.workspaces, []);
  assert.equal(meta.validateProfile(single.profile).ok, true);
  assert.equal(isPackageDocument(single.profile), false);
  const codexOnly = project({ ...value, selection: { scope: 'custom', botIds: ['writer'] } });
  assert.deepEqual(codexOnly.profile.bots.map(bot => [bot.id, bot.agent]), [['writer', null]]);
  assert.deepEqual(codexOnly.profile.preferences.hiddenBotIds, []);
  assert.ok(previewPackage(project({ ...value, selection: { scope: 'custom', botIds: ['other'] } }))
    .warnings.some(warning => warning.includes('隐藏空间')));
});

test('portable exports carry the visibility of new and previously used native executors after dropping bindings', () => {
  const input = fixture();
  delete input.state.hiddenBotIds;
  const [, codex, fresh, used] = input.state.bots;
  codex.messages = [];
  fresh.agent = { id: 'claude', transport: 'cli' };
  fresh.messages = [];
  used.agent = { id: 'pi', transport: 'cli' };
  const selection = { scope: 'custom', botIds: [fresh.id, used.id, codex.id] };
  const result = project({ ...input, selection });
  assert.deepEqual(result.profile.preferences.hiddenBotIds, [fresh.id]);
  assert.ok(result.profile.bots.every(bot => bot.agent === null));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CHAT/);
  const single = project({ ...input, selection: { scope: 'custom', botIds: [fresh.id] } });
  assert.equal(single.profile.primaryBotId, null);
  assert.deepEqual(single.profile.preferences.hiddenBotIds, [fresh.id]);
  input.state.hiddenBotIds = [];
  assert.deepEqual(project({ ...input, selection }).profile.preferences.hiddenBotIds, []);
});

test('omitted scope selectors are optional, while malformed selectors stop export', () => {
  const input = fixture();
  assert.equal(project({ ...input, selection: { scope: 'vault' } }).scope, 'vault');
  assert.throws(() => project({ ...input, selection: { scope: 'vault', spaceIds: null } }),
    { code: 'INVALID_PROFILE_PACKAGE' });
  const selection = { scope: 'custom', spaceIds: ['articles'] };
  for (const malformed of [false, 0, '']) {
    assert.throws(() => project({ ...input, selection: { ...selection, excludedBotIds: malformed } }),
      { code: 'INVALID_PROFILE_PACKAGE' });
  }
});

test('export preview explains model setup even for a standalone Bot with no other requirements', () => {
  const output = project({ ...fixture(), selection: { scope: 'custom', botIds: ['other'] } });
  const preview = previewPackage(output);
  assert.equal(preview.summary.models, 1);
  assert.equal(preview.summary.requirements, 0);
  assert.equal(output.profile.profiles[0].baseUrl, '');
  assert.match(preview.warnings.join('\n'), /模型.*接收端.*连接/);
});

test('standalone BOT preview contains role and skill descriptions without local access or chat state', () => {
  const input = fixture();
  const writer = input.state.bots[1];
  writer.title = 'Release editor';
  writer.tags = [{ type: 'role', label: 'Maintainer' }, { type: 'style', label: 'Concise' }];
  writer.persona = 'Verify release notes. Read /Users/owner/PRIVATE_REPO\napi_key = PRIVATE_CREDENTIAL';
  writer.skills = Array.from({ length: 7 }, (_, i) => ({ id: 'skill-' + i, name: 'Skill ' + i, desc: 'Fixture' }));
  const exported = project({ ...input, selection: { scope: 'custom', botIds: [writer.id] } });
  const parsed = readPackageDocument(JSON.parse(JSON.stringify(exported)));
  const { botRoles, executorRequirements } = previewPackage(parsed);
  assert.equal(botRoles.length, 1);
  const [role] = botRoles;
  assert.deepEqual(role.roles, ['Release editor', 'Maintainer']);
  assert.match(role.instructions, /^Verify release notes\./);
  assert.deepEqual(role.skills, writer.skills.slice(0, 5).map(skill => skill.name));
  assert.equal(role.moreSkills, 2);
  assert.equal(role.harness, 'dsh');
  assert.deepEqual(executorRequirements, ['codex']);
  assert.deepEqual(parsed.requirements, [{ kind: 'executor', id: 'codex' }]);
  assert.doesNotMatch(JSON.stringify({ parsed, botRoles }), /PRIVATE_|rootId|nativeSessionId/);
});

test('preview digest tracks configuration changes while ignoring only the export timestamp', () => {
  const value = fixture();
  const selection = { scope: 'custom', botIds: ['reviewer'] };
  const output = project({ ...value, selection });
  const hash = previewPackage(output).digest;
  assert.equal(previewPackage(project({ ...value, selection, now: 321 })).digest, hash);
  value.state.bots.find(bot => bot.id === 'reviewer').persona = 'a meaningful change';
  assert.notEqual(previewPackage(project({ ...value, selection })).digest, hash);
  assert.deepEqual(readPackageDocument({ schema: MARKET_DRAFT_SCHEMA, profilePackage: output }), output);
});

test('space-local skills and labels survive even when set to the same values as the Bot class', () => {
  const input = fixture();
  const reviewer = input.state.bots.find(bot => bot.id === 'reviewer');
  const skill = { id: 'review-check', name: 'Review', desc: 'Read the evidence' };
  reviewer.skills = [skill];
  reviewer.roleLabelOverrides = { member: { en: 'Reviewer' } };
  const readInstance = input.readInstance;
  input.readInstance = (spaceId, botId) => {
    const instance = readInstance(spaceId, botId);
    if (spaceId === 'reviews' && botId === reviewer.id) instance.profile.providerId = '';
    return instance;
  };
  input.config.activeProfileId = '';
  const output = project({ ...input, selection: { scope: 'custom', spaceIds: ['reviews'] } });
  const member = output.workspaces[0].members.find(item => item.botId === reviewer.id);
  assert.deepEqual(member.patch.skills, [skill]);
  assert.deepEqual(member.patch.roleLabelOverrides, reviewer.roleLabelOverrides);
  assert.equal(member.patch.providerId, output.profile.activeProfileId);
  assert.ok(output.profile.profiles.some(profile => profile.id === member.patch.providerId));
});

test('workspace member skills retain the full instance limit and text length', () => {
  const input = fixture();
  const source = input.readInstance;
  const skills = Array.from({ length: 32 }, (_, index) => ({
    id: 'skill_' + index, name: 'Workspace skill ' + index + ' with its full descriptive name',
    desc: 'An instance-specific instruction. '.repeat(32)
  }));
  input.readInstance = (spaceId, botId) => {
    const instance = source(spaceId, botId);
    if (botId === 'reviewer') instance.profile.skills = skills;
    return instance;
  };
  const output = project({ ...input, selection: { scope: 'custom', spaceIds: ['reviews'] } });
  assert.deepEqual(output.workspaces[0].members[0].patch.skills, skills);
});

test('incoming packages reject local activation, permission fields and open references', () => {
  const output = project({ ...fixture(), selection: { scope: 'vault' } });
  const bad = structuredClone(output);
  bad.profile.bots[0].toolsEnabled = true;
  assert.throws(() => readPackageDocument(bad), /含本机连接或权限/);
  const badSpace = structuredClone(output);
  badSpace.workspaces[0].members[0].patch = { toolsEnabled: true };
  assert.throws(() => readPackageDocument(badSpace), /无法识别/);
  badSpace.workspaces[0].members[0].patch = { providerId: 'missing' };
  assert.throws(() => readPackageDocument(badSpace), /包外的模型连接/);
  badSpace.workspaces[0].members[0].patch = { providerId: '' };
  assert.throws(() => readPackageDocument(badSpace), /包外的模型连接/);
});
