'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { planImport } = require('./meta-profile');
const { normalizeHiddenBotIds } = require('./bot-scope');
const { normalizeBotSettings } = require('./workspace-bot-instance');
const { validBotId } = require('./persistence');
const { clone, fail, hash, read, safe, write } = require('./workspace-plan-files');
const { serviceUrl } = require('./platform-account-client');
const { redactSecrets } = require('./agent-memory-migration');

const IMPORT_SCHEMA = 'botstudio.profile-package-import/1';
const IMPORT_DIRECTORY = 'profile-package-imports';
const BATCH_FILE = /^[a-f0-9]{64}\.json$/;
const REQUEST_ID = /^profile_import_[a-f0-9]{32}$/;
const RECOVERY = 'PROFILE_PACKAGE_RECOVERY_REQUIRED';
const STALE = 'PROFILE_PACKAGE_IMPORT_STALE';
const SHARE_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function normalizeProfileSource(value) {
  if (value === undefined) return null;
  const invalid = () => fail('PROFILE_SHARE_SOURCE_INVALID', '配置分享的来源信息无法核验。');
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== 3 ||
      !['shareId', 'publisherName', 'authority'].every(key => Object.hasOwn(value, key))) invalid();
  const { shareId, publisherName, authority } = value;
  if (typeof shareId !== 'string' || !SHARE_ID.test(shareId) || typeof publisherName !== 'string' || !publisherName.trim() ||
      [...publisherName].length > 80 || /[\p{Cc}\p{Cf}\p{Cs}]|\S+@\S+\.\S+|\/(?:Users|Volumes|home|private\/var)\//iu.test(publisherName) ||
      redactSecrets(publisherName).text !== publisherName || typeof authority !== 'string' || authority.length > 2048) invalid();
  let normalizedAuthority;
  try { normalizedAuthority = serviceUrl(authority); }
  catch { invalid(); }
  return { shareId, publisherName: publisherName.normalize('NFC').trim(), authority: normalizedAuthority };
}

function tagProfileSource(bots, profileSource) {
  if (!profileSource) return bots;
  const importedAt = Date.now();
  return bots.map(bot => ({ ...bot, profileSource: { ...profileSource, importedAt } }));
}

function importDigest(content, profileSource) {
  const { source, appVersion, exportedAt, ...profile } = content.profile;
  const digest = hash({ ...content, profile });
  return profileSource ? hash([profileSource.authority, profileSource.shareId, digest]) : digest;
}

function guardPath(home, dir) {
  if (path.resolve(home) !== fs.realpathSync(home)) fail(RECOVERY, '目标资料库路径无法核验。');
  return safe(dir, true);
}

function loadBatch(file, digest) {
  const envelope = read(file, null);
  if (envelope === null) return null;
  const { schema, checksum, batch } = envelope;
  if (schema !== IMPORT_SCHEMA || !batch || checksum !== hash(batch) || batch.digest !== digest ||
      !REQUEST_ID.test(batch.requestId || '') || !['pending', 'complete'].includes(batch.status) ||
      !Array.isArray(batch.spaces) || !batch.report?.counts || (batch.status === 'pending' &&
        (typeof batch.configurationCommitted !== 'boolean' || !validBotId(batch.primaryBotId) ||
          !Array.isArray(batch.bots) || !Array.isArray(batch.profiles) || !Array.isArray(batch.skills)))) {
    fail(RECOVERY, 'Profile 导入记录无法核验，请保留资料并检查恢复记录。');
  }
  return batch;
}

function saveBatch(file, batch) {
  write(file, { schema: IMPORT_SCHEMA, checksum: hash(batch), batch });
}

