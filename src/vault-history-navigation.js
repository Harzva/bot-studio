'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const MAX_FRAME = 4096;
const NAV_TIMEOUT = 30000;
const fault = (code, message) => Object.assign(new Error(message), { code });
const unavailable = () => fault('VAULT_TARGET_UNAVAILABLE', '这条历史消息已变更，或资料库当前不可用');
const cancelled = () => fault('VAULT_TARGET_CANCELLED', '已选择另一条历史消息');

function targetIds(value) {
  if (!value || typeof value !== 'object' ||
      !/^[a-z0-9][a-z0-9-]{0,39}$/.test(String(value.vaultId)) || typeof value.vaultId !== 'string' ||
      typeof value.threadId !== 'string' || !/^thread_[a-f0-9]{40}$/.test(value.threadId) ||
      (value.messageId !== null && (typeof value.messageId !== 'string' || !/^vault-history-[a-f0-9]{40}$/.test(value.messageId))) ||
      (value.messageId === null && (value.query != null || value.snapshot != null)) ||
      (value.snapshot != null && (typeof value.snapshot !== 'string' || !value.snapshot || value.snapshot.length > 128)) ||
      (value.query != null && (typeof value.query !== 'string' || value.query.includes('\0') || [...value.query].length > 200))) throw unavailable();
  return {vaultId:value.vaultId, threadId:value.threadId, messageId:value.messageId,
    ...(value.query ? {query:value.query} : {}), ...(value.snapshot ? {snapshot:value.snapshot} : {})};
}

function parseVaultLink(value) {
  if (typeof value !== 'string' || value.length > 220) return null;
  const match = /^botstudio:\/\/vault\/([a-z0-9][a-z0-9-]{0,39})\/thread\/(thread_[a-f0-9]{40})(?:\?msg=(vault-history-[a-f0-9]{40}))?$/.exec(value);
  if (!match || match[0] !== value) return null;
  return {vaultId:match[1], threadId:match[2], messageId:match[3] || null};
}

function socketName(dataDir) {
  // Vault profiles have separate HOME and TMPDIR. All windows of this OS user
  // must agree on the rendezvous directory, even when the app was cold-started.
  const dir = path.join(fs.realpathSync('/tmp'), 'botstudio-history-' + process.getuid());
  try { fs.mkdirSync(dir, {mode:0o700}); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.realpathSync(dir) !== dir) throw unavailable();
  return path.join(dir, crypto.createHash('sha256').update(fs.realpathSync(dataDir)).digest('hex').slice(0, 32) + '.sock');
}

function readFrame(socket, consume) {
  let size = 0;
  const chunks = [];
  function onData(chunk) {
    size += chunk.length;
    if (size > MAX_FRAME) return socket.destroy(unavailable());
    chunks.push(chunk);
    if (!chunk.includes(10)) return;
    socket.removeListener('data', onData);
    try { consume(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch { socket.destroy(unavailable()); }
  }
  socket.on('data', onData);
}

function launchVault(target, {executable, appPath, defaultApp, profileShareUrl}) {
  const home = target.homeDir;
  const user = os.userInfo();
  const config = {HOME:home, CFFIXED_USER_HOME:home, PATH:process.env.PATH, LANG:process.env.LANG || 'zh_CN.UTF-8',
    USER:user.username, LOGNAME:user.username, SHELL:'/bin/zsh',
    OPENBOT_USERDATA:target.dataDir, OPENBOT_USER_DATA:target.dataDir};
  if (typeof profileShareUrl === 'string') config.OPENBOT_PROFILE_SHARE_URL = profileShareUrl;
  if (target.defaultProfile) {
    const {canonicalDesktopVaultPaths, defaultVaultLocation} = require('./vault-history-library');
    const checked = defaultVaultLocation(canonicalDesktopVaultPaths().depot);
    if (!checked || checked.dataDir !== target.dataDir || checked.homeDir !== home || checked.vaultDir !== target.vaultDir) throw unavailable();
  } else {
    Object.assign(config, {OPENBOT_STUDIO_VAULT_ID:target.vaultId, OPENBOT_ACCOUNT_URL:'', OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',
      OPENBOT_CODEX_HISTORY_SOURCES:'[]', OPENBOT_AGENT_HISTORY_SOURCES:'[]'});
    for (const [key, part] of Object.entries({TMPDIR:'tmp',XDG_CONFIG_HOME:'config',XDG_CACHE_HOME:'cache',XDG_DATA_HOME:'share',CODEX_HOME:'codex'})) {
      const dir = path.join(home, part);
      fs.mkdirSync(dir, {recursive:true, mode:0o700});
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.realpathSync(dir) !== dir) throw unavailable();
      config[key] = dir;
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, defaultApp ? [appPath] : [], {cwd:target.vaultDir, env:config, detached:true, stdio:'ignore'});
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function sendTarget(address, target, signal, deadline) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    let connected = false, received = false;
    const abort = () => socket.destroy(cancelled());
    signal.addEventListener('abort', abort, {once:true});
    if (signal.aborted) abort();
    socket.setTimeout(Math.max(1, deadline - Date.now()), () => socket.destroy(unavailable()));
    socket.once('connect', () => { connected = true; socket.write(JSON.stringify(target) + '\n'); });
    socket.on('error', error => {
      if (!connected && ['ENOENT','ECONNREFUSED'].includes(error.code)) resolve(null);
      else reject(error);
    });
    readFrame(socket, reply => {
      received = true;
      socket.end();
      if (target.returnSearch && reply.ok && reply.returnSearch === target.returnSearch) resolve(reply);
      else if (!target.returnSearch && reply.ok && reply.threadId === target.threadId && reply.messageId === target.messageId && reply.vaultId === target.vaultId) resolve(reply);
      else reject(reply.code === 'VAULT_TARGET_CANCELLED' ? cancelled() : unavailable());
    });
    socket.on('close', () => {
      signal.removeEventListener('abort', abort);
      if (!received) reject(unavailable());
    });
  });
}

