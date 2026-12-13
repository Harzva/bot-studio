'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { pathsOverlap } = require('./delegation-guard');
const { redactSecrets } = require('./secret-redactor');

const execFileAsync = promisify(execFile);

let STORE_SUPERVISION_ACTIONS = null;
try {
  STORE_SUPERVISION_ACTIONS = require('./unified-workspace-store').SUPERVISION_ACTIONS || null;
} catch (_) {
  STORE_SUPERVISION_ACTIONS = null;
}

const SUPERVISION_ACTIONS = Object.freeze(
  Array.isArray(STORE_SUPERVISION_ACTIONS) && STORE_SUPERVISION_ACTIONS.length === 6
    ? [...STORE_SUPERVISION_ACTIONS]
    : ['continue_local', 'commit_bot_branch', 'push', 'create_pr', 'comment_external', 'merge']
);

const LEASE_STATUSES = Object.freeze(['active', 'settled', 'quarantined', 'released']);
const AUTONOMY_LEVEL = 'L1';
const L1_ACTION_POLICY = Object.freeze(
  Object.fromEntries(
    SUPERVISION_ACTIONS.map(action => [
      action,
      Object.freeze({
        action,
        autonomyLevel: 'L1',
        requiresHumanConfirmation: true,
        autoAdvanceAllowed: false,
        futureL2AllowlistKey: 'l2.' + action,
      }),
    ])
  )
);

const DEFAULT_TEST_PATH_PATTERNS = Object.freeze([
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//i,
  /\.(?:test|spec)\.[A-Za-z0-9]+$/i,
]);

const ALLOWED_VERIFIER_COMMANDS = new Set([
  'node',
  'npm',
  'npx',
  'git',
  'python3',
  'pytest',
]);

const FORBIDDEN_SHELL_COMMANDS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
]);

const RESERVED_ENTITY_FIELDS = new Set([
  'schemaVersion',
  'spaceId',
  'revision',
  'createdAt',
  'updatedAt',
  'archivedAt',
  'deletedAt',
]);

