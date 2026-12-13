'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readOwnedFile } = require('./node-route-manager');
const { createCuaComputerHost } = require('./cua-computer-host');
const { createCuaDriverClient, CUA_DRIVER_VERSION } = require('./cua-driver-client');
const { createMacComputerLease } = require('./mac-computer-lease');
const { normalizeCuaAction, CUA_DRIVER_ID } = require('./node-cua-task');
const { validBotId } = require('./persistence');

const fail = (message, code = 'NODE_CUA_UNAVAILABLE') => Object.assign(new Error(message), { code, status: 409 });
function createNodeCuaHost({ configPath, resolveBot, onLifecycle }) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw fail('官方 CUA 派单只在 Apple Silicon macOS 工作站运行');
  const source = () => JSON.parse(readOwnedFile(configPath, true).toString('utf8'));
  function policy() {
    const d = source();
    if (!d || Object.keys(d).sort().join(',') !== 'botId,operations,runtimeRoot,version' ||
        d.version !== 1 || !validBotId(d.botId) || typeof d.runtimeRoot !== 'string' || !path.isAbsolute(d.runtimeRoot) ||
        !Array.isArray(d.operations) || d.operations.length < 1 || d.operations.length > 16) throw fail('节点 CUA 本机授权配置无效');
    const entries = d.operations.map(raw => {
      if (!raw || Object.keys(raw).sort().join(',') !== 'application,button,expectedText,pid,window,windowId' ||
          !Number.isSafeInteger(raw.pid) || raw.pid < 2 || !Number.isSafeInteger(raw.windowId) || raw.windowId < 1) throw fail('节点 CUA 只接受本机授权的进程、窗口和动作');
      const { pid, windowId, ...action } = raw;
      return { ...normalizeCuaAction(action), pid, windowId };
    });
    return { ...d, operations: entries };
  }
  const initial = policy();
  const processStartedAt = pid => {
    try { return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C' } }).trim(); }
    catch (_) { throw fail('工作站已授权的原生进程已退出', 'NODE_CUA_TARGET_RETIRED'); }
  };
  const processStarts = new Map(initial.operations.map(({ pid }) => [pid, processStartedAt(pid)]));
  fs.accessSync(path.join(initial.runtimeRoot, 'cua-driver'), fs.constants.X_OK);
  const temporary = fs.realpathSync(os.tmpdir());
  let ipc, closing, closed = false;
  const host = createCuaComputerHost({ leaseArbiter: createMacComputerLease(), resolveBot, onLifecycle,
    clientOptions: { runtimeRoot: initial.runtimeRoot, hostBundleId: 'app.openbot.workstation', noOverlay: true },
    createClient: options => {
      if (!ipc) {
        ipc = fs.mkdtempSync(path.join(temporary, 'obwc-'));
        fs.chmodSync(ipc, 0o700);
      }
      return createCuaDriverClient({ ...options, stateRoot: ipc });
    }
  });
  const read = botId => {
    if (closed || host.status().fused) throw fail('节点 CUA 已停止或上次清理待核对');
    const bot = resolveBot(botId), current = policy();
    if (current.runtimeRoot !== initial.runtimeRoot || current.botId !== botId || bot?.toolsEnabled !== true || bot.desktopEnabled !== true)
      throw fail('此 Bot 没有节点 CUA 授权或配置已变更', 'NODE_CUA_PERMISSION_DENIED');
    return { current, digest: createHash('sha256').update(JSON.stringify([current, bot.permissionRevision || 0])).digest('hex') };
  };
  function resolve(botId, action, digest) {
    const live = read(botId);
    if (live.digest !== digest) throw fail('节点 CUA 授权已变化', 'CUA_POLICY_CHANGED');
    const expected = JSON.stringify(normalizeCuaAction(action));
    const matches = live.current.operations.filter(({ pid, windowId, ...item }) => JSON.stringify(item) === expected);
    if (matches.length !== 1) throw fail('此窗口、按钮和核验文本未获工作站授权', 'NODE_CUA_TARGET_DENIED');
    const { pid, windowId } = matches[0];
    if (!initial.operations.some(row => row.pid === pid && row.windowId === windowId) ||
        !processStarts.get(pid) || processStartedAt(pid) !== processStarts.get(pid))
      throw fail('工作站原始进程已变化，请重新绑定窗口', 'NODE_CUA_TARGET_RETIRED');
    return { pid, windowId, title: matches[0].window };
  }
  return { host, resolve, describe: () => ({ id: CUA_DRIVER_ID, name: '官方 CUA Driver', kind: 'macos-cua',
    driverVersion: CUA_DRIVER_VERSION, capabilities: ['cua-ax-observe-after-click'], available: !closed && !host.status().fused }),
    digest: botId => read(botId).digest,
    close() {
      if (!closing) { closed = true; closing = host.close().then(() => { if (ipc) try { fs.rmdirSync(ipc); } catch (error) { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error; } }); }
      return closing;
    }
  };
}

module.exports = { createNodeCuaHost };
