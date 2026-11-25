'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { writeJson, validBotId } = require('./persistence');
const { BotServiceManager } = require('./bot-service-manager');
const qrcode = require('../vendor/qrcode-generator/qrcode');

const MAX_RECENT = 20;
const MAX_USERS = 100;
const MAX_MESSAGE_CHARS = 1800;
const TERMINAL_STATES = new Set(['sent', 'accepted', 'rejected', 'unknown', 'interrupted']);

function coded(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077)) {
    throw coded('PRIVATE_STATE_REQUIRED', '微信 ClawBot 目录必须仅当前用户可访问。');
  }
}

function privatePath(file, directory = false) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (stat.mode & 0o077) ||
    (!directory && stat.size > 16 * 1024 * 1024)
  ) {
    throw coded('PRIVATE_STATE_REQUIRED', '微信 ClawBot 私有状态文件权限不安全。');
  }
}

function privateRead(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) || stat.size > 16 * 1024 * 1024) {
    throw coded('PRIVATE_STATE_REQUIRED');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readUntrustedJsonBounded(file, maxBytes = 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
    throw coded('WEIXIN_IMPORT_SOURCE_INVALID', '外部微信凭证文件格式或权限不安全。');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function trustedWeixinBaseUrl(value = 'https://ilinkai.weixin.qq.com') {
  let url;
  try {
    url = new URL(String(value || 'https://ilinkai.weixin.qq.com'));
  } catch (_) {
    throw coded('WEIXIN_UNTRUSTED_HOST', '微信服务域名不受信任。');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== '443') ||
    !url.hostname.endsWith('.weixin.qq.com') ||
    url.pathname !== '/'
  ) {
    throw coded('WEIXIN_UNTRUSTED_HOST', '微信服务域名不受信任。');
  }
  return url.origin;
}

function validateUserList(value) {
  if (!Array.isArray(value) || value.length > MAX_USERS) {
    throw coded('INVALID_ARGUMENT', '微信允许用户列表无效。');
  }
  const clean = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 160 || /[\s,\u0000-\u001f]/u.test(item)) {
      throw coded('INVALID_ARGUMENT', '微信用户 ID 格式无效。');
    }
    clean.push(item.trim());
  }
  return [...new Set(clean)];
}

function validateSettings(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) {
    throw coded('STATE_UNAVAILABLE');
  }
  const botId = data.botId === undefined || data.botId === null ? '' : data.botId;
  if (botId !== '' && !validBotId(botId)) throw coded('INVALID_ARGUMENT');
  return {
    version: 1,
    botId,
    autoStart: data.autoStart === true,
    allowedUsers: validateUserList(data.allowedUsers || []),
  };
}

function validateContextState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1) {
    throw coded('STATE_UNAVAILABLE');
  }
  const users = {};
  if (data.users && typeof data.users === 'object' && !Array.isArray(data.users)) {
    for (const [uid, row] of Object.entries(data.users).slice(0, MAX_USERS)) {
      if (
        typeof uid === 'string' &&
        uid &&
        uid.length <= 160 &&
        row &&
        typeof row === 'object' &&
        typeof row.contextToken === 'string' &&
        row.contextToken &&
        !/[\r\n\0]/.test(row.contextToken)
      ) {
        users[uid] = {
          contextToken: row.contextToken,
          lastSeenAt: Number.isFinite(row.lastSeenAt) ? row.lastSeenAt : 0,
        };
      }
    }
  }
  return {
    version: 1,
    lastActiveUserId: typeof data.lastActiveUserId === 'string' ? data.lastActiveUserId : '',
    users,
  };
}

function validateCredentials(data) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    ![data.accountId, data.ownerId, data.token].every(v => typeof v === 'string' && v.trim() && !/[\r\n\0]/.test(v))
  ) {
    throw coded('WEIXIN_LOGIN_REQUIRED', '微信 ClawBot 凭证无效或尚未登录。');
  }
  return {
    accountId: data.accountId.trim(),
    ownerId: data.ownerId.trim(),
    token: data.token.trim(),
    baseUrl: trustedWeixinBaseUrl(data.baseUrl || 'https://ilinkai.weixin.qq.com'),
  };
}

function clipUnicode(text, maxChars = MAX_MESSAGE_CHARS) {
  const chars = Array.from(String(text || ''));
  if (chars.length <= maxChars) return chars.join('');
  const suffix = '\n…（详情请在 Bot Studio 查看）';
  const suffixLen = Array.from(suffix).length;
  return chars.slice(0, Math.max(1, maxChars - suffixLen)).join('') + suffix;
}

