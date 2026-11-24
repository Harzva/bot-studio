'use strict';

// Desktop owner control plane. The SDK receives only a sender-scoped text gateway.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { writeJson, validBotId } = require('./persistence');
const { validateAdmission, evaluateAdmission, snapshotFromFeishuEvent } = require('./channel-admission');
const { BotServiceManager } = require('./bot-service-manager');
const { resolveOptionalPackModule } = require('./optional-runtime-packs');
const terminal = new Set(['sent', 'unknown', 'interrupted', 'rejected']);
const PILOT_HISTORY_DAYS = 7;
const PILOT_PAGE_SIZE = 50;
const PILOT_MAX_PAGES = 20;
const stopped = () => Object.assign(new Error('飞书连接已停止。'), { code: 'HTTP_403' });
function fail(code, message = '飞书连接设置无效。') { throw Object.assign(new Error(message), { code }); }
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) fail('INVALID_ARGUMENT');
}
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077) fail('PRIVATE_STATE_REQUIRED', '飞书目录必须仅当前用户可访问。');
}
function privateRead(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16 * 1024 * 1024) fail('PRIVATE_STATE_REQUIRED');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function list(value, required = false) {
  if (!Array.isArray(value) || value.length > 100 || (required && !value.length) || value.some(v => typeof v !== 'string' || !v.trim() || v.length > 160 || /[\s,\u0000-\u001f]/u.test(v))) fail('FEISHU_ALLOWLIST_REQUIRED', '请填写明确允许的用户 open_id；群聊还需要群 chat_id 与机器人 open_id。');
  return [...new Set(value)];
}
function validateConnection(c) {
  exact(c, ['id', 'name', 'appId', 'appSecret', 'botId', 'botOpenId', 'allowedUsers', 'allowedGroups', 'admission']);
  c.admission = validateAdmission(c.admission);
  if (!validBotId(c.id) || !validBotId(c.botId) || typeof c.name !== 'string' || !c.name.trim() || c.name.length > 80 ||
      !/^cli_[0-9a-fA-F]{16}$/.test(c.appId) || typeof c.appSecret !== 'string' || !c.appSecret.trim() || c.appSecret.length > 512 || /[\u0000-\u001f]/u.test(c.appSecret) ||
      typeof c.botOpenId !== 'string' || c.botOpenId.length > 160 || /[\s\u0000-\u001f]/u.test(c.botOpenId)) fail('INVALID_ARGUMENT');
  list(c.allowedUsers, true); list(c.allowedGroups);
  if (c.allowedGroups.length && !c.botOpenId) fail('FEISHU_BOT_OPEN_ID_REQUIRED', '群聊需要机器人的 open_id。');
}
function validate(data) {
  exact(data, ['version', 'connections']);
  if (data.version !== 1 || !Array.isArray(data.connections) || data.connections.length > 50) fail('INVALID_ARGUMENT');
  const ids = new Set(), apps = new Set();
  for (const c of data.connections) {
    validateConnection(c);
    if (ids.has(c.id) || apps.has(c.appId)) fail('FEISHU_APP_EXISTS', '每个飞书应用只能建立一个连接。');
    ids.add(c.id); apps.add(c.appId);
  }
  return data;
}

