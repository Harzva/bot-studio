'use strict';

// Streamable HTTP MCP client + USB ADB bootstrapper for official Mika
// (`com.wangzan101.mika`) and WeMika (`com.botstudio.wemika` / `.dev`).
// Uses Node's native http/https modules directly so ambient desktop proxies
// (e.g. Clash/ProxyBridge) never hijack loopback or LAN phone traffic.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const {
  isRfc1918Ipv4,
  isTailscaleCgnatIpv4,
  isPrivateOrTailscaleIpv4,
} = require('./mika-callback-ingress');

const DEFAULT_PACKAGES = Object.freeze([
  'com.botstudio.wemika',
  'com.wangzan101.mika',
  'com.wangzan101.mika.dev',
]);
const DEFAULT_REMOTE_PORT = 8765;
const DEFAULT_LOCAL_PORT = 8765;
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

function defaultDeviceLabel() {
  const host = String(os.hostname() || '').replace(/\.local$/i, '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
  return (host || 'bot-studio').slice(0, 48);
}

function sanitizeDeviceId(raw, fallback) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned || fallback || 'bot-studio';
}

function sanitizeCallerBot(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 64);
  return cleaned || null;
}

function cleanSyncText(raw, maxLen) {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, maxLen);
}

const SYNC_BATCH_STATUS_MAP = Object.freeze({
  queued: 'queued',
  starting: 'running',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  partial: 'partial',
  partial_failed: 'partial',
});

const SYNC_BATCH_ITEM_STATUSES = new Set([
  'queued',
  'starting',
  'running',
  'waiting_for_answer',
  'waiting_on_phone',
  'done',
  'failed',
  'cancelled',
  'skipped',
]);

const SYNC_BATCH_TRANSPORT_MAP = Object.freeze({
  usb: 'usb',
  network: 'network',
  http: 'network',
  wifi: 'network',
  lan: 'network',
  relay: 'relay',
  remote: 'remote',
});
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_WAIT_SECONDS = 50;
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SERIAL_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{8,512}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const RESERVED_EXTRA_HEADERS = new Set([
  'authorization',
  'content-type',
  'accept',
  'content-length',
  'host',
]);
const BLOCKED_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeExtraHeaders(extraHeaders) {
  const out = {};
  if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) {
    return out;
  }
  const keyByLower = new Map();
  for (const [rawKey, rawVal] of Object.entries(extraHeaders)) {
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || BLOCKED_HEADER_KEYS.has(lower) || RESERVED_EXTRA_HEADERS.has(lower) || !HEADER_NAME_RE.test(key)) {
      continue;
    }
    const value = rawVal.trim();
    if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) continue;
    const prevKey = keyByLower.get(lower);
    if (prevKey && prevKey !== key) delete out[prevKey];
    keyByLower.set(lower, key);
    out[key] = value;
  }
  return out;
}

function mikaError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function redactSecret(text, secret) {
  const raw = String(text ?? '');
  if (!secret || typeof secret !== 'string' || secret.length < 4) return raw;
  return raw.split(secret).join('[REDACTED]');
}

function validatePackageName(pkg) {
  if (typeof pkg !== 'string' || !PACKAGE_RE.test(pkg.trim())) {
    throw mikaError('MIKA_INVALID_PACKAGE', '无效的 Android 包名。');
  }
  return pkg.trim();
}

function validateSerial(serial) {
  if (typeof serial !== 'string' || !SERIAL_RE.test(serial.trim())) {
    throw mikaError('MIKA_INVALID_SERIAL', '无效的 Android 设备序列号。');
  }
  return serial.trim();
}

function validateToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token.trim())) {
    throw mikaError('MIKA_INVALID_TOKEN', 'Mika 访问令牌缺失或格式无效。');
  }
  return token.trim();
}

function validateMcpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw mikaError('MIKA_INVALID_URL', 'Mika MCP 地址格式无效。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw mikaError('MIKA_INVALID_URL', 'Mika MCP 地址仅支持 http 或 https。');
  }
  if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = '/mcp';
  return parsed.toString();
}

function findAdbBinary(env = process.env) {
  const candidates = [];
  if (env.ADB_PATH) candidates.push(env.ADB_PATH);
  if (env.ANDROID_HOME) candidates.push(path.join(env.ANDROID_HOME, 'platform-tools', 'adb'));
  if (env.ANDROID_SDK_ROOT) candidates.push(path.join(env.ANDROID_SDK_ROOT, 'platform-tools', 'adb'));
  const home = os.homedir();
  candidates.push(
    '/Volumes/SanDisk/Toolchains/Android/sdk/platform-tools/adb',
    path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
    '/usr/bin/adb',
  );
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'adb'));
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch (_) {}
  }
  throw mikaError('MIKA_ADB_NOT_FOUND', '未找到 adb，请先安装 Android platform-tools 或设置 ADB_PATH。');
}