class VaultHistoryNavigation {
  constructor({dataDir, library, show, launch, verify, focusSearch, cancelDisplay, timeout = NAV_TIMEOUT}) {
    Object.assign(this, {dataDir, library, show, launch, verify, focusSearch, cancelDisplay, timeout});
    this.ready = false;
    this.server = null;
    this.pending = null;
    this.outgoing = null;
    this.closed = false;
  }
  async resolveCurrent(ids, signal) {
    // A foreground write/checkpoint can invalidate an otherwise sound read.
    // Retry only this read, including every scope and snapshot check each time.
    for (const pause of [0, 45, 140]) {
      if (pause) await delay(pause, undefined, {signal});
      if (signal.aborted) throw cancelled();
      try { return this.library.resolve(ids); }
      catch (error) {
        if (pause === 140 || error.code !== 'UW_HISTORY_VAULT_UNAVAILABLE') throw error;
      }
    }
  }
  async start() {
    if (this.server || this.closed || path.basename(this.dataDir) !== 'data') return;
    const entry = this.library.list().find(item => item.current);
    if (!entry) return;
    const address = socketName(this.dataDir);
    // Called by the Electron single-instance lock owner for this dataDir.
    try {
      const stat = fs.lstatSync(address);
      if (!stat.isSocket() || stat.uid !== process.getuid()) throw unavailable();
      fs.unlinkSync(address);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const server = net.createServer(socket => {
      const controller = new AbortController();
      socket.on('error', () => {});
      socket.on('close', () => controller.abort());
      socket.setTimeout(this.timeout, () => socket.destroy());
      readFrame(socket, async input => {
        try {
          const ids = targetIds(input);
          if (ids.vaultId !== entry.vaultId) throw unavailable();
          const target = await this.resolveCurrent(ids, controller.signal);
          const result = await this.display(ids, target, controller.signal, input.back);
          if (!socket.destroyed) socket.end(JSON.stringify(result) + '\n');
        } catch (error) {
          if (!socket.destroyed) socket.end(JSON.stringify({ok:false, code:error.code}) + '\n');
        }
      });
    });
    this.server = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, () => { server.removeListener('error', reject); resolve(); });
    });
    server.on('error', () => {});
    server.unref();
  }
  async open(input, {fromSearch = true} = {}) {
    const ids = targetIds(input);
    this.outgoing?.abort();
    const controller = new AbortController();
    this.outgoing = controller;
    try {
      const target = await this.resolveCurrent(ids, controller.signal);
      const back = fromSearch && this.focusSearch ? await this.createReturnPoint() : null;
      if (controller.signal.aborted) throw cancelled();
      if (target.dataDir === this.dataDir) return await this.display(ids, target, controller.signal, back);
      const address = socketName(target.dataDir), until = Date.now() + this.timeout;
      const packet = {...ids, back};
      const existing = await sendTarget(address, packet, controller.signal, until);
      if (existing) return existing;
      if (controller.signal.aborted) throw cancelled();
      await this.launch(target);
      while (Date.now() < until && !controller.signal.aborted) {
        await delay(150, undefined, {signal:controller.signal});
        const reply = await sendTarget(address, packet, controller.signal, until);
        if (reply) return reply;
      }
      throw unavailable();
    } finally { if (this.outgoing === controller) this.outgoing = null; }
  }
  async createReturnPoint() {
    this.backServer?.close();
    const token = crypto.randomBytes(16).toString('hex');
    const address = path.join(path.dirname(socketName(this.dataDir)), 'back-' + token + '.sock');
    const server = net.createServer(socket => {
      socket.on('error', () => {});
      socket.setTimeout(2000, () => socket.destroy());
      readFrame(socket, input => {
        if (input?.returnSearch !== token) return socket.end('{"ok":false}\n');
        this.focusSearch();
        socket.end(JSON.stringify({ok:true, returnSearch:token}) + '\n');
      });
    });
    this.backServer = server;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(address, resolve); });
    server.unref();
    return token;
  }
  async returnToSearch(requestId) {
    if (!this.lastDisplay || this.lastDisplay.requestId !== requestId) throw unavailable();
    const token = this.lastDisplay.back;
    const address = path.join(path.dirname(socketName(this.dataDir)), 'back-' + token + '.sock');
    const reply = await sendTarget(address, {returnSearch:token}, new AbortController().signal, Date.now() + 3000);
    if (!reply?.ok) throw unavailable();
    return {ok:true};
  }
  async display(ids, target, signal, back) {
    if (this.closed || target.dataDir !== this.dataDir) throw unavailable();
    if (signal.aborted) throw cancelled();
    this.pending?.reject(cancelled());
    const requestId = crypto.randomUUID();
    // Reserve the slot before performing any asynchronous permission checks.
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); if (this.pending === pending) this.pending = null; };
      const abort = () => pending.reject(cancelled());
      const timer = setTimeout(() => pending.reject(unavailable()), this.timeout);
      const canReturn = typeof back === 'string' && /^[a-f0-9]{32}$/.test(back);
      const pending = { requestId, ids, sent:false, verified:false, payload:{...ids, requestId, canReturn, botRef:target.botRef},
        resolve:() => {
          this.lastDisplay = canReturn ? {requestId, back} : null;
          cleanup(); resolve({ok:true,vaultId:ids.vaultId,threadId:ids.threadId,messageId:ids.messageId});
        },
        reject:error => {
          if (this.pending === pending && pending.sent) this.cancelDisplay?.({requestId});
          cleanup();
          reject(error);
        } };
      this.pending = pending;
      signal.addEventListener('abort', abort, {once:true});
      Promise.resolve().then(() => this.verify?.(ids, target)).then(() => {
        if (this.pending === pending) { pending.verified = true; this.flush(); }
      }).catch(error => pending.reject(error));
    });
  }
  rendererReady() { this.ready = true; this.flush(); return {ok:true}; }
  rendererGone() { this.ready = false; if (this.pending?.sent) this.pending.reject(unavailable()); }
  flush() {
    const item = this.pending;
    if (!this.ready || !item?.verified || item.sent) return;
    item.sent = true;
    try { this.show(item.payload); } catch (error) { item.reject(error); }
  }
  finish(input) {
    const item = this.pending;
    if (!item?.sent || input?.requestId !== item.requestId) return {ok:false};
    if (input.ok === true && input.threadId === item.ids.threadId && input.messageId === item.ids.messageId) item.resolve();
    else item.reject(unavailable());
    return {ok:true};
  }
  close() {
    this.closed = true;
    this.outgoing?.abort();
    this.pending?.reject(unavailable());
    if (this.server?.listening) this.server.close();
    if (this.backServer?.listening) this.backServer.close();
  }
}

module.exports = {VaultHistoryNavigation, launchVault, parseVaultLink};