class FeishuManager {
  constructor({ home, getState, config, bindingForBot, assertOpen = () => {}, beforeMutation = () => {}, loadSdk, manualPilotConnectionId = '', fallbackRequire }) {
    if (!path.isAbsolute(home) || typeof getState !== 'function') fail('INVALID_HOST');
    this.home = path.join(home, 'feishu'); this.file = path.join(this.home, 'settings.json');
    const resolvedLoadSdk = loadSdk || (() => resolveOptionalPackModule('feishu-channel', '@larksuiteoapi/node-sdk', {
      userDataDir: home,
      fallbackRequire: fallbackRequire || (id => require(id)),
    }));
    Object.assign(this, { getState, config, assertOpen, beforeMutation, loadSdk: resolvedLoadSdk, manualPilotConnectionId });
    this.data = { version: 1, connections: [] }; this.entries = new Map(); this.epochs = new Map(); this.pending = 0; this.closed = false;
    this.queue = Promise.resolve(); this.storageError = false;
    try {
      if (fs.existsSync(this.home)) privateDir(this.home);
      if (fs.existsSync(this.file)) this.data = validate(privateRead(this.file));
    } catch (_) { this.storageError = true; }
    // Separate durable gateway home from the API/MCP service; no listener starts here.
    this.host = new BotServiceManager({ home: path.join(this.home, 'isolated-runtime'), getState, config, bindingForBot,
      assertOpen: () => this.ready() });
    if (!this.storageError) {
      try { for (const c of this.data.connections) this.entry(c.id).recent = this.readReceipts(c).map(r => ({ ...r, status: r.status === 'sending' ? 'unknown' : terminal.has(r.status) ? r.status : 'interrupted' })); }
      catch (_) { this.storageError = true; }
    }
  }
  ready() {
    this.assertOpen();
    if (this.closed) fail('FEISHU_CLOSED', '飞书管理器已关闭。');
    if (this.storageError) fail('STATE_UNAVAILABLE', '飞书私有配置无法安全读取，请恢复后重启。');
  }
  serialized(fn) {
    this.pending++;
    const next = this.queue.then(() => { this.ready(); this.beforeMutation(); return fn(); }).finally(() => { this.pending--; });
    this.queue = next.catch(() => {}); return next;
  }
  connection(id) {
    const c = this.data.connections.find(c => c.id === id);
    if (!c) fail('FEISHU_NOT_FOUND', '飞书连接不存在。');
    return c;
  }
  entry(id) {
    if (!this.entries.has(id)) this.entries.set(id, { state: 'disconnected', error: '', run: null, lastEventAt: null });
    return this.entries.get(id);
  }
  commit(data) {
    this.beforeMutation();
    validate(data); privateDir(this.home);
    try { writeJson(this.file, data); this.data = data; }
    catch (_) { fail('STATE_WRITE_FAILED', '飞书配置保存失败。'); }
  }
  status() {
    const bots = this.host.bots();
    return { ok: !this.storageError, error: this.storageError ? 'STATE_UNAVAILABLE' : '', bots,
      connections: this.data.connections.map(c => {
        const e = this.entry(c.id), records = e.run?.channel?.store.list() || e.recent || [];
        const counts = {}; for (const r of records) counts[r.status] = (counts[r.status] || 0) + 1;
        const { appSecret, ...publicConfig } = c;
        return { ...publicConfig, allowedUsers: [...c.allowedUsers], allowedGroups: [...c.allowedGroups], hasSecret: Boolean(appSecret),
          admission: c.admission ?? { enabled: false, rules: [] }, admissionIgnored: e.admissionIgnored || 0,
          state: e.state, error: e.error, lastEventAt: e.lastEventAt, counts,
          recent: records.slice(-10).reverse().map(r => ({ id: r.requestId, requestId: r.requestId, status: r.status, error: r.errorCode || '', createdAt: r.createdAt, updatedAt: r.updatedAt })) };
      }) };
  }
  result() { return { ok: true, status: this.status() }; }
  prepareSave(input) {
    exact(input, ['id', 'name', 'appId', 'appSecret', 'botId', 'allowedUsers', 'allowedGroups', 'botOpenId']);
    if (input.appSecret !== undefined && typeof input.appSecret !== 'string') fail('INVALID_ARGUMENT');
    const old = input.id ? this.connection(input.id) : null;
    const c = { id: old?.id || 'feishu_' + crypto.randomUUID(), name: typeof input.name === 'string' ? input.name.trim() : '', appId: typeof input.appId === 'string' ? input.appId.trim() : '',
      appSecret: typeof input.appSecret === 'string' && input.appSecret.trim() ? input.appSecret.trim() : old?.appSecret,
      botId: input.botId, botOpenId: input.botOpenId || '', allowedUsers: list(input.allowedUsers, true), allowedGroups: list(input.allowedGroups || []),
      admission: input.admission !== undefined ? validateAdmission(input.admission) : validateAdmission(old?.admission) };
    validateConnection(c); this.host.requireBot(c.botId);
    if (old && old.appId !== c.appId && !(typeof input.appSecret === 'string' && input.appSecret.trim())) fail('FEISHU_SECRET_REQUIRED', '更换应用时请填写对应的 App Secret。');
    validate({ version: 1, connections: [...this.data.connections.filter(v => v.id !== c.id), c] });
    return c;
  }
  save(input) {
    try { this.ready(); this.beforeMutation(); this.prepareSave(input); } catch (error) { return Promise.reject(error); }
    if (input.id) this.fence(input.id);
    return this.serialized(async () => {
      let c;
      try { c = this.prepareSave(input); } catch (error) { if (input.id) await this.stopConnection(input.id); throw error; }
      if (input.id) await this.stopConnection(input.id);
      this.commit({ version: 1, connections: [...this.data.connections.filter(v => v.id !== c.id), c] });
      this.entry(c.id).error = ''; return this.result();
    });
  }
  fence(id, invalidatePending = true) {
    if (invalidatePending) this.epochs.set(id, (this.epochs.get(id) || 0) + 1);
    const run = this.entries.get(id)?.run;
    if (!run || !run.active) return;
    this.entry(id).state = 'disconnected';
    run.active = false; run.controller.abort(); clearTimeout(run.handshakeTimer); clearInterval(run.monitor);
    try { if (run.binding) run.gateway.revoke(run.binding.id); } catch (_) { /* Guards still deny every use. */ }
    try { run.ws?.close({ force: true }); } catch (_) { /* stopConnection drains channel too. */ }
  }
  async stopConnection(id, state = 'disconnected', error = '') {
    const e = this.entry(id), run = e.run;
    this.fence(id, false); e.state = state; e.error = error;
    if (!run) return;
    if (!run.stopping) run.stopping = (async () => {
      try {
        try { await Promise.resolve(run.ws?.close({ force: true })); } catch (_) { /* Always drain durable channel even if SDK cleanup fails. */ }
        await run.channel?.stop({ beforeClose: () => {
          for (const r of run.channel.store.list()) if (!terminal.has(r.status)) run.channel.store.update(r, { status: 'interrupted', errorCode: 'CONNECTION_STOPPED' });
          e.recent = structuredClone(run.channel.store.list());
        } });
      } finally {
        if (e.run === run) e.run = null;
      }
    })();
    await run.stopping;
  }
  async modules() {
    const [channel, sdk] = await Promise.all([
      import(pathToFileURL(path.join(__dirname, '../integrations/channels/feishu.mjs')).href), this.loadSdk()
    ]);
    return { ...channel, sdk };
  }
  http(source, signal) {
    // Retain the official SDK response interceptors, constrain all network work.
    const request = cfg => source.request({ ...cfg, timeout: 15000, signal });
    const out = { request };
    for (const method of ['get', 'delete', 'head', 'options']) out[method] = (url, cfg) => request({ ...cfg, method, url });
    for (const method of ['post', 'put', 'patch']) out[method] = (url, data, cfg) => request({ ...cfg, method, url, data });
    return out;
  }
  sdkOptions(sdk, c, signal) {
    return { appId: c.appId, appSecret: c.appSecret, domain: sdk.Domain.Feishu,
      httpInstance: this.http(sdk.defaultHttpInstance, signal), logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} } };
  }
  manualPilotBinding({ connectionId, botId, chatId, operatorIds, customerIds }) {
    this.ready();
    const c = this.connection(connectionId);
    // Imported Feishu operators are optional; send approval is local and mandatory.
    const operators = list(operatorIds), customers = list(customerIds, true);
    if (c.id !== this.manualPilotConnectionId || c.botId !== botId || !c.allowedGroups.includes(chatId) ||
        this.entry(c.id).run || [...operators, ...customers].some(id => !c.allowedUsers.includes(id)) ||
        operators.some(id => customers.includes(id))) fail('FEISHU_PILOT_SCOPE', '需要独立的测试飞书连接、群和已区分的测试成员。');
    return { id:c.id, botId:c.botId, chatId, operators, customers, version:this.phoneRevision(c) };
  }
  async manualPilotClient(binding, work) {
    const guard = () => {
      this.beforeMutation();
      const now = this.manualPilotBinding({ connectionId:binding.id, botId:binding.botId, chatId:binding.chatId,
        operatorIds:binding.operators, customerIds:binding.customers });
      if (now.version !== binding.version) fail('FEISHU_PILOT_STALE', '飞书测试连接配置已变化。');
    };
    guard();
    const { sdk } = await this.modules(); guard();
    const c = this.connection(binding.id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const client = new sdk.Client(this.sdkOptions(sdk,c,controller.signal));
      const result = await work(client, guard); guard();
      return result;
    } finally { clearTimeout(timer); controller.abort(); }
  }
  pilotTransport({ getBinding }) {
    const bound = configuration => {
      const binding = getBinding();
      if (!binding || configuration.mode !== 'live' || configuration.botId !== binding.botId ||
          configuration.chatId !== binding.chatId || configuration.connectionId !== binding.id + ':' + binding.version) fail('FEISHU_PILOT_SCOPE');
      return binding;
    };
    const validId = value => typeof value === 'string' && /^om_[\w-]{1,120}$/.test(value);
    const parse = (message, binding) => {
      if (message?.chat_id !== binding.chatId || !validId(message.message_id) || message.thread_id) return null;
      // A deletion record need not carry the original sender or body. The
      // local store applies it only to a known message in this exact chat.
      if (message.deleted === true) return { id:message.message_id,chatId:binding.chatId,retracted:true };
      if (message.msg_type !== 'text') return null;
      const sender = message.sender;
      const human = sender?.sender_type === 'user' && sender.id_type === 'open_id';
      const actor = human && binding.customers.includes(sender.id) ? 'customer' :
        human && binding.operators.includes(sender.id) ? 'human' : null;
      // Ignore other applications and unlisted group members. This app's Bot
      // messages are read back from the pilot's own durable outbox.
      if (!actor) return null;
      let body; try { body = JSON.parse(message.body?.content); } catch (_) { return null; }
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const at = Number(message.create_time);
      if (!text || !Number.isSafeInteger(at) || at <= 0) return null;
      const updatedAt = Number(message.update_time);
      return { id:message.message_id,chatId:binding.chatId,actor,text:text.slice(0,1800),at,
        ...(Number.isSafeInteger(updatedAt) && updatedAt >= at ? {updatedAt} : {}) };
    };
    return {
      list: ({configuration}) => {
        const binding = bound(configuration);
        return this.manualPilotClient(binding, async (client, guard) => {
          const params = {container_id_type:'chat',container_id:binding.chatId,sort_type:'ByCreateTimeDesc',
            start_time:String(Math.floor(Date.now() / 1000) - PILOT_HISTORY_DAYS * 86400),page_size:PILOT_PAGE_SIZE};
          const rows = [], seen = new Set();
          let token;
          for (let page=0;page<PILOT_MAX_PAGES;page++) {
            const result = await client.im.message.list({params:{...params,...(token ? {page_token:token} : {})}});
            guard();
            if (result?.code !== 0 || !Array.isArray(result.data?.items) || result.data.items.length > PILOT_PAGE_SIZE)
              fail('FEISHU_PILOT_READ', '飞书测试会话不可读，请核对机器人和权限。');
            const {items,has_more:more,page_token:next} = result.data;
            rows.push(...items.flatMap(message => parse(message,binding) || []));
            if (more === false) return rows;
            if (more !== true || typeof next !== 'string' || !next || next.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(next) || seen.has(next))
              fail('FEISHU_PILOT_HISTORY_CURSOR', '飞书历史分页没有完整读回，本次未合并消息。');
            token=next;
            seen.add(next);
          }
          fail('FEISHU_PILOT_HISTORY_LIMIT', '最近七天的消息超过测试会话读取上限，本次未合并消息。');
        });
      },
      send: ({configuration,anchorId,anchorText,text,operationId,beforeSend}) => {
        const binding = bound(configuration);
        if (!validId(anchorId) || typeof text !== 'string' || !text || text.length > 1800 ||
            typeof operationId !== 'string' || !/^[\w-]{1,50}$/.test(operationId)) fail('FEISHU_PILOT_SCOPE');
        return this.manualPilotClient(binding, async (client,guard) => {
          const original = await client.im.message.get({path:{message_id:anchorId}});
          guard();
          const latest = original?.code === 0 && Array.isArray(original.data?.items)
            ? original.data.items.filter(message => message.message_id === anchorId).map(message => parse(message,binding)).find(message => message?.actor === 'customer') : null;
          if (!latest) fail('FEISHU_PILOT_ANCHOR_STALE', '飞书中的客户来信已不可用，未发送。请重新同步会话。');
          if (latest.text !== anchorText) fail('FEISHU_PILOT_ANCHOR_STALE', '飞书中的客户来信已编辑，未发送。请重新同步会话。');
          beforeSend?.();
          const result = await client.im.message.reply({path:{message_id:anchorId},
            data:{msg_type:'text',content:JSON.stringify({text}),uuid:operationId}});
          guard();
          if (result?.code !== 0 || result.data?.chat_id !== binding.chatId || !validId(result.data?.message_id)) fail('FEISHU_PILOT_REPLY', '飞书发送未确认。');
          return { id:result.data.message_id };
        });
      }
    };
  }
  phoneTargets(botId) {
    this.ready(); this.host.requireBot(botId);
    return { ok: true, connections: this.data.connections.filter(c => c.botId === botId).map(c => ({
      connectionId: c.id, connectionRevision: this.phoneRevision(c), name: c.name, connected: this.entry(c.id).state === 'connected',
      recipientOpenIds: [...c.allowedUsers], capability: 'phone-buzz', realtimeVoice: false
    })) };
  }
  notificationTargets() {
    this.ready();
    return {
      ok: true,
      connections: this.data.connections.map(c => ({
        connectionId: c.id,
        connectionRevision: this.phoneRevision(c),
        name: c.name,
        botId: c.botId,
        connected: this.entry(c.id).state === 'connected',
        allowedUsers: [...c.allowedUsers],
        allowedGroups: [...c.allowedGroups],
        hasSecret: Boolean(c.appSecret),
      }))
    };
  }
  sendDirectNotification(input, { botId, allowAnyBot = false, signal } = {}) {
    return this.serialized(async () => {
      exact(input, ['connectionId', 'requestId', 'recipientOpenId', 'text']);
      if (
        typeof input.requestId !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(input.requestId) ||
        typeof input.recipientOpenId !== 'string' || !/^ou_[A-Za-z0-9_-]{1,128}$/.test(input.recipientOpenId) ||
        typeof input.text !== 'string' || !input.text.trim() || Array.from(input.text).length > 12000
      ) {
        fail('FEISHU_DIRECT_INVALID_REQUEST', '飞书私聊通知参数无效。');
      }
      const c = this.connection(input.connectionId);
      const guard = () => {
        this.ready();
        if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' });
        if (!allowAnyBot && c.botId !== botId) fail('FEISHU_DIRECT_BOT_DENIED', '当前 Bot 无权使用此飞书连接。');
        if (!c.allowedUsers.includes(input.recipientOpenId)) fail('FEISHU_DIRECT_RECIPIENT_DENIED', '收件人未在飞书允许名单中。');
      };
      guard();
      const [{ DeliveryStore }, { sdk }] = await Promise.all([
        import(pathToFileURL(path.join(__dirname, '../integrations/channels/delivery-store.mjs')).href),
        this.modules(),
      ]);
      guard();
      privateDir(path.join(this.home, 'alert-receipts'));
      privateDir(path.join(this.home, 'alert-receipts', c.id));
      const appHash = crypto.createHash('sha256').update(c.appId).digest('hex');
      const dir = path.join(this.home, 'alert-receipts', c.id, appHash);
      privateDir(dir);
      for (const name of ['deliveries.json', 'channel.lock', 'channel.lock.recovering']) {
        const target = path.join(dir, name);
        let st;
        try { st = fs.lstatSync(target); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
        if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o077) || st.size > 16 * 1024 * 1024) fail('PRIVATE_STATE_REQUIRED');
      }
      const store = new DeliveryStore({ dir, namespace: 'feishu-direct:' + c.appId });
      const formatReceipt = (r, duplicate = false) => ({
        ok: r.status === 'accepted',
        status: r.status,
        requestId: r.messageId,
        recipientOpenId: r.senderId,
        messageId: r.providerMessageId || null,
        duplicate,
        code: r.errorCode || '',
        providerCode: r.providerCode ?? null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      });
      try {
        const records = store.list();
        const existing = records.find(r => r.messageId === input.requestId);
        if (existing) {
          if (existing.text !== input.text || existing.senderId !== input.recipientOpenId) {
            fail('FEISHU_DIRECT_REQUEST_CONFLICT', '相同 requestId 不能用于不同内容的飞书通知。');
          }
          if (existing.status === 'queued') {
            store.update(existing, { status: 'interrupted', errorCode: 'FEISHU_DIRECT_INTERRUPTED' });
          }
          return formatReceipt(existing, true);
        }
        if (records.length >= 5000) fail('FEISHU_DIRECT_JOURNAL_FULL', '飞书私聊通知回执已达上限。');
        guard();
        const { receipt } = store.enqueue({
          messageId: input.requestId,
          senderId: input.recipientOpenId,
          conversationId: 'direct',
          text: input.text,
          reply: {},
        });
        const reject = (code, providerCode = null) => {
          store.update(receipt, { status: 'rejected', errorCode: code, providerCode });
          return formatReceipt(receipt);
        };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const reqSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        try {
          guard();
          store.update(receipt, { status: 'sending' });
          const client = new sdk.Client(this.sdkOptions(sdk, c, reqSignal));
          const uuid = crypto.createHash('sha256').update(c.appId + ':' + input.requestId).digest('hex').slice(0, 32);
          const sent = await client.im.message.create({
            params: { receive_id_type: 'open_id' },
            data: { receive_id: input.recipientOpenId, msg_type: 'text', content: JSON.stringify({ text: input.text }), uuid },
          });
          if (Number.isInteger(sent?.code) && sent.code !== 0) return reject('FEISHU_DIRECT_MESSAGE_REJECTED', sent.code);
          if (sent?.code !== 0 || typeof sent.data?.message_id !== 'string' || !sent.data.message_id) {
            throw Object.assign(new Error('FEISHU_DIRECT_RESPONSE_INVALID'), { code: 'FEISHU_DIRECT_RESPONSE_INVALID' });
          }
          store.update(receipt, { providerMessageId: sent.data.message_id });
          guard();
          store.update(receipt, { status: 'accepted', errorCode: '' });
          return formatReceipt(receipt);
        } catch (error) {
          const providerCode = error?.response?.data?.code;
          if (error?.response?.status === 400 && Number.isInteger(providerCode) && providerCode >= 230000 && providerCode < 240000) {
            return reject('FEISHU_DIRECT_MESSAGE_REJECTED', providerCode);
          }
          const uncertain = receipt.status === 'sending';
          store.update(receipt, {
            status: uncertain ? 'unknown' : 'interrupted',
            errorCode: uncertain ? 'FEISHU_DIRECT_DELIVERY_UNCERTAIN' : 'FEISHU_DIRECT_INTERRUPTED',
          });
          return formatReceipt(receipt);
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      } finally {
        store.close();
      }
    });
  }
  sendGroupAlert(input, { botId, allowAnyBot = false, signal } = {}) {
    return this.serialized(async () => {
      exact(input, ['connectionId', 'requestId', 'chatId', 'text']);
      const c = this.connection(input.connectionId);
      const guard = () => {
        this.ready();
        if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' });
        if (!allowAnyBot && c.botId !== botId) fail('FEISHU_GROUP_BOT_DENIED', '当前 Bot 无权向该飞书群发送通知。');
        if (!c.allowedGroups.includes(input.chatId)) fail('FEISHU_GROUP_RECIPIENT_DENIED', '目标群未在飞书允许群名单中。');
      };
      guard();
      const [{ sendGroupNotification }, { sdk }] = await Promise.all([
        import(pathToFileURL(path.join(__dirname, '../integrations/channels/feishu-group.mjs')).href),
        this.modules(),
      ]);
      guard();
      privateDir(path.join(this.home, 'group-alert-receipts'));
      privateDir(path.join(this.home, 'group-alert-receipts', c.id));
      const appHash = crypto.createHash('sha256').update(c.appId).digest('hex');
      const dir = path.join(this.home, 'group-alert-receipts', c.id, appHash);
      privateDir(dir);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const reqSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      try {
        const client = new sdk.Client(this.sdkOptions(sdk, c, reqSignal));
        return await sendGroupNotification({
          dir,
          appId: c.appId,
          allowedGroups: c.allowedGroups,
          client,
          guard,
          input: { requestId: input.requestId, chatId: input.chatId, text: input.text },
        });
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    });
  }
  phoneRevision(c) { return crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex'); }
  phoneNotify(input, { botId, signal } = {}) {
    const epoch = this.epochs.get(input?.connectionId) || 0;
    return this.serialized(async () => {
      exact(input, ['connectionId', 'connectionRevision', 'requestId', 'recipientOpenId', 'text']);
      const c = this.connection(input.connectionId), e = this.entry(c.id), run = e.run;
      const guard = () => {
        this.ready();
        if (signal?.aborted || (this.epochs.get(c.id) || 0) !== epoch || !run?.active || e.run !== run || e.state !== 'connected') throw stopped();
        if (c.botId !== botId) fail('FEISHU_PHONE_BOT_DENIED');
        if (input.connectionRevision !== this.phoneRevision(c)) fail('FEISHU_PHONE_CONNECTION_CHANGED');
        this.host.requireBot(botId);
      };
      guard();
      const { sendPhoneNotification } = await import(pathToFileURL(path.join(__dirname, '../integrations/channels/feishu-phone.mjs')).href);
      guard();
      const { sdk } = await this.modules(); guard();
      const requestSignal = signal ? AbortSignal.any([signal, run.controller.signal]) : run.controller.signal;
      const client = new sdk.Client(this.sdkOptions(sdk, c, requestSignal));
      privateDir(path.join(this.home, 'phone-receipts'));
      privateDir(path.join(this.home, 'phone-receipts', c.id));
      return sendPhoneNotification({ dir: path.join(this.home, 'phone-receipts', c.id, c.appId),
        appId: c.appId, allowedUsers: c.allowedUsers, client, guard,
        input: { requestId: input.requestId, recipientOpenId: input.recipientOpenId, text: input.text } });
    });
  }
  probe(input) { return this.serialized(async () => {
    exact(input, ['id']); const c = this.connection(input.id), controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const { sdk } = await this.modules(); this.ready(); this.beforeMutation();
      const client = new sdk.Client(this.sdkOptions(sdk, c, controller.signal));
      const response = await client.auth.v3.tenantAccessToken.internal({ data: { app_id: c.appId, app_secret: c.appSecret } });
      this.ready();
      if (response?.code !== 0 || !response.tenant_access_token) fail('FEISHU_CREDENTIALS_FAILED');
      return { ...this.result(), health: true };
    } catch (error) {
      if (error?.code?.startsWith('OPTIONAL_PACK_')) throw error;
      fail('FEISHU_CREDENTIALS_FAILED', '飞书凭据检查失败，请核对应用与网络。');
    }
    finally { clearTimeout(timer); controller.abort(); }
  }); }
  connect(input) {
    const requestedEpoch = this.epochs.get(input?.id) || 0;
    return this.serialized(async () => {
    exact(input, ['id']);
    if ((this.epochs.get(input.id) || 0) !== requestedEpoch) throw stopped();
    const c = this.connection(input.id), e = this.entry(c.id);
    if (c.id === this.manualPilotConnectionId) fail('FEISHU_PILOT_MANUAL_ONLY', '测试客服连接仅允许人工审核回复。');
    if (e.run?.active) return this.result();
    await this.stopConnection(c.id);
    // A stop/configuration request can invalidate this attempt while the old
    // channel drains, before a new run exists for fence() to cancel directly.
    this.ready();
    if ((this.epochs.get(c.id) || 0) !== requestedEpoch) throw stopped();
    this.host.requireBot(c.botId);
    this.beforeMutation();
    const run = { active: true, controller: new AbortController() };
    e.run = run; e.state = 'connecting'; e.error = '';
    const guard = () => {
      this.ready(); if (!run.active || e.run !== run) throw stopped();
      try { this.host.requireBot(c.botId); } catch (_) { throw stopped(); }
    };
    const failed = () => { if (!run.active || e.run !== run) return; this.stopConnection(c.id, 'failed', 'FEISHU_CONNECTION_FAILED').catch(() => { e.error = 'STATE_WRITE_FAILED'; }); };
    try {
      const { sdk, createFeishuChannel } = await this.modules(); guard(); this.beforeMutation();
      run.gateway = await this.host.ensureGateway(); guard(); this.beforeMutation();
      const grant = run.gateway.createBinding({ id: this.bindingPrefix(c.id) + crypto.randomUUID(), name: c.name, channel: 'feishu',
        botId: c.botId, allowedUsers: c.allowedUsers, allowTextDelegation: false, allowBrowserDelegation: false });
      run.binding = run.gateway.authenticate(grant.token);
      const call = fn => { guard(); try { return fn(); } catch (error) { throw Object.assign(new Error('外部请求未获准。'), { code: 'HTTP_' + (Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 403) }); } };
      const options = this.sdkOptions(sdk, c, run.controller.signal), client = new sdk.Client(options);
      const journalDir = this.journalDir(c);
      privateDir(path.join(this.home, 'receipts')); privateDir(path.dirname(journalDir)); privateDir(journalDir);
      run.channel = createFeishuChannel({ dir: journalDir, appId: c.appId, botOpenId: c.botOpenId,
        allowedUsers: c.allowedUsers, allowedGroups: c.allowedGroups,
        clientForSender: userId => ({
          submit: args => call(() => run.gateway.submit(run.binding, { ...args, userId })),
          get: id => call(() => run.gateway.get(run.binding, id, { userId })),
          wait: async (id, { signal, timeoutMs }) => {
            const deadline = Date.now() + timeoutMs;
            for (;;) {
              const result = call(() => run.gateway.get(run.binding, id, { userId }));
              if (['done', 'failed', 'canceled', 'interrupted'].includes(result.request.status) || Date.now() >= deadline) return result;
              await delay(50, undefined, { signal });
            }
          }
        }),
        sendReply: async (messageId, text) => {
          guard(); const result = await client.im.message.reply({ path: { message_id: messageId }, data: { msg_type: 'text', content: JSON.stringify({ text }) } });
          guard(); if (result?.code !== 0) fail('FEISHU_REPLY_REJECTED');
        }, onError: () => { e.error = 'FEISHU_DELIVERY_FAILED'; } });
      // Any old outstanding receipt requires owner review, never an automatic replay.
      for (const r of run.channel.store.list()) if (!terminal.has(r.status)) run.channel.store.update(r, { status: 'interrupted', errorCode: 'RESTART_INTERRUPTED' });
      const ready = () => { if (run.active && e.run === run) { e.state = 'connected'; e.error = ''; clearTimeout(run.handshakeTimer); } };
      run.ws = new sdk.WSClient({ ...options, autoReconnect: false, handshakeTimeoutMs: 15000,
        onReady: ready, onReconnected: ready,
        onReconnecting: () => { if (run.active) e.state = 'connecting'; }, onError: failed });
      const dispatcher = new sdk.EventDispatcher({}).register({ 'im.message.receive_v1': async event => {
        try { guard(); e.lastEventAt = Date.now();
          // Super 模式两级准入的程序层：规则命中 ignore 的事件在此丢弃，不进入会话。
          const verdict = evaluateAdmission(c.admission, snapshotFromFeishuEvent(event));
          if (verdict.action === 'ignore') { e.admissionIgnored = (e.admissionIgnored || 0) + 1; return { admitted: false, ruleId: verdict.ruleId }; }
          return run.channel.receive(event);
        }
        catch (_) { if (run.active) { failed(); fail('CHANNEL_RECEIPT_WRITE_FAILED'); } }
      } });
      run.handshakeTimer = setTimeout(failed, 20000);
      this.beforeMutation();
      await run.ws.start({ eventDispatcher: dispatcher }); guard(); this.beforeMutation();
      // Official start() returns before the socket opens: only onReady confirms readiness.
      if (run.ws.getConnectionStatus?.().state === 'connected') ready();
      if (run.ws.getConnectionStatus?.().state === 'failed') { failed(); fail('FEISHU_CONNECTION_FAILED'); }
      run.monitor = setInterval(() => {
        if (!run.active || !run.ws.getConnectionStatus) return;
        const state = run.ws.getConnectionStatus().state;
        if (state === 'failed' || (e.state === 'connected' && state !== 'connected')) failed();
      }, 500);
      run.channel.start(); return this.result();
    } catch (error) {
      await this.stopConnection(c.id, run.active ? 'failed' : e.state === 'failed' ? 'failed' : 'disconnected', run.active || e.state === 'failed' ? 'FEISHU_CONNECTION_FAILED' : '');
      if (error?.code?.startsWith('OPTIONAL_PACK_')) throw error;
      fail('FEISHU_CONNECTION_FAILED', '飞书连接未建立，请核对应用事件订阅、凭据和网络。');
    }
  }); }
  setAdmission(input) { return this.serialized(async () => {
    exact(input, ['id', 'admission']); this.connection(input.id);
    const admission = validateAdmission(input.admission);
    this.beforeMutation();
    const next = { ...this.data, connections: this.data.connections.map(c => c.id === input.id ? { ...c, admission } : c) };
    validate(next); privateDir(this.home);
    try { writeJson(this.file, next); this.data = next; } catch (_) { fail('STATE_WRITE_FAILED', '准入规则保存失败，请检查目录后重试。'); }
    this.fence(input.id);
    return this.result();
  }); }
  disconnect(input) {
    try { this.ready(); this.beforeMutation(); exact(input, ['id']); this.connection(input.id); } catch (error) { return Promise.reject(error); }
    if (input?.id) this.fence(input.id);
    return this.serialized(async () => { exact(input, ['id']); this.connection(input.id); await this.stopConnection(input.id); return this.result(); });
  }
  remove(input) {
    try { this.ready(); this.beforeMutation(); exact(input, ['id']); this.connection(input.id); } catch (error) { return Promise.reject(error); }
    if (input?.id) this.fence(input.id);
    return this.serialized(async () => { exact(input, ['id']); this.connection(input.id); await this.stopConnection(input.id);
      this.commit({ version: 1, connections: this.data.connections.filter(c => c.id !== input.id) });
      this.entries.delete(input.id); return this.result(); });
  }
  bindingPrefix(id) { return 'fs_' + crypto.createHash('sha256').update(id).digest('hex').slice(0, 12) + '_'; }
  journalDir(c) { return path.join(this.home, 'receipts', c.id, crypto.createHash('sha256').update(c.appId).digest('hex')); }
  readReceipts(c) {
    const file = path.join(this.journalDir(c), 'deliveries.json');
    if (!fs.existsSync(file)) return [];
    const data = privateRead(file);
    if (data.namespace !== 'feishu:' + c.appId || !data.receipts || Array.isArray(data.receipts)) fail('STATE_UNAVAILABLE');
    return Object.values(data.receipts);
  }
  view(input) { return this.serialized(async () => {
    exact(input, ['id', 'requestId']);
    if (typeof input.requestId !== 'string' || input.requestId.length > 100) fail('INVALID_ARGUMENT');
    const c = this.connection(input.id), e = this.entry(c.id);
    const records = e.run?.channel?.store.list() || this.readReceipts(c);
    const found = records.find(r => r.requestId === input.requestId);
    const receipt = found && { ...found, status: found.status === 'sending' ? 'unknown' : !e.run && !terminal.has(found.status) ? 'interrupted' : found.status };
    if (!receipt?.gatewayId) fail('FEISHU_RESULT_NOT_FOUND', '结果尚未生成或已归档。');
    const gateway = await this.host.ensureGateway();
    const job = gateway.data.jobs.find(j => j.id === receipt.gatewayId);
    const binding = gateway.data.bindings.find(b => b.id === job?.bindingId);
    if (!job || !binding || binding.channel !== 'feishu' || !binding.id.startsWith(this.bindingPrefix(c.id)) ||
        binding.target?.botId !== job.botId || job.userId !== receipt.senderId || job.conversationId !== receipt.conversationId || job.clientRequestId !== receipt.requestId) fail('FEISHU_RESULT_NOT_FOUND', '结果尚未生成或已归档。');
    const text = String(job.text || '');
    return { ok: true, receipt: { requestId: receipt.requestId, status: receipt.status, error: receipt.errorCode || '', createdAt: receipt.createdAt, updatedAt: receipt.updatedAt },
      request: { id: job.id, botId: job.botId, status: job.status, input: String(receipt.text || '').slice(0, 6000), text: text.slice(0, 200000), truncated: text.length > 200000, createdAt: job.createdAt, updatedAt: job.updatedAt } };
  }); }
  sync() {
    if (this.closed) return;
    try { this.host.sync(); } catch (_) {
      for (const c of this.data.connections) this.stopConnection(c.id, 'failed', 'STATE_UNAVAILABLE').catch(() => {});
      return;
    }
    for (const c of this.data.connections) if (this.entry(c.id).run) {
      try { this.host.requireBot(c.botId); } catch (_) { this.stopConnection(c.id, 'failed', 'BOT_UNAVAILABLE').catch(() => {}); }
    }
  }
  isBusy() { return Boolean(this.pending || this.host.gateway?.active.size || [...this.entries.values()].some(e => e.run)); }
  async close() {
    this.closed = true;
    for (const id of this.entries.keys()) this.fence(id);
    await this.queue;
    const stops = await Promise.allSettled([...this.entries.keys()].map(id => this.stopConnection(id)));
    await this.host.close();
    if (stops.some(s => s.status === 'rejected')) fail('STATE_WRITE_FAILED', '飞书连接已停止；部分回执需要检查。');
  }
}
module.exports = { FeishuManager };