function execAdb(args, { adbPath, timeoutMs = 20000, signal, execFileImpl = execFile } = {}) {
  const bin = adbPath || findAdbBinary();
  return new Promise((resolve, reject) => {
    const child = execFileImpl(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    }, (error, stdout, stderr) => {
      if (error) {
        if (error.name === 'AbortError' || signal?.aborted) {
          return reject(mikaError('MIKA_ABORTED', 'ADB 操作已取消。'));
        }
        const detail = String(stderr || stdout || error.message || '').trim().slice(0, 400);
        return reject(mikaError('MIKA_ADB_FAILED', detail || 'ADB 命令执行失败。', { stdout, stderr }));
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    child?.on?.('error', () => {});
  });
}

function parseAdbDevices(output) {
  const rows = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) meta[token.slice(0, idx)] = token.slice(idx + 1);
    }
    rows.push({
      serial,
      state,
      model: meta.model ? meta.model.replace(/_/g, ' ') : serial,
      product: meta.product || '',
      device: meta.device || '',
      transport: meta.usb ? 'usb' : (/:\d+$/.test(serial) ? 'tcp' : 'usb'),
    });
  }
  return rows;
}

async function listUsbDevices(options = {}) {
  const { stdout } = await execAdb(['devices', '-l'], options);
  return parseAdbDevices(stdout);
}

function parseInstalledPackages(stdout) {
  const installed = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^package:/, '').trim();
    if (cleaned && PACKAGE_RE.test(cleaned)) {
      installed.add(cleaned);
    }
  }
  return installed;
}

async function detectMikaPackages(serial, options = {}) {
  const s = validateSerial(serial);
  let installed = new Set();
  try {
    const primary = await execAdb(['-s', s, 'shell', 'pm', 'list', 'packages', '--user', '0'], options);
    installed = parseInstalledPackages(primary.stdout);
  } catch (err) {
    if (err?.code === 'MIKA_ABORTED' || options?.signal?.aborted) throw err;
  }
  if (installed.size === 0) {
    const fallback = await execAdb(['-s', s, 'shell', 'pm', 'list', 'packages'], options);
    installed = parseInstalledPackages(fallback.stdout);
  }
  const preferred = Array.isArray(options.preferredPackages) && options.preferredPackages.length
    ? options.preferredPackages
    : DEFAULT_PACKAGES;
  const matched = preferred.filter(pkg => installed.has(pkg));
  for (const pkg of installed) {
    if (!matched.includes(pkg) && /(?:^|\.)(?:mika|wemika)(?:\.|$)/i.test(pkg)) {
      matched.push(pkg);
    }
  }
  return matched;
}

function parseDeviceLanAddresses(output) {
  const buckets = [[], [], [], []];
  const seen = new Set();
  let currentIface = '';
  let skipInterface = false;

  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const headerMatch = /^\d+:\s+([^:@\s]+)(?:@[^:\s]+)?:\s+<([^>]*)>/.exec(rawLine.trim());
    if (headerMatch) {
      currentIface = headerMatch[1];
      const flags = headerMatch[2].split(',').map(f => f.trim().toUpperCase());
      skipInterface = currentIface === 'lo' || flags.includes('LOOPBACK');
      continue;
    }
    if (skipInterface) continue;
    const inetMatch = /^\s*inet\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d{1,2})?\b(.*)$/.exec(rawLine);
    if (!inetMatch) continue;
    const ip = inetMatch[1];
    const rest = inetMatch[2] || '';
    if (/\bscope\s+(?:host|link)\b/i.test(rest)) continue;
    if (!isPrivateOrTailscaleIpv4(ip)) continue;
    if (seen.has(ip)) continue;
    seen.add(ip);

    const isCellularOrDummy = /^(?:rmnet|v4-rmnet|r_rmnet|ccmni|wwan|pdp|dummy)/i.test(currentIface);
    const isWifiOrWired = /^(?:wlan|eth|en|swlan|ap|rndis|usb)/i.test(currentIface);
    const isVpn = /^(?:tun|utun|tailscale|wg)/i.test(currentIface);

    if (isCellularOrDummy) {
      buckets[3].push(ip);
    } else if (isWifiOrWired && isRfc1918Ipv4(ip)) {
      buckets[0].push(ip);
    } else if (!isVpn && isRfc1918Ipv4(ip)) {
      buckets[1].push(ip);
    } else if (isVpn || isTailscaleCgnatIpv4(ip)) {
      buckets[2].push(ip);
    } else {
      buckets[1].push(ip);
    }
  }
  return [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
}

