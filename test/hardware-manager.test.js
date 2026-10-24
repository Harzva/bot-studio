'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HardwareManager, usbSerialDevices, discoverUsb, deviceId, parseProbeReport, parseSerialLog, mergeRuntime } = require('../src/hardware-manager');

const usb = { vendorId: 0x1234, productId: 0x5678, serialNumber: 'fixture-serial', locationId: '123' };
const item = { id: deviceId(usb), usb, name: 'USB serial fixture', manufacturer: 'Fixture maker', product: 'Fixture USB', vendorId: usb.vendorId, productId: usb.productId, port: '/dev/cu.fixture-1' };
const stamp = 1800000000000;
const report = () => ({ schemaVersion: 1, usb, observedAt: stamp, info: { chip: 'ESP32-S3', board: 'fixture-board', flashBytes: 16777216, screen: { controller: 'ST7789', width: 240, height: 320, evidence: 'reference' } }, runtime: { state: 'wifi_configuring', freeSramBytes: 70000 } });
const tick = () => new Promise(resolve => setImmediate(resolve));
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hardware-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function serialFixture(extra = {}) {
  let now = stamp, closes = 0, reads = 0;
  const calls = [], opened = [];
  const stat = { dev: 1, ino: 2, rdev: 3, isCharacterDevice: () => true, isSymbolicLink: () => false };
  const handle = { stat: async () => stat, read: async () => { reads++; return { bytesRead: 0 }; }, close: async () => { closes++; } };
  const control = { stat: async () => stat, close: async () => { closes++; } };
  const manager = new HardwareManager({ platform: 'darwin', now: () => now, discover: async () => [item], probeMs: 100,
    wait: async ms => { now += ms; }, run: async (file, args) => {
      calls.push([file, args]);
      if (file.endsWith('lsof')) return '';
      return '';
    }, stty: async (args, fd) => {
      assert.equal(fd, control); calls.push(['/bin/stty', args]);
      return args.includes('-g') ? 'gfmt1:cflag=4b00:iflag=0:oflag=0' : '';
    }, io: { lstat: async () => stat, open: async (port, flags) => { opened.push([port, flags]); return opened.length === 1 ? control : handle; } }, ...extra });
  return { manager, calls, opened, handle, control, stat, closes: () => closes, reads: () => reads };
}

test('USB discovery uses nearest physical ancestor, rejects non-USB clients and preserves identity across ports', () => {
  const serial = port => ({ IOObjectClass: 'IOSerialBSDClient', IOCalloutDevice: port });
  const physical = { IOObjectClass: 'IOUSBHostDevice', idVendor: usb.vendorId, idProduct: usb.productId, 'USB Serial Number': usb.serialNumber, locationID: 123, 'USB Product Name': 'Fixture USB' };
  const tree = [{ IOObjectClass: 'IOUSBHostDevice', idVendor: 99, idProduct: 99, locationID: 999,
    IORegistryEntryChildren: { ...physical, IORegistryEntryChildren: [{ IOObjectClass: 'USBInterface', IORegistryEntryChildren: serial(item.port) }, serial('/dev/tty.wrong'), serial('/dev/cu.bad/../path')] } },
  { IOObjectClass: 'BluetoothSerial', IORegistryEntryChildren: serial('/dev/cu.Bluetooth-Incoming-Port') }];
  const found = usbSerialDevices(tree);
  assert.equal(found.length, 1); assert.equal(found[0].id, item.id); assert.equal(found[0].port, item.port);
  assert.equal(found[0].vendorId, usb.vendorId);
  assert.equal(deviceId({ ...usb, locationId: '999' }), item.id);
  assert.notEqual(deviceId({ ...usb, serialNumber: 'other' }), item.id);
  assert.notEqual(deviceId({ ...usb, serialNumber: '', locationId: '1' }), deviceId({ ...usb, serialNumber: '', locationId: '2' }));
});