function seedProfileShareImport({ home, content, profileSource, report, spaces }) {
  const expected = new Map(content.workspaces.map(space => [space.id, space.name.trim()]));
  if (!Array.isArray(spaces) || spaces.length !== expected.size || spaces.some(space =>
    !space || !validBotId(space.id) || !expected.has(space.sourceId) || expected.get(space.sourceId) !== space.name) ||
    new Set(spaces.map(space => space.sourceId)).size !== expected.size) {
    fail(RECOVERY, '无法核对新资料库中的工作空间导入记录。');
  }
  const dir = path.join(home, IMPORT_DIRECTORY);
  if (guardPath(home, dir)) fail(RECOVERY, '新资料库已有 Profile 导入记录。');
  fs.mkdirSync(dir, { mode: 0o700 });
  const digest = importDigest(content, profileSource);
  saveBatch(path.join(dir, digest + '.json'), { digest, requestId: 'profile_import_' + randomUUID().replaceAll('-', ''),
    status: 'complete', report: { ...report, counts: { ...report.counts, workspaces: expected.size } },
    spaces: spaces.map(({ sourceId, id, name }) => ({ sourceId, id, name })) });
}

function selectMapped(map, key) {
  if (!Object.hasOwn(map, key) || !validBotId(map[key])) fail(RECOVERY, '配置包中的 Bot 或模型连接映射不完整。');
  return map[key];
}

function resolveWorkspace(workspace, botIdMap, providerIdMap, requestId) {
  const members = workspace.members.map(member => {
    let patch;
    if (member.patch) {
      patch = normalizeBotSettings(member.patch, { partial: true });
      if (patch.toolsEnabled || patch.containerEnabled) fail('PROFILE_PACKAGE_INVALID', '空间模板中的本机权限需要在接收端设置。');
      if (Object.hasOwn(patch, 'providerId')) patch.providerId = selectMapped(providerIdMap, patch.providerId);
      if (patch.roleLabelOverrides && !Object.keys(patch.roleLabelOverrides).length) delete patch.roleLabelOverrides;
    }
    return { botId: selectMapped(botIdMap, member.botId), patch };
  });
  if (!members.length) fail('PROFILE_PACKAGE_EMPTY_SPACE', '工作空间至少需要一个随配置导入的成员。');
  const leaderBotId = workspace.leaderBotId ? selectMapped(botIdMap, workspace.leaderBotId) : members[0].botId;
  const bindings = Object.fromEntries(Object.entries(workspace.bindings).map(([role, botId]) => [role, selectMapped(botIdMap, botId)]));
  const request = 'profile_package:' + hash([requestId, workspace.id]).slice(0, 48);
  return { members, leaderBotId, bindings, request, prefix: 'space_req_' + hash(request).slice(0, 32) + '_' };
}

function settingsMatch(profile, patch) {
  return Object.entries(patch).every(([key, value]) => Object.hasOwn(profile, key) && hash(profile[key]) === hash(value));
}

