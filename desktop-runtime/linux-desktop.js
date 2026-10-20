'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { VIEWPORT, KEYS, MAX_FILE_BYTES, fileName, fail } = require('./protocol');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function aborted(signal) {
  if (signal?.aborted) fail('桌面操作已取消', 'ABORTED');
}
function guiEnvironment(home, sessionDir, display, authority) {
  // Never forward Node/API/model credentials, proxy credentials, host display,
  // SSH agents, DBus sessions or arbitrary loader options to GUI applications.
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: home, USER: 'desktop', LOGNAME: 'desktop', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    DISPLAY: display, XAUTHORITY: authority,
    XDG_RUNTIME_DIR: path.join(sessionDir, 'xdg'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CURRENT_DESKTOP: 'XFCE', XDG_SESSION_TYPE: 'x11', DESKTOP_SESSION: 'xfce'
  };
}

class LinuxDesktop {
  constructor({ home = '/home/desktop',
    chromium = '/ms-playwright/chromium-1234/chrome-linux64/chrome',
    tempDir = '/tmp', spawnProcess = spawn } = {}) {
    this.home = path.resolve(home);
    this.workspace = path.join(this.home, 'Workspace');
    this.chromium = chromium;
    this.tempDir = path.resolve(tempDir);
    this.spawnProcess = spawnProcess;
    this.children = new Set();
    this.commands = new Set();
    this.clipboard = null;
    this.sessionDir = null;
    this.env = null;
    this.stopping = false;
    this.onExit = null;
    this.available = process.platform === 'linux' && fs.existsSync('/.dockerenv') &&
      ['Xvfb', 'xauth', 'xdpyinfo', 'xdotool', 'xclip', 'scrot', 'dbus-daemon',
        'xfwm4', 'xfdesktop', 'xfce4-panel', 'thunar', 'mousepad']
        .every(name => {
          try { fs.accessSync('/usr/bin/' + name, fs.constants.X_OK); return true; }
          catch (_) { return false; }
        }) && fs.existsSync(chromium);
  }
  child(file, args, { input, env = this.env, persistent = false, critical = false } = {}) {
    const child = this.spawnProcess(file, args, {
      env, cwd: this.home, detached: true, stdio: ['pipe', 'pipe', 'pipe']
    });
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
  kill(child, signal = 'SIGTERM') {
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  async settle(child) {
    this.kill(child);
    let exited = false;
    child.result.finally(() => { exited = true; }).catch(() => {});
    await Promise.race([child.result.catch(() => {}), wait(500)]);
    if (!exited) this.kill(child, 'SIGKILL');
    await child.result.catch(() => {});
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
    if (!this.available) fail('桌面运行时必须在专用 Docker 容器中运行且组件齐全', 'DESKTOP_RUNTIME_UNAVAILABLE');
    if (this.sessionDir) await this.close();
    this.stopping = false;
    await fsp.mkdir(this.home, { recursive: true, mode: 0o700 });
    const homeStat = await fsp.lstat(this.home);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) fail('桌面 home 必须为私有目录', 'BAD_DESKTOP_HOME');
    await fsp.mkdir(this.workspace, { recursive: true, mode: 0o700 });
    await this.workspaceReal();
    this.sessionDir = await fsp.mkdtemp(path.join(this.tempDir, 'openbot-desktop-'));
    await fsp.chmod(this.sessionDir, 0o700);
    const authority = path.join(this.sessionDir, 'Xauthority');
    await fsp.writeFile(authority, '', { mode: 0o600, flag: 'wx' });
    this.env = guiEnvironment(this.home, this.sessionDir, ':99', authority);
    await fsp.mkdir(this.env.XDG_RUNTIME_DIR, { mode: 0o700 });
    try {
      await this.command('xauth', ['-f', authority, 'add', ':99', '.', crypto.randomBytes(16).toString('hex')]);
      const xserver = this.child('Xvfb', [':99', '-screen', '0', `${VIEWPORT.width}x${VIEWPORT.height}x24`,
        '-nolisten', 'tcp', '-auth', authority, '-noreset'], { persistent: true, critical: true });
      let connected = false;
      for (let i = 0; i < 60; i++) {
        if (xserver.exitCode !== null || xserver.signalCode) fail('虚拟显示启动失败', 'DESKTOP_DISPLAY_FAILED');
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
      await this.configurePanel();
      const wm = this.child('xfwm4', ['--compositor=off'], { persistent: true, critical: true });
      let managed = false;
      for (let i = 0; i < 40; i++) {
        if (wm.exitCode !== null || wm.signalCode) fail('窗口管理器启动失败', 'DESKTOP_COMPONENT_FAILED');
        const result = await this.command('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK']);
        if (result.stdout.includes('window id # 0x')) { managed = true; break; }
        await wait(100);
      }
      if (!managed) fail('窗口管理器尚未就绪', 'DESKTOP_COMPONENT_FAILED');
      this.child('xfdesktop', ['--disable-wm-check'], { persistent: true });
      this.child('xfce4-panel', ['--disable-wm-check'], { persistent: true });
      await this.launch('files', {});
      await this.capture();
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async configurePanel() {
    const dir = path.join(this.env.XDG_CONFIG_HOME, 'xfce4', 'xfconf', 'xfce-perchannel-xml');
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'xfce4-panel.xml');
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<channel name="xfce4-panel" version="1.0"><property name="configver" type="int" value="2"/>' +
      '<property name="panels" type="array"><value type="int" value="1"/>' +
      '<property name="panel-1" type="empty"><property name="position" type="string" value="p=6;x=640;y=0"/>' +
      '<property name="size" type="uint" value="30"/><property name="length" type="uint" value="100"/>' +
      '<property name="position-locked" type="bool" value="true"/><property name="plugin-ids" type="array">' +
      '<value type="int" value="1"/><value type="int" value="2"/><value type="int" value="3"/><value type="int" value="4"/>' +
      '</property></property></property><property name="plugins" type="empty">' +
      '<property name="plugin-1" type="string" value="applicationsmenu"/>' +
      '<property name="plugin-2" type="string" value="tasklist"/>' +
      '<property name="plugin-3" type="string" value="separator"><property name="expand" type="bool" value="true"/><property name="style" type="uint" value="0"/></property>' +
      '<property name="plugin-4" type="string" value="clock"/></property></channel>\n';
    try { await fsp.writeFile(file, xml, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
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
  async launch(app, { signal, state } = {}) {
    aborted(signal);
    const spec = app === 'editor' ? ['mousepad', ['--disable-server']] :
      app === 'files' ? ['thunar', [this.workspace]] :
        [this.chromium, ['--no-first-run', '--no-default-browser-check', '--disable-background-networking',
          '--user-data-dir=' + path.join(this.home, 'chromium'), '--ozone-platform=x11',
          '--password-store=basic', '--start-maximized', 'about:blank']];
    if (state) state.dispatched = true;
    const child = this.child(spec[0], spec[1], { persistent: true });
    await wait(150);
    aborted(signal);
    if (child.exitCode !== null && child.exitCode !== 0) await child.result;
    return { app };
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
  async close() {
    this.stopping = true;
    this.interrupt();
    await Promise.allSettled([...this.children].map(child => this.settle(child)));
    // D-Bus activated applications may daemonize into a different process
    // group. The runtime is only admitted in its dedicated per-Bot container,
    // whose private PID namespace contains no Node service or other Bot.
    if (this.sessionDir && this.available) await this.closeOrphans();
    this.clipboard = null;
    this.children.clear();
    this.commands.clear();
    this.env = null;
    if (this.sessionDir) await fsp.rm(this.sessionDir, { recursive: true, force: true });
    this.sessionDir = null;
  }
  async closeOrphans() {
    const ownUid = process.getuid();
    const live = async () => {
      const pids = [];
      for (const name of await fsp.readdir('/proc')) {
        const pid = Number(name);
        if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
        try {
          const status = await fsp.readFile('/proc/' + pid + '/status', 'utf8');
          const uid = status.match(/^Uid:\s+(\d+)/m);
          if (uid && Number(uid[1]) === ownUid && !/^State:\s+Z/m.test(status)) pids.push(pid);
        } catch (_) {}
      }
      return pids;
    };
    const end = Date.now() + 2500;
    let signal = 'SIGTERM';
    for (;;) {
      const pids = await live();
      if (!pids.length) return;
      if (Date.now() >= end) fail('桌面进程仍未退出，关闭结果未确认', 'DESKTOP_CLOSE_UNCONFIRMED');
      for (const pid of pids) { try { process.kill(pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      await wait(signal === 'SIGTERM' ? 150 : 50);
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
module.exports = { LinuxDesktop, guiEnvironment };
