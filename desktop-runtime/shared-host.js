'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DesktopRuntime } = require('./runtime');
const { LinuxDesktop } = require('./linux-desktop');
const { createDesktopServer } = require('./server');
const { readDesktopConfig, validateDesktopConfig } = require('./config');

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw Object.assign(new Error(label + ' 必须是绝对路径'), { code: 'BAD_DESKTOP_CONFIG' });
  }
  return path.resolve(value);
}
async function directory(dir) {
  // Check the existing ancestor before recursive mkdir: an override through a
  // symlink must not create directories outside the operator-selected tree.
  let ancestor = dir;
  for (;;) {
    try {
      const stat = await fs.promises.lstat(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.promises.realpath(ancestor) !== ancestor) {
        throw Object.assign(new Error('桌面目录必须为真实的受管理目录'), { code: 'BAD_DESKTOP_CONFIG' });
      }
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.promises.realpath(dir) !== dir || (stat.mode & 0o007)) {
    throw Object.assign(new Error('桌面目录必须为真实的受管理目录'), { code: 'BAD_DESKTOP_CONFIG' });
  }
}

// One ordinary process, many lightweight protocol endpoints. A socket is only
// a Bot routing address: it allocates no VM/container, browser or X server.
class SharedDesktopHost {
  constructor({ config, home, workspace, chromium, tempDir, backendFactory } = {}) {
    this.config = validateDesktopConfig(config);
    this.home = absolute(home, '桌面资料根目录');
    this.workspace = absolute(workspace, '共享工作目录');
    this.chromium = chromium;
    this.tempDir = tempDir;
    this.backendFactory = backendFactory || (options => new LinuxDesktop(options));
    this.entries = new Map();
    this.started = false;
    this.starting = null;
    this.stopping = null;
    this.stopped = false;
  }
  start() {
    if (this.stopped) return Promise.reject(Object.assign(new Error('桌面管理进程已关闭'), { code: 'DESKTOP_CLOSING' }));
    if (this.starting) return this.starting;
    this.starting = this._start();
    return this.starting;
  }
  async _start() {
    await directory(this.home);
    await directory(this.workspace);
    try {
      for (const [botId, raw] of Object.entries(this.config.runtimes)) {
        if (this.stopped) throw Object.assign(new Error('桌面管理进程正在关闭'), { code: 'DESKTOP_CLOSING' });
        const spec = typeof raw === 'string' ? { socketPath: raw } : raw;
        const workspace = spec.workspace === undefined ? this.workspace : absolute(spec.workspace, 'Bot 工作目录');
        await directory(workspace);
        const home = path.join(this.home, botId);
        await directory(home);
        await directory(path.dirname(spec.socketPath));
        const backend = this.backendFactory({ home, workspace,
          ...(this.chromium ? { chromium: this.chromium } : {}), ...(this.tempDir ? { tempDir: this.tempDir } : {}) });
        const runtime = new DesktopRuntime({ botId, backend, ...(spec.runtimeId ? { runtimeId: spec.runtimeId } : {}) });
        const server = createDesktopServer({ runtime, socketPath: spec.socketPath });
        await server.listen();
        this.entries.set(botId, { runtime, backend, server });
      }
      this.started = true;
      return this.status();
    } catch (error) {
      const cleanup = await Promise.allSettled([...this.entries.values()].map(entry => entry.server.stop()));
      this.stopped = true;
      error.cleanupConfirmed = cleanup.every(result => result.status === 'fulfilled');
      throw error;
    }
  }
  status() {
    return { mode: 'shared-host', bots: [...this.entries.values()].map(entry => entry.runtime.health()) };
  }
  stop() {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.stopping = (async () => {
      if (this.starting) await this.starting.catch(() => {});
      const results = await Promise.allSettled([...this.entries.values()].map(entry => entry.server.stop()));
      const failed = results.filter(result => result.status === 'rejected');
      if (failed.length) throw new AggregateError(failed.map(result => result.reason), '桌面关闭尚未全部确认');
      this.started = false;
    })();
    return this.stopping;
  }
}

if (require.main === module) {
  let host;
  try {
    host = new SharedDesktopHost({
      config: readDesktopConfig(process.env.OPENBOT_DESKTOP_CONFIG || '/etc/openbot/desktop.json'),
      home: process.env.OPENBOT_DESKTOP_HOME || '/var/lib/openbot-desktops',
      workspace: process.env.OPENBOT_DESKTOP_WORKSPACE || '/var/lib/openbot-workspace',
      chromium: process.env.OPENBOT_DESKTOP_CHROMIUM,
      tempDir: process.env.OPENBOT_DESKTOP_TMP
    });
    host.start().then(value => process.stdout.write(JSON.stringify({ event: 'shared-desktops-listening', ...value }) + '\n'))
      .catch(error => { process.stderr.write(JSON.stringify({ event: 'shared-desktops-failed', code: error.code || 'START_FAILED', message: error.message }) + '\n'); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
      host.stop().catch(error => { process.stderr.write(JSON.stringify({ event: 'shared-desktops-close-failed', message: error.message }) + '\n'); process.exitCode = 1; });
    });
  } catch (error) {
    process.stderr.write(JSON.stringify({ event: 'shared-desktops-failed', code: error.code || 'START_FAILED', message: error.message }) + '\n');
    process.exitCode = 1;
  }
}

module.exports = { SharedDesktopHost };
