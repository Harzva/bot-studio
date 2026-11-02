'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./persistence');

const HOST_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message, code) => { throw Object.assign(new Error(message), { code }); };
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

// The ID identifies this local data installation, not globally unique hardware.
// Moving data to another machine is not an execution-host transfer protocol.
class LocalExecutionHost {
  constructor({ dir, screenDriver, screenDrivers = [], runAgentTask, runNativeTask, existingHostIds = [] } = {}) {
    if (typeof dir !== 'string' || !dir) fail('缺少本机执行身份目录', 'BAD_EXECUTION_HOST_OPTIONS');
    for (const runner of [runAgentTask, runNativeTask]) {
      if (runner !== undefined && typeof runner !== 'function') fail('本机执行入口无效', 'BAD_EXECUTION_HOST_OPTIONS');
    }
    if (!Array.isArray(screenDrivers)) fail('屏幕适配器列表无效', 'BAD_EXECUTION_HOST_OPTIONS');
    this._screenDrivers = new Map();
    for (const driver of [screenDriver, ...screenDrivers].filter(Boolean)) {
      if (typeof driver.describe !== 'function' || typeof driver.bindHost !== 'function') fail('本机屏幕适配器无效', 'BAD_EXECUTION_HOST_OPTIONS');
      const info = driver.describe();
      if (!info || typeof info.id !== 'string' || !info.id || !['browser', 'desktop'].includes(info.kind || (driver === screenDriver ? 'browser' : ''))) fail('屏幕适配器身份无效', 'BAD_EXECUTION_HOST_OPTIONS');
      if (this._screenDrivers.has(info.id) && this._screenDrivers.get(info.id) !== driver) fail('屏幕适配器身份重复', 'BAD_EXECUTION_HOST_OPTIONS');
      this._screenDrivers.set(info.id, driver);
    }
    this.file = path.join(path.resolve(dir), 'execution-host.json');
    this._id = null;
    this._fingerprint = null;
    this._screenDriver = screenDriver || [...this._screenDrivers.values()].find(driver => driver.describe().kind === 'browser') || null;
    this._runAgentTask = runAgentTask || null;
    this._runNativeTask = runNativeTask || null;
    this.available = false;
    this.warning = '';
    try {
      // The caller supplies IDs from already loaded durable responsibility
      // records. Host does not scan or migrate those independent stores.
      if (!Array.isArray(existingHostIds) || existingHostIds.some(value => typeof value !== 'string' || !HOST_ID.test(value))) {
        throw new Error('已有执行记录中的主机身份无法核实');
      }
      const knownHostIds = new Set(existingHostIds);
      const exists = this._exists(this.file);
      if (!exists) {
        if (knownHostIds.size) throw new Error('已有执行记录但主机身份文件缺失，不能新建身份');
        const parent = path.dirname(this.file);
        const previous = this._exists(this.file + '.bak') || (fs.existsSync(parent) && fs.readdirSync(parent).some(name => name.startsWith('execution-host.json.corrupt-')));
        if (previous) throw new Error('执行身份主文件缺失，保留的旧记录需要核查');
        writeJson(this.file, { version: 1, id: 'local_' + crypto.randomUUID(), createdAt: Date.now() });
      }
      const bytes = this._readIdentity();
      const value = JSON.parse(bytes.toString('utf8'));
      if (!plain(value) || Object.keys(value).some(key => !['version', 'id', 'createdAt'].includes(key)) || value.version !== 1 ||
          typeof value.id !== 'string' || !HOST_ID.test(value.id) || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) {
        throw new Error('执行身份记录无效');
      }
      if ([...knownHostIds].some(hostId => hostId !== value.id)) throw new Error('主机身份与已有执行记录不一致');
      this._id = value.id;
      this._fingerprint = digest(bytes);
      this.available = true;
      for (const driver of this._screenDrivers.values()) driver.bindHost(this._id, { assertAvailable: () => this._ready() });
    } catch (_) {
      this.available = false;
      this.warning = '本机执行身份无法核实，已停止自动执行；请核查 execution-host.json，人工接管和停止仍可用。';
    }
  }

