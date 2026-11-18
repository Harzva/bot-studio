'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveDshRuntimeModule } = require('./dsh-module');

const DSH_VERSION = '0.2.1-rc.2';
const DSH_RUNTIME_VERSION = '0.6.0';
const PROXY_TOOL = 'openbot_policy_execute';

const PINNED_DSH_PACKAGES = Object.freeze({
  '@deepseek-ai/dsh-bash-local': '0.2.1-rc.2',
  '@deepseek-ai/dsh-fs-local': '0.2.1-rc.2',
  '@deepseek-ai/dsh-schedule': '0.2.1-rc.2',
  '@deepseek-ai/dsh-shell-env': '0.2.1-rc.2',
  '@deepseek-ai/dsh-subprocess-local': '0.2.1-rc.2',
  '@deepseek-ai/dsh-system-prompt': '0.2.1-rc.2',
  '@deepseek-ai/dsh-tool-bash': '0.2.1-rc.2',
  '@deepseek-ai/dsh-tool-fs': '0.2.1-rc.2',
  '@deepseek-ai/dsh-tools': '0.2.1-rc.2'
});

const REQUIRED_RUNTIME_EXPORTS = Object.freeze([
  'DSH_VERSION',
  'RUNTIME_VERSION',
  'BotProfileStore',
  'runDshProfile',
  'createHarnessPlan',
  'verifyHarnessPlan'
]);

function compatError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function resolveDshCandidateModule(options = {}) {
  return options?.dshRuntimeModule
    || process.env.OPENBOT_DSH_RUNTIME_MODULE
    || process.env.OPENBOT_DSH_CANDIDATE_MODULE
    || '@openbot/bot-agent-runtime';
}

function validateDshRuntimeContract(runtime, {
  expectedDshVersion = DSH_VERSION,
  expectedRuntimeVersion = DSH_RUNTIME_VERSION
} = {}) {
  if (
    !runtime ||
    runtime.DSH_VERSION !== expectedDshVersion ||
    runtime.RUNTIME_VERSION !== expectedRuntimeVersion ||
    typeof runtime.BotProfileStore !== 'function' ||
    typeof runtime.runDshProfile !== 'function' ||
    typeof runtime.createHarnessPlan !== 'function' ||
    typeof runtime.verifyHarnessPlan !== 'function'
  ) {
    throw compatError('DSH BOT 底座版本或接口不匹配', 'DSH_RUNTIME_VERSION_MISMATCH', {
      expectedDshVersion,
      expectedRuntimeVersion,
      actualDshVersion: runtime?.DSH_VERSION || null,
      actualRuntimeVersion: runtime?.RUNTIME_VERSION || null
    });
  }
  return runtime;
}

async function loadDshRuntimeCompat(options = {}) {
  const location = resolveDshCandidateModule(options);
  let runtime;
  try {
    runtime = await import(resolveDshRuntimeModule(location));
  } catch (error) {
    throw Object.assign(compatError('DSH BOT 底座尚未安装或无法加载', 'DSH_RUNTIME_UNAVAILABLE'), { cause: error });
  }
  return validateDshRuntimeContract(runtime, {
    expectedDshVersion: options.expectedDshVersion || DSH_VERSION,
    expectedRuntimeVersion: options.expectedRuntimeVersion || DSH_RUNTIME_VERSION
  });
}

function isProfileUnlocked(envDir) {
  if (typeof envDir !== 'string' || !envDir) {
    return { unlocked: false, lock: 'invalid_env_dir' };
  }
  for (const name of ['run.lock', 'configure.lock']) {
    const lockPath = path.join(envDir, name);
    try {
      fs.lstatSync(lockPath);
      return { unlocked: false, lock: name, lockPath };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return { unlocked: false, lock: name, errorCode: error.code || 'LSTAT_FAILED' };
      }
    }
  }
  return { unlocked: true };
}

function assertNonSymlinkDir(dirPath) {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw compatError(`安全拒绝：${dirPath} 不能是符号链接`, 'DSH_SYMLINK_REFUSED');
  }
}

function relinkManagedBundlesIfUnlocked(profile) {
  if (!profile?.envDir || !profile?.profileDir) {
    throw compatError('缺少 DSH Bot profile 路径', 'DSH_PROFILE_INVALID');
  }
  const lockState = isProfileUnlocked(profile.envDir);
  if (!lockState.unlocked) {
    throw compatError(`DSH Bot 环境正在运行或配置中 (${lockState.lock})，拒绝重链`, 'DSH_RUNTIME_LOCKED', lockState);
  }
  assertNonSymlinkDir(profile.envDir);
  assertNonSymlinkDir(profile.profileDir);

  const recordFile = path.join(profile.profileDir, '.openbot-managed-bundles.json');
  let stat;
  try {
    stat = fs.lstatSync(recordFile);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, skipped: true, reason: 'no_record', relinked: [] };
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw compatError('受管 bundle 记录文件不可信', 'DSH_SYMLINK_REFUSED');
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  } catch (_) {
    throw compatError('受管 bundle 记录格式无效', 'DSH_BUNDLE_RECORD_INVALID');
  }
  if (record?.schema !== 1 || !record.links || typeof record.links !== 'object' || Array.isArray(record.links)) {
    throw compatError('受管 bundle 记录格式无效', 'DSH_BUNDLE_RECORD_INVALID');
  }

  const modulesDir = path.join(profile.profileDir, 'node_modules');
  fs.mkdirSync(modulesDir, { recursive: true, mode: 0o700 });
  assertNonSymlinkDir(modulesDir);

  const relinked = [];
  for (const [name, target] of Object.entries(record.links)) {
    if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || typeof target !== 'string' || path.resolve(target) !== target) {
      continue;
    }
    const targetStat = fs.lstatSync(target);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw compatError(`受管 bundle 目标目录无效：${name}`, 'DSH_BUNDLE_TARGET_INVALID');
    }
    const linkPath = path.join(modulesDir, name);
    if (name.startsWith('@')) {
      const scopeDir = path.dirname(linkPath);
      fs.mkdirSync(scopeDir, { recursive: true, mode: 0o700 });
      assertNonSymlinkDir(scopeDir);
    }
    let existing = null;
    try {
      existing = fs.lstatSync(linkPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existing) {
      if (!existing.isSymbolicLink()) {
        throw compatError(`node_modules/${name} 不是受管符号链接，拒绝覆盖`, 'DSH_BUNDLE_UNMANAGED');
      }
      const currentTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      if (currentTarget === target) {
        relinked.push({ name, target, status: 'unchanged' });
        continue;
      }
      fs.unlinkSync(linkPath);
    }
    fs.symlinkSync(target, linkPath, 'dir');
    relinked.push({ name, target, status: existing ? 'updated' : 'created' });
  }
  return { ok: true, skipped: false, relinked };
}

function describeDshCoreStatus() {
  return {
    dshVersion: DSH_VERSION,
    runtimeVersion: DSH_RUNTIME_VERSION,
    proxyTool: PROXY_TOOL,
    badgeLabel: `DSH Core ${DSH_VERSION} · Runtime ${DSH_RUNTIME_VERSION}`
  };
}

module.exports = {
  DSH_VERSION,
  DSH_RUNTIME_VERSION,
  PROXY_TOOL,
  PINNED_DSH_PACKAGES,
  REQUIRED_RUNTIME_EXPORTS,
  resolveDshCandidateModule,
  validateDshRuntimeContract,
  loadDshRuntimeCompat,
  isProfileUnlocked,
  relinkManagedBundlesIfUnlocked,
  describeDshCoreStatus
};