function installPackageWorkspaces({
  organization, workspaces, botIdMap, providerIdMap, requestId, completed = [], onWorkspaceInstalled = () => {}
}) {
  const prior = new Map(completed.map(entry => [entry.sourceId, entry]));
  return workspaces.map(workspace => {
    const receipt = prior.get(workspace.id);
    if (receipt) {
      if (!organization.organizationSnapshot().spaces.some(space => space.id === receipt.id)) {
        fail(RECOVERY, '已还原的工作空间已被移除，停止重复创建。');
      }
      return receipt;
    }
    const desired = resolveWorkspace(workspace, botIdMap, providerIdMap, requestId);
    const memberBotIds = desired.members.map(member => member.botId);
    const locate = () => organization.organizationSnapshot().spaces.find(space => space.id.startsWith(desired.prefix));
    let space = locate();
    if (!space) {
      organization.createSpace({ name: workspace.name, leaderBotId: desired.leaderBotId, memberBotIds, requestId: desired.request });
      space = locate();
    }
    if (!space || space.name !== workspace.name.trim() || space.leaderBotId !== desired.leaderBotId ||
        hash(space.memberBotIds) !== hash(memberBotIds)) {
      fail(RECOVERY, '工作空间成员或负责人已变化，保留现有设置并停止恢复。');
    }

    const spaceId = space.id;
    // Replaying a confirmed write is safe. A different revision may contain a
    // later local edit. Preserve it instead of applying the old template again.
    const record = organization.profile({ spaceId });
    if (hash([record.profile, record.bindings]) !== hash([workspace.profile, desired.bindings])) {
      if (record.revision !== 0) fail(RECOVERY, '工作空间 Profile 已修改，停止恢复以保留本地设置。');
      organization.saveProfile({ spaceId, expectedRevision: record.revision, profile: workspace.profile, bindings: desired.bindings });
    }
    for (const { botId, patch } of desired.members) {
      if (!patch || !Object.keys(patch).length) continue;
      const instance = organization.instance({ spaceId, botId });
      if (settingsMatch(instance.profile, patch)) continue;
      if (instance.revision !== 1) fail(RECOVERY, '空间 Bot 设置已修改，停止恢复以保留本地设置。');
      organization.saveInstance({ spaceId, botId, expectedRevision: instance.revision, patch });
    }
    const installed = { sourceId: workspace.id, id: spaceId, name: space.name };
    onWorkspaceInstalled(installed);
    return installed;
  });
}

async function initializePackageOrganization({ dataDir, state, report, workspaces }) {
  if (!workspaces.length) return [];
  const { openOrgWorkspaceService } = require('./org-workspace-service');
  const organization = await openOrgWorkspaceService({
    home: path.join(dataDir, 'org-workspaces'), getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId,
    runText: async () => fail('ORG_INVALID_HOST', '资料库初始化阶段只允许写入配置。')
  });
  try {
    return installPackageWorkspaces({ organization, workspaces, botIdMap: report.botIdMap,
      providerIdMap: report.providerIdMap, requestId: 'profile_import_' + randomUUID().replaceAll('-', '') });
  } finally {
    await organization.close();
  }
}

function createdRows(rows, mapping) {
  const ids = new Set(Object.values(mapping));
  return rows.filter(row => ids.has(row.id));
}

const matchesRow = (current, planned) => current && settingsMatch(current, planned);
// Messages, runtime snapshots and learned memory may change after a product
// restart. The newly assigned Bot identity and the imported settings must match.
const botFingerprint = ({ messages, files, memory, summary, ...settings }) => settings;

function pendingCommit(batch, state, configData, reservedBotIds) {
  const localProfiles = configData.profiles || [];
  const localSkills = state.shared?.skills || [];
  if (state.primaryBotId !== batch.primaryBotId) fail(RECOVERY, '本库主 Bot 已变化，停止恢复原 Profile 导入。');
  const knownBots = batch.bots.map(planned => state.bots.find(bot => bot.id === planned.id));
  const knownProfiles = batch.profiles.map(planned => localProfiles.find(profile => profile.id === planned.id));
  const knownSkills = batch.skills.map(planned => localSkills.find(skill => skill.id === planned.id));
  if ([...knownBots, ...knownProfiles, ...knownSkills].some(Boolean)) {
    if (batch.bots.some((planned, i) => !knownBots[i] || !matchesRow(botFingerprint(knownBots[i]), botFingerprint(planned))) ||
        batch.profiles.some((planned, i) => !matchesRow(knownProfiles[i], planned)) ||
        batch.skills.some((planned, i) => !matchesRow(knownSkills[i], planned))) {
      fail(RECOVERY, '已写入的 Bot、模型连接或技能与导入记录不一致。请保留当前设置并核查。');
    }
    return null;
  }
  if (batch.configurationCommitted) fail(RECOVERY, '本批已导入的配置已被移除，停止重复创建。');
  // An earlier commit may have rolled back before any imported rows existed.
  // Reconstruct only those rows on the current snapshot. New user content is
  // preserved, with collisions falling back to manual recovery.
  const reserved = new Set(reservedBotIds());
  const names = new Set(state.bots.map(bot => bot.name));
  const reservedProviders = new Set([configData.activeProfileId, ...state.bots.map(bot => bot.providerId)]);
  if (batch.bots.some(bot => reserved.has(bot.id) || names.has(bot.name)) ||
      batch.profiles.some(provider => reservedProviders.has(provider.id))) {
    fail(RECOVERY, '目标库新增了同名 Bot 或模型连接，请先核对之前的导入记录。');
  }
  const nextState = clone(state), nextConfig = clone(configData);
  nextState.bots.push(...clone(batch.bots));
  if (batch.report.importedHiddenBotIds?.length) {
    const added = new Set(batch.bots.map(bot => bot.id));
    const hidden = batch.report.importedHiddenBotIds;
    if (!Array.isArray(hidden) || hidden.some(id => !added.has(id))) {
      fail(RECOVERY, '隐藏 Bot 的导入记录无法核验。');
    }
    nextState.hiddenBotIds = normalizeHiddenBotIds({ ...nextState,
      hiddenBotIds: [...(nextState.hiddenBotIds || []), ...hidden] });
  }
  nextState.shared = { ...nextState.shared, skills: [...localSkills, ...clone(batch.skills)] };
  if (!Array.isArray(nextState.shared.files)) nextState.shared.files = [];
  nextState.ownerSettingsRevision = (nextState.ownerSettingsRevision || 0) + 1;
  nextConfig.profiles = [...localProfiles, ...clone(batch.profiles)];
  return { state: nextState, configData: nextConfig };
}