test('ioreg plist conversion discards irrelevant binary data and never shells or opens a port', async () => {
  const calls = [];
  const devices = await discoverUsb(async (file, args, input) => {
    calls.push({ file, args, input });
    return file.endsWith('ioreg') ? '<plist><data>ABC\nDEF</data><string>safe</string></plist>' : '[]';
  });
  assert.deepEqual(devices, []);
  assert.equal(calls[0].file, '/usr/sbin/ioreg');
  assert.deepEqual(calls[0].args, ['-a', '-l', '-r', '-c', 'IOSerialBSDClient', '-t']);
  assert.equal(calls[1].file, '/usr/bin/plutil');
  assert.ok(calls[1].input.includes('<string></string>')); assert.ok(!calls[1].input.includes('ABC'));
});

test('historical imported capabilities survive USB detach and restart without becoming live or ready', async t => {
  const dir = temp(t), file = path.join(dir, 'report.json'); let attached = true;
  fs.writeFileSync(file, JSON.stringify(report()));
  const options = { dir, platform: 'darwin', now: () => stamp, discover: async () => attached ? [item] : [], getCompanion: () => ({ enabled: true, bot: { id: 'chosen', name: 'Selected', avatar: 'orbit', color: '#123456' }, presence: { status: 'working', label: 'Working' } }) };
  const manager = new HardwareManager(options); t.after(() => manager.dispose());
  await manager.refresh(); await manager.importReportFile(file);
  attached = false; const snapshot = await manager.refresh(), device = snapshot.devices[0];
  assert.equal(device.connected, false); assert.equal(device.port, null); assert.equal(device.info.chip, 'ESP32-S3');
  assert.equal(device.runtime.state, 'wifi_configuring'); assert.equal(device.runtime.observedAt, stamp);
  assert.equal(device.sync.status, 'needs-firmware'); assert.equal(device.voice.status, 'needs-bridge');
  assert.equal(snapshot.companion.bot.id, 'chosen'); assert.equal(snapshot.companion.enabled, true);
  assert.ok(!JSON.stringify(snapshot).includes('fixture-serial'));
  manager.dispose(); const restored = new HardwareManager(options); t.after(() => restored.dispose());
  assert.equal(restored.snapshot().devices[0].connected, false);
  assert.equal(restored.snapshot().devices[0].serial.status, 'unverified');
  assert.equal(restored.snapshot().devices[0].infoSource, 'imported-probe');
  assert.equal(fs.statSync(path.join(dir, 'hardware-observations.json')).mode & 0o777, 0o600);
});

test('report boundary enforces identity, bounds, evidence and whitelists private or invented fields', async t => {
  const source = report(); source.usb = { ...usb, locationId: 'moved' }; source.info.apiKey = 'PRIVATE'; source.runtime.password = 'PRIVATE';
  source.info.screen.evidence = 'guessed'; source.info.wireless = ['wifi-2.4', 'ble5', 'made-up'];
  const parsed = parseProbeReport(source, [item], stamp);
  assert.equal(parsed.id, item.id); assert.ok(!parsed.info.screen); assert.deepEqual(parsed.info.wireless, ['wifi-2.4', 'ble5']);
  assert.ok(!JSON.stringify(parsed).includes('PRIVATE'));
  assert.throws(() => parseProbeReport({ ...source, usb: { ...usb, serialNumber: 'wrong' } }, [item], stamp), /MISMATCH/);
  assert.throws(() => parseProbeReport({ ...source, schemaVersion: 2 }, [item], stamp), /INVALID/);
  assert.throws(() => parseProbeReport({ ...source, observedAt: stamp + 86400001 }, [item], stamp), /TIME/);
  const dir = temp(t), file = path.join(dir, 'large.json'), link = path.join(dir, 'link.json');
  fs.writeFileSync(file, ' '.repeat(65537)); fs.symlinkSync(file, link);
  const manager = new HardwareManager({ platform: 'darwin', discover: async () => [item] }); t.after(() => manager.dispose());
  await manager.refresh();
  await assert.rejects(manager.importReportFile(file), /TOO_LARGE/);
  await assert.rejects(manager.importReportFile(link));
});

