'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { performance } = require('node:perf_hooks');
const { execFile, spawn } = require('node:child_process');
const { writeJson } = require('./persistence');

const MAX_BYTES = 64 * 1024;
const MAX_DEVICES = 32;
const PORT = /^\/dev\/cu\.[A-Za-z0-9._-]+$/;
const STATES = new Set(['wifi_configuring', 'wifi_connected', 'wifi_disconnected', 'starting', 'running', 'idle', 'error']);
const clean = (v, max = 100) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max) : '';
const integer = (v, max = 2 ** 40) => Number.isSafeInteger(v) && v >= 0 && v <= max ? v : null;
const timestamp = v => integer(v, 8640000000000000);
const clone = v => JSON.parse(JSON.stringify(v));
function fail(code) { return Object.assign(new Error(code), { code }); }
function usbNumber(v) {
  if (typeof v === 'string' && /^(?:0x[\da-f]+|[\da-f]{4})$/i.test(v)) v = parseInt(v.replace(/^0x/i, ''), 16);
  return integer(v, 65535);
}
function identity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('HARDWARE_REPORT_IDENTITY');
  const vendorId = usbNumber(value.vendorId), productId = usbNumber(value.productId);
  const serialNumber = clean(value.serialNumber, 128);
  const locationId = typeof value.locationId === 'number' ? String(value.locationId) : clean(value.locationId, 64);
  if (vendorId === null || productId === null || (!serialNumber && !locationId)) throw fail('HARDWARE_REPORT_IDENTITY');
  return { vendorId, productId, serialNumber, locationId };
}
function deviceId(usb) {
  return 'usb-' + crypto.createHash('sha256').update(JSON.stringify([usb.vendorId, usb.productId, usb.serialNumber || ('location:' + usb.locationId)])).digest('hex').slice(0, 24);
}
function usbSerialDevices(tree) {
  const found = new Map();
  function visit(node, ancestor) {
    if (Array.isArray(node)) { for (const child of node) visit(child, ancestor); return; }
    if (!node || typeof node !== 'object') return;
    const usb = node.IOObjectClass === 'IOUSBHostDevice' ? node : ancestor;
    if (node.IOObjectClass === 'IOSerialBSDClient' && usb && PORT.test(node.IOCalloutDevice || '')) {
      try {
        const id = identity({ vendorId: usb.idVendor, productId: usb.idProduct,
          serialNumber: usb['USB Serial Number'], locationId: usb.locationID });
        const key = deviceId(id);
        const item = { id: key, usb: id, name: clean(usb['USB Product Name']) || clean(node.IOTTYDevice) || 'USB serial device',
          manufacturer: clean(usb['USB Vendor Name']), product: clean(usb['USB Product Name']), vendorId: id.vendorId,
          productId: id.productId, port: node.IOCalloutDevice };
        // A composite USB device may publish several clients. Keep one deterministic callout port.
        if (!found.has(key) || item.port < found.get(key).port) found.set(key, item);
      } catch (_) {}
    }
    visit(node.IORegistryEntryChildren, usb);
  }
  visit(tree, null);
  return [...found.values()].slice(0, MAX_DEVICES);
}
function runFile(file, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { error.outputEmpty = !String(stdout || '').trim() && !String(stderr || '').trim(); reject(error); } else resolve(stdout);
    });
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}
async function discoverUsb(run = runFile) {
  const xml = await run('/usr/sbin/ioreg', ['-a', '-l', '-r', '-c', 'IOSerialBSDClient', '-t']);
  const json = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], xml.replace(/<data>[\s\S]*?<\/data>/g, '<string></string>'));
  return usbSerialDevices(JSON.parse(json));
}
// Operate on the already verified descriptor, never reopen a path which may now
// name a replacement device. Use an extra fd: libuv makes child stdin blocking,
// which would otherwise clear O_NONBLOCK on the parent's shared description.
function sttyOnHandle(args, handle) {
  if (!Number.isInteger(handle?.fd) || handle.fd < 0) return Promise.reject(fail('HARDWARE_PORT_CLOSED'));
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/stty', ['-f', '/dev/fd/3', ...args], { stdio: ['ignore', 'pipe', 'pipe', handle.fd] });
    let output = '', size = 0, tooLarge = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.stdout.on('data', data => {
      size += data.length;
      if (size > 8192) { tooLarge = true; child.kill('SIGKILL'); }
      else output += data.toString('utf8');
    });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); reject(fail('HARDWARE_STTY_FAILED')); });
    child.on('close', code => { clearTimeout(timer); code === 0 && !tooLarge ? resolve(output) : reject(fail('HARDWARE_STTY_FAILED')); });
  });
}
function sanitizeInfo(input) {
  const info = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return info;
  for (const key of ['chip', 'board', 'firmware', 'camera', 'audio']) { const value = clean(input[key], key === 'firmware' ? 120 : 80); if (value) info[key] = value; }
  for (const key of ['flashBytes', 'psramBytes', 'assetsBytes']) { if (integer(input[key]) !== null) info[key] = input[key]; }
  if (input.screen && typeof input.screen === 'object') {
    const s = input.screen, controller = clean(s.controller, 40);
    if (controller && integer(s.width, 8192) > 0 && integer(s.height, 8192) > 0 && ['reference', 'observed'].includes(s.evidence)) {
      info.screen = { controller, width: s.width, height: s.height, evidence: s.evidence };
    }
  }
  if (Array.isArray(input.wireless)) info.wireless = [...new Set(input.wireless.filter(v => ['wifi-2.4', 'ble5'].includes(v)))];
  return info;
}
const RUNTIME_TIMES = { state: 'stateObservedAt', ipAddress: 'ipObservedAt', freeSramBytes: 'freeSramObservedAt' };
function runtimeSummaryTime(runtime) {
  const times = Object.values(RUNTIME_TIMES).map(key => timestamp(runtime[key])).filter(value => value !== null);
  // Legacy renderers have only one timestamp. Use the oldest represented fact
  // so a new SRAM sample can never make an old Wi-Fi/IP observation look fresh.
  if (times.length) runtime.observedAt = Math.min(...times);
  return runtime;
}
function sanitizeRuntime(input, observedAt, preserveFieldTimes = false) {
  const result = { state: STATES.has(input?.state) ? input.state : 'unknown' };
  if (integer(input?.freeSramBytes) !== null) result.freeSramBytes = input.freeSramBytes;
  if (typeof input?.ipAddress === 'string' && isIP(input.ipAddress) === 4) result.ipAddress = input.ipAddress;
  for (const [key, timeKey] of Object.entries(RUNTIME_TIMES)) {
    if (result[key] === undefined || (key === 'state' && result.state === 'unknown')) continue;
    const time = (preserveFieldTimes ? timestamp(input?.[timeKey]) : null) ?? timestamp(observedAt);
    if (time !== null) result[timeKey] = time;
  }
  return runtimeSummaryTime(result);
}
function mergeRuntime(previous, observation) {
  const result = sanitizeRuntime(previous, previous?.observedAt, true);
  const incoming = sanitizeRuntime(observation, observation?.observedAt, true);
  for (const [key, timeKey] of Object.entries(RUNTIME_TIMES)) {
    if (incoming[key] === undefined || (key === 'state' && incoming.state === 'unknown')) continue;
    const oldTime = timestamp(result[timeKey]), newTime = timestamp(incoming[timeKey]);
    if ((result[key] !== undefined && result[key] !== 'unknown') && oldTime !== null && (newTime === null || newTime < oldTime)) continue;
    result[key] = incoming[key];
    if (newTime !== null) result[timeKey] = newTime;
  }
  delete result.observedAt;
  return runtimeSummaryTime(result);
}
// Only labeled hardware facts cross this boundary. Never retain arbitrary log lines, URLs, SSIDs or credentials.
function parseSerialLog(text, observedAt = Date.now()) {
  const info = {}, runtime = {};
  for (const line of String(text).slice(0, MAX_BYTES).split(/[\r\n]+/)) {
    const labeled = line.match(/(?:^|\]\s*|\)\s*|\s)(chip|board|firmware|camera|audio|flashBytes|psramBytes|assetsBytes|freeSramBytes|state)\s*[:=]\s*([^\r\n]+)/i);
    if (labeled) {
      const keys = { chip: 'chip', board: 'board', firmware: 'firmware', camera: 'camera', audio: 'audio', flashbytes: 'flashBytes', psrambytes: 'psramBytes', assetsbytes: 'assetsBytes', freesrambytes: 'freeSramBytes', state: 'state' };
      const key = keys[labeled[1].toLowerCase()], value = labeled[2].trim();
      if (/Bytes$/.test(key)) { if (/^\d+$/.test(value)) (key === 'freeSramBytes' ? runtime : info)[key] = Number(value); }
      else if (key === 'state') { if (STATES.has(value)) runtime.state = value; }
      else if (/^[A-Za-z0-9][A-Za-z0-9 _+.,/()@-]{0,119}$/.test(value)) info[key] = value;
    }
    const chip = line.match(/\b(ESP32(?:-S[23]|-C[236]|-H2|-P4)?)(?:\b|$)/i);
    if (chip && /(?:chip|esp-rom|cpu|boot)/i.test(line)) info.chip = chip[1].toUpperCase();
    const state = line.match(/StateMachine:\s*State:\s*\w+\s*->\s*(\w+)\s*$/);
    if (state && STATES.has(state[1])) runtime.state = state[1];
    const sram = line.match(/SystemInfo:\s*free sram:\s*(\d+)\s+minimal sram:\s*\d+\s*$/i);
    if (sram) runtime.freeSramBytes = Number(sram[1]);
    const psram = line.match(/esp_psram:\s*Adding pool of (\d+)K of PSRAM memory\b/);
    if (psram) info.psramBytes = Number(psram[1]) * 1024;
    const camera = line.match(/camera:\s*Detected ([A-Za-z][A-Za-z0-9_-]{1,30}) camera\s*$/i);
    if (camera) info.camera = camera[1];
    const audio = line.match(/\b(ES\d{4})AudioCodec initialized\s*$/i);
    if (audio) info.audio = audio[1].toUpperCase();
    const ip = /(?:WifiStation|wifi|esp_netif_handlers)/i.test(line) && line.match(/\b(?:ip:|IP address:)\s*((?:\d{1,3}\.){3}\d{1,3})(?=$|[\s,])/i);
    if (ip && isIP(ip[1]) === 4) { runtime.ipAddress = ip[1]; runtime.state = 'wifi_connected'; }
    if (/\b(?:wifi|wi-fi)\b.*\b(?:configuring|configuration mode|provisioning)\b/i.test(line)) runtime.state = 'wifi_configuring';
    else if (/\b(?:wifi|wi-fi)\b.*\bdisconnected\b/i.test(line)) runtime.state = 'wifi_disconnected';
    else if (/\b(?:wifi|wi-fi)\b.*\bconnected\b/i.test(line)) runtime.state = 'wifi_connected';
  }
  return { info: sanitizeInfo(info), runtime: sanitizeRuntime(runtime, observedAt) };
}
function parseProbeReport(input, devices, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.schemaVersion !== 1) throw fail('HARDWARE_REPORT_INVALID');
  const usb = identity(input.usb), id = deviceId(usb);
  if (!devices.some(d => d.id === id)) throw fail('HARDWARE_REPORT_DEVICE_MISMATCH');
  const observedAt = timestamp(input.observedAt);
  if (observedAt === null || observedAt > now + 86400000) throw fail('HARDWARE_REPORT_TIME');
  const info = sanitizeInfo(input.info), runtime = sanitizeRuntime(input.runtime, observedAt);
  if (!Object.keys(info).length && runtime.state === 'unknown' && runtime.freeSramBytes === undefined && !runtime.ipAddress) throw fail('HARDWARE_REPORT_EMPTY');
  return { id, usb, info, runtime, observedAt };
}