const ACTOR_REF = Object.freeze({ sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' });

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sha(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

function defaultRemediation(code) {
  return [
    { id: 'inspect_status', label: '核对当前工作树租约与会话 epoch 状态后重试', action: 'worktree-l1:status' },
    { id: 'open_worktree', label: '手动打开隔离工作树或分支核查现场改动', action: 'inspect-worktree' },
    { id: 'switch_channel', label: '切换其他已登录 Codex 账号或可用执行 Bot 处理', action: 'switch-executor' },
  ].map(item => ({ ...item, forCode: code }));
}

function fail(code, message, extra = {}) {
  const remediationOptions = Array.isArray(extra.remediationOptions) && extra.remediationOptions.length
    ? extra.remediationOptions
    : defaultRemediation(code);
  return Object.assign(new Error(message), { code, ...extra, remediationOptions });
}

function stripReserved(entity) {
  const out = {};
  for (const [key, value] of Object.entries(entity || {})) {
    if (!RESERVED_ENTITY_FIELDS.has(key)) out[key] = clone(value);
  }
  return out;
}

function sanitizeTaskSegment(taskId) {
  const raw = String(taskId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  const safe = raw.replace(/\.lock$/i, '_lock').replace(/^[.-]+|[.-]+$/g, '');
  return safe || 'task';
}

function sanitizePathSegment(value, fallback = 'item') {
  const clean = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  return clean || fallback;
}

function buildIsolatedBranchName({ spaceId = 'personal', projectId = '', taskId = 'task', runId = '', leaseId = '', controlEpoch = 0 } = {}) {
  const safeTaskId = sanitizeTaskSegment(taskId);
  const shortHash = sha([spaceId, projectId, taskId, runId, leaseId, controlEpoch]).slice(0, 10);
  return `bot/${safeTaskId}/${shortHash}`;
}

function canonicalRealDir(targetPath, code = 'WT_PATH_INVALID', label = '目录路径') {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || targetPath.includes('\0')) {
    throw fail(code, `${label}必须是有效的绝对路径。`);
  }
  let resolved;
  try {
    resolved = fs.realpathSync(targetPath);
  } catch (error) {
    throw fail(code, `${label}不存在或不可访问：${error.code || error.message}`);
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (_) {
    throw fail(code, `${label}不可访问。`);
  }
  if (!stat.isDirectory()) {
    throw fail(code, `${label}不是目录。`);
  }
  return resolved;
}

const GOAL_GIT_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'submodule.recurse=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

async function runGit(args, { cwd, timeoutMs = 15000, env = null, goalIsolation = false } = {}) {
  const inherited = goalIsolation ? Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^GIT_/i.test(key))) : process.env;
  const finalEnv = {
    ...inherited,
    ...(env || {}),
    ...(goalIsolation ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } : {}),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  try {
    const res = await execFileAsync('git', goalIsolation ? [...GOAL_GIT_CONFIG, ...args] : args, {
      cwd,
      env: finalEnv,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
  } catch (error) {
    const safeStderr = redactSecrets(String(error?.stderr || error?.message || '')).text.slice(0, 400);
    throw fail('WT_GIT_FAILED', `Git 命令执行失败：${safeStderr || error?.code || 'GIT_ERROR'}`, {
      gitArgs: args.slice(0, 3),
      exitCode: Number.isInteger(error?.code) ? error.code : null,
      killed: Boolean(error?.killed),
    });
  }
}

async function goalFilterOverrides(cwd, context = []) {
  const config = await runGit([...context, 'config', '--null', '--name-only', '--list'], { cwd, goalIsolation: true });
  const filters = new Set(config.stdout.split('\0').flatMap(key => {
    const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/iu.exec(key);
    return match ? [match[1]] : [];
  }));
  return [...filters].flatMap(name => ['-c', `filter.${name}.required=false`, '-c', `filter.${name}.clean=`,
    '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`]);
}

async function resolveGitRepository(repoPath, { goalIsolation = false } = {}) {
  const canonicalRepo = canonicalRealDir(repoPath, 'WT_REPO_INVALID', '仓库目录');
  const rev = await runGit(['-C', canonicalRepo, 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], {
    cwd: canonicalRepo, goalIsolation,
  });
  const lines = rev.stdout.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 3) {
    throw fail('WT_NOT_GIT_REPO', '当前目录不是有效的 Git 仓库。');
  }
  const topLevel = fs.realpathSync(lines[0]);
  const gitDir = fs.realpathSync(lines[1]);
  const repoCommonDir = fs.realpathSync(path.resolve(canonicalRepo, lines[2]));
  let baseCommit;
  try {
    const head = await runGit(['-C', canonicalRepo, 'rev-parse', '--verify', 'HEAD'], { cwd: canonicalRepo, goalIsolation });
    baseCommit = head.stdout.trim();
  } catch (_) {
    throw fail('WT_REPO_NO_COMMITS', '当前 Git 仓库尚未创建初始提交（HEAD 不可用），请先完成首次提交或切换工作目录。', {
      remediationOptions: [
        { id: 'git_init_commit', label: '在目标仓库提交一个初始 commit 后重试', action: 'git-initial-commit' },
        { id: 'switch_project', label: '绑定另一个已有提交历史的 Git 工程目录', action: 'rebind-project-root' },
        { id: 'manual_session', label: '改用普通只读对话整理改造方案后再手工执行', action: 'switch-readonly' },
      ],
    });
  }
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    throw fail('WT_REPO_NO_COMMITS', '无法解析当前 Git 仓库基准提交。');
  }
  return { canonicalRepo, topLevel, gitDir, repoCommonDir, baseCommit };
}

async function checkoutGoalWorktree(repo, worktree, authorize) {
  const before = fs.lstatSync(worktree, { bigint: true });
  if (!before.isDirectory() || fs.realpathSync(worktree) !== worktree) {
    throw fail('WT_ISOLATION_VIOLATION', 'Goal 工作树目录身份已变化。');
  }
  const linked = await resolveGitRepository(worktree, { goalIsolation: true });
  if (linked.topLevel !== worktree || linked.repoCommonDir !== repo.repoCommonDir ||
      path.dirname(linked.gitDir) !== path.join(repo.repoCommonDir, 'worktrees') || linked.baseCommit !== repo.baseCommit) {
    throw fail('WT_ISOLATION_VIOLATION', 'Goal 工作树与已核仓库或基准提交不匹配。');
  }
  const context = ['--git-dir=' + linked.gitDir, '--work-tree=' + worktree];
  const filters = await goalFilterOverrides(worktree, context);
  authorize?.(repo);
  const after = fs.lstatSync(worktree, { bigint: true });
  if (after.dev !== before.dev || after.ino !== before.ino || fs.realpathSync(worktree) !== worktree ||
      fs.readdirSync(worktree).some(name => name !== '.git')) {
    throw fail('WT_ISOLATION_VIOLATION', 'Goal 工作树目录身份已变化。');
  }
  await runGit([...context, ...filters, 'reset', '--hard', repo.baseCommit], { cwd: worktree, goalIsolation: true });
}

function evaluateSupervisionActionPolicy(action, {
  requestedAutonomyLevel = 'L1',
  verifierReceipt = null,
  lease = null,
  humanConfirmed = false,
} = {}) {
  if (typeof action !== 'string' || !SUPERVISION_ACTIONS.includes(action)) {
    throw fail('WT_UNKNOWN_ACTION', `不支持的监督动作：${String(action || 'unknown')}`);
  }
  if (requestedAutonomyLevel !== undefined && requestedAutonomyLevel !== null && requestedAutonomyLevel !== 'L1') {
    throw fail('WT_L2_DISABLED', '当前阶段所有动作必须保持 L1 人工确认，严禁开启 L2 自动推进。', {
      action,
      requestedAutonomyLevel,
    });
  }
  const basePolicy = L1_ACTION_POLICY[action];
  const quarantined = lease?.status === 'quarantined';
  const verifierOk = verifierReceipt ? verifierReceipt.ok === true : false;
  const touchedExistingTests = verifierReceipt ? verifierReceipt.touchedExistingTests === true : null;

  return {
    ...basePolicy,
    autonomyLevel: 'L1',
    requiresHumanConfirmation: true,
    autoAdvanceAllowed: false,
    humanConfirmed: humanConfirmed === true,
    quarantined,
    allowed: humanConfirmed === true && !quarantined,
    blockedReason: quarantined
      ? 'WT_LEASE_QUARANTINED'
      : humanConfirmed !== true
        ? 'WT_HUMAN_CONFIRMATION_REQUIRED'
        : null,
    l2Seam: {
      enabled: false,
      eligibleForFutureL2: Boolean(verifierOk && touchedExistingTests === false && !quarantined),
      verifierOk,
      touchedExistingTests,
      allowlistKey: basePolicy.futureL2AllowlistKey,
      reason: 'L1_ONLY_PHASE2',
    },
  };
}

function assertL1Confirmation(action, context = {}) {
  const evaluation = evaluateSupervisionActionPolicy(action, context);
  if (evaluation.quarantined) {
    throw fail('WT_LEASE_QUARANTINED', '当前工作树处于异常隔离状态（quarantined），请先人工核查现场或显式废弃，禁止直接推进。', {
      action,
      evaluation,
    });
  }
  if (!evaluation.humanConfirmed || !evaluation.allowed) {
    throw fail('WT_HUMAN_CONFIRMATION_REQUIRED', `动作 "${action}" 处于 L1 人工确认策略，必须由用户显式确认后执行。`, {
      action,
      evaluation,
    });
  }
  if (
    context?.verifierReceipt &&
    context.verifierReceipt.ok === false &&
    ['commit_bot_branch', 'push', 'create_pr', 'merge'].includes(action)
  ) {
    throw fail('WT_VERIFICATION_REQUIRED', `独立验证未通过，禁止执行交付动作 "${action}"，请先核查日志或改选 continue_local / 废弃。`, {
      action,
      evaluation,
    });
  }
  return evaluation;
}

function isAllowedBinaryName(command) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return false;
  const base = path.basename(command.trim()).toLowerCase();
  if (FORBIDDEN_SHELL_COMMANDS.has(base)) return false;
  if (command === process.execPath) return true;
  if (ALLOWED_VERIFIER_COMMANDS.has(base)) return true;
  return false;
}

function validateRegisteredCheck(check, registeredMap = null) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) {
    throw fail('WT_VERIFIER_CHECK_INVALID', '测试/检查命令定义无效。');
  }
  if (typeof check === 'string' && registeredMap?.has(check)) {
    return registeredMap.get(check);
  }
  const id = typeof check.id === 'string' && check.id.trim() ? check.id.trim().slice(0, 120) : null;
  if (id && registeredMap?.has(id) && !check.command) {
    return registeredMap.get(id);
  }
  if (check.shell === true) {
    throw fail('WT_VERIFIER_SHELL_FORBIDDEN', 'Verifier 禁止启用 shell 模式执行任意命令。');
  }
  const command = typeof check.command === 'string' ? check.command.trim() : '';
  if (!command || command.includes('\0')) {
    throw fail('WT_VERIFIER_CHECK_INVALID', 'Verifier 检查缺少有效命令。');
  }
  const registeredMatch = id && registeredMap?.get(id);
  const commandPermitted = registeredMatch
    ? registeredMatch.command === command
    : isAllowedBinaryName(command);
  if (!commandPermitted) {
    throw fail('WT_VERIFIER_UNREGISTERED_COMMAND', `Verifier 只允许运行预登记的安全检查命令，拒绝：${path.basename(command)}`);
  }
  const args = check.args === undefined ? [] : check.args;
  if (!Array.isArray(args) || args.length > 32 || args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 1024)) {
    throw fail('WT_VERIFIER_CHECK_INVALID', 'Verifier 检查参数列表无效。');
  }
  if (registeredMatch && JSON.stringify(registeredMatch.args) !== JSON.stringify(args)) {
    throw fail('WT_VERIFIER_CHECK_DRIFT', `预登记检查 "${id}" 的参数与已登记契约不一致。`);
  }
  const timeoutMs = check.timeoutMs === undefined ? 30000 : check.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300000) {
    throw fail('WT_VERIFIER_CHECK_INVALID', 'Verifier 超时时间必须在 100–300000ms 之间。');
  }
  return {
    id: id || 'check_' + sha([command, args]).slice(0, 12),
    label: typeof check.label === 'string' && check.label.trim() ? check.label.trim().slice(0, 120) : `${path.basename(command)} ${args.join(' ')}`.trim().slice(0, 120),
    command,
    args: [...args],
    timeoutMs,
    allowlistKey: typeof check.allowlistKey === 'string' && check.allowlistKey.trim()
      ? check.allowlistKey.trim().slice(0, 120)
      : (registeredMatch?.allowlistKey || null),
  };
}

