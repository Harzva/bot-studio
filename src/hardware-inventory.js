'use strict';

// Owner-facing inventory only. No serial opens, network discovery, pairing,
// device writes, credentials, or model tools. A snapshot is not authorization.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const crypto = require('node:crypto');
const os = require('node:os');
const runFile = promisify(execFile);
const MAX_DEVICES = 128;
const clean = value => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) : '';
const list = value => Array.isArray(value) ? value : [];
const key = parts => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const serialPath = value => typeof value === 'string' && /^\/dev\/cu\.[A-Za-z0-9._-]{1,120}$/.test(value);

function descendants(node, visitor, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 20) return;
  for (const child of list(node.IORegistryEntryChildren).slice(0, 512)) {
    if (child.IOObjectClass === 'IOUSBHostDevice') continue;
    visitor(child);
    descendants(child, visitor, depth + 1);
  }
}

function usbDevices(roots, hostId) {
  const found = new Map();
  let visited = 0;
  function visit(node, parentId = null, depth = 0) {
    if (!node || typeof node !== 'object' || ++visited > 10000 || depth > 24) return;
    if (node.IOObjectClass === 'IOUSBHostDevice') {
      const name = clean(node['USB Product Name'] || node.IORegistryEntryName) || 'USB 设备';
      const identity = node['USB Serial Number'] || node.locationID || node.IORegistryEntryID;
      const id = 'usb_' + key([hostId, node.idVendor, node.idProduct, identity, name]);
      const capabilities = new Set(), ports = new Set();
      descendants(node, child => {
        if (serialPath(child.IOCalloutDevice)) ports.add(child.IOCalloutDevice);
        if (child.PrimaryUsagePage === 1 && child.PrimaryUsage === 6) capabilities.add('keyboard');
        if (child.PrimaryUsagePage === 1 && child.PrimaryUsage === 2) capabilities.add('mouse');
      });
      if (ports.size) capabilities.add('serial');
      const item = {
        id, hostId, parentId, name, kind: /hub/i.test(name) ? 'hub' : ports.size ? 'serial' : 'usb',
        transport: 'usb', physicalConnector: null, connection: 'connected',
        capabilities: [...capabilities], serialPorts: [...ports], control: 'not-authorized',
        source: 'macos-ioreg', systemEndpoint: false
      };
      if (!found.has(id)) found.set(id, item);
      else if (parentId) found.get(id).parentId = parentId;
      parentId = id;
    }
    for (const child of list(node.IORegistryEntryChildren).slice(0, 512)) visit(child, parentId, depth + 1);
  }
  for (const root of list(roots).slice(0, 512)) visit(root);
  return [...found.values()];
}

function profileDevices(profile, hostId) {
  const devices = [];
  const add = item => devices.push({ hostId, parentId: null, physicalConnector: null,
    control: 'not-authorized', source: 'macos-system-profiler', capabilities: [], ...item });
  for (const gpu of list(profile.SPDisplaysDataType).slice(0, 32)) {
    for (const d of list(gpu.spdisplays_ndrvs).slice(0, 32)) {
      const name = clean(d._name) || '系统显示';
      // OS display endpoints may be virtual. Do not infer HDMI/USB-C or a
      // physical monitor from a display name, vendor or pixel dimensions.
      add({ id: 'display_' + key([hostId, d._spdisplays_displayID, name]), name,
        kind: 'display', transport: 'display', connection: d.spdisplays_online === 'spdisplays_yes' ? 'connected' : 'unknown',
        systemEndpoint: true, capabilities: ['display'] });
    }
  }
  for (const group of list(profile.SPAudioDataType).slice(0, 32)) {
    for (const d of list(group._items).slice(0, 128)) {
      const name = clean(d._name) || '音频设备', t = d.coreaudio_device_transport;
      const transport = ({ coreaudio_device_type_builtin: 'builtin', coreaudio_device_type_usb: 'usb',
        coreaudio_device_type_bluetooth: 'bluetooth', coreaudio_device_type_virtual: 'virtual' })[t] || 'unknown';
      add({ id: 'audio_' + key([hostId, name, t, d.coreaudio_device_input, d.coreaudio_device_output]),
        name, kind: 'audio', transport, connection: 'available', systemEndpoint: transport !== 'builtin',
        capabilities: [d.coreaudio_device_input && 'audio-input', d.coreaudio_device_output && 'audio-output'].filter(Boolean) });
    }
  }
  for (const group of list(profile.SPBluetoothDataType).slice(0, 16)) {
    for (const [field, state] of [['device_connected', 'connected'], ['device_not_connected', 'disconnected']]) {
      for (const entry of list(group[field]).slice(0, 128)) {
        for (const [rawName, d] of Object.entries(entry || {}).slice(0, 4)) {
          const name = clean(rawName) || '蓝牙设备';
          add({ id: 'bluetooth_' + key([hostId, d?.device_address || name]), name,
            kind: 'bluetooth', transport: 'bluetooth', connection: state, systemEndpoint: false });
        }
      }
    }
  }
  return devices;
}

