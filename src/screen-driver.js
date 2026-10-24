'use strict';

const DRIVER_ID = 'chromium-browser';
const HOST_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message, code) => { throw Object.assign(new Error(message), { code }); };

// ScreenManager remains the sole owner of windows, queues, observations and
// control generations. This adapter only identifies the backend and delegates.
class BrowserScreenDriver {
  constructor({ manager, hostId } = {}) {
    if (!manager || typeof manager !== 'object') fail('缺少本机浏览器屏幕后端', 'BAD_SCREEN_DRIVER');
    for (const name of ['list', 'status', 'navigate', 'capture', 'act', 'control', 'waitForAgent', 'checkCondition', 'close', 'show', 'shots', 'shotsDir', 'closeAll']) {
      if (typeof manager[name] !== 'function') fail('浏览器屏幕后端缺少接口：' + name, 'BAD_SCREEN_DRIVER');
    }
    this._manager = manager;
    this._hostId = null;
    this._assertAvailable = null;
    if (hostId !== undefined) this.bindHost(hostId);
  }

  bindHost(hostId, { assertAvailable } = {}) {
    if (typeof hostId !== 'string' || !HOST_ID.test(hostId)) fail('本机执行身份无效', 'HOST_IDENTITY_UNAVAILABLE');
    if (this._hostId && this._hostId !== hostId) fail('屏幕后端不能重新绑定另一台执行主机', 'SCREEN_DRIVER_ALREADY_BOUND');
    if (assertAvailable !== undefined && typeof assertAvailable !== 'function') fail('执行主机身份检查无效', 'BAD_SCREEN_DRIVER');
    // An existing guard cannot be replaced by a caller that merely knows the ID.
    if (this._assertAvailable && assertAvailable && this._assertAvailable !== assertAvailable) fail('屏幕后端身份检查不能被替换', 'SCREEN_DRIVER_ALREADY_BOUND');
    this._hostId = hostId;
    if (assertAvailable) this._assertAvailable = assertAvailable;
    return this;
  }

  describe() {
    const browserEnabled = process.env.OPENBOT_BROWSER_LEGACY !== '1';
    return { id: DRIVER_ID, name: '本机 Chromium 浏览器', kind: 'browser', hostId: this._hostId,
      capabilities: ['navigate', 'capture', 'input', 'preview', 'takeover', 'page-condition',
        ...(browserEnabled && ['browserSnapshot', 'browserAct'].every(name => typeof this._manager[name] === 'function') ? ['browser-dom'] : []),
        ...(browserEnabled && typeof this._manager.browserTabs === 'function' ? ['browser-tabs'] : []),
        ...(browserEnabled && ['browserFiles', 'registerBrowserUpload', 'readBrowserDownload'].every(name => typeof this._manager[name] === 'function') ? ['browser-files'] : [])],
      nativeDesktop: false, remote: false,
      ...(typeof this._manager.resources === 'function' ? { resources: this._manager.resources() } : {}) };
  }

  _agentReady(options, alwaysAgent = false) {
    this._target(options);
    // Explicit human operations remain available for emergency takeover and
    // recovery even if the durable execution identity is unavailable.
    if (!alwaysAgent && options && options.actor === 'human') return;
    if (!this._hostId) fail('本机执行身份不可用，已停止自动屏幕操作', 'HOST_IDENTITY_UNAVAILABLE');
    if (this._assertAvailable) {
      const checked = this._assertAvailable();
      if (checked && typeof checked.then === 'function') fail('执行身份必须在派发前同步核实', 'HOST_IDENTITY_UNAVAILABLE');
    }
  }

  _target(options) {
    if (!options || typeof options !== 'object') return;
    if ((options.scope !== undefined && options.scope !== 'personal') || options.workspaceId !== undefined ||
        options.spaceId !== undefined || options.orgSpaceId !== undefined || options.instanceId !== undefined || options.browserInstanceId !== undefined) {
      fail('空间实例浏览器入口尚未启用，未使用个人 Bot 的登录资料代替', 'BROWSER_SCOPE_UNAVAILABLE');
    }
    if (options.hostId !== undefined && options.hostId !== this._hostId) fail('未知的执行主机，未转到本机屏幕', 'UNKNOWN_EXECUTION_HOST');
    if (options.screenDriverId !== undefined && options.screenDriverId !== DRIVER_ID) fail('未知的屏幕后端，未使用本机浏览器代替', 'UNKNOWN_SCREEN_DRIVER');
  }

