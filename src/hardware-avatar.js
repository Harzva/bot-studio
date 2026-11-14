'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const characters = require('../renderer/openbot-characters').characters;
const agentIds = require('../renderer/openbot-agent-avatars').ids;
const ids = new Set([...agentIds, ...characters.map(item => 'pal-' + item.id), 'orbit', 'sprout', 'pebble', 'wink', 'luma', 'nook', 'peek']);
const legacyColors = { orbit: '#719be9', sprout: '#7fb690', pebble: '#d5a36f', wink: '#d78da9', luma: '#cba75d', nook: '#a39aca', peek: '#2878f2' };
const fail = code => Object.assign(new Error(code), { code });

async function runHardwareEncoder(file, args, options) {
  let complete;
  const outcome = new Promise(resolve => { complete = resolve; });
  const child = execFile(file, args, { ...options, killSignal: 'SIGKILL' }, error => complete(error));
  // AbortError can arrive before the child has exited and closed its pipes.
  // Keep ownership until `close`, including aborted and timed-out encoders.
  const closed = new Promise(resolve => child.once('close', resolve));
  const [error] = await Promise.all([outcome, closed]);
  if (error) throw error;
}

class HardwareAvatarRenderer {
  constructor({ BrowserWindow, root, cacheDir, ffmpeg = path.join(require('node:os').homedir(), '.local/bin/ffmpeg') }) {
    Object.assign(this, { BrowserWindow, root, cacheDir, ffmpeg });
    this.cache = new Map(); this.windows = new Set(); this.controllers = new Set(); this.pending = new Set(); this.closed = false;
  }
  async render(input) {
    if (this.closed || input.signal?.aborted) throw fail('ABORT_ERR');
    if (!ids.has(input.avatar) || !/^[^\x00-\x1f\x7f]{1,96}$/u.test(input.name || '') ||
        (input.color !== undefined && !/^#[0-9a-f]{6}$/i.test(input.color))) throw fail('COMPANION_RENDER_INPUT_INVALID');
    const pose = input.pose || 'idle';
    if (!['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(pose)) throw fail('COMPANION_RENDER_INPUT_INVALID');
    if (input.secondaryAvatar !== undefined && (!ids.has(input.secondaryAvatar) ||
        (input.secondaryColor !== undefined && !/^#[0-9a-f]{6}$/i.test(input.secondaryColor)) ||
        (input.secondaryName !== undefined && !/^[^\x00-\x1f\x7f]{1,96}$/u.test(input.secondaryName)) ||
        (input.secondaryPose !== undefined && !['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(input.secondaryPose)))) {
      throw fail('COMPANION_RENDER_INPUT_INVALID');
    }
    let validatedPets = null;
    if (Array.isArray(input.pets) && input.pets.length > 0) {
      validatedPets = [];
      for (const p of input.pets) {
        if (!p || typeof p !== 'object') continue;
        const pAvatar = ids.has(p.avatar) ? p.avatar : 'orbit';
        const pDefaultColor = legacyColors[pAvatar] || characters.find(item => 'pal-' + item.id === pAvatar)?.color || '#719be9';
        const pColor = p.color && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : pDefaultColor;
        const pName = [...(p.name || 'Bot Studio')].slice(0, 48).join('');
        const pPose = ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(p.pose) ? p.pose : 'idle';
        validatedPets.push({ avatar: pAvatar, color: pColor, name: pName, pose: pPose });
      }
    }
    const defaultColor = legacyColors[input.avatar] || characters.find(item => 'pal-' + item.id === input.avatar)?.color || '#719be9';
    const secondaryDefaultColor = input.secondaryAvatar
      ? (legacyColors[input.secondaryAvatar] || characters.find(item => 'pal-' + item.id === input.secondaryAvatar)?.color || '#719be9')
      : undefined;
    const config = { avatar: input.avatar, color: input.color || defaultColor, name: [...input.name].slice(0, 48).join(''),
      pose, presence: pose, status: '', width: 160, height: 160, profile: 'avatar-only', v: 5,
      ...(input.secondaryAvatar ? {
        secondaryAvatar: input.secondaryAvatar,
        secondaryColor: input.secondaryColor || secondaryDefaultColor,
        secondaryName: [...(input.secondaryName || 'Bot Studio')].slice(0, 48).join(''),
        secondaryPose: input.secondaryPose || 'idle'
      } : {}),
      ...(validatedPets && validatedPets.length > 0 ? { pets: validatedPets } : {}) };
    const key = crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
    if (this.cache.has(key)) return Buffer.from(this.cache.get(key));
    const task = this.renderFrames(input, config, key).finally(() => this.pending.delete(task));
    this.pending.add(task);
    return task;
  }
  async renderFrames(input, config, key) {
    const controller = new AbortController(), signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
    this.controllers.add(controller);
    let win, dir;
    const check = () => { if (this.closed || signal.aborted) throw fail('ABORT_ERR'); };
    const stop = () => { if (win && !win.isDestroyed()) win.destroy(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      fs.accessSync(this.ffmpeg, fs.constants.X_OK);
      fs.mkdirSync(this.cacheDir, { recursive: true });
      dir = fs.mkdtempSync(path.join(this.cacheDir, 'render-'));
      win = new this.BrowserWindow({ width: 160, height: 160, useContentSize: true, show: false, frame: false,
        skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, offscreen: true, partition: 'openbot-hardware-avatar-render' } });
      this.windows.add(win);
      const page = pathToFileURL(path.join(this.root, 'renderer/hardware-avatar-render.html')).href;
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => { if (url !== page) event.preventDefault(); });
      win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => callback({ cancel: true }));
      await win.loadURL(page); check();
      await win.webContents.executeJavaScript(`window.OpenBotHardwareAvatar.render(${JSON.stringify(config)})`); check();
      for (let index = 0; index < 24; index++) {
        await win.webContents.executeJavaScript(`window.OpenBotHardwareAvatar.setTime(${index * 125})`); check();
        const frame = await win.webContents.capturePage({ x: 0, y: 0, width: 160, height: 160 }); check();
        const png = frame.resize({ width: 160, height: 160, quality: 'best' }).toPNG();
        if (!png.length || png.length > 1024 * 1024) throw fail('COMPANION_FRAME_INVALID');
        fs.writeFileSync(path.join(dir, `frame-${String(index).padStart(3, '0')}.png`), png);
      }
      stop(); this.windows.delete(win);
      const output = path.join(dir, 'companion.gif');
      await runHardwareEncoder(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-framerate', '8', '-i', path.join(dir, 'frame-%03d.png'),
        '-filter_complex', '[0:v]split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none',
        '-loop', '0', '-y', output], { signal, timeout: 30000, maxBuffer: 128 * 1024 });
      check(); const gif = fs.readFileSync(output);
      if (gif.length > 262144 || !/^GIF8[79]a$/.test(gif.subarray(0, 6).toString('ascii')) ||
          gif.readUInt16LE(6) !== 160 || gif.readUInt16LE(8) !== 160) throw fail('COMPANION_RENDER_LIMIT');
      this.cache.set(key, gif); while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value);
      return Buffer.from(gif);
    } catch (error) {
      if (signal.aborted || this.closed) throw fail('ABORT_ERR');
      throw fail(/^COMPANION_/.test(error.code || '') ? error.code : 'COMPANION_RENDER_FAILED');
    } finally {
      signal.removeEventListener('abort', stop);
      let cleanupError;
      try { stop(); } catch (error) { cleanupError = error; }
      this.windows.delete(win); this.controllers.delete(controller);
      try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { cleanupError ||= error; }
      if (cleanupError) throw fail('COMPANION_RENDER_CLEANUP_FAILED');
    }
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    let cleanupError;
    for (const controller of this.controllers) { try { controller.abort(); } catch (error) { cleanupError ||= error; } }
    for (const win of this.windows) { try { if (!win.isDestroyed()) win.destroy(); } catch (error) { cleanupError ||= error; } }
    this.windows.clear(); this.cache.clear();
    this.closePromise = (async () => {
      const results = await Promise.allSettled([...this.pending]);
      const failed = results.find(result => result.status === 'rejected' && result.reason?.code === 'COMPANION_RENDER_CLEANUP_FAILED');
      if (failed) throw failed.reason;
      if (cleanupError) throw fail('COMPANION_RENDER_CLEANUP_FAILED');
    })();
    return this.closePromise;
  }
}
module.exports = { HardwareAvatarRenderer, runHardwareEncoder };
