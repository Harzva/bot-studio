'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { exportProfile } = require('../src/meta-profile');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { defaultProfile } = require('../src/workspace-meta-profile');
const { createProfilePackageImporter, initializePackageOrganization, installPackageWorkspaces } = require('../src/profile-package-import');
const { StudioVaults } = require('../src/studio-vaults');

function makePackage() {
  const profile = exportProfile({
    primaryBotId: 'writer',
    bots: [
      { id: 'writer', name: '编辑', persona: '基础编辑', providerId: 'model', color: '#546c98' },
      { id: 'reviewer', name: '审阅', persona: '基础审阅', providerId: 'model', color: '#7aa2f7' }
    ],
    shared: { skills: [{ id: 'edit', name: '编辑规范', desc: '先核对事实' }] }
  }, { profiles: [
    { id: 'model', name: '主模型', baseUrl: '', model: 'example-model' },
    { id: 'second', name: '空间模型', baseUrl: '', model: 'example-alternative' }
  ] });
  const spaceProfile = name => ({ ...defaultProfile(name), roles: [
    { id: 'lead', name: '主持', instructions: '整理稿件' },
    { id: 'review', name: '审核', instructions: '审校稿件' }
  ] });
  return { schema: 'botstudio.profile-package/1', scope: 'custom', profile,
    workspaces: [
      { id: 'drafts', name: '初稿空间', leaderBotId: 'writer', profile: spaceProfile('初稿空间'),
        members: [{ botId: 'writer', patch: { persona: '只写初稿', providerId: 'second' } }, { botId: 'reviewer' }],
        bindings: { lead: 'writer', review: 'reviewer' } },
      { id: 'polish', name: '润色空间', leaderBotId: null, profile: spaceProfile('润色空间'),
        members: [{ botId: 'writer', patch: { persona: '只做润色' } }],
        bindings: { lead: 'writer' } }
    ], requirements: [] };
}

