'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');
const {
  validateFeishuWebhookUrl,
  maskWebhookUrl,
  sendFeishuWebhookNotification,
} = require('./feishu-webhook');

const MAX_WEBHOOKS = 20;
const MAX_APP_ROUTES = 20;
const MAX_HISTORY = 200;
const MAX_TOOL_ESCALATIONS_PER_HOUR = 20;
const VALID_EVENTS = new Set(['failed', 'blocked', 'approval', 'completed']);
const VALID_SEVERITIES = new Set(['normal', 'urgent', 'critical']);
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function coded(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077)) {
    throw coded('PRIVATE_STATE_REQUIRED', '通知中心配置目录权限不安全。');
  }
}

function privateRead(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) || stat.size > 16 * 1024 * 1024) {
    throw coded('PRIVATE_STATE_REQUIRED', '通知中心配置读取权限不安全。');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function defaultSettings() {
  return {
    version: 1,
    enabled: false,
    suppressWhenForeground: true,
    cooldownMs: 60000,
    events: {
      failed: true,
      blocked: true,
      approval: true,
      completed: false,
    },
    quietHours: {
      enabled: false,
      start: '23:00',
      end: '08:00',
    },
    feishuWebhooks: [],
    feishuAppRoutes: [],
    weixinClawbot: {
      enabled: false,
      recipientUserId: '',
    },
  };
}

function sanitizeEscalationText(value, maxLen = 2000) {
  let text = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (!text) return '';

  // Collapse local user home prefix so username/paths aren't leaked externally.
  text = text.replace(/\/Users\/[^/\s"'`<>]+\//g, '~/');
  text = text.replace(/\/home\/[^/\s"'`<>]+\//g, '~/');

  // Redact common secret tokens and webhook URLs.
  text = text.replace(/https?:\/\/[^\s"'`<>]*open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+/gi, '[REDACTED_WEBHOOK]');
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_KEY]');
  text = text.replace(/\b(ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [REDACTED_TOKEN]');
  text = text.replace(/\b(cli_[0-9a-fA-F]{16})(\s*[:=,]\s*["']?[A-Za-z0-9._-]{8,}["']?)/g, '$1=[REDACTED_SECRET]');
  text = text.replace(
    /\b(app_secret|appSecret|api_key|apiKey|access_token|tenant_access_token|signSecret|sign_secret|secret|password|token)(\s*[:=]\s*)(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s,;]{6,})/gi,
    '$1$2[REDACTED]'
  );

  const chars = Array.from(text);
  if (chars.length > maxLen) {
    text = chars.slice(0, maxLen - 1).join('') + '…';
  }
  return text;
}

function isWithinQuietHours(quietHours, nowMs) {
  if (!quietHours || quietHours.enabled !== true) return false;
  if (!TIME_RE.test(quietHours.start || '') || !TIME_RE.test(quietHours.end || '')) return false;
  const [sh, sm] = quietHours.start.split(':').map(Number);
  const [eh, em] = quietHours.end.split(':').map(Number);
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return false;
  const d = new Date(nowMs);
  const curMin = d.getHours() * 60 + d.getMinutes();
  if (startMin < endMin) return curMin >= startMin && curMin < endMin;
  return curMin >= startMin || curMin < endMin;
}

function defaultOptionsForKind(kind) {
  if (kind === 'approval') {
    return [
      '回到 Bot Studio 查看审批详情并点击「允许」或「拒绝」',
      '若暂时不便操作电脑，可直接在此回复你的决策（如“允许”或“暂缓”）',
    ];
  }
  if (kind === 'blocked') {
    return [
      '打开 Bot Studio 查看当前卡点与等待原因',
      '在此回复补充信息或人工授权指令继续执行',
      '若当前执行器卡滞，可更换执行器或改派目录内其他可用 Bot',
    ];
  }
  if (kind === 'failed') {
    return [
      '打开 Bot Studio 查看报错详情并调整提示词后重试',
      '更换当前 Bot 执行器或切换其他已登录账号/备用模型通道',
      '改派目录里其他可用 Bot 继续完成当前任务',
    ];
  }
  if (kind === 'completed') {
    return [
      '打开 Bot Studio 查看完整结果与生成产物',
      '如需继续追问或复核，可直接回复本消息',
    ];
  }
  return [
    '查看上方卡点说明，并在 Bot Studio 或当前对话中回复你的选择',
    '若缺少账号登录或外部权限，完成授权后通知 Bot 继续',
    '若需切换思路或更换执行器/Bot 接力，可直接回复指定',
  ];
}

function formatEscalationMessage(event = {}) {
  const kind = String(event.kind || 'escalation');
  const tagMap = {
    approval: '【等待审批】',
    blocked: '【卡住需人工处理】',
    failed: '【任务失败】',
    completed: '【任务已完成】',
    escalation: '【Bot 主动求助】',
  };
  const kindLabel = tagMap[kind] || '【Bot 通知】';
  const botLabel = sanitizeEscalationText(event.botName || event.botId || 'Bot Studio', 80) || 'Bot Studio';
  const cleanTitle = sanitizeEscalationText(event.title || '', 120);
  const title = cleanTitle ? `${kindLabel} ${botLabel} · ${cleanTitle}` : `${kindLabel} ${botLabel}`;

  const rawReason = event.reason || event.summary || (event.toolName ? `工具 ${event.toolName} 等待处理` : '任务需要人工确认或处理');
  const cleanReason = sanitizeEscalationText(rawReason, 1000) || '需要人工确认或介入处理。';

  const rawOptions = Array.isArray(event.options) ? event.options : [];
  const cleanOptions = rawOptions
    .map(item => sanitizeEscalationText(item, 220))
    .filter(Boolean)
    .slice(0, 5);
  const options = cleanOptions.length ? cleanOptions : defaultOptionsForKind(kind);

  const optionLines = options.map((opt, idx) => `${idx + 1}. ${opt}`).join('\n');
  const cardBody = [
    `**Bot**：${botLabel}`,
    event.toolName ? `**涉及操作**：\`${sanitizeEscalationText(event.toolName, 80)}\`` : '',
    `**情况说明**：\n${cleanReason}`,
    `**建议下一步**：\n${optionLines}`,
  ].filter(Boolean).join('\n\n');

  const plainText = [
    title,
    `Bot：${botLabel}`,
    event.toolName ? `涉及操作：${sanitizeEscalationText(event.toolName, 80)}` : '',
    `情况说明：${cleanReason}`,
    `建议下一步：\n${optionLines}`,
  ].filter(Boolean).join('\n');

  return {
    title,
    cardBody,
    plainText,
    severity: VALID_SEVERITIES.has(event.severity) ? event.severity : (kind === 'failed' ? 'urgent' : kind === 'approval' ? 'urgent' : 'normal'),
  };
}

function childRequestId(baseId, suffix) {
  const hash = crypto.createHash('sha256').update(`${baseId}:${suffix}`).digest('hex').slice(0, 32);
  return 'esc_' + hash;
}

class HumanEscalationService {
  constructor({
    home,
    feishuManager = null,
    weixinManager = null,
    getBot = () => null,
    assertOpen = () => {},
    beforeMutation = () => {},
    allowLoopback = false,
    fetchImpl,
    onChanged = () => {},
    now = Date.now,
  }) {
    if (!path.isAbsolute(home)) throw coded('INVALID_HOST', '通知中心需要绝对路径目录。');
    this.rootHome = home;
    this.home = path.join(home, 'human-escalation');
    this.settingsFile = path.join(this.home, 'settings.json');
    this.historyFile = path.join(this.home, 'history.json');
    this.webhookReceiptsDir = path.join(this.home, 'webhook-receipts');
    this.feishuManager = feishuManager;
    this.weixinManager = weixinManager;
    this.getBot = getBot;
    this.assertOpen = assertOpen;
    this.beforeMutation = beforeMutation;
    this.allowLoopback = allowLoopback;
    this.fetchImpl = fetchImpl;
    this.onChanged = onChanged;
    this.now = now;

    this.settings = defaultSettings();
    this.history = [];
    this.cooldowns = new Map();
    this.toolHourly = new Map();
    this.toolDedup = new Map();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.closed = false;
    this.storageError = false;

    try {
      if (fs.existsSync(this.home)) privateDir(this.home);
      if (fs.existsSync(this.settingsFile)) this.settings = this.validateSettings(privateRead(this.settingsFile));
      if (fs.existsSync(this.historyFile)) this.history = this.validateHistory(privateRead(this.historyFile));
    } catch (_) {
      this.storageError = true;
    }
  }

  ready() {
    this.assertOpen();
    if (this.closed) throw coded('ESCALATION_CLOSED', '人工通知中心已关闭。');
    if (this.storageError) throw coded('STATE_UNAVAILABLE', '人工通知配置无法安全读取。');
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

  validateHistory(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 || !Array.isArray(data.records)) {
      throw coded('STATE_UNAVAILABLE');
    }
    return data.records.slice(-MAX_HISTORY).filter(r => r && typeof r === 'object' && typeof r.requestId === 'string');
  }

  validateWebhookEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw coded('INVALID_ARGUMENT');
    const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{3,80}$/.test(raw.id) ? raw.id : '';
    const name = typeof raw.name === 'string' && raw.name.trim() && raw.name.length <= 80 ? raw.name.trim() : '';
    if (!id || !name) throw coded('INVALID_ARGUMENT', '飞书 Webhook 名称或标识无效。');
    const webhookUrl = validateFeishuWebhookUrl(raw.webhookUrl, { allowLoopback: this.allowLoopback });
    const signSecret = raw.signSecret === undefined ? '' : String(raw.signSecret);
    if (signSecret.length > 512 || /[\u0000-\u001f]/u.test(signSecret)) throw coded('INVALID_ARGUMENT', '签名密钥无效。');
    const keyword = raw.keyword === undefined ? '' : String(raw.keyword).trim();
    if (keyword.length > 80 || /[\u0000-\u001f]/u.test(keyword)) throw coded('INVALID_ARGUMENT', '关键词格式无效。');
    const msgType = raw.msgType === 'text' ? 'text' : 'interactive';
    return {
      id,
      name,
      webhookUrl,
      signSecret,
      keyword,
      msgType,
      enabled: raw.enabled !== false,
    };
  }

  validateAppRoute(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw coded('INVALID_ARGUMENT');
    const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{3,80}$/.test(raw.id) ? raw.id : ('route_' + crypto.randomUUID().slice(0, 8));
    const connectionId = typeof raw.connectionId === 'string' ? raw.connectionId.trim() : '';
    const targetType = raw.targetType === 'group' ? 'group' : 'user';
    const targetId = typeof raw.targetId === 'string' ? raw.targetId.trim() : '';
    if (!connectionId || !targetId || targetId.length > 160 || /[\s\u0000-\u001f]/u.test(targetId)) {
      throw coded('INVALID_ARGUMENT', '飞书应用通知目标配置无效。');
    }
    if (targetType === 'user' && !/^ou_[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
      throw coded('INVALID_ARGUMENT', '飞书用户 Open ID 应以 ou_ 开头。');
    }
    if (targetType === 'group' && !/^oc_[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
      throw coded('INVALID_ARGUMENT', '飞书群 Chat ID 应以 oc_ 开头。');
    }
    return {
      id,
      connectionId,
      targetType,
      targetId,
      urgentPhoneOnCritical: raw.urgentPhoneOnCritical === true,
      enabled: raw.enabled !== false,
    };
  }

  validateSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
      throw coded('STATE_UNAVAILABLE');
    }
    const cooldownMs = raw.cooldownMs === undefined ? 60000 : Number(raw.cooldownMs);
    if (!Number.isInteger(cooldownMs) || cooldownMs < 5000 || cooldownMs > 3600000) {
      throw coded('INVALID_ARGUMENT', '通知冷却时间须为 5 到 3600 秒。');
    }
    const ev = raw.events && typeof raw.events === 'object' ? raw.events : {};
    const qh = raw.quietHours && typeof raw.quietHours === 'object' ? raw.quietHours : {};
    const start = typeof qh.start === 'string' && TIME_RE.test(qh.start) ? qh.start : '23:00';
    const end = typeof qh.end === 'string' && TIME_RE.test(qh.end) ? qh.end : '08:00';
    const webhooks = Array.isArray(raw.feishuWebhooks) ? raw.feishuWebhooks.slice(0, MAX_WEBHOOKS).map(w => this.validateWebhookEntry(w)) : [];
    const routes = Array.isArray(raw.feishuAppRoutes) ? raw.feishuAppRoutes.slice(0, MAX_APP_ROUTES).map(r => this.validateAppRoute(r)) : [];
    const wx = raw.weixinClawbot && typeof raw.weixinClawbot === 'object' ? raw.weixinClawbot : {};
    const recipientUserId = typeof wx.recipientUserId === 'string' ? wx.recipientUserId.trim() : '';
    if (recipientUserId.length > 160 || /[\s\u0000-\u001f]/u.test(recipientUserId)) {
      throw coded('INVALID_ARGUMENT', '微信接收人 ID 无效。');
    }

    return {
      version: 1,
      enabled: raw.enabled === true,
      suppressWhenForeground: raw.suppressWhenForeground !== false,
      cooldownMs,
      events: {
        failed: ev.failed !== false,
        blocked: ev.blocked !== false,
        approval: ev.approval !== false,
        completed: ev.completed === true,
      },
      quietHours: {
        enabled: qh.enabled === true,
        start,
        end,
      },
      feishuWebhooks: webhooks,
      feishuAppRoutes: routes,
      weixinClawbot: {
        enabled: wx.enabled === true,
        recipientUserId,
      },
    };
  }

  persistSettings(next) {
    privateDir(this.home);
    writeJson(this.settingsFile, next);
    this.settings = next;
  }

  appendHistory(record) {
    try {
      privateDir(this.home);
      const next = [...this.history, record].slice(-MAX_HISTORY);
      writeJson(this.historyFile, { version: 1, records: next });
      this.history = next;
    } catch (_) {}
  }

  status() {
    let feishuAppTargets = [];
    try {
      const targets = this.feishuManager?.notificationTargets?.();
      if (targets?.ok && Array.isArray(targets.connections)) feishuAppTargets = targets.connections;
    } catch (_) {}

    let weixinClawbotStatus = { available: false, bound: false, state: 'disconnected', hasContextToken: false };
    try {
      const wx = this.weixinManager?.status?.();
      if (wx && wx.ok) {
        weixinClawbotStatus = {
          available: true,
          bound: Boolean(wx.bound),
          accountId: wx.accountId || '',
          ownerId: wx.ownerId || '',
          botId: wx.botId || '',
          state: wx.state || 'disconnected',
          hasContextToken: Boolean(wx.hasContextToken),
          lastContextAt: wx.lastContextAt || null,
        };
      }
    } catch (_) {}

    return {
      ok: !this.storageError,
      error: this.storageError ? 'STATE_UNAVAILABLE' : '',
      enabled: this.settings.enabled,
      suppressWhenForeground: this.settings.suppressWhenForeground,
      cooldownMs: this.settings.cooldownMs,
      events: { ...this.settings.events },
      quietHours: { ...this.settings.quietHours },
      feishuWebhooks: this.settings.feishuWebhooks.map(w => ({
        id: w.id,
        name: w.name,
        webhookUrlMasked: maskWebhookUrl(w.webhookUrl),
        hasSignSecret: Boolean(w.signSecret),
        keyword: w.keyword,
        msgType: w.msgType,
        enabled: w.enabled,
      })),
      feishuAppRoutes: this.settings.feishuAppRoutes.map(r => ({ ...r })),
      weixinClawbot: { ...this.settings.weixinClawbot },
      feishuAppTargets,
      weixinClawbotStatus,
      history: this.history.slice(-30).reverse(),
    };
  }

  async savePolicy(patch) {
    return this.serialized(async () => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw coded('INVALID_ARGUMENT', '通知策略参数无效。');
      }
      const allowedKeys = new Set(['enabled', 'suppressWhenForeground', 'cooldownMs', 'events', 'quietHours', 'feishuAppRoutes', 'weixinClawbot']);
      if (Object.keys(patch).some(k => !allowedKeys.has(k))) {
        throw coded('INVALID_ARGUMENT', '通知策略包含未支持字段。');
      }
      const candidate = {
        ...this.settings,
        ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        ...(patch.suppressWhenForeground !== undefined ? { suppressWhenForeground: Boolean(patch.suppressWhenForeground) } : {}),
        ...(patch.cooldownMs !== undefined ? { cooldownMs: Number(patch.cooldownMs) } : {}),
        ...(patch.events !== undefined ? { events: { ...this.settings.events, ...patch.events } } : {}),
        ...(patch.quietHours !== undefined ? { quietHours: { ...this.settings.quietHours, ...patch.quietHours } } : {}),
        ...(patch.feishuAppRoutes !== undefined ? { feishuAppRoutes: patch.feishuAppRoutes } : {}),
        ...(patch.weixinClawbot !== undefined ? { weixinClawbot: { ...this.settings.weixinClawbot, ...patch.weixinClawbot } } : {}),
      };
      const next = this.validateSettings(candidate);
      this.persistSettings(next);
      this.emitChanged();
      return { ok: true, status: this.status() };
    });
  }

  async saveFeishuWebhook(input) {
    return this.serialized(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw coded('INVALID_ARGUMENT');
      }
      const allowed = new Set(['id', 'name', 'webhookUrl', 'signSecret', 'clearSignSecret', 'keyword', 'msgType', 'enabled']);
      if (Object.keys(input).some(k => !allowed.has(k))) {
        throw coded('INVALID_ARGUMENT', '飞书 Webhook 配置包含无效字段。');
      }
      const old = input.id ? this.settings.feishuWebhooks.find(w => w.id === input.id) : null;
      if (input.id && !old) throw coded('ESCALATION_WEBHOOK_NOT_FOUND', '未找到指定的飞书 Webhook。');

      const webhookUrl = typeof input.webhookUrl === 'string' && input.webhookUrl.trim()
        ? input.webhookUrl.trim()
        : old?.webhookUrl;
      if (!webhookUrl) throw coded('FEISHU_WEBHOOK_URL_INVALID', '请填写飞书群机器人 Webhook 地址。');

      const signSecret = input.clearSignSecret === true
        ? ''
        : (typeof input.signSecret === 'string' && input.signSecret.trim()
          ? input.signSecret.trim()
          : (old?.signSecret || ''));

      const entry = this.validateWebhookEntry({
        id: old?.id || ('fwh_' + crypto.randomUUID().slice(0, 12)),
        name: typeof input.name === 'string' ? input.name : (old?.name || ''),
        webhookUrl,
        signSecret,
        keyword: input.keyword !== undefined ? input.keyword : (old?.keyword || ''),
        msgType: input.msgType !== undefined ? input.msgType : (old?.msgType || 'interactive'),
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : (old ? old.enabled : true),
      });

      const list = [...this.settings.feishuWebhooks.filter(w => w.id !== entry.id), entry];
      if (list.length > MAX_WEBHOOKS) throw coded('ESCALATION_WEBHOOK_LIMIT', '飞书 Webhook 数量已达上限。');
      const next = this.validateSettings({ ...this.settings, feishuWebhooks: list });
      this.persistSettings(next);
      this.emitChanged();
      return { ok: true, webhookId: entry.id, status: this.status() };
    });
  }

  async removeFeishuWebhook(input) {
    return this.serialized(async () => {
      if (!input || typeof input.id !== 'string') throw coded('INVALID_ARGUMENT');
      const exists = this.settings.feishuWebhooks.some(w => w.id === input.id);
      if (!exists) throw coded('ESCALATION_WEBHOOK_NOT_FOUND', '未找到指定的飞书 Webhook。');
      const next = this.validateSettings({
        ...this.settings,
        feishuWebhooks: this.settings.feishuWebhooks.filter(w => w.id !== input.id),
      });
      this.persistSettings(next);
      this.emitChanged();
      return { ok: true, status: this.status() };
    });
  }

  hasEnabledChannel() {
    return Boolean(
      this.settings.feishuWebhooks.some(w => w.enabled) ||
      this.settings.feishuAppRoutes.some(r => r.enabled) ||
      this.settings.weixinClawbot.enabled
    );
  }

  channelSnapshot() {
    let feishuConns = [];
    try {
      const targets = this.feishuManager?.notificationTargets?.();
      if (targets?.ok && Array.isArray(targets.connections)) feishuConns = targets.connections;
    } catch (_) {}
    return { feishuConns };
  }

  async deliverToConfiguredChannels({
    requestId,
    event,
    formatted,
    signal,
    onlyWebhookId = '',
  }) {
    const results = [];
    const tasks = [];
    const { feishuConns } = this.channelSnapshot();

    const webhooks = onlyWebhookId
      ? this.settings.feishuWebhooks.filter(w => w.id === onlyWebhookId)
      : this.settings.feishuWebhooks.filter(w => w.enabled);

    for (const wh of webhooks) {
      const reqId = childRequestId(requestId, 'wh:' + wh.id);
      tasks.push((async () => {
        try {
          const receipt = await sendFeishuWebhookNotification({
            dir: this.webhookReceiptsDir,
            webhookId: wh.id,
            webhookUrl: wh.webhookUrl,
            signSecret: wh.signSecret,
            keyword: wh.keyword,
            msgType: wh.msgType,
            input: {
              requestId: reqId,
              title: formatted.title,
              text: formatted.cardBody,
              severity: formatted.severity,
            },
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            allowLoopback: this.allowLoopback,
            signal,
            now: this.now,
          });
          results.push({
            channel: 'feishu-webhook',
            targetId: wh.id,
            targetName: wh.name,
            ok: receipt.status === 'accepted',
            status: receipt.status,
            code: receipt.code || '',
            providerCode: receipt.providerCode ?? null,
          });
        } catch (error) {
          results.push({
            channel: 'feishu-webhook',
            targetId: wh.id,
            targetName: wh.name,
            ok: false,
            status: 'rejected',
            code: error?.code || 'FEISHU_WEBHOOK_FAILED',
          });
        }
      })());
    }

    if (!onlyWebhookId) {
      for (const route of this.settings.feishuAppRoutes.filter(r => r.enabled)) {
        const reqId = childRequestId(requestId, 'fa:' + route.id);
        tasks.push((async () => {
          const conn = feishuConns.find(c => c.connectionId === route.connectionId);
          if (!this.feishuManager || !conn) {
            results.push({
              channel: 'feishu-app',
              targetId: route.targetId,
              targetName: route.connectionId,
              ok: false,
              status: 'rejected',
              code: 'FEISHU_CONNECTION_NOT_FOUND',
            });
            return;
          }
          try {
            let receipt;
            if (route.targetType === 'group') {
              receipt = await this.feishuManager.sendGroupAlert(
                { connectionId: route.connectionId, requestId: reqId, chatId: route.targetId, text: formatted.plainText },
                { botId: event.botId, allowAnyBot: true, signal }
              );
            } else {
              receipt = await this.feishuManager.sendDirectNotification(
                { connectionId: route.connectionId, requestId: reqId, recipientOpenId: route.targetId, text: formatted.plainText },
                { botId: event.botId, allowAnyBot: true, signal }
              );
            }
            let phoneUrgent = null;
            if (
              receipt?.status === 'accepted' &&
              formatted.severity === 'critical' &&
              route.urgentPhoneOnCritical === true &&
              route.targetType === 'user' &&
              conn.connected
            ) {
              try {
                const phoneRes = await this.feishuManager.phoneNotify(
                  {
                    connectionId: conn.connectionId,
                    connectionRevision: conn.connectionRevision,
                    requestId: childRequestId(requestId, 'fph:' + route.id),
                    recipientOpenId: route.targetId,
                    text: formatted.plainText.slice(0, 1800),
                  },
                  { botId: conn.botId, signal }
                );
                phoneUrgent = phoneRes?.status || 'rejected';
              } catch (phoneErr) {
                phoneUrgent = phoneErr?.code || 'PHONE_FAILED';
              }
            }
            results.push({
              channel: 'feishu-app',
              targetType: route.targetType,
              targetId: route.targetId,
              targetName: conn.name,
              ok: receipt?.status === 'accepted',
              status: receipt?.status || 'rejected',
              code: receipt?.code || '',
              ...(phoneUrgent ? { phoneUrgent } : {}),
            });
          } catch (error) {
            results.push({
              channel: 'feishu-app',
              targetType: route.targetType,
              targetId: route.targetId,
              targetName: conn?.name || route.connectionId,
              ok: false,
              status: 'rejected',
              code: error?.code || 'FEISHU_APP_NOTIFY_FAILED',
            });
          }
        })());
      }

      if (this.settings.weixinClawbot.enabled) {
        const reqId = childRequestId(requestId, 'wx');
        tasks.push((async () => {
          if (!this.weixinManager) {
            results.push({
              channel: 'weixin-clawbot',
              targetId: 'default',
              targetName: '微信 ClawBot',
              ok: false,
              status: 'rejected',
              code: 'WEIXIN_UNAVAILABLE',
            });
            return;
          }
          try {
            const receipt = await this.weixinManager.sendNotification(
              {
                requestId: reqId,
                ...(this.settings.weixinClawbot.recipientUserId ? { recipientUserId: this.settings.weixinClawbot.recipientUserId } : {}),
                text: formatted.plainText,
              },
              { signal }
            );
            results.push({
              channel: 'weixin-clawbot',
              targetId: receipt.recipientUserId || this.settings.weixinClawbot.recipientUserId || 'owner',
              targetName: '微信 ClawBot',
              ok: receipt.status === 'accepted',
              status: receipt.status,
              code: receipt.code || '',
              ...(Array.isArray(receipt.remediation) ? { remediation: receipt.remediation } : {}),
            });
          } catch (error) {
            results.push({
              channel: 'weixin-clawbot',
              targetId: 'owner',
              targetName: '微信 ClawBot',
              ok: false,
              status: 'rejected',
              code: error?.code || 'WEIXIN_SEND_FAILED',
            });
          }
        })());
      }
    }

    await Promise.allSettled(tasks);
    return results;
  }

  buildRemediation(channels = []) {
    if (!channels.length) {
      return [
        '在设置 → 消息渠道 → 遇阻通知人 中启用至少一个通知通道（飞书群 Webhook、飞书自建应用或微信 ClawBot）。',
        '若想最快跑通，推荐先粘贴飞书群机器人 Webhook 地址并点击「测试」。',
      ];
    }
    const tips = [];
    for (const ch of channels) {
      if (ch.ok) continue;
      if (Array.isArray(ch.remediation)) tips.push(...ch.remediation);
      else if (ch.channel === 'weixin-clawbot') {
        tips.push('在微信向 ClawBot 发送一条消息以激活回复上下文，或切换飞书通道。');
      } else if (ch.channel === 'feishu-webhook') {
        tips.push(`检查飞书 Webhook「${ch.targetName}」的地址、签名密钥或关键词设置。`);
      } else if (ch.channel === 'feishu-app') {
        tips.push(`检查飞书应用「${ch.targetName}」的 App 凭据、发布状态与允许名单。`);
      }
    }
    return [...new Set(tips)].slice(0, 4);
  }

  async testFeishuWebhook(input) {
    this.ready();
    if (!input || typeof input.id !== 'string') throw coded('INVALID_ARGUMENT');
    const wh = this.settings.feishuWebhooks.find(w => w.id === input.id);
    if (!wh) throw coded('ESCALATION_WEBHOOK_NOT_FOUND', '未找到指定的飞书 Webhook。');
    const requestId = 'test_fwh_' + crypto.randomUUID().slice(0, 16);
    const formatted = formatEscalationMessage({
      kind: 'escalation',
      botName: 'Bot Studio',
      title: '测试飞书群机器人通知',
      reason: '这是一条来自 Bot Studio「遇阻通知人」的测试消息，用于确认当前飞书群 Webhook 可正常触达。',
      options: ['收到此消息即代表飞书群通道配置成功'],
      severity: 'normal',
    });
    const channels = await this.deliverToConfiguredChannels({
      requestId,
      event: { botId: 'desktop-test' },
      formatted,
      onlyWebhookId: wh.id,
    });
    const ok = channels.some(c => c.ok);
    const remediation = ok ? [] : this.buildRemediation(channels);
    this.appendHistory({
      requestId,
      at: this.now(),
      source: 'test-webhook',
      kind: 'test',
      botId: 'desktop-test',
      botName: 'Bot Studio',
      title: formatted.title,
      ok,
      channels: channels.map(c => ({ channel: c.channel, targetName: c.targetName, ok: c.ok, status: c.status, code: c.code })),
    });
    this.emitChanged();
    return { ok, requestId, channels, remediation, status: this.status() };
  }

  async testFeishuApp(input = {}) {
    this.ready();
    if (!input || typeof input !== 'object' || typeof input.connectionId !== 'string' || !input.connectionId.trim()) {
      throw coded('INVALID_ARGUMENT', '请选择要测试的飞书连接。');
    }
    const connectionId = input.connectionId.trim();
    const { feishuConns } = this.channelSnapshot();
    const conn = feishuConns.find(c => c.connectionId === connectionId);
    if (!this.feishuManager || !conn) {
      throw coded('FEISHU_NOT_FOUND', '未找到指定的飞书连接。');
    }
    const targetType = input.targetType === 'group'
      ? 'group'
      : (input.targetType === 'user' ? 'user' : (conn.allowedUsers.length ? 'user' : 'group'));
    const targetId = typeof input.targetId === 'string' && input.targetId.trim()
      ? input.targetId.trim()
      : (targetType === 'group' ? conn.allowedGroups[0] : conn.allowedUsers[0]);
    if (!targetId) {
      throw coded('FEISHU_ALLOWLIST_REQUIRED', '当前飞书连接缺少可用收件用户或群聊 ID。');
    }
    const requestId = 'test_fapp_' + crypto.randomUUID().slice(0, 16);
    const formatted = formatEscalationMessage({
      kind: 'escalation',
      botName: 'Bot Studio',
      title: '测试飞书应用通知',
      reason: '这是一条来自 Bot Studio「飞书自建应用」的普通文本通知测试，不消耗电话加急额度。',
      options: ['收到此消息即代表该飞书应用主动推送权限正常'],
      severity: 'normal',
    });
    let receipt;
    try {
      if (targetType === 'group') {
        receipt = await this.feishuManager.sendGroupAlert(
          { connectionId, requestId, chatId: targetId, text: formatted.plainText },
          { botId: conn.botId, allowAnyBot: true }
        );
      } else {
        receipt = await this.feishuManager.sendDirectNotification(
          { connectionId, requestId, recipientOpenId: targetId, text: formatted.plainText },
          { botId: conn.botId, allowAnyBot: true }
        );
      }
    } catch (error) {
      receipt = { ok: false, status: 'rejected', code: error?.code || 'FEISHU_APP_NOTIFY_FAILED' };
    }
    const channels = [{
      channel: 'feishu-app',
      targetType,
      targetId,
      targetName: conn.name,
      ok: receipt?.status === 'accepted',
      status: receipt?.status || 'rejected',
      code: receipt?.code || '',
    }];
    const ok = Boolean(receipt?.status === 'accepted');
    const remediation = ok ? [] : this.buildRemediation(channels);
    this.appendHistory({
      requestId,
      at: this.now(),
      source: 'test-feishu-app',
      kind: 'test',
      botId: conn.botId || 'desktop-test',
      botName: conn.name || '飞书应用',
      title: formatted.title,
      ok,
      channels: channels.map(c => ({ channel: c.channel, targetName: c.targetName, ok: c.ok, status: c.status, code: c.code })),
    });
    this.emitChanged();
    return { ok, requestId, receipt, channels, remediation, status: this.status() };
  }

  async testAllChannels(input = {}) {
    this.ready();
    const customMsg = sanitizeEscalationText(input?.message || '', 800);
    const requestId = 'test_all_' + crypto.randomUUID().slice(0, 16);
    const formatted = formatEscalationMessage({
      kind: 'escalation',
      botName: 'Bot Studio',
      title: '全通道联调测试',
      reason: customMsg || '这是一条来自 Bot Studio「遇阻通知人」的测试消息，用来验证已启用的飞书与微信 ClawBot 通道均可触达。',
      options: ['确认群/私聊已收到通知', '若某个通道失败，请按下方修复提示排查或启用兜底通道'],
      severity: 'normal',
    });
    if (!this.hasEnabledChannel()) {
      const remediation = this.buildRemediation([]);
      return { ok: false, requestId, deliveredCount: 0, channels: [], remediation, status: this.status() };
    }
    const channels = await this.deliverToConfiguredChannels({
      requestId,
      event: { botId: 'desktop-test' },
      formatted,
    });
    const deliveredCount = channels.filter(c => c.ok).length;
    const ok = deliveredCount > 0;
    const remediation = ok && deliveredCount === channels.length ? [] : this.buildRemediation(channels);
    this.appendHistory({
      requestId,
      at: this.now(),
      source: 'test-all',
      kind: 'test',
      botId: 'desktop-test',
      botName: 'Bot Studio',
      title: formatted.title,
      ok,
      channels: channels.map(c => ({ channel: c.channel, targetName: c.targetName, ok: c.ok, status: c.status, code: c.code })),
    });
    this.emitChanged();
    return { ok, requestId, deliveredCount, channels, remediation, status: this.status() };
  }

  async escalate(event, { foreground = false, source = 'attention', signal } = {}) {
    this.ready();
    if (!event || typeof event !== 'object') throw coded('INVALID_ARGUMENT');
    const nowMs = this.now();
    const botId = typeof event.botId === 'string' && event.botId.trim() ? event.botId.trim() : 'unknown';
    const kind = typeof event.kind === 'string' ? event.kind : 'escalation';
    const severity = VALID_SEVERITIES.has(event.severity) ? event.severity : (kind === 'failed' || kind === 'approval' ? 'urgent' : 'normal');

    if (source === 'tool') {
      const reqId = String(event.requestId || '');
      if (!/^[A-Za-z0-9_.:-]{8,64}$/.test(reqId)) {
        throw coded('INVALID_ARGUMENT', 'requestId 须为 8 到 64 位字母、数字或 _.:-。');
      }
      const dedupKey = `${botId}:${reqId}`;
      const prior = this.toolDedup.get(dedupKey);
      if (prior) {
        const signature = JSON.stringify({ title: event.title || '', reason: event.reason || '', options: event.options || [] });
        if (prior.signature !== signature) {
          throw coded('ESCALATION_REQUEST_CONFLICT', '相同 requestId 不能用于不同的求助内容。');
        }
        return { ...prior.result, duplicate: true };
      }

      if (!this.hasEnabledChannel()) {
        return {
          ok: false,
          requestId: reqId,
          deliveredCount: 0,
          channels: [],
          code: 'NO_ESCALATION_CHANNELS_ENABLED',
          message: '尚未启用任何外部人工通知通道。',
          remediation: this.buildRemediation([]),
        };
      }

      const cooldownWindow = Math.min(this.settings.cooldownMs, 30000);
      const lastToolAt = this.cooldowns.get(`tool:${botId}`) || 0;
      if (severity !== 'critical' && nowMs - lastToolAt < cooldownWindow) {
        return {
          ok: false,
          suppressed: true,
          requestId: reqId,
          deliveredCount: 0,
          channels: [],
          code: 'ESCALATION_COOLDOWN',
          message: '刚刚已向人工发送过求助通知，请等待回复或冷却结束再重试。',
          remediation: ['先等待用户回复本次求助；', '若确实升级为极紧急阻断，可说明具体新增信息后再评估。'],
        };
      }

      const hourCutoff = nowMs - 3600000;
      const recentCalls = (this.toolHourly.get(botId) || []).filter(ts => ts > hourCutoff);
      if (recentCalls.length >= MAX_TOOL_ESCALATIONS_PER_HOUR) {
        return {
          ok: false,
          suppressed: true,
          requestId: reqId,
          deliveredCount: 0,
          channels: [],
          code: 'ESCALATION_RATE_LIMITED',
          message: '当前 Bot 本小时主动求助次数已达上限，已停止继续外推。',
          remediation: ['请在对话中直接总结剩余阻塞点等待用户查看；', '不要循环重试呼叫。'],
        };
      }

      const bot = this.getBot(botId);
      const formatted = formatEscalationMessage({
        ...event,
        kind: 'escalation',
        botName: event.botName || bot?.name || botId,
        severity,
      });

      this.cooldowns.set(`tool:${botId}`, nowMs);
      recentCalls.push(nowMs);
      this.toolHourly.set(botId, recentCalls);

      const channels = await this.deliverToConfiguredChannels({
        requestId: reqId,
        event: { ...event, botId },
        formatted,
        signal,
      });
      const deliveredCount = channels.filter(c => c.ok).length;
      const ok = deliveredCount > 0;
      const remediation = ok ? [] : this.buildRemediation(channels);
      const out = {
        ok,
        requestId: reqId,
        deliveredCount,
        channels: channels.map(c => ({ channel: c.channel, targetName: c.targetName, ok: c.ok, status: c.status, code: c.code })),
        remediation,
      };
      this.toolDedup.set(dedupKey, {
        signature: JSON.stringify({ title: event.title || '', reason: event.reason || '', options: event.options || [] }),
        result: out,
      });
      if (this.toolDedup.size > 500) {
        const firstKey = this.toolDedup.keys().next().value;
        this.toolDedup.delete(firstKey);
      }
      this.appendHistory({
        requestId: reqId,
        at: nowMs,
        source: 'notify_human',
        kind: 'escalation',
        botId,
        botName: bot?.name || botId,
        title: formatted.title,
        ok,
        channels: out.channels,
      });
      this.emitChanged();
      return out;
    }

    // Automatic attention event flow
    if (!this.settings.enabled) return { ok: false, suppressed: true, reason: 'ESCALATION_DISABLED' };
    if (!VALID_EVENTS.has(kind) || this.settings.events[kind] !== true) {
      return { ok: false, suppressed: true, reason: 'EVENT_KIND_DISABLED' };
    }
    if (!this.hasEnabledChannel()) {
      return { ok: false, suppressed: true, reason: 'NO_ESCALATION_CHANNELS_ENABLED' };
    }
    if (this.settings.suppressWhenForeground && foreground) {
      return { ok: false, suppressed: true, reason: 'FOREGROUND_SUPPRESSED' };
    }
    if (kind !== 'approval' && severity !== 'critical' && isWithinQuietHours(this.settings.quietHours, nowMs)) {
      return { ok: false, suppressed: true, reason: 'QUIET_HOURS' };
    }

    const cooldownKey = `att:${botId}:${kind}`;
    const lastAt = this.cooldowns.get(cooldownKey) || 0;
    if (nowMs - lastAt < this.settings.cooldownMs) {
      return { ok: false, suppressed: true, reason: 'COOLDOWN_ACTIVE' };
    }

    this.cooldowns.set(cooldownKey, nowMs);
    const requestId = 'att_' + crypto.createHash('sha256').update(`${botId}:${kind}:${event.eventId || nowMs}`).digest('hex').slice(0, 32);
    const bot = this.getBot(botId);
    const formatted = formatEscalationMessage({
      ...event,
      kind,
      botName: event.botName || bot?.name || botId,
      severity,
    });
    const channels = await this.deliverToConfiguredChannels({
      requestId,
      event: { ...event, botId },
      formatted,
      signal,
    });
    const deliveredCount = channels.filter(c => c.ok).length;
    const ok = deliveredCount > 0;
    const remediation = ok ? [] : this.buildRemediation(channels);
    this.appendHistory({
      requestId,
      at: nowMs,
      source: 'attention',
      kind,
      botId,
      botName: bot?.name || botId,
      title: formatted.title,
      ok,
      channels: channels.map(c => ({ channel: c.channel, targetName: c.targetName, ok: c.ok, status: c.status, code: c.code })),
    });
    this.emitChanged();
    return { ok, requestId, deliveredCount, channels, remediation };
  }

  async handleAttentionEvent(event) {
    if (this.closed || this.storageError) return { ok: false, suppressed: true, reason: 'UNAVAILABLE' };
    return this.escalate(event, { foreground: Boolean(event?.foreground), source: 'attention' });
  }

  forBot(botId) {
    return {
      channelsStatus: () => {
        this.ready();
        const st = this.status();
        return {
          ok: true,
          enabled: st.enabled,
          hasAnyEnabledChannel: this.hasEnabledChannel(),
          feishuWebhookCount: st.feishuWebhooks.filter(w => w.enabled).length,
          feishuAppRouteCount: st.feishuAppRoutes.filter(r => r.enabled).length,
          weixinClawbotEnabled: Boolean(st.weixinClawbot.enabled),
          weixinClawbotBound: Boolean(st.weixinClawbotStatus.bound),
          weixinHasContextToken: Boolean(st.weixinClawbotStatus.hasContextToken),
        };
      },
      notifyFromBot: (input, signal) => {
        this.ready();
        return this.escalate({ ...input, botId, kind: 'escalation' }, { foreground: false, source: 'tool', signal });
      },
    };
  }

  async close() {
    this.closed = true;
    await this.queue;
  }
}

module.exports = {
  HumanEscalationService,
  sanitizeEscalationText,
  formatEscalationMessage,
  isWithinQuietHours,
};