class HardwareManager {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.file = options.dir ? path.join(options.dir, 'hardware-observations.json') : null;
    this.getCompanion = options.getCompanion || (() => ({ enabled: false, bot: null, presence: { status: 'idle', label: '' } }));
    this.changed = options.changed || (() => {});
    this.run = options.run || runFile;
    this.stty = options.stty || sttyOnHandle;
    this.discover = options.discover || (() => discoverUsb(this.run));
    this.io = options.io || fs.promises;
    this.now = options.now || Date.now;
    this.elapsed = options.monotonic || options.now || (() => performance.now());
    this.wait = options.wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.probeMs = Math.min(options.probeMs ?? 8000, 8000);
    this.records = new Map(); this.generations = new WeakMap(); this.checking = false; this.checkedAt = null; this.error = null; this.disposed = false;
    this.load();
  }
  load() {
    if (!this.file) return;
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) return;
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(saved.devices)) return;
      for (const value of saved.devices.slice(0, MAX_DEVICES)) {
        try {
          const usb = identity(value.usb), id = deviceId(usb);
          const record = this.newRecord({ id, usb, name: clean(value.name), manufacturer: clean(value.manufacturer), product: clean(value.product), vendorId: usb.vendorId, productId: usb.productId, port: null });
          record.connected = false; record.lastSeenAt = timestamp(value.lastSeenAt);
          record.info = Object.keys(sanitizeInfo(value.info)).length ? sanitizeInfo(value.info) : null;
          record.infoObservedAt = timestamp(value.infoObservedAt);
          record.infoSource = ['imported-probe', 'serial-log'].includes(value.infoSource) ? value.infoSource : null;
          record.runtime = sanitizeRuntime(value.runtime, timestamp(value.runtime?.observedAt), true);
          this.records.set(id, record);
        } catch (_) {}
      }
    } catch (_) {}
  }
  persist() {
    if (this.file && !this.disposed) writeJson(this.file, { schemaVersion: 1, devices: [...this.records.values()].map(r => ({
      usb: r.usb, name: r.name, manufacturer: r.manufacturer, product: r.product, lastSeenAt: r.lastSeenAt,
      info: r.info, infoObservedAt: r.infoObservedAt, infoSource: r.infoSource, runtime: r.runtime
    })) });
  }
  newRecord(item) {
    const record = { ...item, transport: 'usb', connected: true, lastSeenAt: this.now(), info: null, infoObservedAt: null, infoSource: null,
      serial: { status: 'unverified', checkedAt: null, bytes: 0 }, runtime: { state: 'unknown' },
      sync: { policy: 'follow-desktop', status: 'needs-firmware', reason: 'firmware-protocol-missing' }, voice: { status: 'needs-bridge' } };
    this.generations.set(record, 1);
    return record;
  }
  connectionChanged(record) {
    this.generations.set(record, (this.generations.get(record) || 0) + 1);
    if (this.active?.id === record.id) this.active.aborted = true;
    record.serial = { status: 'unverified', checkedAt: null, bytes: 0 };
  }
  snapshot() {
    const display = this.getDisplay ? this.getDisplay() : null;
    const devices = [...this.records.values()].map(({ usb, ...record }) => display?.deviceId === record.id ? { ...record, sync: display } : record);
    const companion = this.getCompanion();
    const bridge = this.getVoice ? this.getVoice() : null;
    const gateway = this.getGateway ? this.getGateway() : null;
    return clone({ bridge, gateway, display, bridgeError: this.bridgeError || null, available: this.platform === 'darwin', checking: this.checking, checkedAt: this.checkedAt, error: this.error,
      companion: { enabled: companion.enabled === true,
        bot: companion.bot ? { id: clean(companion.bot.id), name: clean(companion.bot.name, 60), avatar: clean(companion.bot.avatar), color: clean(companion.bot.color, 20) } : null,
        presence: { status: clean(companion.presence?.status) || 'idle', label: clean(companion.presence?.label) } }, devices });
  }
  notify() { if (!this.disposed) { try { this.changed(this.snapshot()); } catch (_) {} } }
  start() {
    if (this.disposed || this.timer) return;
    this.refresh().catch(() => {});
    this.timer = setInterval(() => this.refresh().catch(() => {}), 6000); this.timer.unref();
  }
  refresh() {
    if (this.disposed || this.platform !== 'darwin') return Promise.resolve(this.snapshot());
    if (this.refreshPending) return this.refreshPending;
    this.checking = true; this.notify();
    this.refreshPending = (async () => {
      try {
        const items = await this.discover();
        if (this.disposed) return this.snapshot();
        const live = new Set();
        for (const item of items.slice(0, MAX_DEVICES)) {
          if (!PORT.test(item.port)) continue;
          const usb = identity(item.usb);
          if (deviceId(usb) !== item.id) continue;
          live.add(item.id);
          const previous = this.records.get(item.id) || this.newRecord(item);
          if (!previous.connected || previous.port !== item.port) this.connectionChanged(previous);
          Object.assign(previous, item, { usb, connected: true, lastSeenAt: this.now() });
          this.records.set(item.id, previous);
        }
        for (const [id, record] of this.records) if (!live.has(id)) {
          if (record.connected) this.connectionChanged(record);
          record.connected = false; record.port = null;
          if (this.active?.id === id) this.active.aborted = true;
        }
        while (this.records.size > MAX_DEVICES) {
          const stale = [...this.records.values()].filter(v => !v.connected).sort((a, b) => (a.lastSeenAt || 0) - (b.lastSeenAt || 0))[0];
          if (!stale) break;
          this.records.delete(stale.id);
        }
        this.checkedAt = this.now(); this.error = null; this.persist();
      } catch (_) { if (!this.disposed) this.error = 'HARDWARE_DISCOVERY_FAILED'; }
      finally { this.checking = false; this.refreshPending = null; this.notify(); }
      return this.snapshot();
    })();
    return this.refreshPending;
  }
  async importReportFile(file) {
    if (this.disposed) throw fail('HARDWARE_CLOSED');
    // The caller must be the trusted native file picker, never a renderer-provided path.
    const handle = await this.io.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let input;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw fail('HARDWARE_REPORT_TOO_LARGE');
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_BYTES) throw fail('HARDWARE_REPORT_TOO_LARGE');
      input = JSON.parse(buffer.subarray(0, offset).toString('utf8'));
    } finally { await handle.close(); }
    if (this.disposed) throw fail('HARDWARE_CLOSED');
    const report = parseProbeReport(input, [...this.records.values()], this.now());
    const record = this.records.get(report.id);
    const previous = clone(record);
    if (Object.keys(report.info).length) {
      record.info = report.info; record.infoObservedAt = report.observedAt; record.infoSource = 'imported-probe';
    }
    if (report.runtime.observedAt !== undefined) record.runtime = mergeRuntime(record.runtime, report.runtime);
    try { this.persist(); } catch (error) { Object.assign(record, previous); throw error; }
    this.notify(); return this.snapshot();
  }
  probe(id) {
    if (typeof id !== 'string' || !/^usb-[a-f0-9]{24}$/.test(id)) return Promise.reject(fail('HARDWARE_DEVICE_INVALID'));
    if (this.active) {
      if (this.active.id === id) return this.active.promise;
      return Promise.reject(fail('HARDWARE_PROBE_IN_PROGRESS'));
    }
    if (this.disposed) return Promise.reject(fail('HARDWARE_CLOSED'));
    const active = { id, aborted: false, handle: null, closing: null };
    this.active = active;
    active.promise = this.readPassive(active).finally(() => { if (this.active === active) this.active = null; });
    return active.promise;
  }
  async closeHandle(active) {
    const handles = [active.readHandle, active.handle].filter(Boolean);
    if (!handles.length) return active.closing;
    active.handle = null; active.readHandle = null;
    // A timed-out open may resolve after an earlier forced close. Drain newly
    // arrived handles too, rather than treating the old close promise as final.
    active.closing = Promise.all([active.closing, ...handles.map(handle => handle.close().catch(() => {}))].filter(Boolean));
    await active.closing;
  }
  async readPassive(active) {
    let saved, port, record, generation, restoreFailed = false;
    const chunks = []; let bytes = 0;
    const current = () => record && this.records.get(active.id) === record && this.generations.get(record) === generation;
    const guard = () => { if (this.disposed || active.aborted || (record && !current())) throw fail('HARDWARE_PROBE_ABORTED'); };
    try {
      await this.refresh(); guard();
      record = this.records.get(active.id);
      if (!record?.connected || !PORT.test(record.port)) throw fail('HARDWARE_DEVICE_DISCONNECTED');
      generation = this.generations.get(record);
      port = record.port;
      record.serial = { status: 'reading', checkedAt: this.now(), bytes: 0 }; this.notify();
      try {
        const owners = await this.run('/usr/sbin/lsof', ['-t', '--', port]);
        if (owners.trim()) throw fail('HARDWARE_PORT_BUSY');
      } catch (error) { if (!(error.code === 1 && error.outputEmpty)) throw error; }
      guard();
      const before = await this.io.lstat(port);
      if (!before.isCharacterDevice() || before.isSymbolicLink()) throw fail('HARDWARE_PORT_INVALID');
      guard();
      const flags = fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;
      const control = await this.io.open(port, flags);
      active.handle = control; guard();
      const actual = await control.stat(); guard();
      if (!actual.isCharacterDevice() || actual.dev !== before.dev || actual.ino !== before.ino || actual.rdev !== before.rdev) throw fail('HARDWARE_PORT_CHANGED');
      saved = (await this.stty(['-g'], control)).trim(); guard();
      if (!/^[a-zA-Z0-9:=;.-]{1,4096}$/.test(saved)) throw fail('HARDWARE_STTY_INVALID');
      await this.stty(['115200', 'raw', '-echo', '-hupcl', '-crtscts'], control); guard();
      // libuv can clear O_NONBLOCK when inheriting a descriptor into stty. Keep
      // that control description separate and open/verify the read description
      // after configuring it. Only the control fd is inherited by child processes.
      const handle = await this.io.open(port, flags);
      active.readHandle = handle; guard();
      const readIdentity = await handle.stat(); guard();
      if (!readIdentity.isCharacterDevice() || readIdentity.dev !== actual.dev || readIdentity.ino !== actual.ino || readIdentity.rdev !== actual.rdev) throw fail('HARDWARE_PORT_CHANGED');
      const end = this.elapsed() + this.probeMs;
      while (this.elapsed() < end && bytes < MAX_BYTES) {
        guard();
        const buffer = Buffer.alloc(Math.min(4096, MAX_BYTES - bytes));
        try {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null); guard();
          if (bytesRead) { chunks.push(buffer.subarray(0, bytesRead)); bytes += bytesRead; }
          else await this.wait(40);
        } catch (error) {
          if (['EAGAIN', 'EWOULDBLOCK', 'EINTR'].includes(error.code)) await this.wait(40);
          else throw error;
        }
      }
      guard();
      const observedAt = this.now(), parsed = parseSerialLog(Buffer.concat(chunks).toString('utf8'), observedAt);
      if (Object.keys(parsed.info).length) {
        record.info = { ...(record.info || {}), ...parsed.info }; record.infoObservedAt = observedAt; record.infoSource = 'serial-log';
      }
      if (parsed.runtime.observedAt !== undefined) record.runtime = mergeRuntime(record.runtime, parsed.runtime);
      record.serial = { status: bytes ? 'ok' : 'silent', checkedAt: observedAt, bytes };
    } catch (error) {
      if (current() && !this.disposed) record.serial = { status: error.code === 'HARDWARE_PORT_BUSY' || error.code === 'EBUSY' ? 'busy' : 'error', checkedAt: this.now(), bytes, error: error.code === 'HARDWARE_PORT_BUSY' ? 'HARDWARE_PORT_BUSY' : 'HARDWARE_READ_FAILED' };
    } finally {
      // A detach/reconnect may reuse the path. Restore only through the held,
      // verified original descriptor, including when a connection generation ended.
      if (saved && /^[a-zA-Z0-9:=;.-]{1,4096}$/.test(saved) && active.handle) {
        try { await this.stty([saved], active.handle); } catch (_) { restoreFailed = true; }
      }
      await this.closeHandle(active);
      if (restoreFailed && current() && !this.disposed) record.serial = { status: 'error', checkedAt: this.now(), bytes, error: 'HARDWARE_SETTINGS_RESTORE_FAILED' };
      if (!this.disposed) { try { this.persist(); } catch (_) { this.error = 'HARDWARE_SAVE_FAILED'; } this.notify(); }
    }
    return this.snapshot();
  }
  dispose() {
    if (this.disposal) return this.disposal;
    this.disposed = true; clearInterval(this.timer);
    const active = this.active;
    if (!active) return Promise.resolve();
    active.aborted = true;
    // lsof is bounded to 12s, each stty to 3s, and reads are nonblocking.
    // Allow restoration before closing; a stuck OS open/read cannot hold shutdown forever.
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
      this.closeHandle(active).catch(() => {});
      reject(fail('HARDWARE_CLEANUP_TIMEOUT'));
    }, 16000); });
    this.disposal = Promise.race([active.promise, deadline]).then(() => undefined).finally(() => clearTimeout(timer));
    return this.disposal;
  }
}
module.exports = { HardwareManager, usbSerialDevices, discoverUsb, deviceId, parseSerialLog, parseProbeReport, mergeRuntime };