test('serial parser extracts explicit observations without retaining network credentials or arbitrary logs', () => {
  const parsed = parseSerialLog([
    'ESP-ROM:esp32s3-20210327', 'Chip: ESP32-S3', 'Board: fixture-board',
    'I (10) esp_psram: Adding pool of 4096K of PSRAM memory to heap allocator',
    'I (20) camera: Detected GC0308 camera', 'I (30) Es8388AudioCodec: Es8388AudioCodec initialized',
    'I (40) StateMachine: State: starting -> wifi_configuring',
    'I (50) SystemInfo: free sram: 71011 minimal sram: 64000',
    'SSID: PRIVATE', 'password=PRIVATE', 'apiKey: PRIVATE', 'https://PRIVATE.invalid/path',
    'Firmware: https://PRIVATE.invalid/token?secret=PRIVATE'
  ].join('\n'), stamp);
  assert.equal(parsed.info.chip, 'ESP32-S3'); assert.equal(parsed.info.psramBytes, 4194304);
  assert.equal(parsed.info.camera, 'GC0308'); assert.equal(parsed.info.audio, 'ES8388');
  assert.equal(parsed.runtime.state, 'wifi_configuring'); assert.equal(parsed.runtime.freeSramBytes, 71011);
  assert.equal(parsed.runtime.observedAt, stamp); assert.ok(!JSON.stringify(parsed).includes('PRIVATE'));
  assert.deepEqual(parseSerialLog('unstructured secrets PRIVATE', stamp), { info: {}, runtime: { state: 'unknown' } });
});

test('busy port fails closed before stty/open and does not overwrite historical capabilities', async t => {
  const fixture = serialFixture({ run: async () => '42\n' }); t.after(() => fixture.manager.dispose());
  await fixture.manager.refresh(); const snapshot = await fixture.manager.probe(item.id);
  assert.equal(snapshot.devices[0].serial.status, 'busy'); assert.equal(fixture.opened.length, 0);
  assert.equal(snapshot.devices[0].info, null);
});

test('silent read uses exact validated callout, bounded nonblocking flags, restores settings and closes both descriptors', async t => {
  const fixture = serialFixture(); t.after(() => fixture.manager.dispose());
  const snapshot = await fixture.manager.probe(item.id);
  assert.equal(snapshot.devices[0].serial.status, 'silent'); assert.equal(fixture.closes(), 2);
  assert.equal(fixture.opened.length, 2); assert.equal(fixture.opened[0][0], item.port);
  const flags = fixture.opened[0][1];
  for (const flag of ['O_NOCTTY', 'O_NONBLOCK', 'O_NOFOLLOW']) assert.equal(flags & fs.constants[flag], fs.constants[flag]);
  assert.equal(flags & fs.constants.O_RDWR, fs.constants.O_RDWR); // The handle exposes no write operation.
  assert.deepEqual(fixture.calls.at(-1), ['/bin/stty', ['gfmt1:cflag=4b00:iflag=0:oflag=0']]);
  assert.ok(fixture.reads() < 10);
});

test('changed character device is rejected and closed before touching settings or reading', async t => {
  const fixture = serialFixture(); t.after(() => fixture.manager.dispose());
  fixture.control.stat = async () => ({ ...fixture.stat, rdev: 99 });
  const snapshot = await fixture.manager.probe(item.id);
  assert.equal(snapshot.devices[0].serial.status, 'error'); assert.equal(fixture.reads(), 0); assert.equal(fixture.closes(), 1);
  assert.equal(fixture.calls.filter(call => call[0].endsWith('stty')).length, 0);
});

test('simultaneous same-device probes share one read; disposal during open closes late fd and publishes nothing later', async () => {
  let release, notifications = 0;
  const opened = new Promise(resolve => { release = resolve; });
  const fixture = serialFixture({ changed: () => notifications++, io: { lstat: async () => fixture.stat, open: async () => opened } });
  const first = fixture.manager.probe(item.id), second = fixture.manager.probe(item.id);
  assert.equal(first, second);
  await tick();
  await assert.rejects(fixture.manager.probe(deviceId({ ...usb, serialNumber: 'other' })), /IN_PROGRESS/);
  const cleanup = fixture.manager.dispose(); const count = notifications;
  release(fixture.handle); await first; await cleanup;
  assert.equal(fixture.closes(), 1); assert.equal(fixture.reads(), 0); assert.equal(notifications, count);
  assert.equal(fixture.calls.filter(call => call[0].endsWith('stty')).length, 0);
});