function serialOwners(text, allowedPorts) {
  const owners = new Map();
  let command = '';
  for (const line of String(text).split('\n').slice(0, 2048)) {
    if (line.startsWith('p')) command = '';
    if (line.startsWith('c')) command = clean(line.slice(1));
    if (line.startsWith('n') && allowedPorts.has(line.slice(1))) owners.set(line.slice(1), command || '其他程序');
  }
  return owners;
}

async function command(file, args, input) {
  if (input === undefined) {
    return (await runFile(file, args, { encoding: 'utf8', timeout: 18000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  }
  // execFile has no shell and a fixed executable/arguments. plutil consumes
  // only the bounded plist returned by ioreg, never an arbitrary file path.
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function inspectHardware({ host, platform = process.platform, run = command, now = Date.now } = {}) {
  const h = { id: clean(host?.id) || 'local', name: clean(host?.name) || os.hostname(), platform };
  const result = { schema: 'openbot-hardware-inventory-v1', host: h, observedAt: now(),
    readOnly: true, devices: [], warnings: [], truncated: false };
  if (platform !== 'darwin') {
    result.warnings.push('当前本机设备枚举仅支持 macOS，其他节点尚未检查。');
    return result;
  }
  const sources = await Promise.allSettled([
    (async () => {
      const xml = await run('/usr/sbin/ioreg', ['-a', '-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0']);
      // plutil cannot encode binary data in JSON. These properties are not used
      // by inventory; retain structure and omit their contents before conversion.
      const safe = xml.replace(/<data>[\s\S]*?<\/data>/g, '<string></string>');
      return usbDevices(JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], safe)), h.id);
    })(),
    (async () => profileDevices(JSON.parse(await run('/usr/sbin/system_profiler',
      ['SPDisplaysDataType', 'SPAudioDataType', 'SPBluetoothDataType', '-json'])), h.id))()
  ]);
  sources.forEach((s, i) => {
    if (s.status === 'fulfilled') result.devices.push(...s.value);
    else result.warnings.push(i === 0 ? 'USB 清单暂时无法读取。' : '显示、音频或蓝牙清单暂时无法读取。');
  });
  result.truncated = result.devices.length > MAX_DEVICES;
  result.devices = result.devices.slice(0, MAX_DEVICES);
  const ports = new Set(result.devices.flatMap(d => d.serialPorts || []));
  if (ports.size) {
    try {
      let output;
      try { output = await run('/usr/sbin/lsof', ['-n', '-P', '-Fpcn', '--', ...ports]); }
      catch (e) {
        if (e.code === 1 && !e.stdout && !e.stderr) output = '';
        else throw e;
      }
      const owners = serialOwners(output, ports);
      for (const d of result.devices) if (d.serialPorts?.length) {
        d.access = d.serialPorts.some(p => owners.has(p)) ? 'busy' : 'not-opened';
        d.ownerPrograms = [...new Set(d.serialPorts.map(p => owners.get(p)).filter(Boolean))];
      }
    } catch (_) {
      result.warnings.push('串口占用状态暂时未知。');
      for (const d of result.devices) if (d.serialPorts?.length) d.access = 'unknown';
    }
  }
  // Ports contain hardware serial identifiers. Keep them in the collector only;
  // the UI/CLI get opaque IDs, connection and occupancy, not callable paths.
  for (const d of result.devices) delete d.serialPorts;
  if (result.truncated) result.warnings.push('设备较多，只显示前 128 项。');
  return result;
}

function createInventoryReader(options = {}) {
  let pending, previous, checkedAt = -Infinity;
  return function read(host) {
    if (pending) return pending.then(value => value.host.id === (host?.id || 'local') ? value : read(host));
    if (previous && Date.now() - checkedAt < 3000 && previous.host.id === host?.id) return Promise.resolve(previous);
    pending = inspectHardware({ ...options, host }).then(value => {
      previous = value; checkedAt = Date.now(); return value;
    }).finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { inspectHardware, createInventoryReader, usbDevices, profileDevices, serialOwners };