function qrToDataUrl(qrText) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(String(qrText || ''), 'Byte');
    qr.make();
    return qr.createDataURL(6, 16);
  } catch (_) {
    return '';
  }
}

class WeixinClawbotManager {
  constructor({
    home,
    getState,
    config,
    bindingForBot,
    assertOpen = () => {},
    beforeMutation = () => {},
    clawbotAgyDir = path.join(os.homedir(), '.wechat-acp', 'instances', 'antigravity'),
    fetchImpl,
    loadModule,
    onChanged = () => {},
    now = Date.now,
  }) {
    if (!path.isAbsolute(home) || typeof getState !== 'function') {
      throw coded('INVALID_HOST', '微信 ClawBot 需要有效宿主目录。');
    }
    this.rootHome = home;
    this.home = path.join(home, 'weixin-clawbot');
    this.credentialsFile = path.join(this.home, 'credentials.json');
    this.settingsFile = path.join(this.home, 'settings.json');
    this.contextStateFile = path.join(this.home, 'context-state.json');
    this.getState = getState;
    this.config = config;
    this.assertOpen = assertOpen;
    this.beforeMutation = beforeMutation;
    this.clawbotAgyDir = clawbotAgyDir;
    this.fetchImpl = fetchImpl;
    this.loadModule = loadModule || (async () => {
      const [weixin, store] = await Promise.all([
        import(pathToFileURL(path.join(__dirname, '../integrations/channels/weixin.mjs')).href),
        import(pathToFileURL(path.join(__dirname, '../integrations/channels/delivery-store.mjs')).href),
      ]);
      return { ...weixin, ...store };
    });
    this.onChanged = onChanged;
    this.now = now;

    this.settings = { version: 1, botId: '', autoStart: false, allowedUsers: [] };
    this.contextState = { version: 1, lastActiveUserId: '', users: {} };
    this.credentials = null;
    this.state = 'disconnected';
    this.error = '';
    this.lastEventAt = null;
    this.recent = [];
    this.run = null;
    this.loginRun = null;
    this.loginState = { active: false, status: 'idle', qrDataUrl: '', qrUrl: '', error: '' };
    this.epoch = 0;
    this.pending = 0;
    this.closed = false;
    this.queue = Promise.resolve();
    this.notifyQueue = Promise.resolve();
    this.storageError = false;

    try {
      if (fs.existsSync(this.home)) privateDir(this.home);
      if (fs.existsSync(this.settingsFile)) this.settings = validateSettings(privateRead(this.settingsFile));
      if (fs.existsSync(this.contextStateFile)) this.contextState = validateContextState(privateRead(this.contextStateFile));
      if (fs.existsSync(this.credentialsFile)) this.credentials = validateCredentials(privateRead(this.credentialsFile));
    } catch (_) {
      this.storageError = true;
    }

    this.host = new BotServiceManager({
      home: path.join(this.home, 'isolated-runtime'),
      getState,
      config,
      bindingForBot,
      assertOpen: () => this.ready(),
    });

    if (!this.storageError && this.credentials) {
      try {
        this.recent = this.readReceipts(this.credentials).map(r => ({
          ...r,
          status: r.status === 'sending' ? 'unknown' : (TERMINAL_STATES.has(r.status) ? r.status : 'interrupted'),
        }));
      } catch (_) {
        this.storageError = true;
      }
    }
  }

  ready() {
    this.assertOpen();
    if (this.closed) throw coded('WEIXIN_CLAWBOT_CLOSED', '微信 ClawBot 管理器已关闭。');
    if (this.storageError) throw coded('STATE_UNAVAILABLE', '微信 ClawBot 私有配置无法安全读取。');
  }

  serialized(fn) {
    this.pending++;
    const next = this.queue
      .then(() => {
        this.ready();
        this.beforeMutation();
        return fn();
      })
      .finally(() => {
        this.pending--;
      });
    this.queue = next.catch(() => {});
    return next;
  }

  emitChanged() {
    if (this.closed) return;
    try {
      this.onChanged(this.status());
    } catch (_) {}
  }

  journalDir(credentials) {
    const hash = crypto.createHash('sha256').update(credentials.accountId).digest('hex');
    return path.join(this.home, 'receipts', hash);
  }

  notifyJournalDir(credentials) {
    const hash = crypto.createHash('sha256').update(credentials.accountId).digest('hex');
    return path.join(this.home, 'notify-receipts', hash);
  }

  readReceipts(credentials) {
    const file = path.join(this.journalDir(credentials), 'deliveries.json');
    if (!fs.existsSync(file)) return [];
    const data = privateRead(file);
    if (data.namespace !== 'weixin:' + credentials.accountId || !data.receipts || Array.isArray(data.receipts)) {
      throw coded('STATE_UNAVAILABLE');
    }
    return Object.values(data.receipts);
  }