test('detach while awaiting nonblocking data aborts promptly, retains history, restores and closes', async t => {
  let attached = true, onWait, waiting;
  const waitGate = new Promise(resolve => { waiting = resolve; });
  const fixture = serialFixture({ discover: async () => attached ? [item] : [], wait: async () => { waiting(); await new Promise(resolve => { onWait = resolve; }); } });
  t.after(() => fixture.manager.dispose());
  const probe = fixture.manager.probe(item.id); await waitGate;
  attached = false; await fixture.manager.refresh(); onWait();
  const snapshot = await probe;
  assert.equal(snapshot.devices[0].connected, false); assert.equal(snapshot.devices[0].serial.status, 'unverified');
  assert.equal(fixture.closes(), 2); assert.equal(fixture.calls.at(-1)[1][0], 'gfmt1:cflag=4b00:iflag=0:oflag=0');
});

test('continuous serial data stops at 64 KiB and saves only parsed facts rather than raw secrets', async t => {
  const dir = temp(t), fixture = serialFixture({ dir }); t.after(() => fixture.manager.dispose());
  const data = Buffer.from('chip: ESP32-S3\npassword: PRIVATE\n' + 'x'.repeat(4096));
  let reads = 0;
  fixture.handle.read = async (buffer, offset, length) => {
    reads++; data.copy(buffer, offset, 0, length); return { bytesRead: length };
  };
  const snapshot = await fixture.manager.probe(item.id);
  assert.equal(reads, 16); assert.equal(snapshot.devices[0].serial.bytes, 65536);
  assert.equal(snapshot.devices[0].info.chip, 'ESP32-S3'); assert.equal(fixture.closes(), 2);
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE'));
  assert.ok(!fs.readFileSync(path.join(dir, 'hardware-observations.json'), 'utf8').includes('PRIVATE'));
});

test('refresh coalesces discovery and shutdown ignores a late inventory without saving or notifying', async () => {
  let resolveDiscovery, notifications = 0;
  const discovery = new Promise(resolve => { resolveDiscovery = resolve; });
  const manager = new HardwareManager({ platform: 'darwin', discover: () => discovery, changed: () => notifications++ });
  const first = manager.refresh(), second = manager.refresh(); assert.equal(first, second);
  manager.dispose(); const count = notifications; resolveDiscovery([item]); await first;
  assert.equal(notifications, count); assert.equal(manager.snapshot().devices.length, 0);
});

test('polling an attached device during an active read preserves completion, parsed info and record identity', async t => {
  let releaseWait, enteredWait, now = stamp, reads = 0;
  const waiting = new Promise(resolve => { enteredWait = resolve; });
  const fixture = serialFixture({ now: () => now, probeMs: 100, wait: async () => {
    enteredWait(); await new Promise(resolve => { releaseWait = resolve; }); now += 200;
  } });
  t.after(() => fixture.manager.dispose());
  fixture.handle.read = async buffer => {
    reads++; const log = Buffer.from('chip: ESP32-S3\nstate: running\n');
    if (reads === 1) { log.copy(buffer); return { bytesRead: log.length }; }
    return { bytesRead: 0 };
  };
  const probe = fixture.manager.probe(item.id); await waiting;
  const record = fixture.manager.records.get(item.id);
  assert.equal(fixture.manager.snapshot().devices[0].serial.status, 'reading');
  await fixture.manager.refresh();
  assert.equal(fixture.manager.records.get(item.id), record);
  assert.equal(fixture.manager.snapshot().devices[0].serial.status, 'reading');
  releaseWait(); const snapshot = await probe;
  assert.equal(snapshot.devices[0].serial.status, 'ok');
  assert.equal(snapshot.devices[0].info.chip, 'ESP32-S3');
  assert.equal(snapshot.devices[0].runtime.state, 'running');
  assert.equal(snapshot.devices[0].connected, true); assert.equal(fixture.closes(), 2);
});

