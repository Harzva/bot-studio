'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { validateApiExecution, apiExecutionMode, BROWSER_TOOLS, DESKTOP_TOOLS } = require('./delegation');
const CUA_DRIVER_ID = 'official-cua';
const { validBotId } = require('./persistence');
const { sanitizeRuntimeInfo } = require('./runtime-info');
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
function fail(message, code = 'REMOTE_EXECUTION_UNAVAILABLE') { throw Object.assign(new Error(message), { code }); }
function unwrap(result) { if (!result || result.ok !== true) fail(result?.message || '节点没有返回有效结果', result?.code); return result; }
function connectionKey(client) { return crypto.createHash('sha256').update(JSON.stringify([client.url, client.token])).digest('hex'); }
const appVersion = value => typeof value === 'string' && value.length <= 120 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : null;
function reportedPrimary(raw) {
  if (!raw || !Object.hasOwn(raw, 'primaryStatus')) return null;
  if (raw.primaryStatus === 'ready' && validBotId(raw.primaryBotId) && raw.primaryBot?.id === raw.primaryBotId && typeof raw.primaryBot.name === 'string') {
    return { primaryStatus: 'ready', primaryBotId: raw.primaryBotId, primaryBot: { id: raw.primaryBotId, name: raw.primaryBot.name.slice(0, 120) } };
  }
  const status = ['unconfigured', 'invalid', 'missing', 'ambiguous'].includes(raw.primaryStatus) ? raw.primaryStatus : 'invalid';
  return { primaryStatus: status, primaryBotId: null, primaryBot: null };
}
const TASK_SNAPSHOT_MS = 15000;
const RELAY_READ_MS = 5000;
const relayClient = client => { try { return new URL(client.url).hostname === 'openbot-device.invalid'; } catch (_) { return false; } };

// A proxy pins the node's plan. It never borrows the desktop's API key or
// descriptor, and a changed connection cannot silently become another host.
function validateRemoteExecution(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![1, 2].includes(value.version) ||
      !identity(value.hostId) || !validBotId(value.botId) || !identity(value.screenDriverId) ||
      !/^[a-f0-9]{64}$/.test(value.connectionKey || '')) fail('远程任务缺少固定的节点归属', 'INVALID_REMOTE_TASK');
  if (value.version === 2) {
    if (value.screenDriverId !== CUA_DRIVER_ID || value.apiExecution !== undefined ||
        !/^[a-f0-9]{64}$/.test(value.cuaPolicyDigest || '') || Object.keys(value).length !== 6)
      fail('节点 CUA 授权计划无效', 'INVALID_REMOTE_TASK');
    return { version: 2, hostId: value.hostId, botId: value.botId, screenDriverId: CUA_DRIVER_ID,
      connectionKey: value.connectionKey, cuaPolicyDigest: value.cuaPolicyDigest };
  }
  const plan = validateApiExecution(value.apiExecution);
  if (![2, 3].includes(plan.version) || plan.botId !== value.botId || plan.screenDriverId !== value.screenDriverId) fail('节点的屏幕执行计划无效', 'INVALID_REMOTE_TASK');
  return { version: 1, hostId: value.hostId, botId: value.botId, screenDriverId: value.screenDriverId,
    connectionKey: value.connectionKey, apiExecution: plan };
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(Object.assign(new Error('任务已停止'), { code: 'ABORTED' })); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  if (signal) { signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop(); }
});

