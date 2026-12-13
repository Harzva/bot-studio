'use strict';
// All subprocess arguments are fixed host operations; no model-provided shell or serial.
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const installedPython = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'OpenBot Hardware', 'android', 'venv', 'bin', 'python3');
const fail = message => { throw Object.assign(new Error(message), { code: 'ANDROID_DRIVER' }); };
function run(file, args, { input, binary = false, timeout = 20000, signal, drainOnAbort = false } = {}) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Android operation cancelled before dispatch'), { code: 'ANDROID_DRIVER' }));
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [], err = []; let size = 0, failure;
    const cancel = () => { failure = new Error('Android operation cancelled; result unknown'); if (!drainOnAbort) child.kill('SIGKILL'); };
    signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    const timer = setTimeout(() => { failure = Object.assign(new Error('Android operation timed out; physical result unknown'), { unknownPhysicalState: drainOnAbort }); child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', b => { size += b.length; if (size > 24 * 1024 * 1024) { failure = Object.assign(new Error('Android output exceeded limit'), { unknownPhysicalState: drainOnAbort }); child.kill('SIGKILL'); } else out.push(b); });
    child.stderr.on('data', b => { if (err.reduce((n, x) => n + x.length, 0) < 8192) err.push(b); });
    child.on('error', e => { failure = e; });
    // Resolve only on close: a cancelled/timed-out operation keeps the host lock until drained.
    child.on('close', code => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); if (failure || code) reject(Object.assign(failure || new Error('Android command failed: ' + Buffer.concat(err).toString().slice(-600)), { code: 'ANDROID_DRIVER' })); else resolve(binary ? Buffer.concat(out) : Buffer.concat(out).toString('utf8')); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
const decode = s => s.replace(/&(?:quot|apos|lt|gt|amp);|&#(?:x[\da-f]+|\d+);/gi, x => ({ '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }[x] || String.fromCodePoint(x[2] === 'x' ? parseInt(x.slice(3, -1), 16) : Number(x.slice(2, -1)))));
function parseTree(xml) {
  const elements = []; const stack = [];
  for (const match of xml.matchAll(/<node\b([^>]*?)(\/?)>|<\/node>/g)) {
    if (match[0] === '</node>') { stack.pop(); continue; }
    const a = {}; for (const m of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[m[1]] = decode(m[2]);
    const b = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(a.bounds || '');
    if (!b) fail('Invalid Android tree bounds');
    const index = elements.length;
    elements.push({ text: (a.text || '').slice(0, 2000), description: (a['content-desc'] || '').slice(0, 2000), resourceId: a['resource-id'] || '', packageName: a.package || '', className: a.class || '', bounds: b.slice(1).map(Number), clickable: a.clickable === 'true', editable: /(?:EditText|AutoCompleteTextView|MultiAutoCompleteTextView)$/.test(a.class || ''), scrollable: a.scrollable === 'true', enabled: a.enabled === 'true', password: a.password === 'true', parentIndex: stack.length ? stack[stack.length - 1] : null });
    if (!match[2]) stack.push(index);
    if (elements.length > 5000) fail('Android tree too large');
  }
  if (!elements.length) fail('Android tree unavailable');
  return elements;
}
function policyLocked(policy) {
  return /(?:mShowingLockscreen|isStatusBarKeyguard|mKeyguardShowing|showingLockscreen)=true/.test(policy) || /KeyguardServiceDelegate[\s\S]{0,1500}?\bshowing=true/.test(policy) || /KeyguardStateMonitor[\s\S]{0,1500}?\bmIsShowing=true/.test(policy);
}
function foregroundIdentity(focus) {
  const displayBlocks = focus.split(/(?=Display: mDisplayId=)/);
  const defaultDisplay = displayBlocks.find(b => /^Display: mDisplayId=0(?:\s|$)/.test(b)) || (displayBlocks.length === 1 ? focus : '');
  const focused = /mCurrentFocus=Window\{[^\n]*?\s([\w.]+)\/[^\s}]+/.exec(defaultDisplay) || /mFocusedApp=[^\n]*?\s([\w.]+)\/[^\s}]+/.exec(defaultDisplay);
  const foregroundPackage = focused?.[1] || '';
  const userMatch = /mCurrentFocus=Window\{[^\n]*?\su(\d+)\s/.exec(defaultDisplay);
  const foregroundUser = userMatch ? Number(userMatch[1]) : null;
  return { foregroundPackage, foregroundUser };
}
function createAndroidDeviceDriver({ adbPath = process.env.OPENBOT_ADB_PATH || path.join(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.userInfo().homedir, 'Library', 'Android', 'sdk'), 'platform-tools', 'adb'), pythonPath = process.env.OPENBOT_ANDROID_PYTHON || (fs.existsSync(installedPython) ? installedPython : 'python3'), runner = run } = {}) {
  const adb = (serial, args, options) => { if (!/^[\w.:-]{1,200}$/.test(serial)) fail('Invalid device binding'); return runner(adbPath, ['-s', serial, ...args], options); };
  async function discover({ signal } = {}) {
    const raw = await runner(adbPath, ['devices', '-l'], { signal });
    return raw.split(/\r?\n/).slice(1).filter(l => /^\S+\s+(?:device|offline|unauthorized)\b/.test(l)).map(line => { const [serial, state] = line.split(/\s+/); return { serial, state, name: /\bmodel:(\S+)/.exec(line)?.[1]?.replace(/_/g, ' ') || 'Android' }; });
  }
  async function observe(serial, { screenshot = true, signal } = {}) {
    const pausedLock = () => ({ locked: true, foregroundUser: 0, elements: [], overlay: false });
    const initialPolicy = await adb(serial, ['shell', 'dumpsys', 'window', 'policy'], { signal });
    if (policyLocked(initialPolicy)) return pausedLock();
    const focus = await adb(serial, ['shell', 'dumpsys', 'window', 'displays'], { signal });
    const { foregroundPackage, foregroundUser } = foregroundIdentity(focus);
    const remotePath = '/sdcard/openbot-window-' + crypto.randomUUID() + '.xml';
    try {
      const dumpReceipt = await adb(serial, ['shell', 'uiautomator', 'dump', remotePath], { signal });
      if (!/dumped to:\s*/i.test(dumpReceipt) || !dumpReceipt.includes(remotePath) || /ERROR:|Exception|could not get/i.test(dumpReceipt)) fail('Fresh Android tree dump was not confirmed');
      const xml = await adb(serial, ['exec-out', 'cat', remotePath], { signal });
      const elements = parseTree(xml);
      // Rotation is part of the UI identity even without a screenshot.
      const rotation = Number(/<hierarchy[^>]*rotation="(\d+)"/.exec(xml)?.[1] || 0);
      const size = await adb(serial, ['shell', 'wm', 'size'], { signal });
      const sizes = [...size.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
      if (!sizes.length) fail('Android display size unavailable');
      let [width, height] = sizes.at(-1).slice(1).map(Number); if (rotation % 2) [width, height] = [height, width];
      const data = screenshot ? await adb(serial, ['exec-out', 'screencap', '-p'], { binary: true, signal }) : null;
      if (data && (data.length < 24 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')) fail('Android screenshot unavailable');
      if (data) { width = data.readUInt32BE(16); height = data.readUInt32BE(20); }
      const finalFocus = await adb(serial, ['shell', 'dumpsys', 'window', 'displays'], { signal });
      const finalPolicy = await adb(serial, ['shell', 'dumpsys', 'window', 'policy'], { signal });
      if (policyLocked(finalPolicy)) return pausedLock();
      const finalIdentity = foregroundIdentity(finalFocus);
      if (finalIdentity.foregroundPackage !== foregroundPackage || finalIdentity.foregroundUser !== foregroundUser) fail('Android foreground changed during capture; pixels discarded');
      const packages = new Set(elements.map(e => e.packageName).filter(Boolean));
      const locked = /(?:mShowingLockscreen|isStatusBarKeyguard|mKeyguardShowing|showingLockscreen)=true/.test(finalFocus) || (foregroundPackage === 'com.android.systemui' && elements.some(e => /keyguard|lockscreen|bouncer/i.test(e.resourceId)));
      const overlay = [...packages].some(p => p !== foregroundPackage && p !== 'com.android.systemui');
      return { dataUrl: data ? 'data:image/png;base64,' + data.toString('base64') : undefined, dimensions: { width, height }, rotation, foregroundPackage, foregroundUser, elements, locked, overlay };
    } finally {
      // Host-generated unique path only; cleanup is bounded and also runs after cancellation.
      await adb(serial, ['shell', 'rm', '-f', remotePath], { timeout: 5000 }).catch(() => {});
    }
  }
  async function perform(serial, action, p = {}, options = {}) {
    options = { ...options, drainOnAbort: true };
    options.guard?.();
    const ints = values => { if (!values.every(n => Number.isInteger(n) && n >= 0 && n <= 20000)) fail('Invalid Android coordinates'); return values.map(String); };
    if (action === 'tap') return adb(serial, ['shell', 'input', 'tap', ...ints([p.x, p.y])], options);
    if (action === 'swipe') return adb(serial, ['shell', 'input', 'swipe', ...ints([p.x, p.y, p.endX, p.endY]), ...ints([p.durationMs || 400])], options);
    if (action === 'back' || action === 'home') return adb(serial, ['shell', 'input', 'keyevent', action === 'back' ? '4' : '3'], options);
    if (action === 'launch') {
      if (!['com.android.settings', 'com.sankuai.meituan', 'com.sankuai.meituan.takeoutnew'].includes(p.packageName)) fail('Unsupported Android package');
      const resolved = await adb(serial, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', '--user', '0', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', p.packageName], { signal: options.signal });
      options.guard?.();
      const component = resolved.trim().split(/\r?\n/).at(-1);
      if (!new RegExp('^' + p.packageName.replace(/\./g, '\\.') + '/[\\w.$]+$').test(component)) fail('Android launcher activity unavailable');
      const result = await adb(serial, ['shell', 'am', 'start', '--user', '0', '-n', component], options);
      if (/Error:|Exception|Permission Denial|does not exist|unable to resolve/i.test(result)) fail('Android app launch rejected');
      return result;
    }
    if (action === 'type') {
      if (typeof p.text !== 'string' || p.text.length > 1000 || !Number.isInteger(p.elementIndex)) fail('Invalid Android text target');
      return runner(pythonPath, ['-c', fs.readFileSync(path.join(__dirname, 'android-uiautomator.py'), 'utf8')], { input: JSON.stringify({ serial, action, ...p, ...(options.stopPath ? { stopPath: options.stopPath } : {}) }), timeout: 30000, signal: options.signal, drainOnAbort: true });
    }
    fail('Unsupported Android action');
  }
  return { discover, observe, perform };
}
module.exports = { createAndroidDeviceDriver, parseTree };
