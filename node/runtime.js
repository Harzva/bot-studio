/**
 * 云上节点的运行时：把桌面版里那些「不需要界面」的部分原样搬过来跑。
 *
 * 跑的是什么：
 * - 同一份 Store / Config / Secrets / ChannelHub —— 所以节点上的机器人和桌面上的机器人是同一套定义；
 * - 渠道（Telegram 长轮询）在节点上常驻，笔记本合盖、手机关掉也照样回消息；
 * - Vault 共享仓库与凭据网关挂在节点上，任何端连上来都能用。
 *
 * 显式开启 execution 后，节点独立运行持久任务队列与浏览器；客户端只负责授权和接管。
 * 执行机器可以是本机、局域网设备或自选服务器，见 docs/execution-hosts.md。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { Secrets } = require('../src/secrets');
const { ChannelHub } = require('../src/channel-hub');
const { Vault } = require('../src/vault');
const { KeyStore } = require('../src/keys');
const { AppAuthorizationService } = require('../src/app-authorizations');
const { loadCredentialBrokerRuntime } = require('../src/credential-broker-runtime');
const { readJson, writeJson } = require('../src/persistence');
const { primaryIdentity } = require('../src/primary-identity');
const { createRuntimeInfo } = require('../src/runtime-info');
const { recoverProfileTransaction } = require('../src/meta-profile-transaction');

const VERSION = 1;
const DEFAULT_PORT = 4718;
const DEFAULT_HOST = '127.0.0.1';

/** 节点自己的身份与访问令牌：<home>/node.json（0600） */
class NodeIdentity {
  constructor(home) {
    this.file = path.join(home, 'node.json');
    const r = readJson(this.file, { version: VERSION, token: '', name: '' }, (d) => d && typeof d === 'object');
    this.data = r.value;
    this.lastError = r.warning;
    this.created = false;
  }

  ensure(defaultName) {
    let changed = false;
    if (!this.data.token) {
      this.data.token = 'obn_' + require('crypto').randomBytes(24).toString('base64url');
      this.created = true;
      changed = true;
    }
    if (!this.data.name) {
      this.data.name = String(defaultName || os.hostname() || 'openbot-node').slice(0, 60);
      changed = true;
    }
    if (changed) this._persist();
    return this.data;
  }

  _persist() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      writeJson(this.file, { version: VERSION, token: this.data.token, name: this.data.name });
      return true;
    } catch (e) {
      this.lastError = e.message;
      return false;
    }
  }
}

class NodeRuntime {
  /**
   * @param {object} opts
   * @param {string} opts.home            节点数据目录（BOTSTUDIO_HOME / OPENBOT_HOME）
   * @param {function} opts.log           日志函数
   * @param {boolean} opts.startChannels  是否启动渠道（测试里关掉，避免真去连 Telegram）
   * @param {string} opts.device          设备名（写进共享仓库的冲突文件名）
   * @param {string} opts.keysPassphrase  凭据网关主口令
   */
  constructor(opts) {
    const o = opts || {};
    const getBot = id => {
      const matches = (this.state?.bots || []).filter(bot => bot && bot.id === id);
      return matches.length === 1 ? matches[0] : null;
    };
    // Validate explicit broker mode before touching any Node/local auth store.
    const brokerConnections = loadCredentialBrokerRuntime({ client: o.credentialBrokerClient,
      configFile: o.credentialBrokerConfigFile, getBot });
    this.home = path.resolve(o.home || process.env.BOTSTUDIO_HOME || process.env.OPENBOT_HOME || path.join(os.homedir(), '.openbot'));
    this.log = o.log || (() => {});
    this.device = String(o.device || os.hostname() || 'node').slice(0, 40);
    this.startChannels = o.startChannels !== false;
    this.startedAt = 0;
    this._runtimeInfo = createRuntimeInfo({ root: path.resolve(__dirname, '..'), kind: 'node', packaged: false });

    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    recoverProfileTransaction(this.home);
    this.identity = new NodeIdentity(this.home);
    this.identity.ensure(this.device);

    this.config = new Config(this.home);
    this.secrets = new Secrets(this.home);
    this.store = new Store(this.home);
    const loaded = this.store.load();
    this.state = loaded && Array.isArray(loaded.bots) ? loaded : { bots: [], shared: { files: [], skills: [] } };
    this.state.bots = Array.isArray(this.state.bots) ? this.state.bots : [];
    this.state.shared = this.state.shared || { files: [], skills: [] };

    this.vault = new Vault({ dir: path.join(this.home, 'vault'), device: this.device });
    this.keys = new KeyStore({ dir: this.home, passphrase: o.keysPassphrase || process.env.BOTSTUDIO_KEYS_PASSPHRASE || process.env.OPENBOT_KEYS_PASSPHRASE || '' });
    this.connections = brokerConnections || new AppAuthorizationService({
      dir: path.join(this.home, 'app-authorizations'),
      passphrase: o.keysPassphrase === undefined ? (process.env.BOTSTUDIO_KEYS_PASSPHRASE || process.env.OPENBOT_KEYS_PASSPHRASE || '') : o.keysPassphrase,
      githubClientId: o.githubClientId || process.env.BOTSTUDIO_GITHUB_CLIENT_ID || process.env.OPENBOT_GITHUB_CLIENT_ID || '',
      getBot,
      ...(o.appAuthorizationProviders ? { providers: o.appAuthorizationProviders } : {})
    });

    this.hub = new ChannelHub({
      dir: this.home,
      config: this.config,
      secrets: this.secrets,
      getState: () => this.state,
      getContextOptions: bot => this.contextOptions(bot, { bots: [bot] }),
      log: this.log,
      tgApi: this.config.effective().telegramApiBase
    });
    this.hub.on('status', (s) => this.log('channel ' + s.botId + ' ' + (s.running ? 'running' : 'stopped') + (s.lastError ? ' · ' + s.lastError : '')));
    this.execution = null;
    if (o.execution) this.enableExecution(o.execution === true ? {} : o.execution);
    this.integrations = null;
    if (o.integrations) this.enableIntegrations(o.integrations === true ? {} : o.integrations);
  }