  detectClawbotAgy(sourceDir = this.clawbotAgyDir) {
    try {
      if (typeof sourceDir !== 'string' || !path.isAbsolute(sourceDir)) return { available: false };
      const tokenPath = path.join(sourceDir, 'token.json');
      if (!fs.existsSync(tokenPath)) return { available: false };
      const tokenDoc = readUntrustedJsonBounded(tokenPath);
      if (
        !tokenDoc ||
        typeof tokenDoc.accountId !== 'string' ||
        !tokenDoc.accountId.trim() ||
        typeof tokenDoc.userId !== 'string' ||
        !tokenDoc.userId.trim() ||
        typeof tokenDoc.token !== 'string' ||
        !tokenDoc.token.trim()
      ) {
        return { available: false };
      }
      trustedWeixinBaseUrl(tokenDoc.baseUrl || 'https://ilinkai.weixin.qq.com');

      let hasContextToken = false;
      let lastSeenAt = null;
      const statePath = path.join(sourceDir, 'state.json');
      if (fs.existsSync(statePath)) {
        try {
          const stateDoc = readUntrustedJsonBounded(statePath);
          const userRow = stateDoc?.users?.[tokenDoc.userId];
          if (userRow && typeof userRow.contextToken === 'string' && userRow.contextToken.trim()) {
            hasContextToken = true;
            lastSeenAt = userRow.lastSeenAt || null;
          }
        } catch (_) {}
      }

      return {
        available: true,
        accountId: tokenDoc.accountId.trim(),
        ownerId: tokenDoc.userId.trim(),
        hasContextToken,
        lastSeenAt,
        savedAt: typeof tokenDoc.savedAt === 'string' ? tokenDoc.savedAt : null,
      };
    } catch (_) {
      return { available: false };
    }
  }

  resolveDefaultBotId(preferredBotId = '') {
    const bots = this.host.bots();
    if (preferredBotId) {
      this.host.requireBot(preferredBotId);
      return preferredBotId;
    }
    if (this.settings.botId) {
      const existing = bots.find(b => b.id === this.settings.botId && b.available);
      if (existing) return existing.id;
    }
    const primaryId = this.getState()?.primaryBotId;
    if (primaryId) {
      const primary = bots.find(b => b.id === primaryId && b.available);
      if (primary) return primary.id;
    }
    const first = bots.find(b => b.available);
    return first ? first.id : '';
  }

  persistContextToken(userId, contextToken, seenAtMs = this.now()) {
    if (typeof userId !== 'string' || !userId.trim() || typeof contextToken !== 'string' || !contextToken.trim()) return;
    if (/[\r\n\0]/.test(contextToken)) return;
    privateDir(this.home);
    const next = {
      version: 1,
      lastActiveUserId: userId.trim(),
      users: {
        ...this.contextState.users,
        [userId.trim()]: {
          contextToken: contextToken.trim(),
          lastSeenAt: Number.isFinite(seenAtMs) ? seenAtMs : this.now(),
        },
      },
    };
    const keys = Object.keys(next.users);
    if (keys.length > MAX_USERS) {
      const sorted = keys.sort((a, b) => (next.users[b].lastSeenAt || 0) - (next.users[a].lastSeenAt || 0));
      next.users = Object.fromEntries(sorted.slice(0, MAX_USERS).map(k => [k, next.users[k]]));
    }
    writeJson(this.contextStateFile, next);
    this.contextState = next;
  }