function runCommandInWorktree(command, args, { cwd, timeoutMs = 30000, signal = null, env = null } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve({
        ok: false,
        exitCode: null,
        signal: 'ABORTED',
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdoutSummary: '',
        stderrSummary: '检查在启动前已中止。',
        logDigest: sha('ABORTED'),
      });
      return;
    }
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const outHash = crypto.createHash('sha256');
    const errHash = crypto.createHash('sha256');
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        detached: process.platform !== 'win32',
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || '',
          TMPDIR: process.env.TMPDIR || '',
          LANG: 'C.UTF-8',
          ...(env || {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const msg = redactSecrets(String(error?.message || error)).text.slice(0, 1000);
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        stdoutSummary: '',
        stderrSummary: msg,
        logDigest: sha(msg),
        errorCode: error?.code || 'SPAWN_FAILED',
      });
      return;
    }

    const killTree = sig => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (_) {}
    };

    let killTimer = null;
    const stop = isTimeout => {
      if (isTimeout) timedOut = true;
      else aborted = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), 350);
      killTimer.unref?.();
    };
    const timer = setTimeout(() => stop(true), timeoutMs);
    timer.unref?.();
    const onAbort = () => stop(false);
    signal?.addEventListener('abort', onAbort, { once: true });

    const appendCap = (current, chunk) => {
      if (current.length >= 2000) return current;
      return current + chunk.slice(0, 2000 - current.length);
    };

    child.stdout?.on('data', data => {
      outBytes += data.length;
      outHash.update(data);
      stdout = appendCap(stdout, data.toString('utf8'));
    });
    child.stderr?.on('data', data => {
      errBytes += data.length;
      errHash.update(data);
      stderr = appendCap(stderr, data.toString('utf8'));
    });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      const errText = redactSecrets(String(error?.message || error)).text.slice(0, 1000);
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdoutSummary: redactSecrets(stdout).text.trim(),
        stderrSummary: errText,
        logDigest: sha([outHash.digest('hex'), errHash.digest('hex'), errText]),
        errorCode: error?.code || 'EXEC_ERROR',
      });
    });
    child.once('close', (exitCode, childSignal) => {
      if (settled) return;
      settled = true;
      killTree('SIGKILL');
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      const cleanOut = redactSecrets(stdout).text.trim();
      const cleanErr = redactSecrets(stderr).text.trim();
      const ok = !timedOut && !aborted && exitCode === 0 && !childSignal;
      resolve({
        ok,
        exitCode: exitCode ?? null,
        signal: childSignal || null,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdoutBytes: outBytes,
        stderrBytes: errBytes,
        stdoutSummary: cleanOut,
        stderrSummary: cleanErr,
        logDigest: sha([outHash.digest('hex'), errHash.digest('hex'), String(exitCode), String(childSignal)]),
      });
    });
  });
}

function matchesTestPath(relPath, customPatterns = null) {
  const normalized = String(relPath || '').replace(/\\/g, '/');
  if (!normalized) return false;
  const patterns = Array.isArray(customPatterns) && customPatterns.length ? customPatterns : DEFAULT_TEST_PATH_PATTERNS;
  return patterns.some(pattern => pattern.test(normalized));
}

async function computeWorktreeDiffStats(worktreePath, baseCommit, { testPatterns = null, goalIsolation = false } = {}) {
  const options = { cwd: worktreePath, goalIsolation };
  const filters = goalIsolation ? await goalFilterOverrides(worktreePath) : [];
  const diffArgs = goalIsolation ? ['--no-ext-diff', '--no-textconv'] : [];
  const numstat = await runGit([...filters, 'diff', ...diffArgs, '--numstat', baseCommit], options);
  const nameStatus = await runGit([...filters, 'diff', ...diffArgs, '--name-status', baseCommit], options);
  const untracked = await runGit(['ls-files', '--others', '--exclude-standard'], options);
  const head = await runGit(['rev-parse', '--verify', 'HEAD'], options);

  let insertions = 0;
  let deletions = 0;
  const changedFiles = [];
  for (const line of numstat.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const file = parts.slice(2).join('\t');
    insertions += add;
    deletions += del;
    changedFiles.push(file);
  }

  const modifiedFiles = [];
  const addedFiles = [];
  const deletedFiles = [];
  const renamedFiles = [];
  const touchedExistingTestFiles = [];
  const addedTestFiles = [];

  for (const line of nameStatus.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0] || '';
    if (code.startsWith('R') || code.startsWith('C')) {
      const fromPath = parts[1];
      const toPath = parts[2];
      renamedFiles.push({ from: fromPath, to: toPath, status: code });
      if (code.startsWith('R') && (matchesTestPath(fromPath, testPatterns) || matchesTestPath(toPath, testPatterns))) {
        if (!touchedExistingTestFiles.includes(fromPath)) touchedExistingTestFiles.push(fromPath);
      }
      continue;
    }
    const filePath = parts[1];
    if (!filePath) continue;
    if (code === 'A') {
      addedFiles.push(filePath);
      if (matchesTestPath(filePath, testPatterns)) addedTestFiles.push(filePath);
    } else if (code === 'D') {
      deletedFiles.push(filePath);
      if (matchesTestPath(filePath, testPatterns)) touchedExistingTestFiles.push(filePath);
    } else {
      modifiedFiles.push(filePath);
      if (matchesTestPath(filePath, testPatterns)) touchedExistingTestFiles.push(filePath);
    }
  }

  const untrackedFiles = untracked.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const filePath of untrackedFiles) {
    if (matchesTestPath(filePath, testPatterns)) addedTestFiles.push(filePath);
  }

  const allChangedSet = new Set([...changedFiles, ...untrackedFiles]);
  return {
    baseCommit,
    headCommit: head.stdout.trim(),
    filesChanged: allChangedSet.size,
    insertions,
    deletions,
    changedFiles: [...allChangedSet].sort(),
    modifiedFiles,
    addedFiles,
    deletedFiles,
    renamedFiles,
    untrackedFiles,
    touchedExistingTests: touchedExistingTestFiles.length > 0,
    touchedExistingTestFiles: [...new Set(touchedExistingTestFiles)].sort(),
    addedTestFiles: [...new Set(addedTestFiles)].sort(),
  };
}

