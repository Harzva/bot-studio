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
    return { id: DRIVER_ID, name: '本机 Chromium 浏览器', kind: 'browser', hostId: this._hostId,
      capabilities: ['navigate', 'capture', 'input', 'preview', 'takeover', 'page-condition'],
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
    if (options.hostId !== undefined && options.hostId !== this._hostId) fail('未知的执行主机，未转到本机屏幕', 'UNKNOWN_EXECUTION_HOST');
    if (options.screenDriverId !== undefined && options.screenDriverId !== DRIVER_ID) fail('未知的屏幕后端，未使用本机浏览器代替', 'UNKNOWN_SCREEN_DRIVER');
  }

  _stamp(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return { ...value, hostId: this._hostId, screenDriverId: DRIVER_ID };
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