  status() {
    const bots = this.storageError ? [] : this.host.bots();
    const creds = this.credentials;
    const targetUserId = creds?.ownerId || this.contextState.lastActiveUserId || '';
    const ctxRow = targetUserId ? this.contextState.users?.[targetUserId] : null;
    const records = this.run?.channel?.store?.list() || this.recent || [];
    const recent = records
      .slice(-MAX_RECENT)
      .reverse()
      .map(r => ({
        id: r.requestId,
        requestId: r.requestId,
        status: r.status,
        error: r.errorCode || '',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));

    return {
      ok: !this.storageError,
      error: this.storageError ? 'STATE_UNAVAILABLE' : this.error,
      bound: Boolean(creds),
      accountId: creds?.accountId || '',
      ownerId: creds?.ownerId || '',
      botId: this.settings.botId || '',
      autoStart: this.settings.autoStart === true,
      allowedUsers: [...this.settings.allowedUsers],
      state: this.loginState.active && this.state === 'disconnected' ? 'logging_in' : this.state,
      lastEventAt: this.lastEventAt,
      hasContextToken: Boolean(ctxRow?.contextToken),
      lastContextAt: ctxRow?.lastSeenAt || null,
      login: {
        active: Boolean(this.loginState.active),
        status: this.loginState.status,
        qrDataUrl: this.loginState.qrDataUrl || '',
        qrUrl: this.loginState.qrUrl || '',
        error: this.loginState.error || '',
      },
      clawbotAgyDetected: this.detectClawbotAgy(),
      bots,
      recent,
    };
  }

  async saveSettings(input) {
    return this.serialized(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(k => !['botId', 'autoStart', 'allowedUsers'].includes(k))) {
        throw coded('INVALID_ARGUMENT', '微信 ClawBot 设置字段无效。');
      }
      const botId = input.botId !== undefined ? (typeof input.botId === 'string' ? input.botId.trim() : null) : this.settings.botId;
      if (botId === null) throw coded('INVALID_ARGUMENT');
      if (botId) this.host.requireBot(botId);
      const next = validateSettings({
        version: 1,
        botId,
        autoStart: input.autoStart !== undefined ? Boolean(input.autoStart) : this.settings.autoStart,
        allowedUsers: input.allowedUsers !== undefined ? input.allowedUsers : this.settings.allowedUsers,
      });
      const routingChanged = next.botId !== this.settings.botId ||
        JSON.stringify(next.allowedUsers) !== JSON.stringify(this.settings.allowedUsers);
      if (routingChanged && this.run) {
        await this.stopConnection();
      }
      privateDir(this.home);
      writeJson(this.settingsFile, next);
      this.settings = next;
      this.emitChanged();
      return { ok: true, status: this.status() };
    });
  }

  async importFromClawbotAgy(input = {}) {
    return this.serialized(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(k => !['sourceDir', 'botId', 'autoStart'].includes(k))) {
        throw coded('INVALID_ARGUMENT');
      }
      const sourceDir = typeof input.sourceDir === 'string' && input.sourceDir.trim()
        ? input.sourceDir.trim()
        : this.clawbotAgyDir;
      if (!path.isAbsolute(sourceDir)) throw coded('INVALID_ARGUMENT');
      const tokenPath = path.join(sourceDir, 'token.json');
      if (!fs.existsSync(tokenPath)) {
        throw coded('WEIXIN_IMPORT_NOT_FOUND', '未检测到本机 clawbot-agy 登录凭证，请先在微信扫码登录。');
      }
      const tokenDoc = readUntrustedJsonBounded(tokenPath);
      const credentials = validateCredentials({
        accountId: tokenDoc.accountId,
        ownerId: tokenDoc.userId,
        token: tokenDoc.token,
        baseUrl: tokenDoc.baseUrl || 'https://ilinkai.weixin.qq.com',
      });
      const resolvedBotId = this.resolveDefaultBotId(typeof input.botId === 'string' ? input.botId.trim() : '');

      let importedContextToken = '';
      let importedSeenAt = this.now();
      const statePath = path.join(sourceDir, 'state.json');
      if (fs.existsSync(statePath)) {
        try {
          const stateDoc = readUntrustedJsonBounded(statePath);
          const row = stateDoc?.users?.[credentials.ownerId];
          if (row && typeof row.contextToken === 'string' && row.contextToken.trim()) {
            importedContextToken = row.contextToken.trim();
            const parsedTs = Date.parse(row.lastSeenAt || '');
            if (Number.isFinite(parsedTs) && parsedTs > 0) importedSeenAt = parsedTs;
          }
        } catch (_) {}
      }

      this.cancelLoginInternal();
      if (this.run) await this.stopConnection();

      privateDir(this.home);
      writeJson(this.credentialsFile, credentials);
      this.credentials = credentials;

      const nextSettings = validateSettings({
        version: 1,
        botId: resolvedBotId,
        autoStart: input.autoStart !== undefined ? Boolean(input.autoStart) : this.settings.autoStart,
        allowedUsers: this.settings.allowedUsers,
      });
      writeJson(this.settingsFile, nextSettings);
      this.settings = nextSettings;

      if (importedContextToken) {
        const currentRow = this.contextState.users?.[credentials.ownerId];
        if (!currentRow || !currentRow.lastSeenAt || importedSeenAt >= currentRow.lastSeenAt) {
          this.persistContextToken(credentials.ownerId, importedContextToken, importedSeenAt);
        }
      }

      this.state = 'disconnected';
      this.error = '';
      this.emitChanged();
      return { ok: true, status: this.status() };
    });
  }

  cancelLoginInternal() {
    if (this.loginRun) {
      try { this.loginRun.controller.abort(); } catch (_) {}
      this.loginRun = null;
    }
    this.loginState = { active: false, status: 'idle', qrDataUrl: '', qrUrl: '', error: '' };
  }

  async cancelLogin() {
    this.ready();
    this.cancelLoginInternal();
    this.emitChanged();
    return { ok: true, status: this.status() };
  }

  async startLogin(input = {}) {
    this.ready();
    this.beforeMutation();
    if (input && typeof input === 'object' && input.botId) {
      this.host.requireBot(String(input.botId));
    }
    this.cancelLoginInternal();
    privateDir(this.home);

    const controller = new AbortController();
    const loginRun = { controller };
    this.loginRun = loginRun;
    this.loginState = { active: true, status: 'fetching_qr', qrDataUrl: '', qrUrl: '', error: '' };
    this.emitChanged();

    const preferredBotId = typeof input?.botId === 'string' ? input.botId.trim() : '';

    const runPromise = (async () => {
      try {
        const { loginWeixin, createWeixinApi } = await this.loadModule();
        if (controller.signal.aborted || this.loginRun !== loginRun) return;
        const api = createWeixinApi(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
        await loginWeixin({
          dir: this.home,
          api,
          signal: controller.signal,
          onQr: qrUrl => {
            if (controller.signal.aborted || this.loginRun !== loginRun) return;
            this.loginState = {
              active: true,
              status: 'waiting',
              qrUrl,
              qrDataUrl: qrToDataUrl(qrUrl),
              error: '',
            };
            this.emitChanged();
          },
        });
        if (controller.signal.aborted || this.loginRun !== loginRun) return;
        this.credentials = validateCredentials(privateRead(this.credentialsFile));
        const resolvedBotId = this.resolveDefaultBotId(preferredBotId);
        if (resolvedBotId && resolvedBotId !== this.settings.botId) {
          const nextSettings = validateSettings({ ...this.settings, botId: resolvedBotId });
          writeJson(this.settingsFile, nextSettings);
          this.settings = nextSettings;
        }
        this.loginRun = null;
        this.loginState = { active: false, status: 'confirmed', qrDataUrl: '', qrUrl: '', error: '' };
        this.state = 'disconnected';
        this.error = '';
        this.emitChanged();
      } catch (error) {
        if (this.loginRun !== loginRun) return;
        this.loginRun = null;
        const aborted = controller.signal.aborted || error?.code === 'ABORTED';
        this.loginState = {
          active: false,
          status: aborted ? 'idle' : 'error',
          qrDataUrl: '',
          qrUrl: '',
          error: aborted ? '' : (error?.code || 'WEIXIN_LOGIN_FAILED'),
        };
        this.emitChanged();
      }
    })();

    // Yield one tick so callers can observe initial login state or immediate synchronous QR callbacks.
    loginRun.promise = runPromise;
    await Promise.resolve();
    return { ok: true, status: this.status() };
  }

  fence() {
    this.epoch++;
    const run = this.run;
    if (!run || !run.active) return;
    run.active = false;
    run.controller.abort();
    this.state = 'disconnected';
    try {
      if (run.binding) run.gateway.revoke(run.binding.id);
    } catch (_) {}
  }

  async stopConnection(nextState = 'disconnected', error = '') {
    const run = this.run;
    this.fence();
    this.state = nextState;
    this.error = error;
    if (!run) {
      this.emitChanged();
      return;
    }
    if (!run.stopping) {
      run.stopping = (async () => {
        try {
          if (run.channel) {
            await run.channel.stop();
            this.recent = structuredClone(run.channel.store.list());
          }
        } catch (_) {
        } finally {
          if (this.run === run) this.run = null;
        }
      })();
    }
    await run.stopping;
    this.emitChanged();
  }

  async connect() {
    const requestedEpoch = this.epoch;
    return this.serialized(async () => {
      if (this.epoch !== requestedEpoch) throw coded('WEIXIN_CONNECTION_STOPPED');
      if (!this.credentials) throw coded('WEIXIN_LOGIN_REQUIRED', '请先扫码登录或导入微信 ClawBot 凭证。');
      const botId = this.settings.botId;
      if (!botId) throw coded('WEIXIN_BOT_REQUIRED', '请先选择接收微信消息的 Bot。');
      this.host.requireBot(botId);

      if (this.run?.active) return { ok: true, status: this.status() };
      if (this.epoch !== requestedEpoch) throw coded('WEIXIN_CONNECTION_STOPPED');
      await this.stopConnection();
      this.ready();
      const activeEpoch = requestedEpoch + 1;
      if (this.epoch !== activeEpoch) throw coded('WEIXIN_CONNECTION_STOPPED');

      const creds = this.credentials;
      const run = { active: true, controller: new AbortController() };
      this.run = run;
      this.state = 'connecting';
      this.error = '';

      const guard = () => {
        this.ready();
        if (!run.active || this.run !== run || run.controller.signal.aborted || this.epoch !== activeEpoch) {
          throw coded('WEIXIN_CONNECTION_STOPPED');
        }
        this.host.requireBot(botId);
      };

      try {
        const { createWeixinApi, createWeixinChannel } = await this.loadModule();
        guard();
        run.gateway = await this.host.ensureGateway();
        guard();

        const allowed = new Set([creds.ownerId, ...this.settings.allowedUsers]);
        const grant = run.gateway.createBinding({
          id: 'wx_' + crypto.randomUUID().slice(0, 12),
          name: 'WeChat ClawBot',
          channel: 'weixin',
          botId,
          allowedUsers: [...allowed],
          allowTextDelegation: false,
          allowBrowserDelegation: false,
        });
        run.binding = run.gateway.authenticate(grant.token);

        const journalDir = this.journalDir(creds);
        privateDir(path.join(this.home, 'receipts'));
        privateDir(journalDir);
        for (const name of ['deliveries.json', 'channel.lock', 'channel.lock.recovering']) {
          privatePath(path.join(journalDir, name), false);
        }

        const rawApi = createWeixinApi({
          token: creds.token,
          baseUrl: creds.baseUrl,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });

        const recordContextFromMessages = msgs => {
          for (const msg of Array.isArray(msgs) ? msgs : []) {
            if (
              msg?.message_type === 1 &&
              !msg.group_id &&
              allowed.has(msg.from_user_id) &&
              (!msg.to_user_id || msg.to_user_id === creds.accountId) &&
              typeof msg.context_token === 'string' &&
              msg.context_token.trim()
            ) {
              this.lastEventAt = this.now();
              this.persistContextToken(msg.from_user_id, msg.context_token, this.lastEventAt);
            }
          }
        };

        const wrappedApi = {
          ...rawApi,
          getUpdates: async (cursor, options) => {
            const data = await rawApi.getUpdates(cursor, options);
            guard();
            if (Array.isArray(data?.msgs) && data.msgs.length) {
              recordContextFromMessages(data.msgs);
              this.emitChanged();
            }
            return data;
          },
        };

        const callGateway = fn => {
          guard();
          try {
            return fn();
          } catch (error) {
            throw Object.assign(new Error('外部请求未获准。'), {
              code: 'HTTP_' + (Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 403),
            });
          }
        };

        run.channel = createWeixinChannel({
          dir: journalDir,
          credentials: creds,
          allowedUsers: this.settings.allowedUsers,
          api: wrappedApi,
          clientForSender: userId => ({
            submit: args => callGateway(() => run.gateway.submit(run.binding, { ...args, userId })),
            get: id => callGateway(() => run.gateway.get(run.binding, id, { userId })),
            wait: async (id, { signal, timeoutMs }) => {
              const deadline = Date.now() + timeoutMs;
              for (;;) {
                const result = callGateway(() => run.gateway.get(run.binding, id, { userId }));
                if (['done', 'failed', 'canceled', 'interrupted'].includes(result.request.status) || Date.now() >= deadline) {
                  return result;
                }
                await delay(50, undefined, { signal });
              }
            },
          }),
          onError: code => {
            this.error = code || 'WEIXIN_DELIVERY_FAILED';
            if (code === 'WEIXIN_SESSION_EXPIRED') {
              this.stopConnection('expired', 'WEIXIN_SESSION_EXPIRED').catch(() => {});
            } else {
              this.emitChanged();
            }
          },
        });

        const origReceive = run.channel.receive.bind(run.channel);
        run.channel.receive = msg => {
          recordContextFromMessages([msg]);
          const out = origReceive(msg);
          if (out?.accepted) this.emitChanged();
          return out;
        };

        run.channel.start();
        this.state = 'connected';
        this.error = '';
        this.emitChanged();

        run.pollLoop = (async () => {
          while (run.active && !run.controller.signal.aborted && this.run === run) {
            try {
              await run.channel.pollOnce({ signal: run.controller.signal });
              if (run.active && this.state === 'connecting') {
                this.state = 'connected';
                this.error = '';
                this.emitChanged();
              }
            } catch (error) {
              if (!run.active || run.controller.signal.aborted || error?.code === 'ABORTED') break;
              if (error?.code === 'WEIXIN_SESSION_EXPIRED') {
                await this.stopConnection('expired', 'WEIXIN_SESSION_EXPIRED');
                return;
              }
              this.error = error?.code || 'WEIXIN_POLL_FAILED';
              this.emitChanged();
              try {
                await delay(3000, undefined, { signal: run.controller.signal });
              } catch (_) {
                break;
              }
            }
            try {
              await delay(100, undefined, { signal: run.controller.signal });
            } catch (_) {
              break;
            }
          }
        })();

        return { ok: true, status: this.status() };
      } catch (error) {
        await this.stopConnection('failed', error?.code || 'WEIXIN_CONNECTION_FAILED');
        throw error;
      }
    });
  }

  async disconnect() {
    this.ready();
    this.beforeMutation();
    this.fence();
    return this.serialized(async () => {
      await this.stopConnection('disconnected', '');
      return { ok: true, status: this.status() };
    });
  }

  async logout() {
    this.ready();
    this.beforeMutation();
    this.cancelLoginInternal();
    this.fence();
    return this.serialized(async () => {
      await this.stopConnection('disconnected', '');
      for (const file of [this.credentialsFile, this.contextStateFile]) {
        try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
      }
      this.credentials = null;
      this.contextState = { version: 1, lastActiveUserId: '', users: {} };
      this.recent = [];
      this.error = '';
      this.lastEventAt = null;
      this.emitChanged();
      return { ok: true, status: this.status() };
    });
  }

  async sendNotification(input, { signal } = {}) {
    const run = async () => {
      this.ready();
      if (signal?.aborted) throw coded('ABORTED');
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).some(k => !['requestId', 'recipientUserId', 'text'].includes(k)) ||
        typeof input.requestId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{8,128}$/.test(input.requestId) ||
        typeof input.text !== 'string' ||
        !input.text.trim()
      ) {
        throw coded('WEIXIN_INVALID_REQUEST', '微信通知请求参数无效。');
      }

      const creds = this.credentials;
      if (!creds) {
        return {
          ok: false,
          status: 'rejected',
          requestId: input.requestId,
          code: 'WEIXIN_LOGIN_REQUIRED',
          message: '微信官方 ClawBot 尚未绑定登录。',
          remediation: [
            '在设置 → 消息渠道 → 微信 ClawBot 中点击「一键导入已有 ClawBot 登录」或扫码绑定。',
            '同时在飞书通知通道配置群 Webhook 或自建应用作为兜底通道。',
          ],
        };
      }

      const targetUserId = (typeof input.recipientUserId === 'string' && input.recipientUserId.trim())
        ? input.recipientUserId.trim()
        : (creds.ownerId || this.contextState.lastActiveUserId);
      const allowed = new Set([creds.ownerId, ...this.settings.allowedUsers]);
      if (!targetUserId || !allowed.has(targetUserId)) {
        return {
          ok: false,
          status: 'rejected',
          requestId: input.requestId,
          code: 'WEIXIN_RECIPIENT_DENIED',
          message: '目标微信接收人不在允许名单中。',
          remediation: [
            '清空收件人覆盖值以默认发给当前扫码绑定的微信号。',
            '或在微信 ClawBot 设置的允许用户名单中添加该用户 ID。',
          ],
        };
      }

      const contextToken = this.contextState.users?.[targetUserId]?.contextToken || '';
      if (!contextToken) {
        return {
          ok: false,
          status: 'rejected',
          requestId: input.requestId,
          code: 'WEIXIN_CONTEXT_TOKEN_REQUIRED',
          message: '缺少微信回复上下文（contextToken），官方 ClawBot 无法零上下文主动开窗。',
          remediation: [
            '请在手机微信中打开 ClawBot 对话框发送任意一句话（如“在吗”）激活上下文。',
            '启用飞书群机器人 Webhook 或飞书自建应用，确保任何时刻都能零上下文触达。',
          ],
        };
      }

      const boundedText = clipUnicode(input.text.trim(), MAX_MESSAGE_CHARS);
      const { createWeixinApi, DeliveryStore } = await this.loadModule();
      privateDir(this.home);
      privateDir(path.join(this.home, 'notify-receipts'));
      const notifyDir = this.notifyJournalDir(creds);
      privateDir(notifyDir);
      for (const name of ['deliveries.json', 'channel.lock', 'channel.lock.recovering']) {
        privatePath(path.join(notifyDir, name), false);
      }

      const store = new DeliveryStore({ dir: notifyDir, namespace: 'weixin-notify:' + creds.accountId });
      try {
        const records = store.list();
        const existing = records.find(r => r.messageId === input.requestId);
        if (existing) {
          if (existing.text !== boundedText || existing.senderId !== targetUserId) {
            throw coded('WEIXIN_REQUEST_CONFLICT', '相同 requestId 不能用于不同内容的微信通知。');
          }
          if (existing.status === 'queued') {
            store.update(existing, { status: 'interrupted', errorCode: 'WEIXIN_INTERRUPTED' });
          }
          return {
            ok: existing.status === 'accepted',
            status: existing.status,
            requestId: existing.messageId,
            recipientUserId: existing.senderId,
            duplicate: true,
            code: existing.errorCode || '',
            createdAt: existing.createdAt,
            updatedAt: existing.updatedAt,
          };
        }

        if (records.length >= 5000) throw coded('WEIXIN_JOURNAL_FULL');

        const { receipt } = store.enqueue({
          messageId: input.requestId,
          senderId: targetUserId,
          conversationId: 'weixin-notify',
          text: boundedText,
          reply: {},
        });

        try {
          this.ready();
          if (signal?.aborted) throw coded('ABORTED');
          store.update(receipt, { status: 'sending' });
          const api = createWeixinApi({
            token: creds.token,
            baseUrl: creds.baseUrl,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          });
          const clientId = 'openbot-esc-' + crypto.createHash('sha256').update(input.requestId).digest('hex').slice(0, 24);
          await api.sendText({
            to: targetUserId,
            contextToken,
            clientId,
            text: boundedText,
          }, { signal });
          store.update(receipt, { status: 'accepted', errorCode: '' });
          return {
            ok: true,
            status: 'accepted',
            requestId: receipt.messageId,
            recipientUserId: targetUserId,
            duplicate: false,
            code: '',
            createdAt: receipt.createdAt,
            updatedAt: receipt.updatedAt,
          };
        } catch (error) {
          const code = error?.code || 'WEIXIN_SEND_FAILED';
          if (code === 'WEIXIN_SESSION_EXPIRED') {
            store.update(receipt, { status: 'rejected', errorCode: code });
            this.stopConnection('expired', code).catch(() => {});
            return {
              ok: false,
              status: 'rejected',
              requestId: receipt.messageId,
              recipientUserId: targetUserId,
              duplicate: false,
              code,
              message: '微信 ClawBot 登录会话已过期（-14），请重新扫码登录。',
              remediation: [
                '在设置 → 消息渠道 → 微信 ClawBot 中重新扫码绑定。',
                '临时切换至飞书自建应用或飞书群 Webhook 接收后续通知。',
              ],
            };
          }
          if (code === 'WEIXIN_API_REJECTED' || /^WEIXIN_HTTP_4\d\d$/.test(code)) {
            store.update(receipt, { status: 'rejected', errorCode: code });
            return {
              ok: false,
              status: 'rejected',
              requestId: receipt.messageId,
              recipientUserId: targetUserId,
              duplicate: false,
              code,
              message: '微信服务端拒绝了本次推送，可能是回复上下文已失效。',
              remediation: [
                '在微信里给 ClawBot 发送一条消息以刷新 contextToken 后再试。',
                '启用飞书群 Webhook 或飞书自建应用作为主通知通道。',
              ],
            };
          }
          const uncertain = receipt.status === 'sending';
          store.update(receipt, {
            status: uncertain ? 'unknown' : 'interrupted',
            errorCode: uncertain ? 'WEIXIN_DELIVERY_UNCERTAIN' : code,
          });
          return {
            ok: false,
            status: receipt.status,
            requestId: receipt.messageId,
            recipientUserId: targetUserId,
            duplicate: false,
            code: receipt.errorCode,
            message: uncertain ? '微信推送结果待核查，系统不会自动重发。' : '微信推送在发送前已取消。',
            remediation: [
              '先打开手机微信确认是否已收到消息；不要用新 requestId 盲目重发。',
              '如未收到，可在飞书通知通道查看同事件回执或重试新通知。',
            ],
          };
        }
      } finally {
        store.close();
      }
    };
    const next = this.notifyQueue.then(run, run);
    this.notifyQueue = next.catch(() => {});
    return next;
  }

  sync() {
    if (this.closed) return;
    try {
      this.host.sync();
    } catch (_) {
      this.stopConnection('failed', 'STATE_UNAVAILABLE').catch(() => {});
      return;
    }
    if (this.run?.active && this.settings.botId) {
      try {
        this.host.requireBot(this.settings.botId);
      } catch (_) {
        this.stopConnection('failed', 'BOT_UNAVAILABLE').catch(() => {});
      }
    }
  }

  isBusy() {
    return Boolean(this.pending || this.loginState.active || this.host.gateway?.active?.size || this.run?.active);
  }

  async close() {
    this.closed = true;
    this.cancelLoginInternal();
    this.fence();
    await Promise.allSettled([this.queue, this.notifyQueue]);
    await this.stopConnection('disconnected', '');
    await this.host.close();
  }
}

module.exports = {
  WeixinClawbotManager,
  trustedWeixinBaseUrl,
  clipUnicode,
};