class WorktreeLifecycleService {
  constructor({
    repository = null,
    workspace = null,
    worktreeRoot = null,
    worktreeLockRegistry = null,
    registeredChecks = [],
    testPatterns = null,
    now = () => new Date().toISOString(),
  } = {}) {
    this.workspace = workspace || null;
    this.repository = repository || workspace?.repository || null;
    if (!this.repository) {
      throw fail('WT_STORE_REQUIRED', 'WorktreeLifecycleService 需要 UnifiedWorkspaceStore repository。');
    }
    const baseRoot = worktreeRoot || (workspace?.dir ? path.join(workspace.dir, 'worktrees') : null);
    if (typeof baseRoot !== 'string' || !path.isAbsolute(baseRoot) || baseRoot.includes('\0')) {
      throw fail('WT_ROOT_INVALID', 'WorktreeLifecycleService 需要明确的绝对 worktreeRoot 目录。');
    }
    fs.mkdirSync(baseRoot, { recursive: true, mode: 0o700 });
    this.worktreeRoot = fs.realpathSync(baseRoot);
    this.worktreeLockRegistry = worktreeLockRegistry || workspace?.worktreeLockRegistry || null;
    this.testPatterns = Array.isArray(testPatterns) ? testPatterns : null;
    this.now = now;
    this.checkRegistry = new Map();
    this._repoQueues = new Map();
    this._activeHandles = new Map();
    this._seenSpaces = new Set(['personal']);
    this._closed = false;

    for (const check of registeredChecks || []) {
      const normalized = validateRegisteredCheck(check);
      this.checkRegistry.set(normalized.id, normalized);
    }

    if (this.worktreeLockRegistry && typeof this.worktreeLockRegistry.registerExternalConflictChecker === 'function') {
      this._unregisterConflictChecker = this.worktreeLockRegistry.registerExternalConflictChecker(({ realCwd, excludeOwnerId }) =>
        this.findPersistedConflict({ realCwd, excludeOwnerId })
      );
    } else {
      this._unregisterConflictChecker = null;
    }
  }

  registerCheck(check) {
    const normalized = validateRegisteredCheck(check);
    this.checkRegistry.set(normalized.id, normalized);
    return normalized;
  }

  enqueueRepoOperation(repoCommonDir, fn) {
    const key = canonicalRealDir(repoCommonDir, 'WT_REPO_INVALID', '仓库 commonDir');
    const prev = this._repoQueues.get(key) || Promise.resolve();
    const task = prev.catch(() => {}).then(() => fn(key));
    const tail = task.catch(() => {});
    this._repoQueues.set(key, tail);
    tail.finally(() => {
      if (this._repoQueues.get(key) === tail) {
        this._repoQueues.delete(key);
      }
    });
    return task;
  }

  _listLeases(spaceId = 'personal') {
    this._seenSpaces.add(spaceId);
    try {
      return this.repository.listEntities({ spaceId, type: 'WorktreeLease' });
    } catch (error) {
      if (['INVALID_ARGUMENT', 'SCOPE_DENIED', 'UW_SCOPE_REVOKED'].includes(error?.code)) return [];
      throw error;
    }
  }

  getLease(spaceId = 'personal', leaseId) {
    this._seenSpaces.add(spaceId);
    return this.repository.getEntity({ spaceId, ref: { type: 'WorktreeLease', id: leaseId } });
  }

  listLeases({ spaceId = 'personal', projectId = null, taskId = null, status = null } = {}) {
    return this._listLeases(spaceId).filter(lease =>
      (!projectId || lease.projectId === projectId) &&
      (!taskId || lease.taskId === taskId) &&
      (!status || lease.status === status)
    );
  }

  findPersistedConflict({ realCwd, excludeOwnerId = null } = {}) {
    if (this._closed || !realCwd) return null;
    for (const spaceId of this._seenSpaces) {
      for (const lease of this._listLeases(spaceId)) {
        if (lease.status === 'released') continue;
        if (excludeOwnerId && (lease.id === excludeOwnerId || lease.runId === excludeOwnerId)) continue;
        if (lease.worktreePath && pathsOverlap(lease.worktreePath, realCwd)) {
          return {
            ownerId: lease.id,
            runId: lease.runId || null,
            status: lease.status,
            spaceId,
            worktreePath: lease.worktreePath,
          };
        }
      }
    }
    return null;
  }

  _assertControlEpoch(spaceId, { threadId = null, lease = null, expectedControlEpoch = null, checkThreadMatch = true } = {}) {
    const resolvedThreadId = threadId || lease?.threadId || null;
    if (expectedControlEpoch !== undefined && expectedControlEpoch !== null) {
      if (!Number.isSafeInteger(expectedControlEpoch) || expectedControlEpoch < 0) {
        throw fail('UW_STALE_CONTROL_EPOCH', 'controlEpoch 参数无效。');
      }
      if (lease && Number.isSafeInteger(lease.controlEpoch) && lease.controlEpoch !== expectedControlEpoch) {
        throw fail('UW_STALE_CONTROL_EPOCH', '工作树租约 controlEpoch 已过期，请刷新后重试。', {
          expectedControlEpoch,
          actualControlEpoch: lease.controlEpoch,
        });
      }
    }
    if (resolvedThreadId) {
      let thread = null;
      try {
        thread = this.repository.getEntity({ spaceId, ref: { type: 'Thread', id: resolvedThreadId } });
      } catch (error) {
        if (error?.code !== 'NOT_FOUND') throw error;
      }
      if (thread) {
        const threadEpoch = Number.isSafeInteger(thread.controlEpoch) ? thread.controlEpoch : 0;
        if (expectedControlEpoch !== undefined && expectedControlEpoch !== null && threadEpoch !== expectedControlEpoch) {
          throw fail('UW_STALE_CONTROL_EPOCH', '会话 controlEpoch 已更新，拒绝使用旧 epoch 执行工作树命令。', {
            expectedControlEpoch,
            actualControlEpoch: threadEpoch,
            threadId: resolvedThreadId,
          });
        }
        if (checkThreadMatch && lease && Number.isSafeInteger(lease.controlEpoch) && threadEpoch !== lease.controlEpoch) {
          throw fail('UW_STALE_CONTROL_EPOCH', '工作树租约绑定的会话 controlEpoch 已过期，请重新审视隔离状态。', {
            leaseControlEpoch: lease.controlEpoch,
            actualControlEpoch: threadEpoch,
            threadId: resolvedThreadId,
          });
        }
      }
    }
  }

  _resolveThreadControlEpoch(spaceId, threadId, explicitControlEpoch = null) {
    if (threadId) {
      const thread = this.repository.getEntity({ spaceId, ref: { type: 'Thread', id: threadId } });
      const threadEpoch = Number.isSafeInteger(thread?.controlEpoch) ? thread.controlEpoch : 0;
      if (explicitControlEpoch !== null && explicitControlEpoch !== undefined && explicitControlEpoch !== threadEpoch) {
        throw fail('UW_STALE_CONTROL_EPOCH', '会话 controlEpoch 与预期不一致，请刷新当前会话后重试。', {
          expectedControlEpoch: explicitControlEpoch,
          actualControlEpoch: threadEpoch,
          threadId,
        });
      }
      return threadEpoch;
    }
    if (explicitControlEpoch !== null && explicitControlEpoch !== undefined) {
      if (!Number.isSafeInteger(explicitControlEpoch) || explicitControlEpoch < 0) {
        throw fail('UW_STALE_CONTROL_EPOCH', 'controlEpoch 必须是非负安全整数。');
      }
      return explicitControlEpoch;
    }
    return 0;
  }

