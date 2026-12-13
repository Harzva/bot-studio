'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PANEL_ID = 'wemika/mac';
const SCRIPT = ['work', 'mac-finder-notes', 'studio-session.py'];
const MAX_OUTPUT = 32 * 1024;
const ROUTES = Object.freeze({
  start_live: { command: 'start', title: '启动 Finder 和备忘录小窗', wait: 0 },
  status_live: { command: 'status', title: '查看 WeMika 小窗状态', wait: 0 },
  stop_live: { command: 'stop', title: '关闭小窗并恢复窗口位置', wait: 65 },
});
const STATES = new Set(['idle', 'starting', 'live', 'stopping', 'closed', 'failed', 'orphaned', 'error']);
const CLI_ERRORS = new Map([
  ['other_live_round_running', ['WEMIKA_ROUND_BUSY', '已有另一轮 WeMika 测试正在运行。']],
  ['prior_note_attempt_unresolved', ['WEMIKA_NOTE_ATTEMPT_UNRESOLVED', '上一次测试备忘录有未确认的操作，请先核对该次会话。']],
  ['driver_lost_host_running', ['WEMIKA_HOST_ORPHANED', '小窗宿主仍在运行，但会话驱动不可用。']],
  ['window_restoration_unverified', ['WEMIKA_RESTORATION_UNVERIFIED', '小窗已退出，窗口位置恢复尚未核验。']],
  ['host_shutdown_unacknowledged', ['WEMIKA_SHUTDOWN_UNACKNOWLEDGED', '未收到小窗宿主退出确认。']],
  ['workspace_expired', ['WEMIKA_WORKSPACE_EXPIRED', '该测试会话的临时工作目录已过期。']],
  ['driver_identity_unavailable', ['WEMIKA_DRIVER_IDENTITY_UNAVAILABLE', '无法核验会话驱动身份。']],
  ['live_round_unavailable', ['WEMIKA_LIVE_ROUND_UNAVAILABLE', '本机 WeMika 会话驱动不可用。']],
  ['live_preview_unverified', ['WEMIKA_PREVIEW_UNVERIFIED', '未收到两路实时预览，请查看会话状态。']],
]);

function failure(message, code) {
  return Object.assign(new Error(message), { code });
}

function bindingFailure() {
  return failure('无法验证本机 WeMika 工作台配置。', 'WEMIKA_BINDING_INVALID');
}

function canonicalDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw bindingFailure();
  const resolved = fs.realpathSync(value);
  const info = fs.statSync(resolved);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) throw bindingFailure();
  return resolved;
}

function readScriptDigest(script) {
  if (fs.realpathSync(script) !== script) throw bindingFailure();
  const info = fs.lstatSync(script);
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0 || info.size > 256 * 1024) {
    throw bindingFailure();
  }
  return createHash('sha256').update(fs.readFileSync(script)).digest('hex');
}

