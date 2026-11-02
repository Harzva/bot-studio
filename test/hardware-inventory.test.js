'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { usbDevices, profileDevices, serialOwners, inspectHardware, createInventoryReader } = require('../src/hardware-inventory');
const host = { id: 'owned-host', name: 'Test Mac' };
const usb = (name, id, children = []) => ({ IOObjectClass: 'IOUSBHostDevice', 'USB Product Name': name,
  idVendor: 1027, idProduct: 24577, IORegistryEntryID: id, 'USB Serial Number': 'private-' + id,
  IORegistryEntryChildren: children });
const port = '/dev/cu.usbserial-private42';
const serial = { IOCalloutDevice: port };
const fixture = [usb('USB Hub', 1, [usb('M5stack', 2, [serial]),
  usb('Receiver', 3, [{ PrimaryUsage: 6, PrimaryUsagePage: 1 }, { PrimaryUsage: 2, PrimaryUsagePage: 1 }])])];

test('USB inventory retains host/parent relationship without treating hub as child capabilities', () => {
  const rows = usbDevices(fixture, host.id);
  assert.equal(rows.length, 3);
  assert(rows.every(x => x.hostId === host.id && x.control === 'not-authorized' && x.physicalConnector === null));
  assert.deepEqual(rows[0].capabilities, []);
  assert.equal(rows[1].parentId, rows[0].id); assert.deepEqual(rows[1].capabilities, ['serial']);
  assert.deepEqual(rows[2].capabilities, ['keyboard', 'mouse']);
  assert.equal(usbDevices([fixture[0], fixture[0]], host.id).length, 3);
  assert.notEqual(usbDevices(fixture, 'other-host')[1].id, rows[1].id);
});

test('paired Bluetooth is not online; displays are system endpoints, virtual audio is not a physical device', () => {
  const rows = profileDevices({
    SPDisplaysDataType: [{ spdisplays_ndrvs: [{ _name: 'Remote display', spdisplays_online: 'spdisplays_yes' }] }],
    SPAudioDataType: [{ _items: [{ _name: 'Virtual audio', coreaudio_device_transport: 'coreaudio_device_type_virtual', coreaudio_device_output: 2 }] }],
    SPBluetoothDataType: [{ device_connected: [{ Mouse: { device_address: 'private-address1' } }],
      device_not_connected: [{ Keyboard: { device_address: 'private-address2' } }] }]
  }, host.id);
  assert.equal(rows.find(x => x.name === 'Keyboard').connection, 'disconnected');
  assert.equal(rows.find(x => x.name === 'Mouse').connection, 'connected');
  assert(rows.find(x => x.name === 'Remote display').systemEndpoint);
  assert.equal(rows.find(x => x.name === 'Remote display').physicalConnector, null);
  assert.equal(rows.find(x => x.name === 'Virtual audio').transport, 'virtual');
  assert(!JSON.stringify(rows).includes('private-address'));
});

test('serial ownership is associated only with known device paths', () => {
  const owners = serialOwners('p42\ncPython\nn' + port + '\np43\ncOther\nn/dev/cu.unrelated\n', new Set([port]));
  assert.equal(owners.size, 1); assert.equal(owners.get(port), 'Python');
});

function fakeRun({ usbError = false, profileError = false, lsofError = false } = {}) {
  const calls = [];
  const run = async (file, args, input) => {
    calls.push({ file, args, input });
    if (file.endsWith('ioreg')) {
      if (usbError) throw Error('private error content');
      return '<plist><data>private binary data</data></plist>';
    }
    if (file.endsWith('plutil')) return JSON.stringify(fixture);
    if (file.endsWith('system_profiler')) {
      if (profileError) throw Error('private data');
      return JSON.stringify({});
    }
    if (file.endsWith('lsof')) {
      if (lsofError) throw Object.assign(Error('private error'), { code: 2, stderr: 'private error' });
      return 'p42\ncPython\nn' + port + '\n';
    }
    throw Error('Unexpected command');
  };
  return { run, calls };
}

test('real collector path is bounded, read-only and returns no serial identifiers or callable port paths', async () => {
  const f = fakeRun(), result = await inspectHardware({ host, platform: 'darwin', run: f.run, now: () => 123 });
  assert.equal(result.observedAt, 123); assert.equal(result.readOnly, true);
  assert.equal(result.devices.find(x => x.name === 'M5stack').access, 'busy');
  assert.deepEqual(result.devices.find(x => x.name === 'M5stack').ownerPrograms, ['Python']);
  assert(!JSON.stringify(result).includes('private'));
  assert(!JSON.stringify(result).includes('/dev/'));
  assert.equal(f.calls.length, 4);
  assert(!f.calls.find(x => x.file.endsWith('plutil')).input.includes('private binary'));
});

test('partial OS failure retains successful devices and never exposes raw command errors', async () => {
  const f = fakeRun({ profileError: true, lsofError: true });
  const result = await inspectHardware({ host, platform: 'darwin', run: f.run });
  assert.equal(result.devices.length, 3); assert.equal(result.warnings.length, 2);
  assert.equal(result.devices.find(x => x.name === 'M5stack').access, 'unknown');
  assert(!JSON.stringify(result).includes('private'));
});

test('unsupported host does not execute Mac commands or infer remote hardware', async () => {
  const result = await inspectHardware({ host, platform: 'linux', run: () => { throw Error('must not run'); } });
  assert.deepEqual(result.devices, []); assert.equal(result.host.platform, 'linux');
  assert.equal(result.warnings.length, 1);
});

test('concurrent and immediate refresh coalesce without creating background polling', async () => {
  const f = fakeRun(), read = createInventoryReader({ platform: 'darwin', run: f.run });
  const [a, b] = await Promise.all([read(host), read(host)]);
  assert.deepEqual(a, b); assert.equal(f.calls.length, 4);
  assert.deepEqual(await read(host), a); assert.equal(f.calls.length, 4);
});

test('empty inventory remains empty instead of fabricating a connected device', async () => {
  const result = await inspectHardware({ host, platform: 'darwin', run: async file =>
    file.endsWith('ioreg') ? '<plist><array/></plist>' : file.endsWith('plutil') ? '[]' : '{}' });
  assert.deepEqual(result.devices, []); assert.deepEqual(result.warnings, []);
});

test('concurrent requests for distinct host identities cannot share a device namespace', async () => {
  const f = fakeRun(), read = createInventoryReader({ platform: 'darwin', run: f.run });
  const [a, b] = await Promise.all([read(host), read({ id: 'other-host', name: 'Other' })]);
  assert.equal(a.host.id, host.id); assert.equal(b.host.id, 'other-host');
  assert(b.devices.every(d => d.hostId === 'other-host'));
  assert.notEqual(a.devices[0].id, b.devices[0].id);
});

test('large OS inventories are capped and disclose truncation', async () => {
  const many = Array.from({ length: 140 }, (_, i) => usb('Device ' + i, i));
  const result = await inspectHardware({ host, platform: 'darwin', run: async file =>
    file.endsWith('ioreg') ? '<plist/>' : file.endsWith('plutil') ? JSON.stringify(many) : '{}' });
  assert.equal(result.devices.length, 128); assert.equal(result.truncated, true);
  assert.match(result.warnings[0], /128/);
});