  _buildLeaseEntity(fields) {
    return {
      type: 'WorktreeLease',
      id: fields.id,
      projectId: fields.projectId,
      taskId: fields.taskId,
      runId: fields.runId,
      ...(fields.threadId ? { threadId: fields.threadId } : {}),
      ...(fields.rootId ? { rootId: fields.rootId } : {}),
      botRef: clone(fields.botRef),
      repoCommonDir: fields.repoCommonDir,
      worktreePath: fields.worktreePath,
      branch: fields.branch,
      baseCommit: fields.baseCommit,
      status: fields.status,
      controlEpoch: fields.controlEpoch,
      autonomyLevel: 'L1',
      outcomeUnknownReason: fields.outcomeUnknownReason ?? null,
      quarantinedAt: fields.quarantinedAt ?? null,
      settledAt: fields.settledAt ?? null,
      releasedAt: fields.releasedAt ?? null,
      ...(fields.resolutionReason != null ? { resolutionReason: fields.resolutionReason } : {}),
      ...(fields.verificationSummary != null ? { verificationSummary: clone(fields.verificationSummary) } : {}),
      ...(fields.reviewSummary != null ? { reviewSummary: clone(fields.reviewSummary) } : {}),
    };
  }

  _compactVerificationSummary(verifierReceipt) {
    if (!verifierReceipt || typeof verifierReceipt !== 'object') return null;
    return {
      ok: verifierReceipt.ok === true,
      exitCode: verifierReceipt.exitCode ?? null,
      timedOut: verifierReceipt.timedOut === true,
      checksCount: Number.isSafeInteger(verifierReceipt.checksCount) ? verifierReceipt.checksCount : 0,
      touchedExistingTests: verifierReceipt.touchedExistingTests === true,
      touchedExistingTestFiles: Array.isArray(verifierReceipt.touchedExistingTestFiles)
        ? verifierReceipt.touchedExistingTestFiles.slice(0, 20)
        : [],
      filesChanged: verifierReceipt.diffStats?.filesChanged ?? 0,
      insertions: verifierReceipt.diffStats?.insertions ?? 0,
      deletions: verifierReceipt.diffStats?.deletions ?? 0,
      logSummary: String(verifierReceipt.logSummary || '').slice(0, 1200),
      verifiedAt: verifierReceipt.verifiedAt || this.now(),
    };
  }

  _saveLease(spaceId, operationId, entity, expectedRevision = 0, activityEvent = null) {
    const commands = [{ kind: 'put', entity: stripReserved(entity), expectedRevision }];
    if (activityEvent) {
      commands.push({ kind: 'activity', event: activityEvent });
    }
    const result = this.repository.apply({
      spaceId,
      operationId,
      actorRef: ACTOR_REF,
      commands,
    });
    return result.results[0].entity;
  }

  async createWorktreeLease({
    spaceId = 'personal',
    projectId,
    taskId,
    runId,
    botRef,
    repoPath,
    rootId = null,
    threadId = null,
    controlEpoch = null,
    operationId = null,
    beforeCreate,
    goalIsolation = false,
  } = {}) {
    if (this._closed) throw fail('WT_CLOSED', 'WorktreeLifecycleService 已关闭。');
    if (typeof projectId !== 'string' || !projectId.trim()) throw fail('WT_INVALID_INPUT', '缺少 projectId。');
    if (typeof taskId !== 'string' || !taskId.trim()) throw fail('WT_INVALID_INPUT', '缺少 taskId。');
    if (typeof runId !== 'string' || !runId.trim()) throw fail('WT_INVALID_INPUT', '缺少 runId。');
    if (!botRef || botRef.type !== 'BotInstanceRef' || typeof botRef.id !== 'string' || !botRef.id.trim()) {
      throw fail('WT_INVALID_INPUT', '缺少有效 botRef。');
    }

    const boundControlEpoch = this._resolveThreadControlEpoch(spaceId, threadId, controlEpoch);
    beforeCreate?.();
    const repo = await resolveGitRepository(repoPath, { goalIsolation });

    return this.enqueueRepoOperation(repo.repoCommonDir, async () => {
      if (this._closed) throw fail('WT_CLOSED', 'WorktreeLifecycleService 已关闭。');
      const liveControlEpoch = this._resolveThreadControlEpoch(spaceId, threadId, boundControlEpoch);

      if (operationId) {
        const prior = this.repository.getOperation({ spaceId, operationId });
        const saved = prior?.results?.map(r => r.entity).find(e => e?.type === 'WorktreeLease');
        if (saved) {
          if (saved.taskId !== taskId || saved.projectId !== projectId) {
            throw fail('OPERATION_CONFLICT', 'WorktreeLease 操作标识已用于另一任务。');
          }
          return { lease: saved, duplicate: true, repo };
        }
      }

      const existingTaskLease = this._listLeases(spaceId).find(
        l => l.taskId === taskId && l.status !== 'released'
      );
      if (existingTaskLease) {
        throw fail(
          'WT_TASK_BLOCKED_BY_LEASE',
          `任务 "${taskId}" 仍存在未释放的工作树租约 (${existingTaskLease.status})，禁止自动重开或覆盖现场。`,
          { existingLeaseId: existingTaskLease.id, existingStatus: existingTaskLease.status }
        );
      }

      const leaseId = 'wtlease_' + sha([spaceId, projectId, taskId, runId, liveControlEpoch, crypto.randomUUID()]).slice(0, 32);
      const branch = buildIsolatedBranchName({
        spaceId,
        projectId,
        taskId,
        runId,
        leaseId,
        controlEpoch: liveControlEpoch,
      });

      const spaceDir = path.join(this.worktreeRoot, sanitizePathSegment(spaceId, 'personal'));
      fs.mkdirSync(spaceDir, { recursive: true, mode: 0o700 });
      const canonicalSpaceDir = fs.realpathSync(spaceDir);
      const dirSlug = sanitizeTaskSegment(taskId) + '-' + branch.split('/').pop();
      const targetPath = path.join(canonicalSpaceDir, dirSlug);

      if (pathsOverlap(targetPath, repo.topLevel) || pathsOverlap(targetPath, repo.repoCommonDir)) {
        throw fail('WT_ISOLATION_VIOLATION', '隔离 worktree 路径不得与主仓库目录重叠。');
      }
      if (fs.existsSync(targetPath)) {
        throw fail('WT_PATH_EXISTS', '隔离 worktree 目标目录已存在。');
      }

      const persistedConflict = this.findPersistedConflict({ realCwd: targetPath, excludeOwnerId: runId });
      if (persistedConflict) {
        throw fail('UW_WORKTREE_BUSY', '隔离 worktree 路径被未释放的租约占用。', { persistedConflict });
      }
      if (this.worktreeLockRegistry) {
        this.worktreeLockRegistry.assertAvailable({
          realCwd: targetPath,
          rootId: projectId,
          threadId,
          readOnly: false,
          excludeOwnerId: runId,
        });
      }

      beforeCreate?.(repo);
      await runGit(['worktree', 'add', ...(goalIsolation ? ['--no-checkout'] : []), '-b', branch, targetPath, repo.baseCommit], {
        cwd: repo.topLevel, goalIsolation,
      });

      let canonicalWorktreePath;
      let memoryLock = null;
      try {
        if (goalIsolation) await checkoutGoalWorktree(repo, targetPath, beforeCreate);
        canonicalWorktreePath = fs.realpathSync(targetPath);
        if (this.worktreeLockRegistry) {
          memoryLock = this.worktreeLockRegistry.acquire({
            realCwd: canonicalWorktreePath,
            rootId: projectId,
            ownerKind: 'worktree-lease',
            ownerId: leaseId,
            threadId,
            readOnly: false,
            excludeOwnerId: runId,
          });
        }
        const entity = this._buildLeaseEntity({
          id: leaseId,
          projectId,
          taskId,
          runId,
          threadId,
          rootId,
          botRef,
          repoCommonDir: repo.repoCommonDir,
          worktreePath: canonicalWorktreePath,
          branch,
          baseCommit: repo.baseCommit,
          status: 'active',
          controlEpoch: liveControlEpoch,
          outcomeUnknownReason: null,
          quarantinedAt: null,
          settledAt: null,
          releasedAt: null,
        });
        const opId = operationId || 'wt_create_' + leaseId;
        const saved = this._saveLease(spaceId, opId, entity, 0, {
          action: 'worktree_lease_acquired',
          objectRef: { type: 'WorktreeLease', id: leaseId },
          taskRef: { type: 'WorkTask', id: taskId },
          evidence: {
            kind: 'worktree-lifecycle',
            leaseId,
            branch,
            baseCommit: repo.baseCommit,
            controlEpoch: liveControlEpoch,
          },
        });
        this._activeHandles.set(leaseId, {
          spaceId,
          leaseId,
          worktreePath: canonicalWorktreePath,
          memoryLock,
        });
        return {
          lease: saved,
          worktreePath: canonicalWorktreePath,
          branch,
          baseCommit: repo.baseCommit,
          repoCommonDir: repo.repoCommonDir,
          controlEpoch: liveControlEpoch,
        };
      } catch (error) {
        try { memoryLock?.release(); } catch (_) {}
        try {
          await runGit(['-C', repo.repoCommonDir, 'worktree', 'remove', '--force', targetPath], { cwd: repo.repoCommonDir, goalIsolation });
        } catch (_) {}
        try {
          await runGit(['-C', repo.repoCommonDir, 'branch', '-D', branch], { cwd: repo.repoCommonDir, goalIsolation });
        } catch (_) {}
        throw error;
      }
    });
  }