function testDirectory(t, cleanup) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studio-profile-import-'));
  t.after(async () => {
    try { await cleanup?.(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

async function fixture(t) {
  const root = testDirectory(t, close);
  const state = {
    bots: [{ id: 'local', name: '我的主 Bot', providerId: 'second' }, { id: 'writer', name: '编辑', providerId: 'model' }],
    primaryBotId: 'local', activeId: 'local', shared: { files: ['kept-file'], skills: [{ id: 'edit', name: '既有技能', desc: '' }] }
  };
  const configData = { activeProfileId: 'model', profiles: [
    { id: 'model', name: '已有模型', baseUrl: '', apiKey: 'private-test-key' },
    { id: 'second', name: '已有空间模型', baseUrl: '', apiKey: '' }
  ] };
  let organization, writes = 0, organizationOpens = 0;
  const getOrganization = async () => {
    if (!organization) {
      organizationOpens++;
      organization = await openOrgWorkspaceService({
        home: path.join(root, 'org-workspaces'), getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId,
        runText: async () => assert.fail('unexpected model execution')
      });
    }
    return organization;
  };
  async function close() {
    await organization?.close();
    organization = null;
  }
  function importer(withOrganization = getOrganization, isIdle = () => true) {
    return createProfilePackageImporter({
      home: root, commit: (nextState, nextConfig) => {
        writes++;
        Object.assign(state, nextState);
        Object.assign(configData, nextConfig);
      },
      getState: () => state, getConfig: () => configData, getOrganization: withOrganization, isIdle
    });
  }
  return { root, state, configData, importer, getOrganization, close, writes: () => writes, opens: () => organizationOpens };
}

test('two spaces share one imported Bot and keep workspace-specific settings and role bindings', async t => {
  const f = await fixture(t), importer = f.importer(), content = makePackage();
  const preview = importer.preview(content);
  assert.equal(preview.report.counts.workspaces, 2);
  assert.equal(f.opens(), 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
  const outcome = await importer.apply({ previewToken: preview.previewToken });
  assert.equal(outcome.duplicate, false);
  assert.equal(f.writes(), 1);
  assert.equal(f.state.primaryBotId, 'local');
  assert.deepEqual(f.state.shared.files, ['kept-file']);
  assert.equal(f.configData.profiles.find(row => row.id === 'model').apiKey, 'private-test-key');
  const { botIdMap, providerIdMap, sharedSkillIdMap } = outcome.report;
  assert.notEqual(botIdMap.writer, 'writer');
  assert.notEqual(providerIdMap.second, 'second');
  assert.notEqual(sharedSkillIdMap.edit, 'edit');
  const owner = await f.getOrganization(), snapshot = owner.organizationSnapshot();
  for (const outcomeSpace of outcome.spaces) {
    const target = snapshot.spaces.find(space => space.id === outcomeSpace.id);
    assert.equal(target.leaderBotId, botIdMap.writer);
    assert.equal(owner.profile({ spaceId: target.id }).bindings.lead, botIdMap.writer);
    const instance = owner.instance({ spaceId: target.id, botId: botIdMap.writer });
    assert.equal(instance.profile.persona, target.name === '初稿空间' ? '只写初稿' : '只做润色');
    assert.equal(instance.profile.providerId, target.name === '初稿空间' ? providerIdMap.second : providerIdMap.model);
    assert.equal(instance.profile.toolsEnabled, false);
    assert.equal(instance.profile.containerEnabled, false);
  }
  assert.equal(f.state.bots.filter(bot => bot.id === botIdMap.writer).length, 1);
  assert.equal(f.state.bots.filter(bot => bot.id === botIdMap.reviewer).length, 1);
  const ledger = fs.readdirSync(path.join(f.root, 'profile-package-imports'));
  assert.equal(ledger.length, 1);
  assert.ok(!fs.readFileSync(path.join(f.root, 'profile-package-imports', ledger[0]), 'utf8').includes('private-test-key'));
  const anotherExport = makePackage();
  anotherExport.profile.exportedAt++;
  const repeatedImport = f.importer(), repeatedPreview = repeatedImport.preview(anotherExport);
  assert.equal(repeatedPreview.duplicate, true);
  const repeated = await repeatedImport.apply({ previewToken: repeatedPreview.previewToken });
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.spaces, outcome.spaces);
  assert.equal(f.writes(), 1);
});

test('scoped import applies visibility only to newly imported Bots and duplicate preserves user reveal', async t => {
  const f = await fixture(t), content = makePackage();
  content.profile.primaryBotId = null;
  content.profile.preferences.hiddenBotIds = ['writer'];
  f.state.hiddenBotIds = ['writer'];
  const importer = f.importer();
  const first = await importer.apply({ previewToken: importer.preview(content).previewToken });
  const newId = first.report.botIdMap.writer;
  assert.notEqual(newId, 'writer');
  assert.deepEqual(first.report.importedHiddenBotIds, [newId]);
  assert.deepEqual(f.state.hiddenBotIds, ['writer', newId]);
  f.state.hiddenBotIds = ['writer'];
  const restarter = f.importer();
  const repeated = await restarter.apply({ previewToken: restarter.preview(content).previewToken });
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(f.state.hiddenBotIds, ['writer']);
});

test('same link reuses its local copy and distinct links or authorities create independent copies', async t => {
  const f = await fixture(t), content = makePackage();
  content.profile.primaryBotId = null;
  const profileSource = { shareId: randomUUID(), publisherName: '测试发布者', authority: 'https://accounts.example.test/' };
  const apply = async source => {
    const importer = f.importer();
    const preview = importer.preview(content, { profileSource: source });
    return importer.apply({ previewToken: preview.previewToken });
  };
  const before = structuredClone(content);
  const first = await apply(profileSource);
  const firstBot = f.state.bots.find(bot => bot.id === first.report.botIdMap.writer);
  assert.deepEqual(firstBot.profileSource, { ...profileSource, authority: 'https://accounts.example.test', importedAt: firstBot.profileSource.importedAt });
  assert.ok(Number.isSafeInteger(firstBot.profileSource.importedAt) && firstBot.profileSource.importedAt > 0);
  assert.ok(f.state.bots.filter(bot => ['local', 'writer'].includes(bot.id)).every(bot => !bot.profileSource));
  assert.deepEqual(content, before);
  firstBot.name = '本地自定义名称';
  firstBot.persona = '接收者已修改';
  const originalSource = structuredClone(firstBot.profileSource);
  const repeated = await apply({ ...profileSource, authority: 'https://accounts.example.test', publisherName: '发布者已改显示名' });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.report.botIdMap.writer, firstBot.id);
  assert.equal(f.writes(), 1);
  const second = await apply({ ...profileSource, shareId: randomUUID() });
  const third = await apply({ ...profileSource, authority: 'https://different.example.test/account' });
  const file = await apply(undefined);
  assert.equal(new Set([first, second, third, file].map(result => result.report.botIdMap.writer)).size, 4);
  assert.equal(f.writes(), 4);
  const edited = f.state.bots.find(bot => bot.id === firstBot.id);
  assert.equal(edited.name, '本地自定义名称');
  assert.equal(edited.persona, '接收者已修改');
  assert.deepEqual(edited.profileSource, originalSource);
  assert.equal(f.state.bots.find(bot => bot.id === file.report.botIdMap.writer).profileSource, undefined);
  assert.throws(() => f.importer().preview(content, { profileSource: { ...profileSource, token: 'test' } }),
    { code: 'PROFILE_SHARE_SOURCE_INVALID' });
  assert.throws(() => f.importer().preview(content, { profileSource: { ...profileSource, authority: profileSource.authority + '#token=test' } }),
    { code: 'PROFILE_SHARE_SOURCE_INVALID' });
});

test('stale or cancelled preview does not open an organization or write a ledger', async t => {
  const f = await fixture(t), importer = f.importer();
  const preview = importer.preview(makePackage());
  assert.deepEqual(fs.readdirSync(f.root), []);
  f.state.activeId = 'writer';
  await assert.rejects(importer.apply({ previewToken: preview.previewToken }), { code: 'PROFILE_PACKAGE_IMPORT_STALE' });
  assert.equal(f.writes(), 0);
  assert.equal(f.opens(), 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('reviewing a completed import receipt does not require an idle Vault', async t => {
  const f = await fixture(t), content = makePackage();
  const original = f.importer();
  const first = await original.apply({ previewToken: original.preview(content).previewToken });
  const ledgerDir = path.join(f.root, 'profile-package-imports');
  const [receipt] = fs.readdirSync(ledgerDir);
  const before = fs.readFileSync(path.join(ledgerDir, receipt), 'utf8');
  const busy = f.importer(() => assert.fail('receipt review must not open organization'), () => false);
  const preview = busy.preview(content);
  assert.equal(preview.duplicate, true);
  const repeated = await busy.apply({ previewToken: preview.previewToken });
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.report.botIdMap, first.report.botIdMap);
  assert.deepEqual(repeated.spaces, first.spaces);
  assert.equal(f.writes(), 1);
  assert.equal(fs.readFileSync(path.join(ledgerDir, receipt), 'utf8'), before);
});

test('new and interrupted imports still require an idle Vault', async t => {
  const f = await fixture(t), content = makePackage();
  const busy = f.importer(() => assert.fail('busy import must not open organization'), () => false);
  const next = busy.preview(content);
  await assert.rejects(busy.apply({ previewToken: next.previewToken }), { code: 'PROFILE_PACKAGE_IMPORT_BUSY' });
  assert.equal(f.writes(), 0);
  assert.deepEqual(fs.readdirSync(f.root), []);

  const interrupted = f.importer(async () => ({
    ...await f.getOrganization(),
    createSpace() { throw new Error('fixture workspace write interrupted'); }
  }));
  await assert.rejects(interrupted.apply({ previewToken: interrupted.preview(content).previewToken }), /fixture workspace write interrupted/);
  const resume = busy.preview(content);
  assert.equal(resume.resuming, true);
  const ledgerDir = path.join(f.root, 'profile-package-imports');
  const [receipt] = fs.readdirSync(ledgerDir);
  const before = fs.readFileSync(path.join(ledgerDir, receipt), 'utf8');
  await assert.rejects(busy.apply({ previewToken: resume.previewToken }), { code: 'PROFILE_PACKAGE_IMPORT_BUSY' });
  assert.equal(f.writes(), 1);
  assert.equal(fs.readFileSync(path.join(ledgerDir, receipt), 'utf8'), before);
});

test('an imported workspace patch cannot fall back to the receiving model connection', () => {
  const [space] = makePackage().workspaces;
  space.members[0].patch.providerId = '';
  assert.throws(() => installPackageWorkspaces({
    organization: {}, workspaces: [space], botIdMap: { writer: 'writer', reviewer: 'reviewer' },
    providerIdMap: { model: 'model' }, requestId: 'fixture'
  }), { code: 'PROFILE_PACKAGE_RECOVERY_REQUIRED' });
});

test('rerunning a confirmed package after an interrupted workspace write resumes exact mappings', async t => {
  const f = await fixture(t), content = makePackage();
  const crashingImporter = f.importer(async () => {
    const service = await f.getOrganization();
    return { ...service, saveInstance(input) {
      service.saveInstance(input);
      throw new Error('fixture interruption after confirmed instance write');
    } };
  });
  const first = crashingImporter.preview(content);
  await assert.rejects(crashingImporter.apply({ previewToken: first.previewToken }), /fixture interruption/);
  assert.equal(f.writes(), 1);
  assert.equal((await f.getOrganization()).organizationSnapshot().spaces.length, 1);
  await f.close();
  f.state.activeId = 'writer';
  const resumed = f.importer(), second = resumed.preview(content);
  assert.equal(second.resuming, true);
  const outcome = await resumed.apply({ previewToken: second.previewToken });
  assert.equal(f.writes(), 1);
  assert.equal(f.state.activeId, 'writer');
  assert.equal(outcome.spaces.length, 2);
  const owner = await f.getOrganization();
  assert.equal(owner.instance({ spaceId: outcome.spaces[0].id, botId: outcome.report.botIdMap.writer }).revision, 2);
  assert.equal(owner.organizationSnapshot().spaces.length, 2);
});

test('recovery preserves a workspace member configuration changed since the interruption', async t => {
  const f = await fixture(t), content = makePackage();
  const crashing = f.importer(async () => {
    const service = await f.getOrganization();
    return { ...service, saveInstance(input) {
      service.saveInstance(input);
      throw new Error('fixture interruption after confirmed instance write');
    } };
  });
  const first = crashing.preview(content);
  await assert.rejects(crashing.apply({ previewToken: first.previewToken }), /fixture interruption/);
  const owner = await f.getOrganization(), spaceId = owner.organizationSnapshot().spaces[0].id;
  const botId = first.report.botIdMap.writer;
  owner.saveInstance({ spaceId, botId, expectedRevision: 2, patch: { persona: '接收方的新设置' } });
  const resumed = f.importer(), second = resumed.preview(content);
  await assert.rejects(resumed.apply({ previewToken: second.previewToken }), { code: 'PROFILE_PACKAGE_RECOVERY_REQUIRED' });
  assert.equal(owner.instance({ spaceId, botId }).profile.persona, '接收方的新设置');
  assert.equal(owner.organizationSnapshot().spaces.length, 1);
  assert.equal(f.writes(), 1);
});

test('recovery keeps edits to an already receipted workspace and completes the remaining workspace', async t => {
  const f = await fixture(t), content = makePackage();
  const crashing = f.importer(async () => {
    const service = await f.getOrganization();
    return { ...service, createSpace(input) {
      if (input.name === content.workspaces[1].name) throw new Error('fixture interruption before second workspace');
      return service.createSpace(input);
    } };
  });
  const first = crashing.preview(content);
  await assert.rejects(crashing.apply({ previewToken: first.previewToken }), /fixture interruption/);
  const owner = await f.getOrganization(), spaceId = owner.organizationSnapshot().spaces[0].id;
  const botId = first.report.botIdMap.writer;
  owner.saveInstance({ spaceId, botId, expectedRevision: 2, patch: { persona: '已导入空间中的本地编辑' } });
  await f.close();

  const resumed = f.importer(), second = resumed.preview(content);
  assert.equal(second.resuming, true);
  const outcome = await resumed.apply({ previewToken: second.previewToken });
  const reopened = await f.getOrganization();
  assert.equal(outcome.spaces[0].id, spaceId);
  assert.equal(reopened.instance({ spaceId, botId }).profile.persona, '已导入空间中的本地编辑');
  assert.equal(reopened.organizationSnapshot().spaces.length, 2);
  assert.equal(f.writes(), 1);
});

test('another package cannot advertise an available import while a confirmed import is pending', async t => {
  const f = await fixture(t), content = makePackage();
  const crashing = f.importer(async () => {
    const service = await f.getOrganization();
    return { ...service, createSpace() { throw new Error('fixture interruption before workspace creation'); } };
  });
  const first = crashing.preview(content);
  await assert.rejects(crashing.apply({ previewToken: first.previewToken }), /fixture interruption/);
  const another = structuredClone(content);
  another.profile.bots[0].persona = '另一份独立配置';
  const importer = f.importer();
  assert.throws(() => importer.preview(another), { code: 'PROFILE_PACKAGE_RECOVERY_REQUIRED' });
  assert.equal(f.writes(), 1);
  const resume = importer.preview(content);
  assert.equal(resume.resuming, true);
  assert.equal((await importer.apply({ previewToken: resume.previewToken })).ok, true);
  assert.equal(f.writes(), 1);
});

test('fresh Vault publishes only after its mapped space configuration is initialized', async t => {
  const root = testDirectory(t);
  const source = path.join(root, 'source'), dataDir = path.join(source, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(source, 'home'), { mode: 0o700 });
  fs.writeFileSync(path.join(source, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'source', name: '源库' }), { mode: 0o600 });
  const vaults = new StudioVaults({ dataDir });
  const content = makePackage();
  const before = vaults.list().items.map(item => item.vaultId);
  await assert.rejects(vaults.create('不完整库', content.profile, { initializeOrganization(input) {
    assert.equal(fs.existsSync(path.join(path.dirname(input.dataDir), 'vault.json')), false);
    throw new Error('fixture organization initialization failure');
  } }), /fixture organization/);
  assert.deepEqual(vaults.list().items.map(item => item.vaultId), before);
  const created = await vaults.create('完整库', content.profile, { async initializeOrganization(input) {
    assert.equal(fs.existsSync(path.join(path.dirname(input.dataDir), 'vault.json')), false);
    const spaces = await initializePackageOrganization({ ...input, workspaces: content.workspaces });
    assert.equal(spaces.length, 2);
  } });
  const newDir = path.join(root, created.vaultId, 'data');
  const state = JSON.parse(fs.readFileSync(path.join(newDir, 'bots.json'), 'utf8'));
  const owner = await openOrgWorkspaceService({
    home: path.join(newDir, 'org-workspaces'), getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId,
    runText: async () => assert.fail('unexpected model execution')
  });
  try {
    const installed = owner.organizationSnapshot().spaces;
    assert.equal(installed.length, 2);
    assert.equal(state.primaryBotId, 'writer');
    assert.equal(owner.profile({ spaceId: installed[0].id }).bindings.review, 'reviewer');
  } finally {
    await owner.close();
  }
  assert.ok(vaults.list().items.some(item => item.vaultId === created.vaultId));
});

test('fresh Vault preserves shared Bot provenance and its completed receipt before publishing', async t => {
  const root = testDirectory(t);
  const source = path.join(root, 'source');
  const dataDir = path.join(source, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(source, 'home'), { mode: 0o700 });
  fs.writeFileSync(path.join(source, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'source', name: '源库' }), { mode: 0o600 });
  const vaults = new StudioVaults({ dataDir });
  const content = makePackage();
  content.profile.primaryBotId = null;
  const profileSource = { shareId: randomUUID(), publisherName: '示例发布者', authority: 'https://accounts.example.test/account' };
  const created = await vaults.create('共享配置库', content.profile, { profilePackage: content, profileSource,
    initializeOrganization: input => initializePackageOrganization({ ...input, workspaces: content.workspaces }) });
  const newDir = path.join(root, created.vaultId, 'data');
  const state = JSON.parse(fs.readFileSync(path.join(newDir, 'bots.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(newDir, 'config.json'), 'utf8'));
  assert.equal(state.bots.length, 2);
  assert.ok(state.bots.every(bot => bot.profileSource.shareId === profileSource.shareId &&
    bot.profileSource.publisherName === profileSource.publisherName && Number.isSafeInteger(bot.profileSource.importedAt)));
  const importer = createProfilePackageImporter({ home: newDir, getState: () => state, getConfig: () => config, isIdle: () => true,
    commit: () => assert.fail('an already imported share must not write again'), getOrganization: () => assert.fail('duplicate') });
  const preview = importer.preview(content, { profileSource });
  assert.equal(preview.duplicate, true);
  const duplicate = await importer.apply({ previewToken: preview.previewToken });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.spaces.length, 2);
  assert.equal(duplicate.report.botIdMap.writer, 'writer');
});