  _stamp(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return { ...value, hostId: this._hostId, screenDriverId: DRIVER_ID,
      ...(value.sessionId && value.profileId ? { browserKey: {
        hostId: this._hostId, scope: 'personal', botId: value.botId, profileId: value.profileId
      } } : {}) };
  }

  _result(value) {
    return value && typeof value.then === 'function' ? value.then(result => this._stamp(result)) : this._stamp(value);
  }

  list(...args) { return this._manager.list(...args).map(value => this._stamp(value)); }
  status(...args) { return this._stamp(this._manager.status(...args)); }
  navigate(botId, url, options) {
    this._agentReady(options);
    const beforeAcquire = options && options.beforeAcquire;
    if (beforeAcquire !== undefined && typeof beforeAcquire !== 'function') fail('屏幕资源授权检查必须是同步函数', 'BAD_RESOURCE_GUARD');
    return this._result(this._manager.navigate(botId, url, { ...(options == null ? { actor: 'agent' } : options), beforeAcquire: () => {
      this._agentReady(options);
      if (beforeAcquire) return beforeAcquire();
    } }));
  }
  open(botId, url, options) { return this.navigate(botId, url, options); }
  capture(botId, options) {
    this._agentReady(options);
    return this._result(this._manager.capture(botId, options));
  }
  ocr(botId, options) {
    this._agentReady(options, true);
    if (typeof this._manager.ocr !== 'function') fail('当前浏览器未提供OCR', 'OCR_UNAVAILABLE');
    return this._result(this._manager.ocr(botId, options));
  }
  agentCapture(botId, options) {
    this._agentReady(options, true);
    return typeof this._manager.agentCapture === 'function'
      ? this._result(this._manager.agentCapture(botId, options))
      : this.capture(botId, { ...(options || {}), actor: 'agent' });
  }
  act(botId, action, options) {
    this._agentReady(options);
    // Pass the exact options object, including synchronous beforeDispatch and
    // mutable actionState, directly to the existing native-input queue.
    return this._result(this._manager.act(botId, action, options));
  }
  _browser(method, botId, args, options) {
    this._agentReady(options);
    // This is an execution gate as well as a capability declaration. Keep a
    // failed receipt so existing DOM-first callers can use their image fallback.
    if (process.env.OPENBOT_BROWSER_LEGACY === '1') return this._stamp({ ok: false,
      code: 'BROWSER_DOM_UNAVAILABLE', message: '新版浏览器能力已关闭，请使用原有截图与坐标操作' });
    if (typeof this._manager[method] !== 'function') fail('当前浏览器后端未提供此能力', 'BROWSER_DOM_UNAVAILABLE');
    return this._result(this._manager[method](botId, ...args, options));
  }
  browserSnapshot(botId, options) { return this._browser('browserSnapshot', botId, [], options); }
  browserAct(botId, action, options) { return this._browser('browserAct', botId, [action], options); }
  browserTabs(botId, options) { return this._browser('browserTabs', botId, [], options); }
  browserFiles(botId, options) { return this._browser('browserFiles', botId, [], options); }
  registerBrowserUpload(botId, file, metadata, options) { return this._browser('registerBrowserUpload', botId, [file, metadata], options); }
  readBrowserDownload(botId, fileId, options) { return this._browser('readBrowserDownload', botId, [fileId], options); }
  waitForAgent(botId, options) {
    this._agentReady(options, true);
    return this._result(this._manager.waitForAgent(botId, options));
  }
  checkCondition(botId, condition, options) {
    this._agentReady(options);
    return this._result(this._manager.checkCondition(botId, condition, options));
  }
  control(...args) { this._target(args[2]); return this._result(this._manager.control(...args)); }
  show(...args) { return this._result(this._manager.show(...args)); }
  close(...args) { return this._result(this._manager.close(...args)); }
  closeAll(...args) { return this._manager.closeAll(...args); }
  resources() { return this._manager.resources ? this._manager.resources() : null; }
  hold(...args) { return this._manager.hold ? this._manager.hold(...args) : () => {}; }
  whenClosed(...args) { return this._manager.whenClosed ? this._manager.whenClosed(...args) : Promise.resolve(); }
  closeAndWait(...args) { return this._manager.closeAndWait ? this._manager.closeAndWait(...args) : this.close(...args); }
  shutdown(...args) { return this._manager.shutdown ? this._manager.shutdown(...args) : this.closeAll(...args); }
  shots(...args) { return this._manager.shots(...args); }
  shotsDir(...args) { return this._manager.shotsDir(...args); }
}

module.exports = { BrowserScreenDriver, DRIVER_ID };