  _releaseMemoryHandle(leaseId) {
    const handle = this._activeHandles.get(leaseId);
    if (handle) {
      try { handle.memoryLock?.release(); } catch (_) {}
      this._activeHandles.delete(leaseId);
    }
  }

  settleLease({
    spaceId = 'personal',
    leaseId,
    threadId = null,
    expectedRevision = null,
    expectedControlEpoch = null,
    operationId = null,
    verifierReceipt = null,
  } = {}) {
    const current = this.getLease(spaceId, leaseId);
    if (current.status === 'quarantined') {
      throw fail('WT_LEASE_QUARANTINED', '处于隔离状态的 worktree 不能直接结算，请先人工核查。');
    }
    if (current.status === 'released') {
      throw fail('WT_ALREADY_RELEASED', 'worktree 租约已释放。');
    }
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw fail('REVISION_CONFLICT', 'WorktreeLease 版本已变更，请重新读取。');
    }
    this._assertControlEpoch(spaceId, { threadId, lease: current, expectedControlEpoch });
    if (current.status === 'settled') {
      this._releaseMemoryHandle(leaseId);
      return current;
    }
    const settledAt = this.now();
    const verificationSummary = this._compactVerificationSummary(verifierReceipt);
    const next = {
      ...stripReserved(current),
      status: 'settled',
      settledAt,
      ...(verificationSummary ? { verificationSummary } : {}),
    };
    const saved = this._saveLease(
      spaceId,
      operationId || 'wt_settle_' + leaseId + '_' + current.revision,
      next,
      current.revision,
      {
        action: 'worktree_lease_settled',
        objectRef: { type: 'WorktreeLease', id: leaseId },
        taskRef: { type: 'WorkTask', id: current.taskId },
        evidence: {
          kind: 'worktree-lifecycle',
          leaseId,
          status: 'settled',
          controlEpoch: current.controlEpoch,
          ...(verifierReceipt ? {
            verifierOk: verifierReceipt.ok === true,
            touchedExistingTests: verifierReceipt.touchedExistingTests === true,
            filesChanged: verifierReceipt.diffStats?.filesChanged ?? null,
          } : {}),
        },
      }
    );
    this._releaseMemoryHandle(leaseId);
    return saved;
  }

  attachReviewSummary({
    spaceId = 'personal',
    leaseId,
    reviewSummary,
    threadId = null,
    expectedRevision = null,
    expectedControlEpoch = null,
    operationId = null,
  } = {}) {
    const current = this.getLease(spaceId, leaseId);
    if (current.status === 'released') {
      throw fail('WT_ALREADY_RELEASED', '已释放的 worktree 无法附加审阅摘要。');
    }
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw fail('REVISION_CONFLICT', 'WorktreeLease 版本已变更，请重新读取。');
    }
    this._assertControlEpoch(spaceId, { threadId, lease: current, expectedControlEpoch });
    const compact = reviewSummary && typeof reviewSummary === 'object' ? {
      status: String(reviewSummary.status || 'unknown').slice(0, 64),
      reviewerId: reviewSummary.reviewerId ? String(reviewSummary.reviewerId).slice(0, 120) : null,
      reason: String(reviewSummary.reason || '').slice(0, 400),
      quotes: Array.isArray(reviewSummary.quotes) ? reviewSummary.quotes.slice(0, 8).map(q => String(q).slice(0, 300)) : [],
      reviewedAt: reviewSummary.at || this.now(),
    } : null;
    if (!compact) return current;
    const next = {
      ...stripReserved(current),
      reviewSummary: compact,
    };
    return this._saveLease(
      spaceId,
      operationId || 'wt_review_' + leaseId + '_' + current.revision,
      next,
      current.revision
    );
  }

  quarantineLease({
    spaceId = 'personal',
    leaseId,
    reason = 'outcome_unknown',
    threadId = null,
    expectedRevision = null,
    expectedControlEpoch = null,
    operationId = null,
  } = {}) {
    const current = this.getLease(spaceId, leaseId);
    if (current.status === 'released') {
      throw fail('WT_ALREADY_RELEASED', '已释放的 worktree 无法转入隔离。');
    }
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw fail('REVISION_CONFLICT', 'WorktreeLease 版本已变更，请重新读取。');
    }
    this._assertControlEpoch(spaceId, { threadId, lease: current, expectedControlEpoch, checkThreadMatch: false });
    if (current.status === 'quarantined') {
      this._releaseMemoryHandle(leaseId);
      return current;
    }
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 512) : 'outcome_unknown';
    const next = {
      ...stripReserved(current),
      status: 'quarantined',
      outcomeUnknownReason: cleanReason,
      quarantinedAt: this.now(),
    };
    const saved = this._saveLease(
      spaceId,
      operationId || 'wt_quarantine_' + leaseId + '_' + current.revision,
      next,
      current.revision,
      {
        action: 'worktree_lease_quarantined',
        objectRef: { type: 'WorktreeLease', id: leaseId },
        taskRef: { type: 'WorkTask', id: current.taskId },
        evidence: {
          kind: 'worktree-lifecycle',
          leaseId,
          status: 'quarantined',
          outcomeUnknownReason: cleanReason,
          worktreePreserved: true,
        },
      }
    );
    this._releaseMemoryHandle(leaseId);
    return saved;
  }

  async verifyWorktree({
    spaceId = 'personal',
    leaseId = null,
    worktreePath = null,
    baseCommit = null,
    registeredChecks = [],
    checkIds = null,
    signal = null,
    goalIsolation = false,
  } = {}) {
    let lease = null;
    if (leaseId) {
      lease = this.getLease(spaceId, leaseId);
    }
    const targetPath = worktreePath || lease?.worktreePath;
    const resolvedBase = baseCommit || lease?.baseCommit;
    if (!targetPath || !resolvedBase) {
      throw fail('WT_VERIFIER_INPUT_INVALID', 'Verifier 需要有效的 worktreePath 和 baseCommit。');
    }
    const canonicalPath = canonicalRealDir(targetPath, 'WT_PATH_INVALID', 'worktree 目录');
    if (lease && canonicalPath !== lease.worktreePath) {
      throw fail('WT_PATH_MISMATCH', 'worktree 路径与租约记录不一致。');
    }

    const checksToRun = [];
    if (Array.isArray(checkIds) && checkIds.length) {
      for (const checkId of checkIds) {
        if (!this.checkRegistry.has(checkId)) {
          throw fail('WT_VERIFIER_UNREGISTERED_COMMAND', `未登记的检查项：${String(checkId)}`);
        }
        checksToRun.push(this.checkRegistry.get(checkId));
      }
    }
    for (const rawCheck of registeredChecks || []) {
      checksToRun.push(validateRegisteredCheck(rawCheck, this.checkRegistry.size ? this.checkRegistry : null));
    }

    const checkResults = [];
    for (const check of checksToRun) {
      const result = await runCommandInWorktree(check.command, check.args, {
        cwd: canonicalPath,
        timeoutMs: check.timeoutMs,
        signal,
      });
      checkResults.push({
        id: check.id,
        label: check.label,
        command: path.basename(check.command),
        args: check.args,
        allowlistKey: check.allowlistKey,
        ...result,
      });
    }

    const diffStats = await computeWorktreeDiffStats(canonicalPath, resolvedBase, {
      testPatterns: this.testPatterns,
      goalIsolation,
    });
    const allOk = checkResults.every(item => item.ok);
    const firstFailed = checkResults.find(item => !item.ok) || null;
    const exitCode = checkResults.length === 0 ? 0 : (allOk ? 0 : (firstFailed?.exitCode ?? 1));
    const timedOut = checkResults.some(item => item.timedOut);
    const logSummary = checkResults
      .map(item => `[${item.label}] exit=${item.exitCode ?? 'null'} ${item.ok ? 'PASS' : 'FAIL'}${item.stderrSummary ? ' | ' + item.stderrSummary.slice(0, 240) : item.stdoutSummary ? ' | ' + item.stdoutSummary.slice(0, 240) : ''}`)
      .join('\n')
      .slice(0, 2000);

    return {
      ok: allOk,
      exitCode,
      timedOut,
      checksCount: checkResults.length,
      checks: checkResults,
      logSummary: logSummary || '未配置额外测试命令，仅完成 Git diff 与既有测试改动检查。',
      diffStats,
      touchedExistingTests: diffStats.touchedExistingTests,
      touchedExistingTestFiles: diffStats.touchedExistingTestFiles,
      addedTestFiles: diffStats.addedTestFiles,
      baseCommit: diffStats.baseCommit,
      headCommit: diffStats.headCommit,
      verifiedAt: this.now(),
      l2AllowlistSeam: {
        autonomyLevel: 'L1',
        autoAdvanceAllowed: false,
        eligibleIfL2Enabled: Boolean(allOk && !diffStats.touchedExistingTests),
        reason: 'L1_ONLY_PHASE2',
      },
    };
  }

  async _removeWorktreeAndOptionalBranch(lease, { deleteBranch = false } = {}) {
    await this.enqueueRepoOperation(lease.repoCommonDir, async commonDir => {
      if (lease.worktreePath && fs.existsSync(lease.worktreePath)) {
        try {
          await runGit(['-C', commonDir, 'worktree', 'remove', '--force', lease.worktreePath], { cwd: commonDir });
        } catch (error) {
          // If worktree metadata is stale, prune after direct removal fallback only if inside worktreeRoot.
          if (pathsOverlap(lease.worktreePath, this.worktreeRoot) && lease.worktreePath !== this.worktreeRoot) {
            fs.rmSync(lease.worktreePath, { recursive: true, force: true });
            await runGit(['-C', commonDir, 'worktree', 'prune'], { cwd: commonDir });
          } else {
            throw error;
          }
        }
      } else {
        try {
          await runGit(['-C', commonDir, 'worktree', 'prune'], { cwd: commonDir });
        } catch (_) {}
      }
      if (deleteBranch && typeof lease.branch === 'string' && lease.branch.startsWith('bot/')) {
        try {
          await runGit(['-C', commonDir, 'branch', '-D', lease.branch], { cwd: commonDir });
        } catch (_) { /* Branch may not exist if never created or already pruned. */ }
      }
    });
  }

  async acceptLease({
    spaceId = 'personal',
    leaseId,
    action = 'continue_local',
    humanConfirmed = false,
    requestedAutonomyLevel = 'L1',
    threadId = null,
    expectedRevision = null,
    expectedControlEpoch = null,
    verifierReceipt = null,
    cleanupWorktree = false,
    commitMessage = null,
    operationId = null,
  } = {}) {
    const current = this.getLease(spaceId, leaseId);
    const policy = assertL1Confirmation(action, {
      humanConfirmed,
      requestedAutonomyLevel,
      lease: current,
      verifierReceipt,
    });
    if (current.status !== 'settled') {
      throw fail('WT_LEASE_NOT_SETTLED', `仅已结算（settled）的工作树可人工采纳，当前状态：${current.status}`);
    }
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw fail('REVISION_CONFLICT', 'WorktreeLease 版本已变更，请重新读取。');
    }
    this._assertControlEpoch(spaceId, { threadId, lease: current, expectedControlEpoch });

    // This host can commit a bot's isolated branch, but cannot apply
    // a reviewed change to a target branch. Do not issue an adoption receipt
    // (or clean up the candidate tree) for an operation that did not happen.
    if (action === 'merge') {
      throw fail('WT_MERGE_NOT_IMPLEMENTED', '尚未执行 Git 合并。请保留隔离工作树，核对后另行合并。');
    }

    let commitSha = null;
    if (action === 'commit_bot_branch') {
      commitSha = await this.enqueueRepoOperation(current.repoCommonDir, async () => {
        const wt = canonicalRealDir(current.worktreePath, 'WT_PATH_INVALID', 'worktree 目录');
        const status = await runGit(['-C', wt, 'status', '--porcelain'], { cwd: wt });
        if (status.stdout.trim()) {
          await runGit(['-C', wt, 'add', '-A'], { cwd: wt });
          const msg = typeof commitMessage === 'string' && commitMessage.trim()
            ? commitMessage.trim().slice(0, 200)
            : `Bot Studio L1 accepted work (${current.taskId})`;
          await runGit([
            '-C', wt,
            '-c', 'user.name=Bot Studio L1',
            '-c', 'user.email=botstudio-local@invalid',
            'commit', '-m', msg,
          ], { cwd: wt });
        }
        const head = await runGit(['-C', wt, 'rev-parse', '--verify', 'HEAD'], { cwd: wt });
        return head.stdout.trim();
      });
    }

    const shouldCleanup = cleanupWorktree === true || action === 'commit_bot_branch';
    if (shouldCleanup) {
      await this._removeWorktreeAndOptionalBranch(current, { deleteBranch: false });
    }

    const next = {
      ...stripReserved(current),
      status: shouldCleanup ? 'released' : current.status,
      resolutionReason: 'accepted:' + action,
      ...(shouldCleanup ? { releasedAt: this.now() } : {}),
    };
    const saved = this._saveLease(
      spaceId,
      operationId || 'wt_accept_' + leaseId + '_' + current.revision,
      next,
      current.revision,
      {
        action: 'worktree_lease_accepted',
        objectRef: { type: 'WorktreeLease', id: leaseId },
        taskRef: { type: 'WorkTask', id: current.taskId },
        evidence: {
          kind: 'worktree-lifecycle',
          leaseId,
          acceptedAction: action,
          autonomyLevel: policy.autonomyLevel,
          branch: current.branch,
          ...(commitSha ? { commitSha } : {}),
          worktreeCleanedUp: shouldCleanup,
        },
      }
    );
    if (shouldCleanup) this._releaseMemoryHandle(leaseId);
    return { lease: saved, action, commitSha, policy, cleanedUp: shouldCleanup };
  }

  async discardLease({
    spaceId = 'personal',
    leaseId,
    humanConfirmed = false,
    requestedAutonomyLevel = 'L1',
    threadId = null,
    expectedRevision = null,
    expectedControlEpoch = null,
    reason = 'human_discarded',
    operationId = null,
  } = {}) {
    const current = this.getLease(spaceId, leaseId);
    if (requestedAutonomyLevel !== undefined && requestedAutonomyLevel !== null && requestedAutonomyLevel !== 'L1') {
      throw fail('WT_L2_DISABLED', '当前阶段禁止自动清理，必须保持 L1 人工确认。');
    }
    if (humanConfirmed !== true) {
      throw fail('WT_HUMAN_CONFIRMATION_REQUIRED', '废弃工作树与隔离分支必须由用户显式确认（L1）。');
    }
    if (current.status === 'active') {
      throw fail('WT_LEASE_ACTIVE', '工作树仍在执行中，请先停止或隔离后再废弃。');
    }
    if (expectedRevision !== null && expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw fail('REVISION_CONFLICT', 'WorktreeLease 版本已变更，请重新读取。');
    }
    this._assertControlEpoch(spaceId, { threadId, lease: current, expectedControlEpoch, checkThreadMatch: false });

    if (current.status === 'released') {
      this._releaseMemoryHandle(leaseId);
      return { lease: current, discarded: true, alreadyReleased: true };
    }

    await this._removeWorktreeAndOptionalBranch(current, { deleteBranch: true });

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 1024) : 'human_discarded';
    const next = {
      ...stripReserved(current),
      status: 'released',
      releasedAt: this.now(),
      resolutionReason: cleanReason,
    };
    const saved = this._saveLease(
      spaceId,
      operationId || 'wt_discard_' + leaseId + '_' + current.revision,
      next,
      current.revision,
      {
        action: 'worktree_lease_discarded',
        objectRef: { type: 'WorktreeLease', id: leaseId },
        taskRef: { type: 'WorkTask', id: current.taskId },
        evidence: {
          kind: 'worktree-lifecycle',
          leaseId,
          reason: String(reason || 'human_discarded').slice(0, 200),
          branch: current.branch,
          previousStatus: current.status,
        },
      }
    );
    this._releaseMemoryHandle(leaseId);
    return { lease: saved, discarded: true, alreadyReleased: false };
  }

  recover({ spaceId = 'personal' } = {}) {
    const leases = this._listLeases(spaceId);
    const quarantined = [];
    const preservedSettled = [];
    const alreadyQuarantined = [];
    const released = [];

    for (const lease of leases) {
      if (lease.status === 'active') {
        if (this._activeHandles.has(lease.id)) continue;
        // Interrupted active lease across crash/restart: quarantine and preserve worktree on disk!
        const updated = this.quarantineLease({
          spaceId,
          leaseId: lease.id,
          reason: 'interrupted_before_settlement',
          expectedRevision: lease.revision,
          operationId: 'wt_recover_quarantine_' + lease.id + '_' + lease.revision,
        });
        quarantined.push(updated);
      } else if (lease.status === 'quarantined') {
        alreadyQuarantined.push(lease);
      } else if (lease.status === 'settled') {
        preservedSettled.push(lease);
      } else if (lease.status === 'released') {
        released.push(lease);
      }
    }

    return {
      spaceId,
      quarantined,
      alreadyQuarantined,
      preservedSettled,
      released,
    };
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    for (const leaseId of [...this._activeHandles.keys()]) {
      this._releaseMemoryHandle(leaseId);
    }
    try { this._unregisterConflictChecker?.(); } catch (_) {}
    this._unregisterConflictChecker = null;
  }
}

module.exports = {
  WorktreeLifecycleService,
  SUPERVISION_ACTIONS,
  LEASE_STATUSES,
  AUTONOMY_LEVEL,
  L1_ACTION_POLICY,
  sanitizeTaskSegment,
  buildIsolatedBranchName,
  resolveGitRepository,
  evaluateSupervisionActionPolicy,
  assertL1Confirmation,
  computeWorktreeDiffStats,
};