  _exists(file) {
    try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  _readIdentity() {
    const stat = fs.lstatSync(this.file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('执行身份必须是普通文件');
    return fs.readFileSync(this.file);
  }
  _ready() {
    if (this.available) {
      try {
        if (digest(this._readIdentity()) !== this._fingerprint) throw new Error('执行身份已变化');
      } catch (_) {
        this.available = false;
        this.warning = '本机执行身份在运行期间发生变化，已停止自动执行；请核查后重新打开应用。';
      }
    }
    if (!this.available || !this._id) fail(this.warning || '本机执行身份不可用', 'HOST_IDENTITY_UNAVAILABLE');
  }
  _target(target) {
    if (!plain(target) || Object.keys(target).some(key => !['hostId', 'screenDriverId'].includes(key))) fail('执行目标包含无效字段', 'BAD_EXECUTION_TARGET');
    if (target.hostId !== undefined && target.hostId !== this._id) fail('未知的执行主机，未转到本机执行', 'UNKNOWN_EXECUTION_HOST');
    if (target.screenDriverId !== undefined && !this._screenDrivers.has(target.screenDriverId)) {
      fail('未知的屏幕后端，未使用其他后端代替', 'UNKNOWN_SCREEN_DRIVER');
    }
  }
  _driverInfo(driver) {
    const info = driver.describe();
    return { ...info, kind: info.kind || (driver === this._screenDriver ? 'browser' : undefined) };
  }
  describe() {
    try { this._ready(); } catch (_) {}
    const capabilities = [];
    if (this._runAgentTask) capabilities.push('agent-tools');
    if (this._runNativeTask) capabilities.push('native-agent');
    const screenDrivers = [...this._screenDrivers.values()].map(driver => this._driverInfo(driver));
    if (screenDrivers.some(driver => driver.kind === 'browser' && driver.available !== false)) capabilities.push('browser-screen');
    if (screenDrivers.some(driver => driver.kind === 'desktop' && driver.available === true)) capabilities.push('desktop-screen');
    return { id: this.available ? this._id : null, name: '本机', kind: 'local', available: this.available,
      platform: process.platform, arch: process.arch, connection: 'local', capabilities,
      screenDriver: this._screenDriver ? this._screenDriver.describe() : null,
      screenDrivers, nativeDesktop: this.available && screenDrivers.some(driver => driver.kind === 'desktop' && driver.available === true && driver.nativeDesktop === true), remote: false, warning: this.warning };
  }
  requireCapability(capability, target = {}) {
    this._ready();
    this._target(target);
    const selected = target.screenDriverId !== undefined ? this._screenDrivers.get(target.screenDriverId) : this._screenDriver;
    if (['browser-screen', 'desktop-screen'].includes(capability)) {
      const info = selected && this._driverInfo(selected);
      if (!info || info.kind !== (capability === 'desktop-screen' ? 'desktop' : 'browser') || info.available === false) {
        fail('指定屏幕后端尚不支持此执行能力：' + capability, 'HOST_CAPABILITY_UNAVAILABLE');
      }
    } else if (target.screenDriverId !== undefined && selected.describe().available === false) {
      fail('指定屏幕后端尚不可用', 'HOST_CAPABILITY_UNAVAILABLE');
    }
    if (!this.describe().capabilities.includes(capability)) fail('本机尚不支持此执行能力：' + String(capability), 'HOST_CAPABILITY_UNAVAILABLE');
    return this.describe();
  }
  _optionTarget(options) {
    const target = {};
    for (const key of ['hostId', 'screenDriverId']) if (options && Object.hasOwn(options, key)) target[key] = options[key];
    return target;
  }
  _runTarget(options, target) {
    this._target(target);
    const supplied = this._optionTarget(options);
    this._target(supplied);
    for (const key of ['hostId', 'screenDriverId']) {
      if (target[key] !== undefined && supplied[key] !== undefined && target[key] !== supplied[key]) fail('任务执行目标与运行上下文不一致', 'BAD_EXECUTION_TARGET');
    }
    return { ...target, ...supplied };
  }
  runAgentTask(options, engine, target = {}) {
    this.requireCapability('agent-tools', this._runTarget(options, target));
    return this._runAgentTask(options, engine);
  }
  runNativeTask(options, target = {}) {
    this.requireCapability('native-agent', this._runTarget(options, target));
    return this._runNativeTask(options);
  }
  screenDriver(target = {}) {
    this._ready();
    this._target(target);
    const driver = target.screenDriverId !== undefined ? this._screenDrivers.get(target.screenDriverId) : this._screenDriver;
    this.requireCapability(driver && this._driverInfo(driver).kind === 'desktop' ? 'desktop-screen' : 'browser-screen', target);
    return driver;
  }
}

module.exports = { LocalExecutionHost };
