'use strict';

const crypto = require('node:crypto');
const { VIEWPORT, APPS, fields, fileName, action, fail, MAX_FILE_BYTES } = require('./protocol');

// One runtime owns exactly one Bot and one OS desktop. Generation is checked
// here as well as by the Node driver so an interrupted socket cannot release a
// queued input into a new owner's session.
class DesktopRuntime {
  constructor({ botId, backend, runtimeId = crypto.randomUUID() } = {}) {
    if (typeof botId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(botId) || !backend) fail('缺少桌面运行时配置');
    this.botId = botId;
    this.backend = backend;
    this.runtimeId = runtimeId;
    this.sessionId = null;
    this.runtimeGeneration = 0;
    this.ready = false;
    this.closing = false;
    this.queue = Promise.resolve();
    this.active = null;
    this.requests = new Map();
    backend.onExit = () => this.invalidateExited();
  }
  health() {
    return { ok: true, protocol: 1, available: this.backend.available !== false, botId: this.botId,
      runtimeId: this.runtimeId, ready: this.ready, sessionId: this.sessionId,
      runtimeGeneration: this.runtimeGeneration, viewport: VIEWPORT, ...VIEWPORT,
      capabilities: ['capture', 'input', 'launch', 'workspace-files', 'utf8-paste'] };
  }
  target(body, { session = true, generation = false, allowStopped = false, extra = [] } = {}) {
    fields(body, ['botId', ...(session ? ['sessionId'] : []),
      ...(generation ? ['runtimeGeneration'] : []), ...extra]);
    if (body.botId !== this.botId) fail('桌面不属于此 Bot', 'DESKTOP_BOT_MISMATCH');
    if (session && ((!allowStopped && !this.ready) || this.closing || !this.sessionId || body.sessionId !== this.sessionId)) fail('桌面会话已失效', 'DESKTOP_SESSION_STALE');
    if (generation && body.runtimeGeneration !== this.runtimeGeneration) fail('桌面控制代次已变化', 'DESKTOP_GENERATION_STALE');
  }
  enqueue(fn) {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }
  async open(body) {
    this.target(body, { session: false, extra: ['requestId'] });
    return this.enqueue(async () => {
      if (this.closing) fail('桌面正在关闭', 'DESKTOP_CLOSING');
      if (this.backend.available === false) fail('桌面运行环境未就绪', 'DESKTOP_RUNTIME_UNAVAILABLE');
      if (!this.ready) {
        await this.backend.start();
        this.sessionId = crypto.randomUUID();
        this.runtimeGeneration++;
        this.requests.clear();
        this.ready = true;
      }
      return this.health();
    });
  }
  async capture(body) {
    this.target(body);
    const generation = this.runtimeGeneration;
    return this.enqueue(async () => {
      this.target(body);
      if (generation !== this.runtimeGeneration) fail('截图所属控制代次已失效', 'DESKTOP_GENERATION_STALE');
      const result = await this.backend.capture();
      this.target(body);
      if (generation !== this.runtimeGeneration) fail('截图所属控制代次已失效', 'DESKTOP_GENERATION_STALE');
      return { ...this.health(), ...result };
    });
  }
  mutate(body, kind) {
    const extras = { act: ['action'], launch: ['app'], write: ['name', 'dataBase64'] }[kind];
    this.target(body, { generation: true, extra: ['requestId', ...extras] });
    if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId)) fail('桌面操作缺少有效 requestId');
    const payload = kind === 'act' ? action(body.action) : kind === 'launch' ? body.app : {
      name: fileName(body.name), dataBase64: body.dataBase64
    };
    if (kind === 'launch' && !APPS.includes(payload)) fail('桌面应用未开放', 'DESKTOP_APP_UNAVAILABLE');
    if (kind === 'write' && (typeof payload.dataBase64 !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(payload.dataBase64) ||
        Buffer.byteLength(payload.dataBase64, 'base64') > MAX_FILE_BYTES)) fail('桌面文件过大或编码无效', 'BAD_DESKTOP_FILE');
    const digest = crypto.createHash('sha256').update(JSON.stringify({ kind, payload, sessionId: body.sessionId, generation: body.runtimeGeneration })).digest('hex');
    const previous = this.requests.get(body.requestId);
    if (previous) {
      if (previous.digest !== digest) fail('桌面 requestId 已用于其他操作', 'DESKTOP_REQUEST_CONFLICT');
      return previous.promise;
    }
    if (this.requests.size >= 10000) fail('桌面会话操作记录已满，请重新打开桌面', 'DESKTOP_REQUEST_LIMIT');
    const promise = this.enqueue(async () => {
      this.target(body, { generation: true, extra: ['requestId', ...extras] });
      const controller = new AbortController();
      const state = { dispatched: false };
      this.active = controller;
      try {
        const result = kind === 'act' ? await this.backend.act(payload, { signal: controller.signal, state }) :
          kind === 'launch' ? await this.backend.launch(payload, { signal: controller.signal, state }) :
            await this.backend.write(payload.name, Buffer.from(payload.dataBase64, 'base64'), { signal: controller.signal, state });
        this.target(body, { generation: true, extra: ['requestId', ...extras] });
        return { ...this.health(), ...result, actionApplied: true, actionOutcome: 'applied', requiresObservation: true };
      } catch (error) {
        return { ...this.health(), ok: false, code: error.code || 'DESKTOP_OPERATION_FAILED',
          message: error.message || '桌面操作失败', actionApplied: state.dispatched,
          actionOutcome: state.dispatched ? 'unknown' : 'not-applied', requiresObservation: state.dispatched };
      } finally {
        if (this.active === controller) this.active = null;
      }
    });
    this.requests.set(body.requestId, { digest, promise });
    return promise;
  }
  reset(body) {
    this.target(body, { generation: true });
    // Must invalidate before entering the queue, otherwise old queued actions
    // could run while the client waits for takeover.
    this.runtimeGeneration++;
    if (this.active) this.active.abort();
    this.backend.interrupt?.();
    return this.enqueue(async () => {
      if (!this.ready || body.sessionId !== this.sessionId) fail('桌面会话已失效', 'DESKTOP_SESSION_STALE');
      await this.backend.reset();
      return this.health();
    });
  }
  close(body) {
    this.target(body, { generation: true, allowStopped: true });
    return this.shutdown();
  }
  shutdown() {
    this.closing = true;
    this.runtimeGeneration++;
    if (this.active) this.active.abort();
    this.backend.interrupt?.();
    return this.enqueue(async () => {
      this.ready = false;
      try {
        await this.backend.close();
        this.sessionId = null;
        this.requests.clear();
        return this.health();
      } finally { this.closing = false; }
    });
  }
  invalidateExited() {
    this.ready = false;
    this.runtimeGeneration++;
    if (this.active) this.active.abort();
  }
  async files(body) {
    this.target(body);
    return this.enqueue(async () => {
      this.target(body);
      return { ...this.health(), files: await this.backend.files() };
    });
  }
  async read(body) {
    this.target(body, { extra: ['name'] });
    const name = fileName(body.name);
    return this.enqueue(async () => {
      this.target(body, { extra: ['name'] });
      return { ...this.health(), ...(await this.backend.read(name)) };
    });
  }
}
module.exports = { DesktopRuntime };