async function getDeviceLanAddresses(serial, options = {}) {
  const s = validateSerial(serial);
  const { stdout } = await execAdb(['-s', s, 'shell', 'ip', '-4', 'addr', 'show'], options);
  return parseDeviceLanAddresses(stdout);
}

function parseUsbConnectionInfo(raw) {
  let data;
  try {
    data = JSON.parse(String(raw || '').trim());
  } catch (_) {
    return null;
  }
  if (!data || typeof data !== 'object' || typeof data.token !== 'string' || !TOKEN_RE.test(data.token)) {
    return null;
  }
  const port = Number.isInteger(data.port) && data.port > 0 && data.port <= 65535
    ? data.port
    : DEFAULT_REMOTE_PORT;
  return {
    apiVersion: data.api_version || null,
    apiUrl: typeof data.api_url === 'string' ? data.api_url : null,
    url: typeof data.url === 'string' ? data.url : `http://127.0.0.1:${port}/mcp`,
    token: data.token,
    port,
    boot: data.boot != null ? String(data.boot) : null,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(mikaError('MIKA_ABORTED', '操作已取消。'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(mikaError('MIKA_ABORTED', '操作已取消。'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function probeLocalMagpiePort(port = 3425, { timeoutMs = 800, transportImpl = http } = {}) {
  return new Promise(resolve => {
    const req = transportImpl.request({
      hostname: '127.0.0.1',
      port,
      path: '/v1/models',
      method: 'GET',
      agent: false,
      timeout: timeoutMs,
    }, res => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function ensureUsbConnection({
  serial,
  packageName,
  localPort = null,
  magpieRelayPort = 'auto',
  adbPath,
  signal,
  execFileImpl = execFile,
  probeMagpie = probeLocalMagpiePort,
  preferredPackages,
} = {}) {
  const adbOpts = { adbPath, signal, execFileImpl };
  const devices = await listUsbDevices(adbOpts);
  const readyDevices = devices.filter(d => d.state === 'device');
  if (!readyDevices.length) {
    throw mikaError('MIKA_USB_NO_DEVICE', '未检测到已授权的 Android USB 设备，请插线并开启 USB 调试。');
  }
  let targetDevice;
  if (serial) {
    const wanted = validateSerial(serial);
    targetDevice = readyDevices.find(d => d.serial === wanted);
    if (!targetDevice) {
      throw mikaError('MIKA_USB_DEVICE_OFFLINE', `未检测到已连接的手机设备 ${wanted}。`);
    }
  } else {
    if (readyDevices.length > 1) {
      throw mikaError(
        'MIKA_USB_MULTIPLE_DEVICES',
        `检测到多台 Android 设备（${readyDevices.map(d => d.serial).join(', ')}），请指定目标 serial。`
      );
    }
    targetDevice = readyDevices[0];
  }

  let pkg;
  if (packageName) {
    pkg = validatePackageName(packageName);
  } else {
    const installed = await detectMikaPackages(targetDevice.serial, { ...adbOpts, preferredPackages });
    if (!installed.length) {
      throw mikaError('MIKA_NOT_INSTALLED', `手机 ${targetDevice.model} 未安装 Mika 或 WeMika。`);
    }
    pkg = installed[0];
  }

  const filesDir = `/sdcard/Android/data/${pkg}/files`;
  const infoPath = `${filesDir}/mcp-usb.json`;
  const connectScript = `${filesDir}/connect-computer.sh`;

  const readBootCount = async () => {
    try {
      const { stdout } = await execAdb(['-s', targetDevice.serial, 'shell', 'settings', 'get', 'global', 'boot_count'], adbOpts);
      const val = stdout.trim();
      return /^\d+$/.test(val) ? val : null;
    } catch (_) {
      return null;
    }
  };

  const readUsbInfo = async () => {
    try {
      const { stdout } = await execAdb(['-s', targetDevice.serial, 'shell', 'cat', infoPath], adbOpts);
      return parseUsbConnectionInfo(stdout);
    } catch (_) {
      return null;
    }
  };

  const bootCount = await readBootCount();
  let info = await readUsbInfo();
  const isFresh = info && (!bootCount || !info.boot || info.boot === bootCount);

  if (!isFresh) {
    const runConnect = async () => {
      try {
        await execAdb(['-s', targetDevice.serial, 'shell', 'sh', connectScript], { ...adbOpts, timeoutMs: 25000 });
        return await readUsbInfo();
      } catch (_) {
        return null;
      }
    };

    info = await runConnect();
    // MIUI and several OEM Android ROMs reject `am start-foreground-service`
    // with "Error: Not found; no service started" when the app process is cold.
    // Launching the main activity once wakes the process so McpService can start.
    if (!info || (bootCount && info.boot && info.boot !== bootCount)) {
      await execAdb(
        ['-s', targetDevice.serial, 'shell', 'am', 'start', '-n', `${pkg}/com.wangzan101.mika.ui.MainActivity`],
        { ...adbOpts, timeoutMs: 12000 }
      ).catch(async () => {
        await execAdb(['-s', targetDevice.serial, 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], {
          ...adbOpts,
          timeoutMs: 12000,
        }).catch(() => {});
      });
      await sleep(1600, signal);
      info = await runConnect();
      if (!info) {
        // Fallback: direct start-foreground-service if connect-computer.sh was not yet written.
        await execAdb([
          '-s', targetDevice.serial, 'shell',
          'am', 'start-foreground-service',
          '-n', `${pkg}/com.wangzan101.mika.mcp.McpService`,
          '-a', 'com.wangzan101.mika.mcp.USB_ON',
        ], { ...adbOpts, timeoutMs: 12000 }).catch(() => {});
        for (let attempt = 0; attempt < 8; attempt++) {
          await sleep(600, signal);
          info = await readUsbInfo();
          if (info && (!bootCount || !info.boot || info.boot === bootCount)) break;
        }
      }
    }
  }

  if (!info) {
    throw mikaError(
      'MIKA_USB_START_FAILED',
      `未能启动手机端 ${pkg} 的 USB MCP 服务，请先在手机上打开一次应用并保持解锁后重试。`
    );
  }

  const bindPort = Number.isInteger(localPort) && localPort > 0 && localPort <= 65535 ? localPort : info.port;
  await execAdb(['-s', targetDevice.serial, 'forward', `tcp:${bindPort}`, `tcp:${info.port}`], adbOpts);

  let magpieRelayActive = false;
  let resolvedMagpiePort = null;
  if (magpieRelayPort === 'auto') {
    const autoPort = 3425;
    if (await probeMagpie(autoPort)) resolvedMagpiePort = autoPort;
  } else if (Number.isInteger(magpieRelayPort) && magpieRelayPort > 0 && magpieRelayPort <= 65535) {
    resolvedMagpiePort = magpieRelayPort;
  }
  if (resolvedMagpiePort) {
    await execAdb(['-s', targetDevice.serial, 'reverse', `tcp:${resolvedMagpiePort}`, `tcp:${resolvedMagpiePort}`], adbOpts);
    magpieRelayActive = true;
  }

  return {
    transport: 'usb',
    serial: targetDevice.serial,
    model: targetDevice.model,
    packageName: pkg,
    url: `http://127.0.0.1:${bindPort}/mcp`,
    apiUrl: `http://127.0.0.1:${bindPort}/api/v1`,
    token: info.token,
    localPort: bindPort,
    remotePort: info.port,
    boot: info.boot,
    magpieRelayPort: magpieRelayActive ? resolvedMagpiePort : null,
  };
}

/**
 * Best-effort USB self-healing for WeMika/Mika helper via ADB usb-start.sh.
 * Always fails soft and returns `{ healed: false, serial: null, reason }` on errors.
 */
async function healUsbHelper({
  serial,
  packageName = 'com.botstudio.wemika',
  adbPath,
  execAdbImpl = execAdb,
  execFileImpl = execFile,
  signal,
} = {}) {
  if (signal?.aborted) {
    return { healed: false, serial: null, reason: 'aborted' };
  }
  const rawPkg = packageName === undefined || packageName === null || packageName === ''
    ? 'com.botstudio.wemika'
    : packageName;
  if (typeof rawPkg !== 'string' || !PACKAGE_RE.test(rawPkg.trim())) {
    return { healed: false, serial: null, reason: 'invalid_package' };
  }
  const pkg = rawPkg.trim();

  let requestedSerial = null;
  if (serial !== undefined && serial !== null && String(serial).trim() !== '') {
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial.trim())) {
      return { healed: false, serial: null, reason: 'invalid_serial' };
    }
    requestedSerial = serial.trim();
  }

  const runAdb = typeof execAdbImpl === 'function' ? execAdbImpl : execAdb;
  const adbOpts = { adbPath, signal, execFileImpl };

  try {
    const { stdout: devOut } = await runAdb(['devices'], adbOpts);
    const online = parseAdbDevices(devOut).filter(
      d => d.state === 'device' && SERIAL_RE.test(d.serial)
    );

    const hasPackage = async targetSerial => {
      try {
        const res = await runAdb(['-s', targetSerial, 'shell', 'pm', 'path', pkg], adbOpts);
        return String(res?.stdout || '').includes('package:');
      } catch (_) {
        return false;
      }
    };

    let targetSerial = null;
    if (requestedSerial) {
      const matched = online.find(d => d.serial === requestedSerial);
      if (!matched) {
        return { healed: false, serial: null, reason: 'device_not_online' };
      }
      if (!(await hasPackage(matched.serial))) {
        return { healed: false, serial: null, reason: 'package_not_installed' };
      }
      targetSerial = matched.serial;
    } else {
      if (online.length === 0) {
        return { healed: false, serial: null, reason: 'no_usb_device' };
      }
      const usbOnly = online.filter(d => !/:\d+$/.test(d.serial));
      const candidates = usbOnly.length > 0 ? usbOnly : online;
      for (const dev of candidates) {
        if (await hasPackage(dev.serial)) {
          targetSerial = dev.serial;
          break;
        }
      }
      if (!targetSerial) {
        return { healed: false, serial: null, reason: 'package_not_installed' };
      }
    }

    const scriptPath = `/sdcard/Android/data/${pkg}/files/usb-start.sh`;
    await runAdb(['-s', targetSerial, 'shell', 'sh', scriptPath], {
      ...adbOpts,
      timeoutMs: 25000,
    });
    return { healed: true, serial: targetSerial };
  } catch (err) {
    return {
      healed: false,
      serial: null,
      reason: err?.message || err?.code || 'heal_failed',
    };
  }
}

function directHttpPost(urlString, { headers, body, timeoutMs = 60000, signal, transportImpl } = {}) {
  const parsed = new URL(urlString);
  const mod = transportImpl || (parsed.protocol === 'https:' ? https : http);
  const payload = Buffer.from(body, 'utf8');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(mikaError('MIKA_ABORTED', 'Mika 请求已取消。'));
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': String(payload.length),
      },
      agent: false,
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy(mikaError('MIKA_RESPONSE_TOO_LARGE', 'Mika 响应超过安全体积限制。'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        cleanup();
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    const onAbort = () => {
      req.destroy(mikaError('MIKA_ABORTED', 'Mika 请求已取消。'));
    };
    const timer = setTimeout(() => {
      req.destroy(mikaError('MIKA_HTTP_TIMEOUT', `连接 Mika 超时（${Math.round(timeoutMs / 1000)}s）。`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', err => {
      cleanup();
      if (err && err.code && String(err.code).startsWith('MIKA_')) return reject(err);
      const netCode = err?.code || 'NETWORK';
      reject(mikaError('MIKA_NETWORK_ERROR', `无法连接到 Mika（${netCode}）。`, { causeCode: netCode }));
    });
    req.write(payload);
    req.end();
  });
}

class MikaMcpClient {
  constructor({
    url,
    token,
    extraHeaders,
    clientName = 'bot-studio',
    clientVersion = '1.0.35',
    deviceName,
    deviceId,
    callerBot,
    protocolVersion = DEFAULT_PROTOCOL_VERSION,
    onReconnect,
    requestImpl = directHttpPost,
  } = {}) {
    this.url = validateMcpUrl(url);
    this.token = validateToken(token);
    this.extraHeaders = sanitizeExtraHeaders(extraHeaders);
    this.clientName = String(clientName || 'bot-studio').slice(0, 64);
    this.clientVersion = String(clientVersion || '1.0.0').slice(0, 32);
    const resolvedName = String(deviceName ?? defaultDeviceLabel()).replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 48) || 'bot-studio';
    this.deviceName = resolvedName;
    this.deviceId = sanitizeDeviceId(deviceId ?? resolvedName, 'bot-studio');
    this.asciiClientHeader = /^[\x20-\x7E]+$/.test(resolvedName) ? resolvedName : this.deviceId;
    this.callerBot = sanitizeCallerBot(callerBot);
    this.protocolVersion = protocolVersion;
    this.onReconnect = typeof onReconnect === 'function' ? onReconnect : null;
    this.requestImpl = requestImpl;
    this._nextId = 1;
    this._serverInfo = null;
    this._tools = null;
  }

  _redact(text) {
    let out = redactSecret(text, this.token);
    for (const val of Object.values(this.extraHeaders)) {
      out = redactSecret(out, val);
      const bare = val.replace(/^Bearer\s+/i, '');
      if (bare !== val) out = redactSecret(out, bare);
    }
    return out;
  }

  get serverInfo() {
    return this._serverInfo;
  }

  get tools() {
    return this._tools;
  }

  async rpc(method, params = {}, { timeoutMs = 30000, signal, allowReconnect = false, callerBot } = {}) {
    const effectiveCallerBot = callerBot !== undefined ? sanitizeCallerBot(callerBot) : this.callerBot;
    const sendOnce = async () => {
      const id = this._nextId++;
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      let response;
      try {
        response = await this.requestImpl(this.url, {
          headers: {
            'X-Mika-Client': this.asciiClientHeader,
            'X-Mika-Device-Name': encodeURIComponent(this.deviceName),
            'X-Mika-Device-Id': this.deviceId,
            ...this.extraHeaders,
            ...(effectiveCallerBot ? { 'X-Mika-Caller-Bot': encodeURIComponent(effectiveCallerBot) } : {}),
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: payload,
          timeoutMs,
          signal,
        });
      } catch (err) {
        throw mikaError(
          err?.code || 'MIKA_NETWORK_ERROR',
          this._redact(err?.message || '连接 Mika 失败。'),
          { causeCode: err?.causeCode }
        );
      }

      if (response.statusCode === 401 || response.statusCode === 403) {
        throw mikaError('MIKA_AUTH_FAILED', 'Mika 访问令牌无效或已过期，请重新连接手机。', { httpStatus: response.statusCode });
      }
      if (response.statusCode === 429) {
        throw mikaError('MIKA_RATE_LIMITED', 'Mika 鉴权失败次数过多，请等待 1 分钟后重试。', { httpStatus: 429 });
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw mikaError(
          'MIKA_HTTP_ERROR',
          `Mika 返回异常状态码 HTTP ${response.statusCode}。`,
          { httpStatus: response.statusCode }
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(response.body);
      } catch (_) {
        throw mikaError('MIKA_PROTOCOL_ERROR', 'Mika 返回了无效的 JSON 响应。');
      }
      if (!parsed || typeof parsed !== 'object') {
        throw mikaError('MIKA_PROTOCOL_ERROR', 'Mika JSON-RPC 响应结构无效。');
      }
      if (parsed.error) {
        const msg = this._redact(parsed.error.message || 'Mika RPC 调用失败。');
        throw mikaError('MIKA_RPC_ERROR', msg, { rpcCode: parsed.error.code, rpcData: parsed.error.data });
      }
      return parsed.result;
    };

    try {
      return await sendOnce();
    } catch (err) {
      if (allowReconnect && this.onReconnect && err?.code === 'MIKA_NETWORK_ERROR' && !signal?.aborted) {
        const refreshed = await this.onReconnect({ signal });
        if (refreshed?.url) this.url = validateMcpUrl(refreshed.url);
        if (refreshed?.token) this.token = validateToken(refreshed.token);
        if (refreshed?.extraHeaders !== undefined) this.extraHeaders = sanitizeExtraHeaders(refreshed.extraHeaders);
        return sendOnce();
      }
      throw err;
    }
  }

  async initialize({ signal, timeoutMs = 15000 } = {}) {
    const result = await this.rpc('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: this.clientName, version: this.clientVersion },
    }, { signal, timeoutMs, allowReconnect: true });
    this._serverInfo = result?.serverInfo || null;
    return result;
  }

  async listTools({ signal, timeoutMs = 15000 } = {}) {
    const result = await this.rpc('tools/list', {}, { signal, timeoutMs, allowReconnect: true });
    const list = Array.isArray(result?.tools) ? result.tools : [];
    this._tools = list;
    return list;
  }

  hasTool(name) {
    return Array.isArray(this._tools) && this._tools.some(t => t.name === name);
  }

  async callTool(name, args = {}, { signal, timeoutMs = 30000, allowReconnect = false, callerBot } = {}) {
    const result = await this.rpc('tools/call', { name, arguments: args }, { signal, timeoutMs, allowReconnect, callerBot });
    const textContent = Array.isArray(result?.content)
      ? result.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n')
      : '';
    if (result?.isError) {
      throw mikaError('MIKA_TOOL_ERROR', this._redact(textContent || `Mika 工具 ${name} 执行失败。`), {
        toolName: name,
      });
    }
    if (result?.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent;
    }
    if (textContent) {
      try {
        const decoded = JSON.parse(textContent);
        if (decoded && typeof decoded === 'object') return decoded;
      } catch (_) {}
      return { text: textContent };
    }
    return {};
  }

  async runTask({ goal, conversation, requestId, callerBot } = {}, options = {}) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw mikaError('MIKA_INVALID_GOAL', '任务目标不能为空。');
    const args = { goal: cleanGoal };
    if (conversation) args.conversation = String(conversation);
    if (requestId) args.request_id = String(requestId).toLowerCase();
    const effectiveCallerBot = options.callerBot !== undefined ? options.callerBot : callerBot;
    // Never auto-retry runTask on unknown network errors without checking status first;
    // idempotent recovery is handled explicitly by MikaMcpHost using request_id.
    return this.callTool('mika_run_task', args, {
      timeoutMs: 30000,
      ...options,
      ...(effectiveCallerBot !== undefined ? { callerBot: effectiveCallerBot } : {}),
      allowReconnect: false,
    });
  }

  async taskStatus(taskId, options = {}) {
    return this.callTool('mika_task_status', { task_id: String(taskId) }, { timeoutMs: 20000, ...options, allowReconnect: true });
  }

  async waitTask(taskId, { timeoutSeconds = 25, signal, callerBot } = {}) {
    const clamped = Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.floor(Number(timeoutSeconds) || 25)));
    return this.callTool(
      'mika_wait_task',
      { task_id: String(taskId), timeout_s: clamped },
      { signal, timeoutMs: (clamped + 15) * 1000, allowReconnect: true, ...(callerBot !== undefined ? { callerBot } : {}) }
    );
  }

  async syncBatch(snapshot, { signal, callerBot } = {}) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw mikaError('MIKA_INVALID_BATCH', '批量任务快照必须是对象。');
    }
    const batchId = cleanSyncText(snapshot.batchId ?? snapshot.batch_id, 128);
    if (!batchId) {
      throw mikaError('MIKA_INVALID_BATCH', 'batch_id 不能为空。');
    }
    const rawMode = cleanSyncText(snapshot.mode, 16).toLowerCase();
    const mode = !rawMode ? 'serial' : (rawMode === 'serial' || rawMode === 'parallel' ? rawMode : null);
    if (!mode) {
      throw mikaError('MIKA_INVALID_BATCH', `无效的批量执行模式：${snapshot.mode}`);
    }
    const rawStatus = cleanSyncText(snapshot.status, 32).toLowerCase();
    const status = SYNC_BATCH_STATUS_MAP[rawStatus];
    if (!status) {
      throw mikaError('MIKA_INVALID_BATCH', `无效的批量任务状态：${snapshot.status}`);
    }
    if (snapshot.items !== undefined && !Array.isArray(snapshot.items)) {
      throw mikaError('MIKA_INVALID_BATCH', 'items 必须是数组。');
    }
    const rawItems = Array.isArray(snapshot.items) ? snapshot.items : [];
    if (rawItems.length > 20) {
      throw mikaError('MIKA_INVALID_BATCH', 'items 最多支持 20 条任务。');
    }

    const title = cleanSyncText(snapshot.title, 160);
    const callerBotId = cleanSyncText(snapshot.callerBotId ?? snapshot.caller_bot_id, 80);
    const callerBotName = cleanSyncText(snapshot.callerBotName ?? snapshot.caller_bot_name, 80);
    const deviceName = cleanSyncText(snapshot.deviceName ?? snapshot.device_name ?? this.deviceName, 64);
    const deviceId = cleanSyncText(snapshot.deviceId ?? snapshot.device_id ?? this.deviceId, 64);
    const rawTransport = cleanSyncText(snapshot.transport, 32).toLowerCase();
    const transport = rawTransport ? (SYNC_BATCH_TRANSPORT_MAP[rawTransport] || 'remote') : '';
    const now = Date.now();
    const rawCreated = snapshot.createdAtMs ?? snapshot.created_at_ms ?? snapshot.createdAt;
    const rawUpdated = snapshot.updatedAtMs ?? snapshot.updated_at_ms ?? snapshot.updatedAt;
    const createdAtMs = rawCreated !== undefined && rawCreated !== null && Number.isFinite(Number(rawCreated)) && Number(rawCreated) >= 0
      ? Math.floor(Number(rawCreated))
      : now;
    const updatedAtMs = rawUpdated !== undefined && rawUpdated !== null && Number.isFinite(Number(rawUpdated)) && Number(rawUpdated) >= 0
      ? Math.floor(Number(rawUpdated))
      : now;

    const items = rawItems.map((it, i) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        throw mikaError('MIKA_INVALID_BATCH', `第 ${i + 1} 条批量任务项格式无效。`);
      }
      const itemId = cleanSyncText(it.id, 64) || `item_${i + 1}`;
      const itemIndex = Number.isInteger(it.index) && it.index >= 0 ? it.index : i;
      const itemTitle = cleanSyncText(it.title, 120);
      const rawGoal = it.goal != null ? String(it.goal).replace(/\u0000/g, '').trim().slice(0, 8000) : '';
      const goal = rawGoal || itemTitle;
      if (!goal) {
        throw mikaError('MIKA_INVALID_BATCH', `第 ${i + 1} 条批量任务项缺少 goal。`);
      }
      const rawItemStatus = cleanSyncText(it.status, 32).toLowerCase() || 'queued';
      const itemStatus = rawItemStatus === 'canceled' ? 'cancelled' : rawItemStatus;
      if (!SYNC_BATCH_ITEM_STATUSES.has(itemStatus)) {
        throw mikaError('MIKA_INVALID_BATCH', `第 ${i + 1} 条批量任务项状态无效：${it.status}`);
      }
      const taskId = cleanSyncText(it.taskId ?? it.task_id, 128);
      const conversationId = cleanSyncText(it.conversationId ?? it.conversation_id, 128);
      const answer = it.answer != null ? String(it.answer).replace(/\u0000/g, '').trim().slice(0, 2000) : '';
      const reason = it.reason != null ? String(it.reason).replace(/\u0000/g, '').trim().slice(0, 1000) : '';
      const question = it.question != null ? String(it.question).replace(/\u0000/g, '').trim().slice(0, 1000) : '';
      const waitingFor = cleanSyncText(it.waitingFor ?? it.waiting_for, 80);
      return {
        id: itemId,
        index: itemIndex,
        title: itemTitle,
        goal,
        status: itemStatus,
        ...(taskId ? { task_id: taskId } : {}),
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(answer ? { answer } : {}),
        ...(reason ? { reason } : {}),
        ...(question ? { question } : {}),
        ...(waitingFor ? { waiting_for: waitingFor } : {}),
      };
    });

    const args = {
      batch_id: batchId,
      title,
      mode,
      status,
      ...(callerBotId ? { caller_bot_id: callerBotId } : {}),
      ...(callerBotName ? { caller_bot_name: callerBotName } : {}),
      ...(deviceName ? { device_name: deviceName } : {}),
      ...(deviceId ? { device_id: deviceId } : {}),
      ...(transport ? { transport } : {}),
      created_at_ms: createdAtMs,
      updated_at_ms: updatedAtMs,
      items,
    };
    const effectiveCallerBot = callerBot !== undefined ? callerBot : (callerBotName || callerBotId || undefined);
    return this.callTool('wemika_sync_batch', args, {
      timeoutMs: 15000,
      signal,
      allowReconnect: true,
      ...(effectiveCallerBot ? { callerBot: effectiveCallerBot } : {}),
    });
  }

  async answerTask(taskId, text, options = {}) {
    return this.callTool('mika_answer', { task_id: String(taskId), text: String(text || '') }, { timeoutMs: 20000, ...options, allowReconnect: true });
  }

  async steerTask(taskId, text, options = {}) {
    return this.callTool('mika_steer_task', { task_id: String(taskId), text: String(text || '') }, { timeoutMs: 20000, ...options, allowReconnect: false });
  }

  async cancelTask(taskId, options = {}) {
    return this.callTool('mika_cancel_task', { task_id: String(taskId) }, { timeoutMs: 20000, ...options, allowReconnect: true });
  }

  async listTasks(limit = 10, options = {}) {
    const clamped = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
    return this.callTool('mika_list_tasks', { limit: clamped }, { timeoutMs: 20000, ...options, allowReconnect: true });
  }

  async deviceState(options = {}) {
    return this.callTool('mika_device_state', {}, { timeoutMs: 15000, ...options, allowReconnect: true });
  }

  async wakeDevice(options = {}) {
    return this.callTool('mika_wake_device', {}, { timeoutMs: 15000, ...options, allowReconnect: true });
  }

  async unlockDevice(options = {}) {
    return this.callTool('mika_unlock_device', {}, { timeoutMs: 20000, ...options, allowReconnect: true });
  }
}

function generateRequestId() {
  return crypto.randomUUID().toLowerCase();
}

module.exports = {
  DEFAULT_PACKAGES,
  DEFAULT_LOCAL_PORT,
  DEFAULT_REMOTE_PORT,
  DEFAULT_PROTOCOL_VERSION,
  MikaMcpClient,
  mikaError,
  redactSecret,
  sanitizeCallerBot,
  sanitizeExtraHeaders,
  validatePackageName,
  validateSerial,
  validateToken,
  validateMcpUrl,
  findAdbBinary,
  execAdb,
  parseAdbDevices,
  listUsbDevices,
  detectMikaPackages,
  parseDeviceLanAddresses,
  getDeviceLanAddresses,
  parseUsbConnectionInfo,
  ensureUsbConnection,
  healUsbHelper,
  probeLocalMagpiePort,
  directHttpPost,
  generateRequestId,
};