test('detach and same-ID reattach cannot receive old observations or restore settings via reused path', async t => {
  let attached = true, releaseWait, enteredWait, reads = 0;
  const waiting = new Promise(resolve => { enteredWait = resolve; });
  const fixture = serialFixture({ discover: async () => attached ? [item] : [], wait: async () => {
    enteredWait(); await new Promise(resolve => { releaseWait = resolve; });
  } });
  t.after(() => fixture.manager.dispose());
  fixture.handle.read = async buffer => {
    const log = Buffer.from('chip: ESP32-S3\nstate: wifi_connected\n');
    if (reads++ === 0) { log.copy(buffer); return { bytesRead: log.length }; }
    return { bytesRead: 0 };
  };
  const probe = fixture.manager.probe(item.id); await waiting;
  attached = false; await fixture.manager.refresh();
  attached = true; await fixture.manager.refresh();
  assert.equal(fixture.manager.snapshot().devices[0].serial.status, 'unverified');
  // The path now represents a different node. No settings operation reopens it:
  // every injected stty call is required by the fixture to receive the old handle.
  fixture.stat.rdev = 99;
  releaseWait(); const snapshot = await probe;
  assert.equal(snapshot.devices[0].connected, true); assert.equal(snapshot.devices[0].serial.status, 'unverified');
  assert.equal(snapshot.devices[0].info, null); assert.equal(snapshot.devices[0].runtime.state, 'unknown');
  assert.equal(fixture.opened.length, 2); assert.equal(fixture.closes(), 2);
  assert.deepEqual(fixture.calls.at(-1), ['/bin/stty', ['gfmt1:cflag=4b00:iflag=0:oflag=0']]);
  assert.ok(fixture.calls.filter(call => call[0].endsWith('stty')).every(call => !call[1].includes('-f') && !call[1].includes(item.port)));
});

test('awaitable disposal restores original descriptor and closes before resolving', async () => {
  let releaseWait, enteredWait, restoreStarted, releaseRestore;
  const waiting = new Promise(resolve => { enteredWait = resolve; });
  const restoring = new Promise(resolve => { restoreStarted = resolve; });
  const fixture = serialFixture({ wait: async () => {
    enteredWait(); await new Promise(resolve => { releaseWait = resolve; });
  }, stty: async (args, handle) => {
    assert.equal(handle, fixture.control);
    if (args[0] === '-g') return 'gfmt1:cflag=4b00:iflag=0:oflag=0';
    if (args[0].startsWith('gfmt1:')) { restoreStarted(); await new Promise(resolve => { releaseRestore = resolve; }); }
    return '';
  } });
  const probe = fixture.manager.probe(item.id); await waiting;
  let cleaned = false; const cleanup = fixture.manager.dispose().then(() => { cleaned = true; });
  releaseWait(); await restoring;
  assert.equal(cleaned, false); assert.equal(fixture.closes(), 0);
  releaseRestore(); await cleanup; await probe;
  assert.equal(cleaned, true); assert.equal(fixture.closes(), 2);
});

test('a late read-open after forced cleanup is closed even when the control close already completed', async () => {
  let releaseRead, readOpening;
  const opening = new Promise(resolve => { readOpening = resolve; });
  const fixture = serialFixture({ io: { lstat: async () => fixture.stat, open: async () => {
    if (!fixture.opened.length) { fixture.opened.push(['control']); return fixture.control; }
    readOpening(); return new Promise(resolve => { releaseRead = resolve; });
  } } });
  const probe = fixture.manager.probe(item.id); await opening;
  const cleanup = fixture.manager.dispose();
  // Simulate the bounded shutdown deadline forcing close while the OS open is pending.
  await fixture.manager.closeHandle(fixture.manager.active);
  assert.equal(fixture.closes(), 1);
  releaseRead(fixture.handle); await probe; await cleanup;
  assert.equal(fixture.closes(), 2); assert.equal(fixture.reads(), 0);
});

