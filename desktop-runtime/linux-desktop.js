'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { VIEWPORT, KEYS, MAX_FILE_BYTES, fileName, fail } = require('./protocol');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function aborted(signal) {
  if (signal?.aborted) fail('桌面操作已取消', 'ABORTED');
}
const SESSION_MARKER = 'OPENBOT_DESKTOP_SESSION';
const COMPONENTS = ['Xvfb', 'xauth', 'xdpyinfo', 'xprop', 'xdotool', 'xclip', 'scrot',
  'dbus-daemon', 'xfwm4', 'thunar', 'mousepad'];
function linuxComponentsAvailable(chromium, { platform = process.platform, access = fs.accessSync } = {}) {
  if (platform !== 'linux') return false;
  try {
    for (const name of COMPONENTS) access('/usr/bin/' + name, fs.constants.X_OK);
    access(chromium, fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}
function guiEnvironment(home, sessionDir, display, authority, sessionMarker) {
  // Never forward Node/API/model credentials, proxy credentials, host display,
  // SSH agents, DBus sessions or arbitrary loader options to GUI applications.
  const username = os.userInfo().username;
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: home, USER: username, LOGNAME: username, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    ...(display ? { DISPLAY: display } : {}), XAUTHORITY: authority,
    ...(sessionMarker ? { [SESSION_MARKER]: sessionMarker } : {}),
    XDG_RUNTIME_DIR: path.join(sessionDir, 'xdg'), TMPDIR: path.join(sessionDir, 'tmp'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CURRENT_DESKTOP: 'XFCE', XDG_SESSION_TYPE: 'x11', DESKTOP_SESSION: 'xfce'
  };
}

class LinuxDesktop {
  constructor({ home = '/home/desktop', workspace,
    chromium = '/ms-playwright/chromium-1234/chrome-linux64/chrome',
    tempDir = '/tmp', spawnProcess = spawn, procRoot = '/proc', signalProcess = process.kill.bind(process) } = {}) {
    this.home = path.resolve(home);
    this.workspace = path.resolve(workspace || path.join(this.home, 'Workspace'));
    this.chromium = chromium;
    this.tempDir = path.resolve(tempDir);
    this.spawnProcess = spawnProcess;
    this.procRoot = procRoot;
    this.signalProcess = signalProcess;
    this.children = new Set();
    this.commands = new Set();
    this.clipboard = null;
    this.browser = null;
    this.browserStarting = null;
    this.lastBrowserClose = null;
    this.sessionDir = null;
    this.sessionMarker = null;
    this.env = null;
    this.stopping = false;
    this.onExit = null;
    this.available = linuxComponentsAvailable(chromium);
  }
  child(file, args, { input, env = this.env, persistent = false, critical = false, extraPipe = false } = {}) {
    const child = this.spawnProcess(file, args, {
      env, cwd: this.workspace, detached: true, stdio: ['pipe', 'pipe', 'pipe', ...(extraPipe ? ['pipe'] : [])]
    });
    child.desktopIdentity = this.processIdentity(child.pid);
    this.children.add(child);
    if (!persistent) this.commands.add(child);
    let stdout = '', stderr = '';
    child.stdout?.on('data', chunk => { if (stdout.length < 65536) stdout += chunk.toString(); });
    child.stderr?.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString(); });
    child.result = new Promise((resolve, reject) => {
      child.once('error', error => reject(Object.assign(new Error('无法启动桌面组件：' + path.basename(file)), { code: 'DESKTOP_COMPONENT_MISSING', cause: error })));
      child.once('close', (code, signal) => {
        this.children.delete(child);
        this.commands.delete(child);
        if (this.browser === child) this.browser = null;
        if (critical && !this.stopping) this.onExit?.();
        if (code === 0) resolve({ stdout, stderr });
        else reject(Object.assign(new Error('桌面组件退出：' + path.basename(file) + ' (' + (signal || code) + ')'), {
          code: 'DESKTOP_COMPONENT_FAILED', detail: stderr.slice(0, 1000)
        }));
      });
    });
    // Persistent applications can exit normally at any time. Their rejection
    // is handled during launch/readiness or explicit shutdown, never unhandled.
    child.result.catch(() => {});
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    return child;
  }
  // Identity is read synchronously immediately before signaling. Linux does not
  // expose pidfd through Node; starttime revalidation narrows PID reuse races.
  processIdentity(pid, strict = false) {
    if (!pid) return null;
    try {
      const stat = fs.readFileSync(path.join(this.procRoot, String(pid), 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      return { starttime: fields[19], zombie: fields[0] === 'Z' };
    } catch (error) {
      if (strict && !['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      return null;
    }
  }
  kill(child, signal = 'SIGTERM') {
    if (!child?.pid || child.exitCode != null || child.signalCode) return;
    const current = this.processIdentity(child.pid);
    if (child.desktopIdentity && (!current || current.starttime !== child.desktopIdentity.starttime)) return;
    // Never signal a process group: another desktop can share this UID/host.
    try { child.kill(signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  async settle(child) {
    this.kill(child);
    let exited = false;
    child.result.finally(() => { exited = true; }).catch(() => {});
    await Promise.race([child.result.catch(() => {}), wait(500)]);
    if (!exited) this.kill(child, 'SIGKILL');
    await Promise.race([child.result.catch(() => {}), wait(500)]);
    if (!exited) fail('桌面进程仍未退出，关闭结果未确认', 'DESKTOP_CLOSE_UNCONFIRMED');
  }
  async command(file, args, { input, signal, state, timeout = 5000, env } = {}) {
    aborted(signal);
    if (state) state.dispatched = true;
    const child = this.child(file, args, { input, env });
    const abort = () => { try { this.kill(child, 'SIGKILL'); } catch (_) {} };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const result = await child.result;
      aborted(signal);
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  async start() {
    if (!this.available) fail('桌面运行时需要 Linux 与完整桌面组件', 'DESKTOP_RUNTIME_UNAVAILABLE');
    if (this.sessionDir) await this.close();
    this.stopping = false;
    this.lastBrowserClose = null;
    await fsp.mkdir(this.home, { recursive: true, mode: 0o700 });
    const homeStat = await fsp.lstat(this.home);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) fail('桌面 home 必须为私有目录', 'BAD_DESKTOP_HOME');
    await fsp.mkdir(this.workspace, { recursive: true, mode: 0o700 });
    await this.workspaceReal();
    this.sessionDir = await fsp.mkdtemp(path.join(this.tempDir, 'openbot-desktop-'));
    try {
      await fsp.chmod(this.sessionDir, 0o700);
      const authority = path.join(this.sessionDir, 'Xauthority');
      await fsp.writeFile(authority, '', { mode: 0o600, flag: 'wx' });
      this.sessionMarker = crypto.randomUUID();
      this.env = guiEnvironment(this.home, this.sessionDir, null, authority, this.sessionMarker);
      // Chromium binds a Unix singleton socket below TMPDIR. Linux permits
      // only 107 pathname bytes; reserve seven bytes beyond its current suffix.
      if (Buffer.byteLength(this.env.TMPDIR + '/org.chromium.Chromium.XXXXXX/SingletonSocket') > 100) {
        fail('桌面临时目录路径过长，请将 OPENBOT_DESKTOP_TMP 配置为较短的私有路径', 'DESKTOP_TEMP_PATH_TOO_LONG');
      }
      await Promise.all([this.env.XDG_RUNTIME_DIR, this.env.TMPDIR].map(dir => fsp.mkdir(dir, { mode: 0o700 })));
      const cookie = crypto.randomBytes(16).toString('hex');
      // Xserver reads authorization protocols/cookies irrespective of the
      // record's display key. Seed before startup; add the allocated client
      // display after -displayfd reports it. No unauthenticated server window.
      await this.command('xauth', ['-f', authority, 'add', ':0', '.', cookie]);
      const xserver = this.child('Xvfb', ['-displayfd', '3', '-screen', '0', `${VIEWPORT.width}x${VIEWPORT.height}x24`,
        '-nolisten', 'tcp', '-auth', authority, '-noreset'], { persistent: true, critical: true, extraPipe: true });
      this.env.DISPLAY = await this.displayAddress(xserver);
      await this.command('xauth', ['-f', authority, 'add', this.env.DISPLAY, '.', cookie]);
      let connected = false;
      for (let i = 0; i < 60; i++) {
        if (xserver.exitCode != null || xserver.signalCode) fail('虚拟显示启动失败', 'DESKTOP_DISPLAY_FAILED');
        try { await this.command('xdpyinfo', [], { timeout: 1000 }); connected = true; break; } catch (_) {}
        await wait(100);
      }
      if (!connected) fail('虚拟显示尚未就绪', 'DESKTOP_DISPLAY_FAILED');
      const dbus = this.child('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { persistent: true, critical: true });
      this.env.DBUS_SESSION_BUS_ADDRESS = await new Promise((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => reject(Object.assign(new Error('桌面 D-Bus 启动超时'), { code: 'DESKTOP_COMPONENT_FAILED' })), 5000);
        dbus.stdout.on('data', chunk => {
          text += chunk.toString();
          const line = text.split('\n')[0];
          if (line.startsWith('unix:')) { clearTimeout(timer); resolve(line); }
        });
        dbus.result.catch(error => { clearTimeout(timer); reject(error); });
      });
      const wm = this.child('xfwm4', ['--compositor=off'], { persistent: true, critical: true });
      let managed = false;
      for (let i = 0; i < 40; i++) {
        if (wm.exitCode != null || wm.signalCode) fail('窗口管理器启动失败', 'DESKTOP_COMPONENT_FAILED');
        const result = await this.command('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK']);
        if (result.stdout.includes('window id # 0x')) { managed = true; break; }
        await wait(100);
      }
      if (!managed) fail('窗口管理器尚未就绪', 'DESKTOP_COMPONENT_FAILED');
      await this.capture();
    } catch (error) {
      try { await this.close(); }
      catch (cleanupError) { cleanupError.cause = error; throw cleanupError; }
      throw error;
    }
  }
  async displayAddress(xserver) {
    return new Promise((resolve, reject) => {
      const pipe = xserver.stdio?.[3];
      let text = '', finished = false;
      const finish = (error, display) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        pipe?.removeListener('data', data);
        pipe?.removeListener('error', failed);
        xserver.removeListener('exit', exited);
        if (error) reject(error); else resolve(display);
      };
      const failed = () => finish(Object.assign(new Error('虚拟显示分配失败'), { code: 'DESKTOP_DISPLAY_FAILED' }));
      const exited = () => failed();
      const data = chunk => {
        text += chunk.toString();
        if (text.length > 32) return failed();
        if (!text.includes('\n')) return;
        const number = text.trim();
        if (!/^\d{1,6}$/.test(number)) return failed();
        finish(null, ':' + Number(number));
      };
      const timer = setTimeout(failed, 5000);
      if (!pipe) return failed();
      pipe.on('data', data);
      pipe.once('error', failed);
      xserver.once('exit', exited);
      xserver.result.catch(failed);
    });
  }
  async capture() {
    if (!this.env || !this.sessionDir) fail('桌面未开启', 'DESKTOP_SESSION_STALE');
    const output = path.join(this.sessionDir, 'capture-' + crypto.randomUUID() + '.png');
    try {
      await this.command('scrot', ['--silent', output], { timeout: 5000 });
      const bytes = await fsp.readFile(output);
      if (bytes.length > 2500000 || bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          bytes.readUInt32BE(16) !== VIEWPORT.width || bytes.readUInt32BE(20) !== VIEWPORT.height) fail('桌面截图无效', 'DESKTOP_CAPTURE_FAILED');
      return { dataUrl: 'data:image/png;base64,' + bytes.toString('base64'), mimeType: 'image/png', ...VIEWPORT };
    } finally { await fsp.unlink(output).catch(() => {}); }
  }
  async act(action, context) {
    const { signal, state } = context;
    aborted(signal);
    if (action.type === 'click') {
      await this.command('xdotool', ['mousemove', '--sync', String(action.x), String(action.y),
        'click', '--clearmodifiers', '--repeat', String(action.clickCount), '--delay', '90',
        String({ left: 1, middle: 2, right: 3 }[action.button])], context);
    } else if (action.type === 'key') {
      await this.command('xdotool', ['key', '--clearmodifiers', KEYS[action.key]], context);
    } else if (action.type === 'scroll') {
      await this.command('xdotool', ['click', '--clearmodifiers', '--repeat',
        String(Math.max(1, Math.min(20, Math.ceil(Math.abs(action.dy) / 100)))), '--delay', '30',
        action.dy > 0 ? '5' : '4'], context);
    } else if (action.type === 'type') {
      if (this.clipboard) await this.settle(this.clipboard);
      aborted(signal);
      // ASCII key events stay ordered with preceding focus/select shortcuts.
      // Chromium clipboard reads are asynchronous and can otherwise append
      // a URL before the omnibox selection has settled on a busy desktop.
      if (action.text.length <= 1024 && /^[\x20-\x7e]+$/.test(action.text)) {
        await this.command('xdotool', ['type', '--clearmodifiers', '--delay', '1', '--file', '-'], {
          signal, state, input: Buffer.from(action.text, 'ascii'), timeout: 10000
        });
        return {};
      }
      state.dispatched = true;
      this.clipboard = this.child('xclip', ['-selection', 'clipboard', '-in', '-quiet'], {
        input: Buffer.from(action.text, 'utf8'), persistent: true
      });
      let copied = false;
      for (let i = 0; i < 20; i++) {
        aborted(signal);
        try {
          const result = await this.command('xclip', ['-selection', 'clipboard', '-out'], { signal, timeout: 500 });
          if (result.stdout === action.text) { copied = true; break; }
        } catch (error) { aborted(signal); }
        await wait(25);
      }
      if (!copied) fail('桌面文本粘贴准备失败', 'DESKTOP_CLIPBOARD_FAILED');
      await this.command('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], context);
      // Applications read the selection asynchronously after XTEST delivery.
      // Keep its owner alive until the next paste, reset, or session close.
      await wait(100);
      aborted(signal);
    }
    return {};
  }
  async waitForApplication(app, child, signal) {
    const windowClass = { editor: '[Mm]ousepad', files: '[Tt]hunar', browser: '[Cc]hrom|[Gg]oogle-chrome' }[app];
    // Mousepad's --disable-server and Chromium's per-Bot profile retain the
    // direct application's PID. Thunar can forward to its private D-Bus owner.
    const pid = app !== 'files' && Number.isSafeInteger(child.pid) ? ['--pid', String(child.pid)] : [];
    const ready = this.command('xdotool', ['search', '--sync', '--all', '--onlyvisible', ...pid, '--class', windowClass], { signal, timeout: app === 'browser' ? 25000 : 10000 });
    const earlyFailure = child.result.then(() => new Promise(() => {}));
    const result = await Promise.race([ready, earlyFailure]);
    const window = result.stdout.trim().split('\n').find(value => /^\d+$/.test(value));
    if (!window) fail('桌面应用窗口尚未就绪', 'DESKTOP_COMPONENT_FAILED');
    await this.command('xdotool', ['windowactivate', '--sync', window], { signal, timeout: 3000 });
  }
  async launch(app, { signal, state } = {}) {
    aborted(signal);
    if (!this.env || this.stopping) fail('桌面未开启', 'DESKTOP_SESSION_STALE');
    if (app === 'browser' && this.browserStarting) return this.browserStarting;
    if (app === 'browser' && this.browser && this.browser.exitCode == null && !this.browser.signalCode) {
      if (state) state.dispatched = true;
      await this.waitForApplication(app, this.browser, signal);
      return { app };
    }
    const launch = async () => {
      // Chromium owns its recovery prompt; never suppress it or rewrite its
      // exit state. Reopen the persistent profile without restoring every tab.
      const spec = app === 'editor' ? ['mousepad', ['--disable-server']] :
        app === 'files' ? ['thunar', [this.workspace]] :
          [this.chromium, ['--no-first-run', '--no-default-browser-check', '--disable-background-networking',
            '--user-data-dir=' + path.join(this.home, 'chromium'), '--ozone-platform=x11',
            '--password-store=basic', '--start-maximized', 'about:blank']];
      if (app === 'browser') await fsp.mkdir(path.join(this.home, 'chromium'), { recursive: true, mode: 0o700 });
      aborted(signal);
      if (state) state.dispatched = true;
      const child = this.child(spec[0], spec[1], { persistent: true });
      if (app === 'browser') this.browser = child;
      await this.waitForApplication(app, child, signal);
      aborted(signal);
      return { app };
    };
    if (app !== 'browser') return launch();
    this.browserStarting = launch();
    try { return await this.browserStarting; }
    finally { this.browserStarting = null; }
  }
  interrupt() {
    for (const child of this.commands) this.kill(child, 'SIGKILL');
    if (this.clipboard) this.kill(this.clipboard, 'SIGKILL');
  }
  async reset() {
    if (this.clipboard) { await this.settle(this.clipboard); this.clipboard = null; }
    if (!this.env) return;
    await this.command('xdotool', ['keyup', 'Shift_L', 'Shift_R', 'Control_L', 'Control_R', 'Alt_L', 'Alt_R', 'Super_L', 'Super_R',
      'mouseup', '1', 'mouseup', '2', 'mouseup', '3'], { timeout: 2000 });
  }
  async closeBrowser() {
    const browser = this.browser;
    if (!browser || browser.exitCode != null || browser.signalCode) return;
    const current = this.processIdentity(browser.pid);
    if (browser.desktopIdentity && current?.starttime !== browser.desktopIdentity.starttime) return;
    // Ask the WM to close only this tracked browser's windows. Chromium can
    // delay cookie writes; SIGTERM alone may leave its newest profile state
    // unflushed and restore stale tabs on the next open.
    try {
      const result = await this.command('xdotool', ['search', '--all', '--onlyvisible', '--pid', String(browser.pid),
        '--class', '[Cc]hrom|[Gg]oogle-chrome'], { timeout: 2000 });
      const windows = [...new Set(result.stdout.trim().split('\n').filter(id => /^\d+$/.test(id)))];
      const deadline = Date.now() + 2000;
      for (const window of windows) {
        if (browser.exitCode != null || browser.signalCode || Date.now() >= deadline) break;
        // Older xdotool windowclose calls XDestroyWindow, bypassing profile
        // shutdown. This private DISPLAY is closing; focus the exact owned XID
        // and let xfwm4 deliver its normal Alt+F4 close request instead.
        await this.command('xdotool', ['windowactivate', '--sync', window, 'key', '--clearmodifiers', 'alt+F4'], {
          timeout: Math.max(100, deadline - Date.now())
        });
      }
    } catch (_) { /* A vanished window or unresponsive WM uses the bounded fallback. */ }
    // A cold profile on a CPU-limited host can need several seconds to finish
    // shutdown. Keep its display/bus alive throughout this bounded grace;
    // terminating it after 2.5s can turn a legitimate flush into SessionEnded.
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 10000);
      browser.result.catch(() => {}).then(() => { clearTimeout(timer); resolve(); });
    });
    let signalFallback = false;
    if (browser.exitCode == null && !browser.signalCode) {
      signalFallback = true;
      this.kill(browser);
      await Promise.race([browser.result.catch(() => {}), wait(750)]);
    }
    // Chrome deliberately retains a previous crash until its recovery session
    // is acknowledged/restored. Main-process exit 0 alone does not prove that
    // the profile was closed cleanly. Observe its result; never rewrite prefs.
    let profileExitType = null;
    try {
      const file = path.join(this.home, 'chromium', 'Default', 'Preferences');
      const stat = await fsp.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024) {
        const value = JSON.parse(await fsp.readFile(file, 'utf8')).profile?.exit_type;
        if (['Normal', 'Crashed', 'SessionEnded'].includes(value)) profileExitType = value;
      }
    } catch (_) { /* Missing/unreadable profile evidence is not a clean exit. */ }
    const processExitConfirmed = !signalFallback && browser.exitCode === 0 && !browser.signalCode;
    this.lastBrowserClose = { method: signalFallback ? 'signal-fallback' : 'window-manager',
      processExitConfirmed, profileExitType,
      profileExitState: profileExitType === 'Normal' ? 'clean' : profileExitType === 'SessionEnded' ? 'forced-shutdown' :
        profileExitType === 'Crashed' ? 'recovery-required' : 'unconfirmed',
      normalExitConfirmed: processExitConfirmed && profileExitType === 'Normal',
      exitCode: browser.exitCode, signal: browser.signalCode || null };
  }
  async close() {
    this.stopping = true;
    this.interrupt();
    // Keep X11 and D-Bus available until Chromium has flushed its profile.
    await this.closeBrowser();
    for (const child of this.children) this.kill(child);
    // Daemonized D-Bus/browser descendants inherit only this session's random
    // marker. Shared UID, names, DISPLAY numbers and PPIDs are not ownership.
    if (this.sessionDir && this.available) await this.closeOrphans();
    const results = await Promise.allSettled([...this.children].map(child => this.settle(child)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    this.clipboard = null;
    this.browser = null;
    this.children.clear();
    this.commands.clear();
    this.env = null;
    if (this.sessionDir) await fsp.rm(this.sessionDir, { recursive: true, force: true });
    this.sessionDir = null;
    this.sessionMarker = null;
  }
  async ownedProcesses() {
    if (!this.sessionMarker) return [];
    const ownUid = process.getuid();
    const owned = [];
    for (const name of await fsp.readdir(this.procRoot)) {
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        const status = await fsp.readFile(path.join(this.procRoot, name, 'status'), 'utf8');
        const uid = status.match(/^Uid:\s+(\d+)/m);
        if (!uid || Number(uid[1]) !== ownUid || /^State:\s+Z/m.test(status)) continue;
        const env = await fsp.readFile(path.join(this.procRoot, name, 'environ'));
        if (!env.toString().split('\0').includes(SESSION_MARKER + '=' + this.sessionMarker)) continue;
        const identity = this.processIdentity(pid, true);
        if (identity && !identity.zombie) owned.push({ pid, ...identity });
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) {
          throw Object.assign(new Error('无法核对桌面进程归属，关闭结果未确认'), { code: 'DESKTOP_CLOSE_UNCONFIRMED', cause: error });
        }
      }
    }
    return owned;
  }
  async closeOrphans() {
    const end = Date.now() + 2500;
    let signal = 'SIGTERM';
    for (;;) {
      try {
        const owned = await this.ownedProcesses();
        if (!owned.length) return;
        if (Date.now() >= end) fail('桌面进程仍未退出，关闭结果未确认', 'DESKTOP_CLOSE_UNCONFIRMED');
        for (const { pid, starttime } of owned) {
          const current = this.processIdentity(pid, true);
          if (!current || current.zombie || current.starttime !== starttime) continue;
          try {
            // Revalidate marker and starttime directly before signaling.
            const env = fs.readFileSync(path.join(this.procRoot, String(pid), 'environ'), 'utf8');
            if (!env.split('\0').includes(SESSION_MARKER + '=' + this.sessionMarker)) continue;
            if (this.processIdentity(pid, true)?.starttime !== starttime) continue;
            this.signalProcess(pid, signal);
          } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
        }
      } catch (error) {
        // Exiting sandbox processes can briefly deny /proc reads. Observe
        // again within the same deadline; never signal an uncertain PID.
        if (Date.now() < end) { await wait(50); continue; }
        if (error.code === 'DESKTOP_CLOSE_UNCONFIRMED') throw error;
        throw Object.assign(new Error('无法核对桌面进程归属，关闭结果未确认'), {
          code: 'DESKTOP_CLOSE_UNCONFIRMED', cause: error
        });
      }
      await wait(signal === 'SIGTERM' ? 750 : 50);
      signal = 'SIGKILL';
    }
  }
  async workspaceReal() {
    const stat = await fsp.lstat(this.workspace);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fsp.realpath(this.workspace) !== this.workspace) fail('桌面工作目录无效', 'BAD_DESKTOP_FILE');
  }
  async withWorkspace(fn) {
    await this.workspaceReal();
    const handle = await fsp.open(this.workspace, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      // Linux production opens children relative to this pinned directory
      // descriptor. A GUI process replacing Workspace with a symlink after
      // validation cannot redirect a read/import outside the workspace.
      const directory = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : this.workspace;
      return await fn(directory);
    } finally { await handle.close(); }
  }
  async files() {
    return this.withWorkspace(async directory => {
    const result = [];
    for (const entry of (await fsp.readdir(directory, { withFileTypes: true })).slice(0, 1000)) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      try { fileName(entry.name); } catch (_) { continue; }
      const file = path.join(directory, entry.name);
      const stat = await fsp.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= MAX_FILE_BYTES) result.push({
        name: entry.name, size: stat.size, modifiedAt: Math.round(stat.mtimeMs)
      });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
    });
  }
  async read(name) {
    return this.withWorkspace(async directory => {
    const file = path.join(directory, fileName(name));
    const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) fail('文件必须为不超过 1 MiB 的普通文件', 'BAD_DESKTOP_FILE');
      const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
      let offset = 0, count;
      do {
        ({ bytesRead: count } = await handle.read(bytes, offset, bytes.length - offset, offset));
        offset += count;
      } while (count && offset < bytes.length);
      if (offset > MAX_FILE_BYTES) fail('文件过大', 'BAD_DESKTOP_FILE');
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || offset !== stat.size) fail('文件正在变化，请重新读取', 'DESKTOP_FILE_CHANGED');
      const data = bytes.subarray(0, offset);
      return { name, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'), dataBase64: data.toString('base64') };
    } finally { await handle.close(); }
    });
  }
  async write(name, data, { signal, state } = {}) {
    return this.withWorkspace(async directory => {
    aborted(signal);
    const file = path.join(directory, fileName(name));
    // Never replace a GUI-created file or follow its symlink. Unique names
    // are selected by the caller when importing task attachments.
    const handle = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      if (state) state.dispatched = true;
      aborted(signal);
      await handle.writeFile(data);
      await handle.sync();
      aborted(signal);
      return { name, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    } finally { await handle.close(); }
    });
  }
}
module.exports = { LinuxDesktop, guiEnvironment, linuxComponentsAvailable, SESSION_MARKER };
