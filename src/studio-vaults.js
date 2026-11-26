'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { VaultHistoryLibrary, defaultVaultLocation, directoryId, readDocument } = require('./vault-history-library');
const { planImport, validateProfile } = require('./meta-profile');
const { importedHiddenBotIds } = require('./bot-import-visibility');
const { commitProfile } = require('./meta-profile-transaction');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { preflightUnifiedProfileWhenReady, prepareUnifiedProfile } = require('./unified-workspace-profile');
const { normalizeProfileSource, tagProfileSource, seedProfileShareImport } = require('./profile-package-import');
const { SCHEMA: PROFILE_PACKAGE_SCHEMA, readPackageDocument } = require('./profile-package');
const { hash } = require('./workspace-plan-files');

const DEFAULT_VAULT = '@default';
const CURRENT_VAULT = '@current';
const PORTABLE_HARNESSES = new Set(['dsh', 'pi', 'legacy']);
const MAX_SAVED_BYTES = 32 * 1024 * 1024;
const failure = (code, message) => Object.assign(new Error(message), { code });

function validateVaultName(value) {
  if (typeof value !== 'string' || !value.isWellFormed()) throw failure('VAULT_NAME_INVALID', '请填写资料库名称。');
  const name = value.normalize('NFC').trim();
  if (!name || [...name].length > 48 || Buffer.byteLength(name) > 144 || name === '.' || name === '..' ||
      /[\\/:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    throw failure('VAULT_NAME_INVALID', '资料库名称限 48 个字符，且不能含路径或控制字符。');
  }
  return name;
}

function vaultImportPrimary(profile) {
  const hidden = new Set(importedHiddenBotIds(profile.bots, profile.preferences.hiddenBotIds));
  return profile.bots.find(bot => bot.id === profile.primaryBotId) ||
    profile.bots.find(bot => !bot.agent?.id && !hidden.has(bot.id)) ||
    profile.bots.find(bot => !hidden.has(bot.id)) || profile.bots[0];
}

function portableProfile(bundle) {
  const check = validateProfile(bundle);
  if (!check.ok) throw failure(check.code, check.message);
  if (!bundle.bots.length) throw failure('VAULT_EMPTY_PROFILE', '这份配置没有可导入的 Bot。');
  // Match the isolation of existing Vault imports. The Meta Profile plan below
  // also clears provider keys, chat, files and previous execution state.
  const profile = structuredClone(bundle);
  const primary = vaultImportPrimary(profile);
  const primaryDefaulted = profile.primaryBotId === null;
  profile.primaryBotId = primary.id;
  const hidden = importedHiddenBotIds(profile.bots, profile.preferences.hiddenBotIds, primary.id);
  if (hidden !== undefined) profile.preferences.hiddenBotIds = hidden;
  const { redactSecrets } = require('./agent-memory-migration');
  const clean = (value, limit) => redactSecrets(value).text.slice(0, limit);
  const cleanSkills = list => list.forEach(skill => {
    skill.name = clean(skill.name, 40);
    skill.desc = clean(skill.desc, 600);
  });
  for (const provider of profile.profiles) {
    provider.baseUrl = '';
    provider.name = clean(provider.name, 80);
    provider.model = clean(provider.model, 160);
  }
  for (const bot of profile.bots) {
    bot.agent = null;
    bot.channels = [];
    bot.toolsEnabled = false;
    bot.containerEnabled = false;
    bot.harness = PORTABLE_HARNESSES.has(bot.harness) ? bot.harness : 'dsh';
    delete bot.agentWorkspaceProfile;
    delete bot.bindingHint;
    delete bot.originHost;
    bot.name = clean(bot.name, 40);
    bot.persona = clean(bot.persona, 8000);
    bot.model = clean(bot.model, 160);
    if (typeof bot.title === 'string') bot.title = clean(bot.title, 80);
    if (typeof bot.section === 'string') bot.section = clean(bot.section, 80);
    cleanSkills(bot.skills);
  }
  cleanSkills(profile.shared.skills);
  return { profile, primaryDefaulted };
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publishMarker(vaultDir, document) {
  const file = path.join(vaultDir, 'vault.json');
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(document, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDirectory(vaultDir);
}

async function reserveVault(root, slug, checkRoot) {
  for (let attempt = 0; attempt < 3; attempt++) {
    checkRoot();
    const vaultId = slug + '-' + crypto.randomBytes(8).toString('hex');
    const vaultDir = path.join(root, vaultId), dataDir = path.join(vaultDir, 'data'), homeDir = path.join(vaultDir, 'home');
    // Owner migration receipts bind to this permanent path. Publish it only
    // after the lock, configuration readback and initialization all succeed.
    fs.mkdirSync(vaultDir, { mode: 0o700 });
    const vaultIdentity = directoryId(vaultDir);
    fs.mkdirSync(dataDir, { mode: 0o700 });
    fs.mkdirSync(homeDir, { mode: 0o700 });
    const dataIdentity = directoryId(dataDir), homeIdentity = directoryId(homeDir);
    const checkLocation = () => {
      checkRoot();
      if (directoryId(vaultDir) !== vaultIdentity || directoryId(dataDir) !== dataIdentity || directoryId(homeDir) !== homeIdentity) {
        throw failure('VAULT_NOT_AVAILABLE', '资料库位置已改变。');
      }
    };
    try {
      const lock = await acquireNodeInstanceLock(dataDir);
      return { vaultId, vaultDir, dataDir, lock, checkLocation };
    } catch (error) {
      if (error.code !== 'NODE_HOME_LOCKED' || error.cause?.code !== 'EADDRINUSE') throw error;
      checkLocation();
      // A fixed gate can collide with another home's gate. Retry only by
      // replacing our empty, unpublished reservation with a fresh path.
      if (fs.readdirSync(dataDir).length || fs.readdirSync(homeDir).length ||
          fs.readdirSync(vaultDir).some(entry => entry !== 'data' && entry !== 'home')) throw error;
      fs.rmdirSync(homeDir);
      fs.rmdirSync(dataDir);
      fs.rmdirSync(vaultDir);
    }
  }
  throw failure('NODE_HOME_LOCKED', '暂时无法为新资料库保留位置。请稍后重试。');
}

class StudioVaults {
  constructor({ dataDir, launch, focusCurrent }) {
    this.dataDir = path.resolve(dataDir);
    this.catalog = new VaultHistoryLibrary({ dataDir: this.dataDir });
    this.launch = launch;
    this.focusCurrent = focusCurrent;
  }

  list() {
    const root = this.catalog.catalogRoot();
    const items = this.catalog.list({ requireLocation: true });
    const main = defaultVaultLocation(root);
    if (main) items.unshift({ vaultId: DEFAULT_VAULT, vaultName: '主资料库', current: main.dataDir === this.dataDir });
    if (!items.some(item => item.current)) items.unshift({ vaultId: CURRENT_VAULT, vaultName: '当前资料库', current: true });
    return { ok: true, items, canCreate: root !== null };
  }

  async open(vaultId) {
    const entry = this.list().items.find(item => item.vaultId === vaultId);
    if (!entry) throw failure('VAULT_NOT_AVAILABLE', '资料库当前不可用。');
    if (entry.current) {
      await this.focusCurrent();
      return { ok: true, current: true };
    }
    const target = vaultId === DEFAULT_VAULT
      ? defaultVaultLocation(this.catalog.catalogRoot()) : this.catalog.vaultLocation(vaultId);
    if (!target) throw failure('VAULT_NOT_AVAILABLE', '资料库当前不可用。');
    await this.launch(target);
    return { ok: true, requested: true };
  }

  async create(name, bundle, { initializeOrganization, profileSource: inputSource, profilePackage } = {}) {
    const vaultName = validateVaultName(name);
    const profileSource = normalizeProfileSource(inputSource);
    let sharePackage;
    if (profileSource) {
      if (profilePackage?.schema !== PROFILE_PACKAGE_SCHEMA) throw failure('PROFILE_SHARE_SOURCE_INVALID', '新资料库需要完整的分享配置。');
      sharePackage = readPackageDocument(profilePackage);
      if (hash(sharePackage.profile) !== hash(bundle) || (sharePackage.workspaces.length && typeof initializeOrganization !== 'function')) {
        throw failure('PROFILE_SHARE_SOURCE_INVALID', '新资料库配置与分享内容无法对应。');
      }
    }
    const { profile, primaryDefaulted } = portableProfile(bundle);
    const planned = planImport(profile, { bots: [], shared: { files: [], skills: [] } }, {},
      { useImportedPrimary: true, applyPreferences: true });
    if (!planned.ok) throw failure(planned.code, planned.message);
    planned.state.bots = tagProfileSource(planned.state.bots, profileSource);
    const created = await this.#createReadyVault(vaultName, planned, { initializeOrganization, profileSource, sharePackage });
    return { ...created, primaryDefaulted, ...(planned.report.importedHiddenBotIds ? { hiddenBots: planned.report.importedHiddenBotIds.length } : {}) };
  }

  async createEmpty(name) {
    const vaultName = validateVaultName(name);
    return this.#createReadyVault(vaultName, {
      state: { version: 3, bots: [], activeId: '', primaryBotId: '', shared: { files: [], skills: [] } },
      configData: { profiles: [], studioVaultInitialization: 'empty' }
    });
  }

  async #createReadyVault(vaultName, planned, { initializeOrganization, profileSource, sharePackage } = {}) {
    const root = this.catalog.catalogRoot();
    if (!root) throw failure('VAULT_CREATE_UNAVAILABLE', '当前资料目录不支持新建资料库。');
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const rootIdentity = directoryId(root);
    const slug = vaultName.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'profile';
    const { vaultId, vaultDir, dataDir, lock, checkLocation } = await reserveVault(root, slug, () => {
      if (this.catalog.catalogRoot() !== root || directoryId(root) !== rootIdentity) {
        throw failure('VAULT_NOT_AVAILABLE', '资料库位置已改变。');
      }
    });
    let locked = true;
    try {
      checkLocation();
      if (lock.home !== dataDir) throw failure('VAULT_NOT_AVAILABLE', '资料库位置已改变。');
      commitProfile(lock.home, { state: planned.state, configData: planned.configData });
      let spaces = [];
      if (initializeOrganization) {
        spaces = await initializeOrganization({ dataDir, state: structuredClone(planned.state),
          configData: structuredClone(planned.configData), report: structuredClone(planned.report) });
        checkLocation();
      }
      const boundary = { home: lock.home, isBoundaryHeld: () => locked };
      await preflightUnifiedProfileWhenReady(boundary);
      const prepared = await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores: true });
      if (prepared.status !== 'owner-stores-ready') throw failure('VAULT_PREPARE_FAILED', '新资料库初始化未完成。');
      const saved = readDocument(path.join(dataDir, 'bots.json'), MAX_SAVED_BYTES).value;
      const configuration = readDocument(path.join(dataDir, 'config.json'), MAX_SAVED_BYTES).value;
      if (JSON.stringify(saved) !== JSON.stringify(planned.state) || JSON.stringify(configuration) !== JSON.stringify(planned.configData)) {
        throw failure('VAULT_IMPORT_READBACK_FAILED', '新资料库的配置无法核验。');
      }
      if (profileSource) seedProfileShareImport({ home: lock.home, content: sharePackage, profileSource, report: planned.report, spaces });
    } finally {
      locked = false;
      await lock.release();
    }
    checkLocation();
    const bots = planned.state.bots.length;
    publishMarker(vaultDir, { schema: 'botstudio.vault/1', vaultId, name: vaultName, bots, sourceSessions: 0 });
    syncDirectory(root);
    return { vaultId, vaultName, bots };
  }
}

module.exports = { StudioVaults, validateVaultName, vaultImportPrimary };