test('partial observations preserve Wi-Fi/IP history and timestamps while updating only the SRAM sample', () => {
  const connected = parseSerialLog('I (10) esp_netif_handlers: sta ip: 192.0.2.23, mask: 255.255.255.0', stamp).runtime;
  const sample = parseSerialLog('I (20) SystemInfo: free sram: 84000 minimal sram: 64000', stamp + 1000).runtime;
  const merged = mergeRuntime(connected, sample);
  assert.equal(merged.state, 'wifi_connected'); assert.equal(merged.ipAddress, '192.0.2.23');
  assert.equal(merged.stateObservedAt, stamp); assert.equal(merged.ipObservedAt, stamp);
  assert.equal(merged.freeSramBytes, 84000); assert.equal(merged.freeSramObservedAt, stamp + 1000);
  assert.equal(merged.observedAt, stamp);
  const disconnected = mergeRuntime(merged, parseSerialLog('state: wifi_disconnected', stamp + 2000).runtime);
  assert.equal(disconnected.state, 'wifi_disconnected'); assert.equal(disconnected.stateObservedAt, stamp + 2000);
  assert.equal(disconnected.ipAddress, '192.0.2.23'); assert.equal(disconnected.ipObservedAt, stamp);
  assert.deepEqual(mergeRuntime(disconnected, connected), disconnected, 'an older report must not replace a later explicit state');
});

test('IPv4 log and import boundaries reject malformed addresses without destroying existing observations', () => {
  const known = parseSerialLog('I (10) WifiStation: IP address: 192.0.2.23', stamp).runtime;
  for (const ip of ['999.0.2.1', '192.0.2.23.7', '192.0.2.23suffix', '192.0.2.23:8080', 'https://192.0.2.23', '2001:db8::1']) {
    const parsed = parseSerialLog('I (20) esp_netif_handlers: sta ip: ' + ip, stamp + 1000).runtime;
    assert.equal(parsed.ipAddress, undefined);
    assert.deepEqual(mergeRuntime(known, parsed), known);
    const imported = parseProbeReport({ ...report(), runtime: { ipAddress: ip } }, [item], stamp);
    assert.equal(imported.runtime.ipAddress, undefined);
  }
  const imported = parseProbeReport({ ...report(), runtime: { ipAddress: '192.0.2.23' } }, [item], stamp);
  assert.equal(imported.runtime.ipAddress, '192.0.2.23'); assert.equal(imported.runtime.ipObservedAt, stamp);
});

test('an imported IPv4/state survives a subsequent SRAM-only probe and persisted reload with separate field times', async t => {
  const dir = temp(t), file = path.join(dir, 'report.json'); let elapsed = 0, reads = 0;
  const source = report(); source.runtime = { state: 'wifi_connected', ipAddress: '192.0.2.23', freeSramBytes: 70000 };
  fs.writeFileSync(file, JSON.stringify(source));
  const fixture = serialFixture({ dir, now: () => stamp + 1000, monotonic: () => elapsed, wait: async ms => { elapsed += ms; } });
  t.after(() => fixture.manager.dispose());
  const serialIO = fixture.manager.io;
  fixture.manager.io = { ...serialIO, open: (port, flags) => port === file ? fs.promises.open(port, flags) : serialIO.open(port, flags) };
  fixture.handle.read = async buffer => {
    if (reads++ === 0) {
      const data = Buffer.from('I (20) SystemInfo: free sram: 84000 minimal sram: 64000\n');
      data.copy(buffer); return { bytesRead: data.length };
    }
    return { bytesRead: 0 };
  };
  await fixture.manager.refresh(); await fixture.manager.importReportFile(file);
  const snapshot = await fixture.manager.probe(item.id), runtime = snapshot.devices[0].runtime;
  assert.equal(snapshot.devices[0].serial.status, 'ok');
  assert.equal(runtime.state, 'wifi_connected'); assert.equal(runtime.ipAddress, '192.0.2.23');
  assert.equal(runtime.stateObservedAt, stamp); assert.equal(runtime.ipObservedAt, stamp);
  assert.equal(runtime.freeSramBytes, 84000); assert.equal(runtime.freeSramObservedAt, stamp + 1000);
  assert.equal(runtime.observedAt, stamp);
  await fixture.manager.dispose();
  const restored = new HardwareManager({ dir, platform: 'darwin' }); t.after(() => restored.dispose());
  assert.deepEqual(restored.snapshot().devices[0].runtime, runtime);
});