function createProfilePackageImporter({ home, getState, getConfig, commit, getOrganization, isIdle, reservedBotIds = () => [] }) {
  const dir = path.join(home, IMPORT_DIRECTORY);
  const stateRevision = () => hash([getState(), getConfig()]);
  const fileFor = digest => path.join(dir, digest + '.json');
  const readBatch = digest => guardPath(home, dir) ? loadBatch(fileFor(digest), digest) : null;
  let pending, applying = false;

  function assertNoPendingBatch() {
    if (!guardPath(home, dir)) return;
    const files = fs.readdirSync(dir).filter(name => BATCH_FILE.test(name));
    if (files.some(name => loadBatch(path.join(dir, name), name.slice(0, -5))?.status === 'pending')) {
      fail(RECOVERY, '另一个 Profile 尚未完成导入，请用原 Profile 完成恢复。');
    }
  }

  function preview(content, { profileSource: inputSource } = {}) {
    if (applying) fail('PROFILE_PACKAGE_IMPORT_BUSY', '已有 Profile 正在导入。');
    const profileSource = normalizeProfileSource(inputSource);
    const digest = importDigest(content, profileSource), prior = readBatch(digest);
    let report = prior?.report;
    if (!report) {
      assertNoPendingBatch();
      const planned = planImport(content.profile, getState(), getConfig(), {
        useImportedPrimary: false, applyPreferences: false, applyImportedVisibility: true, reservedBotIds: reservedBotIds()
      });
      if (!planned.ok) fail(planned.code, planned.message);
      report = { ...planned.report, counts: { ...planned.report.counts, workspaces: content.workspaces.length } };
    }
    const previewToken = randomUUID();
    pending = { content: clone(content), profileSource, digest, revision: stateRevision(), priorHash: prior ? hash(prior) : null, previewToken };
    return { ok: true, previewToken, report: clone(report), duplicate: prior?.status === 'complete', resuming: prior?.status === 'pending' };
  }

  async function apply({ previewToken } = {}) {
    if (applying) fail('PROFILE_PACKAGE_IMPORT_BUSY', '已有 Profile 正在导入。');
    if (!pending || pending.previewToken !== previewToken) fail(STALE, '导入预览已过期，请重新预览 Profile。');
    const token = pending;
    let batch = readBatch(token.digest);
    const duplicate = batch?.status === 'complete';
    if (!duplicate && !isIdle()) fail('PROFILE_PACKAGE_IMPORT_BUSY', '请先停止运行中的任务和对话，再导入 Profile。');
    applying = true;
    try {
      const assertCurrent = requireIdle => {
        if ((requireIdle && !isIdle()) || stateRevision() !== token.revision ||
            (batch ? hash(batch) : null) !== token.priorHash) fail(STALE, '预览期间配置已变化，请重新预览 Profile。');
      };
      assertCurrent(!duplicate);
      const result = duplicate => ({ ok: true, state: getState(), report: clone(batch.report),
        spaces: batch.spaces.map(({ id, name }) => ({ id, name })), duplicate });
      if (duplicate) return result(true);
      const organization = token.content.workspaces.length ? await getOrganization() : null;
      batch = readBatch(token.digest);
      assertCurrent(true);

      const resuming = batch !== null;
      if (!batch) {
        assertNoPendingBatch();
        if (!guardPath(home, dir)) fs.mkdirSync(dir, { mode: 0o700 });
        const planned = planImport(token.content.profile, getState(), getConfig(),
          { useImportedPrimary: false, applyPreferences: false, applyImportedVisibility: true, reservedBotIds: reservedBotIds() });
        if (!planned.ok) fail(planned.code, planned.message);
        const report = { ...planned.report, counts: { ...planned.report.counts, workspaces: token.content.workspaces.length } };
        batch = { digest: token.digest, requestId: 'profile_import_' + randomUUID().replaceAll('-', ''),
          status: 'pending', configurationCommitted: false, primaryBotId: getState().primaryBotId, report, spaces: [],
          bots: tagProfileSource(createdRows(planned.state.bots, report.botIdMap), token.profileSource),
          profiles: createdRows(planned.configData.profiles, report.providerIdMap),
          skills: createdRows(planned.state.shared.skills, report.sharedSkillIdMap) };
        saveBatch(fileFor(token.digest), batch);
      }

      const next = pendingCommit(batch, getState(), getConfig(), reservedBotIds);
      if (next) {
        if (resuming) {
          const updated = planImport(token.content.profile, getState(), getConfig(),
            { useImportedPrimary: false, applyPreferences: false, applyImportedVisibility: true, reservedBotIds: reservedBotIds() });
          if (!updated.ok) fail(updated.code, updated.message);
        }
        const committed = await commit(next.state, next.configData);
        if (committed?.ok === false) fail(RECOVERY, committed.message || 'Bot 配置写入未确认。');
        if (pendingCommit(batch, getState(), getConfig(), reservedBotIds)) fail(RECOVERY, '无法核对已导入的 Bot 配置，请用原 Profile 恢复。');
      }
      if (!batch.configurationCommitted) {
        batch.configurationCommitted = true;
        saveBatch(fileFor(token.digest), batch);
      }
      try {
        if (organization) {
          installPackageWorkspaces({ organization, workspaces: token.content.workspaces,
            botIdMap: batch.report.botIdMap, providerIdMap: batch.report.providerIdMap,
            requestId: batch.requestId, completed: batch.spaces, onWorkspaceInstalled: receipt => {
              if (batch.spaces.some(space => space.sourceId === receipt.sourceId)) return;
              batch.spaces.push(receipt);
              saveBatch(fileFor(token.digest), batch);
            } });
        }
      } catch (error) {
        error.message += ' 可用原 Profile 继续。';
        throw error;
      }
      const { digest, requestId, report, spaces } = batch;
      batch = { digest, requestId, report, spaces, status: 'complete' };
      saveBatch(fileFor(token.digest), batch);
      return result(false);
    } finally {
      applying = false;
      if (pending === token) pending = null;
    }
  }
  return { preview, apply };
}

module.exports = { createProfilePackageImporter, initializePackageOrganization, installPackageWorkspaces,
  normalizeProfileSource, tagProfileSource, seedProfileShareImport };