  enableIntegrations(options = {}) {
    if (!this.integrations) {
      const { ExternalGateway } = require('../src/external-gateway');
      this.integrations = new ExternalGateway({ ...options, runtime: this });
    }
    return this.integrations;
  }

  enableExecution(options = {}) {
    if (!this.execution) {
      const { NodeExecution } = require('./execution');
      this.execution = new NodeExecution({ ...options, runtime: this });
    }
    return this.execution;
  }

  get token() {
    return this.identity.data.token;
  }

  get name() {
    return this.identity.data.name;
  }

  start() {
    this.state.bots.forEach((b) => {
      if (b && b.id) {
        try { this.store.ensureSpace(b.id); } catch (e) { this.log('space: ' + e.message); }
      }
    });
    let channels = [];
    if (this.startChannels) {
      try { channels = this.hub.sync(this.state.bots); } catch (e) { this.log('channels: ' + e.message); }
    }
    this.startedAt = Date.now();
    const keyState = this.keys.unlock();
    if (!keyState.ok && this.keys.passphrase) this.log('keys: ' + keyState.message);
    this.log('node ready · ' + this.home + ' · bots=' + this.state.bots.length + ' · channels=' + channels.length +
      (this.keys.ready ? ' · keys=on' : ''));
    return { bots: this.state.bots.length, channels };
  }

  stop() {
    const channels = this.hub.close();
    this.startedAt = 0;
    const execution = this.execution ? this.execution.close() : undefined;
    return Promise.all([channels, execution, this.integrations?.close(), this.connections?.close()]);
  }

  /** 替换机器人状态（导入配置包时用），并让渠道跟着对齐 */
  replaceState(next) {
    const save = this.store.save(next);
    if (!save.ok) return save;
    this.state = next;
    if (this.integrations) this.integrations.sync();
    next.bots.forEach((b) => {
      if (b && b.id) {
        try { this.store.ensureSpace(b.id); } catch (e) {}
      }
    });
    if (this.startChannels) {
      try { this.hub.sync(next.bots); } catch (e) { this.log('channels: ' + e.message); }
    }
    return { ok: true };
  }

  vaultInfo() {
    const files = this.vault.list();
    return {
      dir: this.vault.dir,
      device: this.device,
      files: files.length,
      bytes: files.reduce((a, f) => a + (f.size || 0), 0)
    };
  }

  runtimeDescriptor() { return structuredClone(this._runtimeInfo); }

  contextOptions(bot, options = {}) {
    const host = options.host || this.execution?.host?.describe();
    const bots = Array.isArray(options.bots) ? options.bots : this.state.bots;
    const primary = bots.some(value => value.id === this.state.primaryBotId) ? this.state.primaryBotId : null;
    return { directory: { bots, primaryBotId: primary, hosts: host ? [host] : [] },
      runtime: { ...this.runtimeDescriptor(), hostId: host?.id || null, displayName: this.name,
        executionLocation: 'node', connection: 'node' }, delegation: options.delegation };
  }

  info() {
    return {
      app: 'OpenBot Node',
      version: VERSION,
      identitySchemaVersion: VERSION,
      appVersion: this._runtimeInfo.appVersion,
      runtime: this.runtimeDescriptor(),
      name: this.name,
      device: this.device,
      uptime: this.startedAt ? Date.now() - this.startedAt : 0,
      bots: this.state.bots.length,
      ...primaryIdentity(this.state),
      channels: Array.from(this.hub.running.keys()),
      channelsEnabled: this.startChannels,
      integrations: { enabled: !!this.integrations },
      execution: this.execution ? this.execution.describe() : { available: false, enabled: false, warning: '节点执行能力尚未显式开启' },
      vault: this.vaultInfo(),
      keys: { unlocked: this.keys.ready, entries: this.keys.list().length, agents: this.keys.listAgents().length }
    };
  }
}

module.exports = { NodeRuntime, NodeIdentity, VERSION, DEFAULT_PORT, DEFAULT_HOST };
