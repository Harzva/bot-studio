'use strict';

const crypto = require('crypto');
const { RemoteExecution, validateRemoteExecution, connectionKey } = require('./remote-execution');
const fail = (message, code = 'REMOTE_DISCONNECTED') => { throw Object.assign(new Error(message), { code }); };
const unknownHealth = () => ({ state: 'unknown', checkedAt: null });
function healthScopeMatches(scope, node) {
  return !!scope && scope.key === connectionKey(node) &&
    ((node.hostId || '') === scope.hostId || (!scope.hostId && node.hostId === scope.verifiedHostId));
}
const approvalId = (nodeId, id) => 'node_approval_' + crypto.createHash('sha256').update(JSON.stringify([nodeId, id])).digest('hex');

// Each host retains the existing independent session, epoch, cursor, leases,
// task pins and cancellation recovery. The facade only chooses its owner.
class RemoteExecutionPool {
  constructor({ getNodes, getDefaultNodeId, getClient, getBotHost = () => '', onEvent = () => {}, onStatus = () => {}, ...options }) {
    this.getNodes = getNodes; this.getDefaultNodeId = getDefaultNodeId; this.getClient = getClient;
    this.getBotHost = getBotHost; this.onEvent = onEvent; this.onStatus = onStatus; this.options = options;
    this.children = new Map(); this.claims = new Map(); this.lastHosts = new Map(); this.connecting = new Set();
    this.statusRevision = 0;
  }
  _nodes() { return this.getNodes() || []; }
  _node(id) {
    const selected = id || this.getDefaultNodeId();
    const matches = this._nodes().filter(n => n.id === selected);
    if (matches.length !== 1) fail('找不到这个云端主机，请先保存连接', 'NODE_NOT_FOUND');
    return matches[0];
  }
  _host(node) { return node.hostId || this.children.get(node.id)?.status().host?.id || this.lastHosts.get(node.id) || ''; }
  resolvedBotHost(botId) {
    const explicit = this.getBotHost(botId);
    if (explicit === null || explicit === false) return '';
    if (explicit) return explicit;
    const node = this._nodes().find(n => n.id === this.getDefaultNodeId());
    return node ? this._host(node) : '';
  }
  _nodeForHost(hostId) {
    if (!hostId) fail('云端主机身份尚未核查，请先连接默认主机');
    const matches = this._nodes().filter(n => this._host(n) === hostId);
    if (matches.length !== 1) fail(matches.length ? '多个连接指向同一个执行主机，请核查保存的连接' : '这个 Bot 所属云端主机尚未保存或连接', matches.length ? 'DUPLICATE_NODE_HOST' : 'REMOTE_TARGET_MISMATCH');
    return matches[0];
  }
  _forBot(botId) { return this._child(this._nodeForHost(this.resolvedBotHost(botId)).id); }
  _child(id) {
    const node = this._node(id);
    if (this.children.has(node.id)) return this.children.get(node.id);
    const child = new RemoteExecution({ ...this.options,
      getClient: () => { this._node(node.id); return this.getClient(node.id); },
      getBotHost: botId => this.resolvedBotHost(botId) || '__unbound_cloud_host__',
      getExplicitBotHost: botId => this.getBotHost(botId),
      validateHost: hostId => {
        const saved = this._node(node.id);
        const expectedHostId = saved.hostId || this.lastHosts.get(node.id);
        if (expectedHostId && expectedHostId !== hostId) fail('节点报告的主机与已保存身份不一致，未建立控制会话', 'REMOTE_TARGET_MISMATCH');
        const configured = this._nodes().filter(n => n.id !== node.id && n.hostId === hostId);
        if (configured.length || this.claims.has(hostId) && this.claims.get(hostId) !== node.id) fail('这个执行主机已经有另一连接，未重复建立控制会话', 'DUPLICATE_NODE_HOST');
        this.claims.set(hostId, node.id); this.lastHosts.set(node.id, hostId);
      },
      onEvent: (channel, payload) => {
        const hostId = payload.hostId || this.lastHosts.get(node.id);
        const mapped = { ...payload, nodeId: node.id, ...(hostId ? { hostId } : {}) };
        if (channel === 'tool:approval' || payload.type === 'approval-resolved') mapped.id = approvalId(node.id, payload.id);
        if (Array.isArray(payload.screens)) mapped.screens = payload.screens.map(screen => ({ ...screen, hostId: screen.hostId || hostId }));
        this.onEvent(channel, mapped);
      },
      onStatus: status => {
        const hostId = status.host?.id || this.lastHosts.get(node.id) || node.hostId;
        if (status.connected) {
          this.lastHosts.set(node.id, hostId);
          if (child.healthScope) child.healthScope.verifiedHostId = hostId;
        }
        else for (const [host, owner] of this.claims) if (owner === node.id) this.claims.delete(host);
        this.onStatus({ ...this.status(), changedNodeId: node.id, changedHostId: hostId || '' });
      }
    });
    this.children.set(node.id, child);
    return child;
  }
  _status(node) {
    const child = this.children.get(node.id), status = child?.status();
    const scope = child?.healthScope;
    // Previously observed health belongs to the saved endpoint and its enrolled host.
    // Reading this projection never constructs a transport or opens credentials.
    return { id: node.id, nodeId: node.id, name: node.name || node.hostId || node.id, hostId: this._host(node), url: node.url,
      ...(status || { ok: true, connected: false, epoch: 0, host: null, bots: [], screenDrivers: [], message: '尚未连接执行节点' }),
      connectionHealth: healthScopeMatches(scope, node) ? status.connectionHealth : unknownHealth() };
  }
  status() {
    const nodes = this._nodes().map(node => this._status(node));
    const defaultNodeId = this.getDefaultNodeId(), selected = nodes.find(node => node.id === defaultNodeId);
    return { ...(selected || { ok: true, connected: false, epoch: 0, host: null, bots: [], screenDrivers: [], connectionHealth: unknownHealth(), message: '尚未配置云端主机' }),
      defaultNodeId, defaultHostId: selected?.hostId || '', nodes, anyConnected: nodes.some(node => node.connected),
      statusRevision: ++this.statusRevision };
  }
  statusForHost(hostId) {
    try { return { ...this._status(this._nodeForHost(hostId)), statusRevision: ++this.statusRevision }; }
    catch (error) { return { ok: false, connected: false, epoch: 0, host: null, hostId: hostId || '', bots: [], screenDrivers: [], connectionHealth: unknownHealth(), code: error.code, message: error.message, statusRevision: ++this.statusRevision }; }
  }
  statusForBot(botId) { return this.statusForHost(this.resolvedBotHost(botId)); }
  async connect(id) {
    const node = this._node(id), child = this._child(node.id);
    if (this.connecting.has(node.id)) fail('这个主机正在连接，请等待当前连接完成', 'REMOTE_CONNECTING');
    if (child.status().connected) {
      let current;
      try { current = child._live(); }
      catch (error) { if (error.code !== 'REMOTE_DISCONNECTED') throw error; }
      if (current) {
        const expectedHostId = node.hostId || this.lastHosts.get(node.id);
        if (expectedHostId && current.description.host.id !== expectedHostId) fail('已连接主机与保存身份不一致，请核查连接', 'REMOTE_TARGET_MISMATCH');
        // Re-selecting an already live host must not close its control lease,
        // invalidate approvals, or interrupt work on that host.
        if (healthScopeMatches(child.healthScope, node)) return { ...this.status(), selectedNodeId: node.id, selectedStatus: this._status(node) };
      }
    }
    child.healthScope = { key: connectionKey(node), hostId: node.hostId || '', verifiedHostId: null };
    this.connecting.add(node.id);
    try { await child.connect(); }
    catch (error) {
      for (const [host, owner] of this.claims) if (owner === node.id) this.claims.delete(host);
      throw error;
    } finally { this.connecting.delete(node.id); }
    return { ...this.status(), selectedNodeId: node.id, selectedStatus: this._status(node) };
  }
  async disconnect(id) {
    const node = this._node(id), child = this.children.get(node.id);
    if (child) await child.disconnect();
    return this.status();
  }
  async disconnectAll() {
    await Promise.allSettled([...this.children.values()].map(child => child.disconnect()));
    return this.status();
  }
  get approvals() {
    const result = new Map();
    for (const [nodeId, child] of this.children) for (const [id, payload] of child.approvals) {
      const globalId = approvalId(nodeId, id);
      result.set(globalId, { ...payload, id: globalId, nodeId });
    }
    return result;
  }
  async approve(id, allow) {
    for (const [nodeId, child] of this.children) for (const rawId of child.approvals.keys()) {
      if (approvalId(nodeId, rawId) === id) return child.approve(rawId, allow);
    }
    return { ok: false, message: '这次节点授权已经结束' };
  }
  plan(botId, options) { return this._forBot(botId).plan(botId, options); }
  screen(botId, operation, request) { return this._forBot(botId).screen(botId, operation, request); }
  groupChatTurn(options) { return this._forBot(options.bot.id).groupChatTurn(options); }
  audit(botId) { return this._forBot(botId).audit(botId); }
  async screens() {
    const live = [...this.children.values()].filter(child => child.status().connected);
    const results = await Promise.allSettled(live.map(child => child.screens()));
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }
  run(task, options) {
    const descriptor = validateRemoteExecution(task.remoteExecution);
    return this._child(this._nodeForHost(descriptor.hostId).id).run(task, options);
  }
}

module.exports = { RemoteExecutionPool };