class RemoteExecution {
  constructor({ getClient, getBotHost = () => '', getExplicitBotHost = getBotHost, getTasks = () => [], saveTasks = () => {}, onEvent = () => {}, onStatus = () => {}, pollMs = 1500,
    prepareAttachments = async () => [], importArtifacts = async () => {}, validateHost = () => {} }) {
    this.prepareAttachments = prepareAttachments;
    this.importArtifacts = importArtifacts;
    this.validateHost = validateHost;
    this.getClient = getClient; this.getBotHost = getBotHost; this.getExplicitBotHost = getExplicitBotHost; this.onEvent = onEvent; this.onStatus = onStatus; this.pollMs = pollMs;
    this.getTasks = getTasks; this.saveTasks = saveTasks;
    this.epoch = 0; this.connection = null; this.timer = null; this.busy = null;
    this.connectionHealth = { state: 'unknown', checkedAt: null };
    this.proxies = new Map(); this.approvals = new Map(); this.lastError = '';
  }
  status() {
    const c = this.connection;
    return { ok: true, connected: !!c, connectionHealth: { ...this.connectionHealth }, epoch: this.epoch, host: c?.description.host || null,
      protocol: c?.description.protocol ?? null,
      screenDriver: c?.description.screenDriver || null, screenDrivers: c?.description.screenDrivers || (c?.description.screenDriver ? [c.description.screenDriver] : []),
      identityRevision: c?.identityRevision || 0,
      ...(c ? structuredClone(c.identity) : { runtime: null, appVersion: null, primaryBotId: null, primaryBot: null, primaryStatus: 'unreported' }),
      bots: c ? c.description.bots.map(bot => ({ ...bot, isPrimary: c.identity.primaryStatus === 'ready' && bot.id === c.identity.primaryBotId })) : [],
      message: c ? '已连接执行节点' : this.lastError || '尚未连接执行节点' };
  }
  _updateIdentity(c, raw) {
    const before = JSON.stringify(c.identity);
    if (raw.hostId !== undefined && raw.hostId !== c.description.host.id) fail('节点执行主机已变化，请重新连接核查', 'REMOTE_TARGET_MISMATCH');
    const runtime = sanitizeRuntimeInfo(raw.runtime);
    const version = appVersion(raw.appVersion);
    if (version && (runtime && version !== runtime.appVersion || c.runtimePin && version !== c.runtimePin.appVersion)) {
      fail('节点报告的软件版本不一致，请重新连接核查', 'REMOTE_RUNTIME_CHANGED');
    }
    if (runtime && runtime.kind !== 'node') fail('节点报告了不匹配的运行类型', 'REMOTE_RUNTIME_CHANGED');
    if (c.runtimePin && raw.runtime !== undefined && !runtime) fail('节点运行信息已失效，请重新连接核查', 'REMOTE_RUNTIME_CHANGED');
    if (runtime && c.runtimePin && (runtime.runtimeId !== c.runtimePin.runtimeId || runtime.appVersion !== c.runtimePin.appVersion)) {
      fail('节点运行实例已变化，原控制通道已停止，请重新连接', 'REMOTE_RUNTIME_CHANGED');
    }
    if (runtime) {
      c.runtimePin ||= { runtimeId: runtime.runtimeId, appVersion: runtime.appVersion };
      c.identity.runtime = runtime; c.identity.appVersion = runtime.appVersion;
    } else if (version) c.identity.appVersion = version;
    const primary = reportedPrimary(raw);
    if (primary) Object.assign(c.identity, primary);
    if (JSON.stringify(c.identity) !== before) c.identityRevision = (c.identityRevision || 0) + 1;
  }
  _live(descriptor) {
    const c = this.connection;
    if (!c || connectionKey(this.getClient()) !== c.key) fail('执行节点已断开，请在节点设置中重新连接', 'REMOTE_DISCONNECTED');
    if (descriptor && (descriptor.connectionKey !== c.key || descriptor.hostId !== c.description.host.id)) fail('节点配置已变化，未将原任务改到其他位置执行', 'REMOTE_TARGET_MISMATCH');
    return c;
  }
  _current(c) {
    if (this.connection !== c) fail('节点连接已变化，请重新取得状态', 'REMOTE_TARGET_MISMATCH');
    this._live(); return c;
  }
  async connect() {
    const closing = this.disconnect();
    const epoch = this.epoch;
    await closing;
    if (this.epoch !== epoch) fail('连接设置已变化，请重新连接');
    const client = this.getClient(), key = connectionKey(client);
    try {
      return await this._openSession(epoch, client, key);
    } catch (error) {
      if (epoch === this.epoch && !this.connection) {
        this.connectionHealth = { state: 'offline', checkedAt: Date.now() };
        this.lastError = '未能连接执行节点，请检查节点设置';
        this.onStatus(this.status());
      }
      throw error;
    }
  }
  async _openSession(epoch, client, key) {
    const description = unwrap(await client.executionDescribe());
    if (epoch !== this.epoch || connectionKey(this.getClient()) !== key) fail('连接设置已变化，请重新连接');
    if (!description.available || !identity(description.host?.id) || !Array.isArray(description.bots)) fail('这个节点尚未启用屏幕执行，请核对节点执行模式');
    if (description.protocol !== undefined && description.protocol !== 1) fail('节点执行协议不受支持，请核对客户端与节点版本', 'REMOTE_PROTOCOL_UNSUPPORTED');
    // A pool validates the saved identity and claims this host before opening
    // a control session; an unreviewed replacement cannot acquire its lease.
    this.validateHost(description.host.id);
    const opened = unwrap(await client.executionOpen('desktop_' + crypto.randomUUID()));
    if (!identity(opened.sessionId)) fail('节点的控制会话无效');
    if (epoch !== this.epoch || connectionKey(this.getClient()) !== key) {
      await client.executionClose(opened.sessionId); fail('连接设置已变化，请重新连接');
    }
    const candidate = { client, key, description, sessionId: opened.sessionId, cursor: 0, heartbeatAt: 0, epoch,
      readPollMs: relayClient(client) ? RELAY_READ_MS : 0, reads: new Map(),
      taskSnapshotAt: null, identity: { runtime: null, appVersion: null, primaryBotId: null, primaryBot: null, primaryStatus: 'unreported' } };
    try {
      this._updateIdentity(candidate, description);
      this._updateIdentity(candidate, opened);
      const stale = this.getTasks().filter(task => task.executorKind === 'remote' &&
        task.remoteExecution?.hostId === description.host.id &&
        (task.remoteExecution.connectionKey !== key || task.remoteCancelPending || ['canceled', 'interrupted', 'failed'].includes(task.status)));
      if (stale.length) {
        const remoteTasks = unwrap(await client.executionTasks()).tasks || [];
        for (const task of stale) {
          const remote = remoteTasks.find(item => item.id === task.remoteTaskId || item.requestId === task.id);
          if (remote && (remote.hostId !== description.host.id || remote.botId !== task.botId)) fail('待核查任务的节点归属不一致', 'REMOTE_TARGET_MISMATCH');
          if (remote && ['queued', 'running'].includes(remote.status)) unwrap(await client.executionCancel(remote.id, opened.sessionId));
          task.remoteCancelPending = false;
          if (['sending', 'unknown'].includes(task.remoteSubmission)) task.remoteSubmission = 'reconciled';
        }
        this.saveTasks();
      }
      if (epoch !== this.epoch || connectionKey(this.getClient()) !== key) fail('连接设置已变化，请重新连接');
    } catch (error) {
      await client.executionClose(opened.sessionId); throw error;
    }
    this.connection = candidate;
    this.connectionHealth = { state: 'online', checkedAt: Date.now() };
    this.lastError = ''; this.onStatus(this.status());
    this.timer = setInterval(() => this._poll().catch(error => { if (this.connection?.epoch === epoch) this._lost(error); }), this.pollMs); this.timer.unref?.();
    try { await this._poll(); } catch (error) { if (this.connection?.epoch === epoch) this._lost(error); throw error; }
    return this.status();
  }
  _lost(error, expectedConnection) {
    if (expectedConnection && this.connection !== expectedConnection) return;
    if (!this.connection) return;
    const old = this.connection; this.connection = null; this.epoch++; clearInterval(this.timer); this.timer = null;
    this.connectionHealth = { state: 'offline', checkedAt: Date.now() };
    this.lastError = '节点连接中断；请重新连接并交还屏幕';
    for (const [id, payload] of this.approvals) this.onEvent('tool:event', { ...payload, id, type: 'approval-resolved', ok: false, reason: this.lastError });
    this.approvals.clear();
    this.onStatus(this.status());
    // A broken HTTP connection never triggers a repeated action or submission.
    // The server lease invalidates its own inputs even if this close is lost.
    old.client.executionClose(old.sessionId).catch(() => {});
  }
  async disconnect() {
    this.connectionHealth = { state: 'unknown', checkedAt: null };
    this.lastError = '';
    const c = this.connection; this.connection = null; this.epoch++; clearInterval(this.timer); this.timer = null;
    for (const [id, payload] of this.approvals) this.onEvent('tool:event', { ...payload, id, type: 'approval-resolved', ok: false, reason: '执行节点已断开' });
    this.approvals.clear(); this.onStatus(this.status());
    if (c) await c.client.executionClose(c.sessionId);
    return this.status();
  }
  assertBotHost(botId, c) {
    const pinned=this.getBotHost(botId);
    if(pinned && pinned!==c.description.host.id) fail('这个 Bot 属于另一节点，请连接它原来的节点', 'REMOTE_TARGET_MISMATCH');
  }
  assertCuaHost(botId, descriptor) {
    if (this.getExplicitBotHost(botId) !== descriptor.hostId)
      fail('接收 Bot 的原工作站绑定已变化，CUA 任务不会切换目标', 'REMOTE_TARGET_MISMATCH');
  }
  plan(botId, { mode = 'browser', hostId } = {}) {
    const c = this._live(); this.assertBotHost(botId,c);
    const bot = c.description.bots.find(b => b.id === botId);
    if (mode === 'cua') {
      if (!hostId || this.getExplicitBotHost(botId) !== hostId || c.description.host.id !== hostId)
        fail('CUA 需要明确选择与接收 Bot 绑定的 Mac 工作站', 'REMOTE_TARGET_MISMATCH');
      if (c.description.cuaDispatchVersion !== 1 || !bot?.cuaPolicyDigest ||
          !this._driver(c, CUA_DRIVER_ID).capabilities?.includes('cua-ax-observe-after-click'))
        fail('目标工作站没有开放官方 CUA 派单', 'NODE_CUA_UNAVAILABLE');
      return validateRemoteExecution({ version: 2, hostId, botId, screenDriverId: CUA_DRIVER_ID,
        connectionKey: c.key, cuaPolicyDigest: bot.cuaPolicyDigest });
    }
    if (!['browser', 'desktop'].includes(mode)) fail('远程任务模式无效', 'INVALID_REMOTE_TASK');
    const plans = Array.isArray(bot?.plans) ? bot.plans : bot?.plan ? [bot.plan] : [];
    const plan = plans.find(value => { try { return apiExecutionMode(value.apiExecution) === mode; } catch (_) { return false; } });
    if (!plan) fail(mode === 'desktop' ? '这个节点或 Bot 的完整桌面尚未就绪、授权或验收，请检查节点配置' : bot?.message || '节点上没有同 ID 且模型可用的 Bot，请同步配置并在节点配置模型', mode === 'desktop' ? 'NODE_DESKTOP_UNAVAILABLE' : 'REMOTE_BOT_UNAVAILABLE');
    return validateRemoteExecution({ version: 1, hostId: c.description.host.id, botId,
      screenDriverId: plan.screenDriverId, connectionKey: c.key, apiExecution: plan.apiExecution });
  }
  _driver(c, driverId) {
    const id = driverId === undefined ? c.description.screenDriver?.id || c.description.bots.find(bot => bot.plan)?.plan?.screenDriverId : driverId;
    const drivers = Array.isArray(c.description.screenDrivers) ? c.description.screenDrivers : c.description.screenDriver ? [c.description.screenDriver] : [];
    const driver = drivers.find(value => value?.id === id) || (!Array.isArray(c.description.screenDrivers) && id !== 'linux-desktop' && c.description.bots.some(bot => bot.plan?.screenDriverId === id) ? { id, kind: 'browser', capabilities: [] } : null);
    if (!driver) fail(id === 'linux-desktop' ? '当前节点未提供完整桌面能力，请升级并配置桌面运行时' : '节点未提供指定屏幕后端', id === 'linux-desktop' ? 'NODE_DESKTOP_UPGRADE_REQUIRED' : 'UNKNOWN_SCREEN_DRIVER');
    return driver;
  }
  _description(c, description) {
    this._current(c);
    if (!description || description.host?.id !== c.description.host.id || description.protocol !== 1 || !Array.isArray(description.bots)) fail('节点能力描述归属不一致', 'REMOTE_TARGET_MISMATCH');
    this._updateIdentity(c, description);
    c.description = description;
  }
  _map(payload) {
    const raw = payload || {}, remoteId = raw.sourceTaskId || raw.taskId || raw.runId;
    const proxy = this.proxies.get(remoteId);
    if (!proxy) return { ...raw, remote: true };
    return { ...raw, remote: true, remoteTaskId: remoteId, remoteRunId: raw.runId,
      sourceTaskId: proxy.id, taskId: proxy.id, runId: proxy.runId || proxy.id,
      ...(proxy.parentRunId ? { parentRunId: proxy.parentRunId, parentTaskId: proxy.parentTaskId, dispatchApprovalId: proxy.dispatchApprovalId } : {}) };
  }
  _nodeExternalApproval(raw, c) {
    // External work has no desktop proxy. Only a Node-generated external
    // request lineage on this authenticated, explicitly bound connection may
    // enter the existing approval path; an unknown sourceTaskId is not enough.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || this.connection !== c ||
        raw.sessionId !== c.sessionId || raw.hostId !== c.description.host.id ||
        !identity(raw.id) || !validBotId(raw.botId) || !identity(raw.taskId) ||
        raw.sourceTaskId !== raw.taskId || !identity(raw.runId) ||
        !identity(raw.externalRequestId) || !/^ext_[A-Za-z0-9]/.test(raw.externalRequestId) ||
        raw.parentRunId !== raw.externalRequestId ||
        (raw.parentTaskId !== undefined && !identity(raw.parentTaskId)) ||
        (raw.dispatchApprovalId !== undefined && !identity(raw.dispatchApprovalId))) return null;
    const bound = id => validBotId(id) && c.description.bots.some(bot => bot.id === id) &&
      this.getBotHost(id) === c.description.host.id;
    if (!bound(raw.botId)) return null;
    const driverMatches = botId => {
      const bot = c.description.bots.find(value => value.id === botId);
      const drivers = c.description.screenDrivers || [c.description.screenDriver].filter(Boolean);
      const plans = bot?.plans || [bot?.plan].filter(Boolean);
      return drivers.some(driver => driver?.id === raw.screenDriverId) && plans.some(plan => plan.screenDriverId === raw.screenDriverId);
    };
    if (!identity(raw.screenDriverId) || !driverMatches(raw.botId)) return null;
    const args = raw.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    if (raw.name === 'tasks_dispatch') {
      if (raw.taskId !== raw.externalRequestId || raw.runId !== raw.externalRequestId ||
          args.mode !== 'browser' || !bound(args.botId) || !driverMatches(args.botId)) return null;
    } else {
      // Opening the first screen has generation 0 but no input revision yet.
      // Existing-screen actions still require the exact revision to approve.
      const revisionRequired = !['screen_open', 'desktop_open'].includes(raw.name) || raw.inputRevision !== undefined;
      const allowed = raw.screenDriverId === 'linux-desktop' ? DESKTOP_TOOLS : BROWSER_TOOLS;
      if (!allowed.includes(raw.name) || raw.taskId === raw.externalRequestId || args.botId !== raw.botId ||
          !identity(raw.screenId) || !Number.isSafeInteger(raw.generation) || raw.generation < 0 ||
          revisionRequired && (!Number.isSafeInteger(raw.inputRevision) || raw.inputRevision < 0)) return null;
    }
    return { ...raw, remote: true, nodeExternalApproval: true, remoteTaskId: raw.taskId, remoteRunId: raw.runId };
  }
  _mapApproval(raw, c) {
    if (c.closedApprovalIds?.has(raw?.id)) return null;
    const remoteId = raw && (raw.sourceTaskId || raw.taskId || raw.runId);
    if (this.proxies.has(remoteId)) {
      const proxy = this.proxies.get(remoteId), descriptor = proxy.remoteExecution;
      if (raw.sessionId !== c.sessionId || raw.hostId !== descriptor?.hostId || raw.screenDriverId !== descriptor.screenDriverId || raw.botId !== proxy.botId) return null;
      if (descriptor.version === 2 && (this.getExplicitBotHost(proxy.botId) !== descriptor.hostId ||
          raw.kind !== 'cua' || raw.name !== 'cua_computer' || raw.runId !== remoteId ||
          raw.taskId !== remoteId || raw.sourceTaskId !== remoteId ||
          !['observe', 'click'].includes(raw.args?.operation))) return null;
      const mapped = this._map(raw);
      if (descriptor.version === 2) {
        const action = require('./node-cua-task').normalizeCuaAction(proxy.cuaAction);
        const op = raw.args.operation;
        if (raw.args.hostVerification?.application !== action.application || raw.args.hostVerification?.window !== action.window) return null;
        mapped.conversationId = proxy.conversationId;
        mapped.originBotId = proxy.delegatorBotId;
        mapped.summary = op === 'click'
          ? action.application + ' — ' + action.window + '\n点击「' + action.button + '」'
          : action.application + ' — ' + action.window + '\n核对文字「' + action.expectedText + '」';
      }
      delete mapped.nodeExternalApproval;
      return mapped;
    }
    return this._nodeExternalApproval(raw, c);
  }
  _belongs(item, c) {
    return item && validBotId(item.botId) && c.description.bots.some(bot => bot.id === item.botId) &&
      (!item.hostId || item.hostId === c.description.host.id) &&
      (!this.getBotHost(item.botId) || this.getBotHost(item.botId) === c.description.host.id);
  }
  _snapshotTasks(tasks, c) {
    return tasks.filter(task => this._belongs(task, c) && identity(task.id)).map(task => {
      const proxy = this.proxies.get(task.id);
      const linked = proxy && proxy.botId === task.botId && proxy.remoteExecution?.hostId === c.description.host.id &&
        proxy.remoteExecution.connectionKey === c.key;
      return { ...(linked ? this._map({ ...task, taskId: task.id, sourceTaskId: task.id }) : { ...task, remote: true }),
        id: linked ? proxy.id : task.id, remoteTaskId: task.id };
    });
  }
  _taskSnapshotPayload(tasks, c, cursor) {
    this._current(c);
    return { remote: true, hostId: c.description.host.id, epoch: c.epoch, cursor, tasks: this._snapshotTasks(tasks, c) };
  }
  _reconcileSnapshot(snapshot, c) {
    if (!snapshot || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.screens)) {
      fail('节点事件已过期，但未提供完整的当前状态，请重新连接核查', 'REMOTE_SNAPSHOT_REQUIRED');
    }
    this._current(c);
    this._invalidateScreenReads(c);
    // Missing history never revives an approval. Only the current, authenticated
    // session's pending list below may create an actionable request again.
    for (const [id, payload] of this.approvals) this.onEvent('tool:event', { ...payload, id,
      type: 'approval-resolved', ok: false, reason: '节点事件已重新对账，请以当前授权请求为准' });
    this.approvals.clear();
    this.onEvent('execution:reset', this._taskSnapshotPayload(snapshot.tasks, c, snapshot.cursor));
    c.taskSnapshotAt = performance.now();
    this.onEvent('screen:update', { screens: snapshot.screens.filter(item => this._belongs(item, c)).map(screen => ({ ...screen, remote: true })) });
  }
  async _refreshTasks(c, cursor) {
    const result = await c.client.executionTasks();
    this._current(c);
    const tasks = unwrap(result).tasks;
    if (!Array.isArray(tasks)) fail('节点没有返回完整任务列表，请重新连接核查', 'REMOTE_SNAPSHOT_REQUIRED');
    // A regular refresh replaces a read-only task view only. It must not clear
    // live approvals or replay terminal delivery as a side effect of reading.
    this.onEvent('execution:tasks', this._taskSnapshotPayload(tasks, c, cursor));
    c.taskSnapshotAt = performance.now();
  }
  async _poll() {
    if (!this.connection) return;
    const c = this._live();
    if (this.busy === c) return;
    // An old connection's delayed read must not block a new connection's
    // bootstrap or clear that new connection's in-flight poll ownership.
    this.busy = c;
    try {
      if (Date.now() - c.heartbeatAt > 4000) {
        const heartbeat = unwrap(await c.client.executionHeartbeat(c.sessionId));
        this._current(c);
        const before = JSON.stringify(c.identity);
        try { this._updateIdentity(c, heartbeat); }
        catch (error) { this._lost(error, c); throw error; }
        c.heartbeatAt = Date.now();
        this.connectionHealth = { state: 'online', checkedAt: c.heartbeatAt };
        // Identity is display data. Updating it must not run the connection
        // status callback, which intentionally clears task projections.
        if (JSON.stringify(c.identity) !== before) this.onEvent('execution:identity', { hostId: c.description.host.id, epoch: c.epoch });
      }
      // The reverse relay services requests sequentially. Heartbeats keep their
      // own cadence while redundant event reads leave room for control traffic.
      if (c.readPollMs && c.eventsAt !== undefined && performance.now() - c.eventsAt < c.readPollMs) return;
      const events = unwrap(await c.client.executionEvents(c.cursor));
      if (this.connection !== c) return;
      this._current(c);
      c.eventsAt = performance.now();
      let snapshot = events.snapshot;
      if (events.reset && !snapshot) {
        // Compatibility with older nodes: reset already existed, but its
        // consumer must actually re-query current state before advancing.
        const [tasks, screens] = await Promise.all([c.client.executionTasks(), c.client.executionScreens()]);
        this._current(c);
        snapshot = { cursor: events.cursor, tasks: unwrap(tasks).tasks, screens: unwrap(screens).screens };
      }
      if (snapshot) {
        if (!Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < 0 || snapshot.cursor !== events.cursor) {
          fail('节点快照与事件游标不一致', 'REMOTE_SNAPSHOT_INVALID');
        }
        this._reconcileSnapshot(snapshot, c);
      }
      const liveEvents = snapshot ? [] : events.events || [];
      if (!snapshot && typeof c.client.executionTasks === 'function' &&
          (c.taskSnapshotAt === null || performance.now() - c.taskSnapshotAt >= TASK_SNAPSHOT_MS ||
            liveEvents.some(event => event.channel === 'task:update'))) {
        const cursor = Number.isSafeInteger(events.cursor) && events.cursor >= 0 ? events.cursor : c.cursor;
        // Persisted task notifications contain metadata, not complete task
        // records. Treat the whole batch as one invalidation and read once.
        await this._refreshTasks(c, cursor);
      }
      // A snapshot at this cursor supersedes old progress/control events. Full
      // task results still come from the Node's authoritative task endpoint.
      for (const event of liveEvents) {
        if (!['tool:event', 'tool:approval', 'screen:update'].includes(event.channel)) continue;
        const payload = event.channel === 'tool:approval' ? this._mapApproval(event.payload, c) : this._map(event.payload);
        if (!payload) continue;
        if (event.channel === 'screen:update') this._invalidateScreenReads(c);
        if(payload.botId && this.getBotHost(payload.botId) && this.getBotHost(payload.botId)!==c.description.host.id) continue;
        if(Array.isArray(payload.screens))payload.screens=payload.screens.filter(item=>!this.getBotHost(item.botId)||this.getBotHost(item.botId)===c.description.host.id);
        if (event.channel === 'tool:approval' && payload.sessionId !== c.sessionId) continue;
        if (event.channel === 'tool:approval' && !payload.remoteTaskId) continue;
        if (event.channel === 'tool:approval') this.approvals.set(payload.id, payload);
        if (payload.type === 'approval-resolved') this.approvals.delete(payload.id);
        this.onEvent(event.channel, payload);
      }
      for (const raw of events.approvals || []) {
        const payload = this._mapApproval(raw, c);
        if (!payload) continue;
        if(payload.botId && this.getBotHost(payload.botId) && this.getBotHost(payload.botId)!==c.description.host.id) continue;
        if (payload.remoteTaskId && payload.sessionId === c.sessionId && !this.approvals.has(payload.id)) { this.approvals.set(payload.id, payload); this.onEvent('tool:approval', payload); }
      }
      if (Number.isSafeInteger(events.cursor) && events.cursor >= 0) c.cursor = events.cursor;
      if (this.connection === c) this.connectionHealth = { state: 'online', checkedAt: Date.now() };
    } finally { if (this.busy === c) this.busy = null; }
  }
  async approve(id, allow) {
    if (!this.approvals.has(id)) return { ok: false, message: '这次节点授权已经结束' };
    const c = this._live();
    const approval = this.approvals.get(id);
    if (approval.nodeExternalApproval && !this._nodeExternalApproval(approval, c)) {
      this.approvals.delete(id);
      this.onEvent('tool:event', { ...approval, id, type: 'approval-resolved', ok: false, reason: '外部任务的节点授权归属已变化' });
      return { ok: false, code: 'REMOTE_APPROVAL_SCOPE_CHANGED', message: '外部任务的节点授权归属已变化，请重新核查' };
    }
    this.assertBotHost(approval.botId,c);
    if (approval.kind === 'cua' && !this._mapApproval({ ...approval, taskId: approval.remoteTaskId,
        sourceTaskId: approval.remoteTaskId, runId: approval.remoteRunId }, c)) {
      this.approvals.delete(id);
      return { ok: false, code: 'REMOTE_APPROVAL_SCOPE_CHANGED', message: '工作站 CUA 授权已失效' };
    }
    // Consume the local authorization before crossing the network. The node
    // has its own session-bound decision receipt; an uncertain transport
    // outcome never makes the same request actionable again on this desktop.
    if (!c.closedApprovalIds) c.closedApprovalIds = new Set();
    if (c.closedApprovalIds.size >= 4096) fail('当前连接的审批记录已达上限，请重新连接', 'REMOTE_APPROVAL_LIMIT');
    c.closedApprovalIds.add(id);
    this.approvals.delete(id);
    return await c.client.executionApprove(c.sessionId, id, allow);
  }
  async groupChatTurn({ bot, scope, roomKind, runId, messages, signal, beforeModel }) {
    const c = this._live();
    this.assertBotHost(bot.id, c);
    if (c.description.groupChatVersion !== 1 || typeof c.client.executionGroupChatTurn !== 'function') {
      fail('请将此 Bot 所在节点升级到支持群聊发言的版本。', 'REMOTE_GROUP_CHAT_UNAVAILABLE');
    }
    if (!c.description.bots.some(candidate => candidate.id === bot.id)) {
      fail('该节点的 Bot 名单中没有这位群成员。', 'REMOTE_GROUP_BOT_UNAVAILABLE');
    }
    if (roomKind !== 'group-chat' || scope?.botId !== bot.id || scope.orgSpaceId !== null ||
        scope.mode !== 'private' || !scope.conversationId?.startsWith('meeting:group_') ||
        !/^meeting_[a-f0-9]{64}$/.test(runId) || messages?.at(-1)?.role !== 'user') {
      fail('远端群聊发言没有有效的房间身份。', 'REMOTE_GROUP_CONTEXT_INVALID');
    }
    const roomId = scope.conversationId.slice('meeting:'.length), hostId = c.description.host.id;
    const identity = { hostId, sessionId: c.sessionId, botId: bot.id, roomId, runId };
    const context = require('./group-chat-turn').publicGroupContext(messages.at(-1).content, roomId, bot.id);
    const guard = () => {
      if (signal?.aborted) fail('群聊发言已停止。', 'ABORTED');
      this._current(c); this.assertBotHost(bot.id, c); beforeModel?.();
    };
    const cancel = () => { c.client.executionGroupChatCancel(identity).catch(() => {}); };
    guard();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await c.client.executionGroupChatTurn({ ...identity, context }, signal);
      guard();
      if (!result?.ok && (!result?.code || result.code === 'NOT_FOUND')) {
        fail('未收到节点群聊回执，已停止本次发言。', 'REMOTE_GROUP_RESULT_UNKNOWN');
      }
      unwrap(result);
      if (result.hostId !== hostId || result.botId !== bot.id || result.roomId !== roomId || result.runId !== runId ||
          typeof result.text !== 'string' || !result.text.trim() || result.text.length > 32000) {
        fail('节点返回的发言身份或内容无效。', 'REMOTE_TARGET_MISMATCH');
      }
      return { text: result.text };
    } finally { signal?.removeEventListener('abort', cancel); }
  }
  async screen(botId, operation, request = {}) {
    const c = this._live(); this.assertBotHost(botId,c);
    if (!c.description.bots.some(bot => bot.id === botId)) fail('节点上没有这个 Bot', 'REMOTE_BOT_UNAVAILABLE');
    const driver = this._driver(c, request.screenDriverId);
    if (operation.startsWith('browser-') && !driver.capabilities?.includes('browser-dom')) {
      fail('当前节点未提供新版浏览器能力，请升级节点；原有截图操作仍可使用', 'NODE_BROWSER_UPGRADE_REQUIRED');
    }
    if (request.hostId !== undefined && request.hostId !== c.description.host.id) fail('屏幕主机已变化', 'REMOTE_TARGET_MISMATCH');
    const keys = ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision', 'url', 'command', 'action',
      'artifactId', 'name', 'data', 'dataBase64', 'sha256', 'expectedRunId', 'app', 'enabled', 'permissionRevision'];
    const mutation = ['browser-command', 'browser-upload', 'input', 'launch', 'file-write'].includes(operation);
    const body = { ...Object.fromEntries(keys.filter(key => request[key] !== undefined).map(key => [key, request[key]])), sessionId: c.sessionId };
    const cachedRead = c.readPollMs && ['status', 'capture'].includes(operation);
    if (!cachedRead) this._invalidateScreenReads(c);
    let result;
    try { result = cachedRead
      ? await this._read(c, 'screen:' + JSON.stringify([botId, operation, body]), async () => {
        const value = await c.client.executionScreen(botId, operation, body);
        if (value.ok && (value.hostId !== c.description.host.id || (value.screenDriverId !== undefined || driver.id === 'linux-desktop') && value.screenDriverId !== driver.id)) fail('节点返回的屏幕归属不一致', 'REMOTE_TARGET_MISMATCH');
        return value;
      }, c.readPollMs)
      : await c.client.executionScreen(botId, operation, body); }
    catch (error) {
      if (mutation) { error.actionApplied = true; error.actionOutcome = 'unknown'; error.requiresObservation = true; }
      throw error;
    }
    if (!cachedRead) this._invalidateScreenReads(c);
    const uncertain = result.actionApplied === true || (mutation && (result.ok === true || (!result.status && !result.code)));
    try {
      if (this.connection !== c) fail('节点连接已变化，请重新取得画面', 'REMOTE_TARGET_MISMATCH');
      this._live();
      if (result.ok && (result.hostId !== c.description.host.id || (result.screenDriverId !== undefined || driver.id === 'linux-desktop') && result.screenDriverId !== driver.id)) fail('节点返回的屏幕归属不一致', 'REMOTE_TARGET_MISMATCH');
      if (result.ok && result.description) this._description(c, result.description);
    } catch (error) {
      if (uncertain) { error.actionApplied = true; error.actionOutcome = 'unknown'; error.requiresObservation = true; }
      else if (result.requiresObservation) error.requiresObservation = true;
      throw error;
    }
    return { ...result, ...(result.ok === false && uncertain ? { actionApplied: true, actionOutcome: 'unknown', requiresObservation: true } : {}), remote: true };
  }

  _invalidateScreenReads(c) {
    for (const key of c.reads?.keys() || []) if (key === 'screens' || key.startsWith('screen:')) c.reads.delete(key);
  }
  async _read(c, key, load, ttl = 0) {
    this._current(c);
    const reads = c.reads || (c.reads = new Map());
    let entry = reads.get(key);
    if (entry?.pending) return structuredClone(await entry.pending);
    if (ttl && entry?.value && performance.now() - entry.at < ttl) return structuredClone(entry.value);
    entry = {}; reads.set(key, entry);
    entry.pending = Promise.resolve().then(load).then(value => {
      this._current(c);
      if (value?.ok === true && reads.get(key) === entry) { entry.value = value; entry.at = performance.now(); }
      return value;
    }).finally(() => { entry.pending = null; if (!entry.value || !ttl) { if (reads.get(key) === entry) reads.delete(key); } });
    // Keep cached frames bounded to this connection and its recent targets.
    for (const [oldKey, old] of reads) if (reads.size > 64 && !old.pending) reads.delete(oldKey);
    return structuredClone(await entry.pending);
  }
  async screens() {
    const c = this._live();
    try { const result = await this._read(c, 'screens', () => c.client.executionScreens(), c.readPollMs); this._current(c); return (unwrap(result).screens || []).filter(item=>!this.getBotHost(item.botId)||this.getBotHost(item.botId)===c.description.host.id); }
    catch (error) { this._lost(error, c); throw error; }
  }
  async audit(botId) { const c = this._live(); this.assertBotHost(botId,c); return c.client.executionAudit(botId); }
  async run(task, { signal, save }) {
    const descriptor = validateRemoteExecution(task.remoteExecution);
    if (task.remoteSubmission) fail('这份远程派单已经提交过，未重复执行', 'REMOTE_ALREADY_SUBMITTED');
    const c = this._live(descriptor);
    const cua = descriptor.version === 2;
    const mode = cua ? 'cua' : apiExecutionMode(descriptor.apiExecution);
    const driver = this._driver(c, descriptor.screenDriverId);
    const assertHost = connection => {
      this.assertBotHost(task.botId, connection);
      if (cua) this.assertCuaHost(task.botId, descriptor);
    };
    assertHost(c);
    if (task.desktopArtifact !== undefined && (mode !== 'desktop' || task.dispatchSource !== 'user' || !driver.capabilities?.includes('workspace-file-verification'))) {
      fail('当前节点或派单来源不支持文件完成核验', 'NODE_DESKTOP_UPGRADE_REQUIRED');
    }
    if (signal?.aborted) fail('任务已停止', 'ABORTED');
    const action = cua ? require('./node-cua-task').normalizeCuaAction(task.cuaAction) : null;
    if (cua && (task.attach?.length || task.desktopArtifact || driver.kind !== 'macos-cua'))
      fail('CUA 不接受附件或其他桌面后端', 'NODE_CUA_UNAVAILABLE');
    const attachments = cua ? [] : await this.prepareAttachments(task, { signal });
    this._current(c); this._live(descriptor); assertHost(c);
    if (signal?.aborted) fail('任务已停止', 'ABORTED');
    if (attachments.length && !driver.capabilities?.includes('browser-files')) {
      fail('当前节点版本不支持浏览器任务附件，请升级节点后重新派单', 'NODE_BROWSER_UPGRADE_REQUIRED');
    }
    task.remoteSubmission = 'sending'; save();
    // Exactly one POST. Even on a timeout the durable request ID can be checked
    // on the node; the desktop never invents a replacement task automatically.
    let submitted;
    try { submitted = await c.client.executionSubmit({ requestId: task.id, sessionId: c.sessionId, botId: task.botId,
      title: task.title, instruction: task.instruction, mode,
      ...(cua ? { hostId: descriptor.hostId, screenDriverId: descriptor.screenDriverId, cuaPolicyDigest: descriptor.cuaPolicyDigest, cuaAction: action }
        : { ...(mode === 'desktop' ? { screenDriverId: descriptor.screenDriverId } : {}), apiExecution: descriptor.apiExecution }),
      ...(task.desktopArtifact ? { desktopArtifact: task.desktopArtifact } : {}),
      ...(attachments.length ? { attachments } : {}) }); }
    catch (error) {
      if (cua) {
        task.remoteSubmission = 'unknown'; task.remoteCancelPending = true;
        error.completionStatus = 'unknown'; save();
      }
      throw error;
    }
    if (!submitted.ok) {
      task.remoteSubmission = 'unknown'; task.remoteCancelPending = !submitted.status;
      if (!submitted.status) this._lost(new Error('节点接单结果不确定，请重新连接核查'), c);
      save();
      const error = Object.assign(new Error(submitted.message + '；请核查节点任务，未自动重派'), { code: submitted.code || 'REMOTE_SUBMISSION_UNKNOWN' });
      if (cua && (!submitted.status || submitted.status >= 500)) error.completionStatus = 'unknown';
      throw error;
    }
    if (!identity(submitted.task?.id) || (cua && (submitted.task.id !== task.id || submitted.task.requestId !== task.id)) || submitted.task.hostId !== descriptor.hostId || submitted.task.botId !== task.botId || (submitted.task.screenDriverId !== undefined || mode !== 'browser') && submitted.task.screenDriverId !== descriptor.screenDriverId) {
      this._lost(new Error('节点返回的任务归属不一致'), c);
      throw Object.assign(new Error('节点返回的任务归属不一致'), { code: 'REMOTE_TARGET_MISMATCH',
        ...(cua ? { completionStatus: 'unknown' } : {}) });
    }
    task.remoteSubmission = 'accepted'; task.remoteTaskId = submitted.task.id;
    try { save(); }
    catch (error) {
      task.remoteCancelPending = true;
      try { const result = await c.client.executionCancel(task.remoteTaskId, c.sessionId); if (!result.ok) this._lost(new Error('远程接单后本机保存失败，已封闭控制通道'), c); }
      catch (_) { this._lost(new Error('远程接单后本机保存失败，已封闭控制通道'), c); }
      if (cua) error.completionStatus = 'unknown';
      throw error;
    }
    this.proxies.set(task.remoteTaskId, task);
    let cancelAttempt;
    const canceled = () => {
      if (cancelAttempt) return cancelAttempt;
      task.remoteCancelPending = true;
      try { save(); } catch (_) {}
      const active = this.connection;
      cancelAttempt = (async () => {
        if (active && active.key === descriptor.connectionKey && active.description.host.id === descriptor.hostId) {
          const result = await active.client.executionCancel(task.remoteTaskId, active.sessionId);
          if (result.ok) { task.remoteCancelPending = false; try { save(); } catch (_) {} }
          else this._lost(new Error('节点取消结果待核查，已暂停控制通道'), active);
        }
      })().catch(error => this._lost(error, active));
      return cancelAttempt;
    };
    signal?.addEventListener('abort', canceled, { once: true });
    try {
      // Submission may have completed after the Bot moved or the session changed.
      // Retain the accepted ID for cancellation/reconciliation, never reroute it.
      this._current(c); this._live(descriptor); assertHost(c);
      const deadline = Date.now() + task.timeoutMs;
      for (;;) {
        if (signal?.aborted) { canceled(); fail('任务已停止；节点断线时请核查远端任务', 'ABORTED'); }
        assertHost(c);
        if (Date.now() >= deadline) { canceled(); fail('远程任务等待超时，请核查节点记录', 'REMOTE_TASK_TIMEOUT'); }
        if (!this.connection) { await pause(this.pollMs, signal); continue; }
        const live = this._live(descriptor);
        assertHost(live);
        const got = await live.client.executionTask(task.remoteTaskId);
        if (signal?.aborted) fail('任务已停止；节点断线时请核查远端任务', 'ABORTED');
        assertHost(live);
        if (this.connection !== live) continue;
        this._current(live);
        if (!got.ok) { this._lost(new Error(got.message), live); continue; }
        const remote = got.task;
        if (!remote || remote.id !== task.remoteTaskId || remote.hostId !== descriptor.hostId || remote.botId !== task.botId || (remote.screenDriverId !== undefined || mode !== 'browser') && remote.screenDriverId !== descriptor.screenDriverId) {
          await canceled();
          fail('远程任务归属已变化', 'REMOTE_TARGET_MISMATCH');
        }
        if (cua && (remote.requestId !== task.id || remote.artifacts?.length)) {
          fail('CUA 回执归属不一致或包含不支持的附件', 'REMOTE_TARGET_MISMATCH');
        }
        if (Array.isArray(remote.artifacts) && remote.artifacts.length) {
          const guard = () => {
            this._current(live); this._live(descriptor); assertHost(live);
            if (signal?.aborted) fail('任务已停止', 'ABORTED');
          };
          guard();
          try {
            await this.importArtifacts(task, remote.artifacts, {
              signal, guard, remoteTaskId: remote.id, hostId: descriptor.hostId,
              download: async id => {
                guard();
                const result = await live.client.executionArtifact(remote.id, id, live.sessionId);
                guard(); return unwrap(result);
              }
            });
          } catch (error) {
            if (!['done', 'failed', 'canceled', 'interrupted'].includes(remote.status)) await canceled();
            throw error;
          }
          guard(); save();
        }
        if (remote.status === 'done') {
          if (cua) {
            try {
              if (remote.completionStatus !== 'confirmed' || remote.requestId !== task.id) fail('未收到匹配的 CUA 复观察回执', 'CUA_EVIDENCE_INVALID');
              const evidence = require('./node-cua-task').normalizeCuaEvidence(remote.cuaEvidence, action);
              task.cuaEvidence = evidence; save();
              return { text: require('./cua-dispatch-receipt').formatCuaDelivery(descriptor.hostId, remote.id, evidence),
                completion: { status: 'confirmed' } };
            } catch (error) { error.completionStatus = 'unknown'; throw error; }
          }
          if (task.desktopArtifact) {
            const artifact = remote.desktopArtifactResult;
            if (remote.completionStatus !== 'confirmed' || !artifact || artifact.name !== task.desktopArtifact.name ||
                artifact.sha256 !== task.desktopArtifact.sha256 || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0 || artifact.bytes > 1024 * 1024) {
              fail('节点没有返回与预期文件一致的完成核验，未标记成功', 'DESKTOP_TASK_INCOMPLETE');
            }
            task.desktopArtifactResult = { name: artifact.name, sha256: artifact.sha256, bytes: artifact.bytes }; save();
          }
          return { text: remote.output, completion: { status: remote.completionStatus || 'unknown' } };
        }
        if (['failed', 'canceled', 'interrupted'].includes(remote.status)) {
          const error = Object.assign(new Error(remote.error || '节点任务已' + remote.status), { code: remote.errorCode || 'REMOTE_TASK_STOPPED' });
          if (cua && (remote.completionStatus === 'unknown' || remote.status === 'interrupted')) error.completionStatus = 'unknown';
          throw error;
        }
        await pause(Math.max(2000, this.pollMs, live.readPollMs || 0), signal);
      }
    } catch (error) {
      if (['REMOTE_TARGET_MISMATCH', 'ABORTED', 'REMOTE_TASK_TIMEOUT'].includes(error.code)) {
        if (cua) error.completionStatus = 'unknown';
        await canceled();
      }
      throw error;
    } finally { signal?.removeEventListener('abort', canceled); await cancelAttempt; this.proxies.delete(task.remoteTaskId); }
  }
}

module.exports = { RemoteExecution, validateRemoteExecution, connectionKey };