function privateStateDirectory(profile, botId, create) {
  let directory = profile;
  for (const part of ['wemika-studio', botId]) {
    directory = path.join(directory, part);
    if (create) {
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    let info;
    try { info = fs.lstatSync(directory); } catch (error) {
      if (!create && error.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw bindingFailure();
  }
  return directory;
}

function isPlainObject(object) {
  return object !== null && typeof object === 'object' && Object.getPrototypeOf(object) === Object.prototype;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function publicResult(raw, route) {
  if (!isPlainObject(raw) || raw.action !== route.command || typeof raw.ok !== 'boolean' || !STATES.has(raw.state)) {
    throw failure('WeMika 返回的状态无法核验。', 'WEMIKA_RECEIPT_INVALID');
  }
  const issue = CLI_ERRORS.get(raw.code) ?? ['WEMIKA_SESSION_FAILED', 'WeMika 会话未能完成该操作。'];
  if (!raw.ok && route.command !== 'status') throw failure(issue[1], issue[0]);
  if (route.command === 'start' && !['starting', 'live'].includes(raw.state)) {
    throw failure('WeMika 未启动，请查看会话状态。', 'WEMIKA_START_INCOMPLETE');
  }
  if (route.command === 'stop' && !['closed', 'idle'].includes(raw.state)) {
    throw failure('WeMika 尚未完成窗口归位，请查看会话状态。', 'WEMIKA_STOP_INCOMPLETE');
  }
  const result = { state: raw.state };
  if (!raw.ok) result.issue = issue[0];
  if (typeof raw.completed === 'boolean') result.completed = raw.completed;
  if (typeof raw.sessionID === 'string' && /^[0-9a-f]{32}$/.test(raw.sessionID)) result.sessionID = raw.sessionID;
  for (const field of ['finderWindowVerified', 'notesContentVerified', 'noteAttempted',
    'unresolvedNoteAttempt', 'compactVisible', 'alreadyClosed']) {
    if (typeof raw[field] === 'boolean') result[field] = raw[field];
  }
  // ScreenHost emits NSNumber bits for previewReady. The Python driver
  // passes them through unchanged, but normalizes panelVisible to booleans.
  const ready = raw.previewReady;
  if (Array.isArray(ready) && ready.length === 2 &&
      ready.every(value => typeof value === 'boolean' || value === 0 || value === 1)) {
    result.previewReady = ready.map(value => value === true || value === 1);
  }
  if (Array.isArray(raw.panelVisible) && raw.panelVisible.length === 2 &&
      raw.panelVisible.every(value => typeof value === 'boolean')) {
    result.panelVisible = raw.panelVisible;
  }
  for (const field of ['previewFrames', 'restoreCounts']) {
    if (Array.isArray(raw[field]) && raw[field].length === 2 && raw[field].every(isCount)) result[field] = raw[field];
  }
  if (Array.isArray(raw.displayIDs) && raw.displayIDs.length === 2 && new Set(raw.displayIDs).size === 2 &&
      raw.displayIDs.every(value => Number.isInteger(value) && value > 0 && value <= 0xffffffff)) {
    result.displayIDs = raw.displayIDs;
  }
  if (isCount(raw.hoverOpens)) result.hoverOpens = raw.hoverOpens;
  if (isPlainObject(raw.restored)) {
    result.restored = {
      finder: typeof raw.restored.finder === 'boolean' ? raw.restored.finder : null,
      notes: typeof raw.restored.notes === 'boolean' ? raw.restored.notes : null,
    };
  }
  if (['acknowledged', 'timeout', 'request_write_failed'].includes(raw.shutdownOutcome)) {
    result.shutdownOutcome = raw.shutdownOutcome;
  }
  return result;
}

function invoke(python, script, route, directory, signal) {
  return new Promise((resolve, reject) => {
    const args = [script, route.command, '--state-dir', directory, '--wait', String(route.wait)];
    execFile(python, args, {
      cwd: path.dirname(script),
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: os.tmpdir(), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT,
      timeout: route.wait * 1000 + 28000,
      signal,
    }, (error, stdout) => {
      if (signal?.aborted) return reject(failure('工作台调用已取消。', 'ABORTED'));
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return reject(failure('WeMika 状态回执超过处理上限。', 'WEMIKA_RECEIPT_INVALID'));
      }
      if (error?.killed) return reject(failure('等待 WeMika 会话响应超时。', 'TIMEOUT'));
      if (error && error.code !== 1) return reject(failure('本机 WeMika 会话驱动不可用。', 'WEMIKA_LIVE_ROUND_UNAVAILABLE'));
      try {
        const raw = JSON.parse(stdout);
        if (raw?.ok !== !error) throw failure('WeMika 返回的状态无法核验。', 'WEMIKA_RECEIPT_INVALID');
        resolve(publicResult(raw, route));
      } catch (issue) {
        reject(issue instanceof SyntaxError ? failure('WeMika 返回的状态无法核验。', 'WEMIKA_RECEIPT_INVALID') : issue);
      }
    });
  });
}

function createWemikaWorkbench({ profileDir, repositoryRoot, pythonPath, botId }) {
  let profile, script, python, scriptDigest;
  try {
    if (typeof botId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(botId) ||
        ['__proto__', 'constructor', 'prototype'].includes(botId) ||
        typeof pythonPath !== 'string' || !path.isAbsolute(pythonPath)) throw bindingFailure();
    profile = canonicalDirectory(profileDir);
    script = path.join(canonicalDirectory(repositoryRoot), ...SCRIPT);
    scriptDigest = readScriptDigest(script);
    python = fs.realpathSync(pythonPath);
    const interpreter = fs.statSync(python);
    if (!interpreter.isFile() || ![0, process.getuid?.()].includes(interpreter.uid) || (interpreter.mode & 0o022) !== 0) {
      throw bindingFailure();
    }
    fs.accessSync(python, fs.constants.X_OK);
  } catch {
    throw bindingFailure();
  }
  const revision = createHash('sha256').update(JSON.stringify([1, botId, profile, script, python, scriptDigest])).digest('hex');

  return {
    botId,
    revision,
    panels: [{
      id: PANEL_ID,
      title: 'WeMika Mac 虚拟小屏',
      actions: Object.entries(ROUTES).map(([id, route]) => ({
        id, title: route.title, tool: `wemika_${id}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      })),
    }],
    async execute(panelId, actionId, args, { signal } = {}) {
      if (signal?.aborted) throw failure('工作台调用已取消。', 'ABORTED');
      if (panelId !== PANEL_ID || !Object.hasOwn(ROUTES, actionId)) {
        throw failure('该 WeMika 工作台操作不可用。', 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
      }
      if (!isPlainObject(args) || Reflect.ownKeys(args).length !== 0) throw failure('WeMika 工作台操作无需参数。', 'BAD_ARGS');
      const route = ROUTES[actionId];
      let directory;
      try {
        if (readScriptDigest(script) !== scriptDigest) {
          throw failure('WeMika 会话驱动已变更，请刷新工作台。', 'DSH_WORKBENCH_STALE');
        }
        directory = privateStateDirectory(profile, botId, route.command === 'start');
      } catch (error) {
        if (error.code === 'DSH_WORKBENCH_STALE') throw error;
        throw bindingFailure();
      }
      if (!directory) return { state: 'idle', ...(route.command === 'stop' ? { completed: true } : {}) };
      return invoke(python, script, route, directory, signal);
    },
  };
}

function actionImpact(actionId, tr) {
  switch (actionId) {
    case 'start_live': return tr('将打开 Finder 和备忘录小窗，移动窗口、显示实时预览，并可能创建测试备忘录。',
      'Open Finder and Notes previews, move windows and potentially create a test note.');
    case 'stop_live': return tr('将关闭 WeMika 小窗，并尝试恢复 Finder 和备忘录窗口位置。',
      'Close WeMika previews and attempt to restore Finder and Notes windows.');
    case 'status_live': return tr('将核对本机 Finder 和备忘录小窗状态。', 'Check the state of local Finder and Notes previews.');
    default: throw failure('无效的 WeMika 工作台操作。', 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
  }
}

function connectDesktop({ binding, bridge, guard }) {
  const botId = binding.botId;
  const scope = { consumerBotId: botId, providerBotId: botId, guard };
  return {
    list: () => bridge.list(botId, scope),
    async invoke(payload) {
      // The existing renderer supplies an intent boolean. Never forward it
      // as approval. The DSH owner bridge always asks the native user.
      const allowed = ['actionNonce', 'workbenchRevision', 'panelId', 'actionId', 'arguments', 'approved'];
      if (!isPlainObject(payload) || Object.keys(payload).some(key => !allowed.includes(key)) ||
          payload.panelId !== PANEL_ID || !Object.hasOwn(ROUTES, payload.actionId) ||
          !isPlainObject(payload.arguments) || Object.keys(payload.arguments).length ||
          (Object.hasOwn(payload, 'approved') && payload.approved !== true)) {
        throw failure('无效的 WeMika 工作台请求。', 'DSH_REQUEST_INVALID');
      }
      if (payload.workbenchRevision !== binding.revision) throw failure('工作台修订已变更。', 'DSH_WORKBENCH_STALE');
      const request = { requestId: payload.actionNonce, botId, panelId: PANEL_ID, actionId: payload.actionId,
        workbenchRevision: binding.revision, arguments: {} };
      const controller = new AbortController();
      let receipt = await bridge.invoke(request, { ...scope, signal: controller.signal });
      try {
        const deadline = Date.now() + 180_000;
        while (receipt.status === 'accepted' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 200));
          receipt = bridge.status(request.requestId, scope);
        }
      } finally {
        if (receipt.status === 'accepted') controller.abort();
      }
      const result = { requestId: request.requestId, botId, panelId: PANEL_ID,
        actionId: request.actionId, workbenchRevision: binding.revision, status: receipt.status };
      if (receipt.status === 'completed' && receipt.result && STATES.has(receipt.result.state)) {
        return { ...result, ok: true, data: receipt.result };
      }
      const uncertain = receipt.status === 'unknown' || receipt.status === 'accepted' || receipt.status === 'completed';
      return { ...result, ok: false, canceled: receipt.status === 'canceled',
        code: uncertain ? 'WEMIKA_OUTCOME_UNKNOWN' : receipt.code || 'WEMIKA_SESSION_FAILED',
        ...(uncertain ? { status: 'unknown', message: '小窗操作结果待核对，请先查看会话状态。' } : {}) };
    },
  };
}

module.exports = { createWemikaWorkbench, actionImpact, connectDesktop };
