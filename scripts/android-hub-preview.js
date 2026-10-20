#!/usr/bin/env node
'use strict';

// Development bootstrap, not an App-data migration or a released Hub bundle.
// The Hub implementation is explicitly supplied from its separate worktree.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { acquireNodeInstanceLock } = require('../src/node-instance-lock');
const { writeJson } = require('../src/persistence');

const KIND = 'openbot-android-preview';
const BOT_IDS = ['android_brain', 'android_worker'];
function fail(message) { throw Object.assign(new Error(message), { code: 'ANDROID_PREVIEW_REFUSED' }); }
function argsOf(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--with-model') {
      if (Object.hasOwn(result, 'with-model')) fail('Duplicate option: ' + key);
      result['with-model'] = true;
      continue;
    }
    if (!['--home', '--hub-source', '--browser', '--node-port', '--hub-port', '--hub-host', '--tls-cert', '--tls-key'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--'))
      fail('Use --home DIR --hub-source DIR [--browser FILE] [--node-port PORT] [--hub-port PORT] [--hub-host IPV4 --tls-cert FILE --tls-key FILE] [--with-model].');
    if (Object.hasOwn(result, key.slice(2))) fail('Duplicate option: ' + key);
    result[key.slice(2)] = argv[++i];
  }
  return result;
}
function portOf(value, fallback) {
  const port = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) fail('Preview ports must be integers from 1024 to 65535.');
  return port;
}
function privateDir(dir) {
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()))
    fail('Preview directories must be owner-only real directories (0700): ' + dir);
}
function privateJson(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
        (process.getuid && stat.uid !== process.getuid()) || stat.size > 8192) fail('Unsafe private preview file: ' + file);
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    fail('Cannot safely read preview metadata: ' + path.basename(file));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
async function hubSocket(dir) {
  const file = path.join(dir, 'hub-instance.sock');
  if (Buffer.byteLength(file) > 100) fail('Hub socket path is too long; use a shorter dedicated --home.');
  // The existing Hub CLI uses this exact socket. Unknown or stale sockets are
  // deliberately not removed: manual inspection is safer than stealing it.
  if (fs.existsSync(file)) fail('Hub socket already exists; stop its owner or inspect the stale socket manually.');
  const socket = net.createServer(client => client.destroy());
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(file, resolve);
  });
  fs.chmodSync(file, 0o600);
  return { release: () => new Promise(resolve => socket.close(resolve)) };
}
function mobileRoutes(handler, chat) {
  const web = path.resolve(__dirname, '../integrations/android-preview/web');
  const assets = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/mobile.css': ['styles.css', 'text/css; charset=utf-8'],
    '/mobile.js': ['app.js', 'text/javascript; charset=utf-8']
  };
  return async (req, res) => {
    if (await chat(req, res)) return;
    const pathname = new URL(req.url || '/', 'http://preview').pathname;
    const asset = ['GET', 'HEAD'].includes(req.method) && assets[pathname];
    if (asset) {
      const bytes = fs.readFileSync(path.join(web, asset[0]));
      res.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': bytes.length,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" });
      res.end(req.method === 'HEAD' ? undefined : bytes);
      return;
    }
    if (req.method === 'GET' && pathname === '/account') {
      const original = req.url;
      try { req.url = '/'; await handler(req, res); }
      finally { req.url = original; }
      return;
    }
    return handler(req, res);
  };
}
function hubRequestBarrier(hub, chat) {
  const handlers = hub.server.listeners('request');
  if (handlers.length !== 1) fail('Hub request contract changed; inspect its shutdown integration.');
  const active = new Set();
  let stopping = false;
  const handler = mobileRoutes(handlers[0], chat);
  hub.server.removeListener('request', handlers[0]);
  hub.server.on('request', (req, res) => {
    if (stopping) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, code: 'PREVIEW_CLOSING', message: '联调服务正在停止' }));
      return;
    }
    const pending = Promise.resolve().then(() => handler(req, res)).catch(() => {
      if (!res.destroyed && !res.headersSent) {
        const bytes = JSON.stringify({ ok: false, code: 'PREVIEW_REQUEST_FAILED', message: '联调页面暂不可用，请检查本机服务。' });
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(bytes);
      } else if (!res.destroyed) res.destroy();
    });
    active.add(pending);
    pending.then(() => active.delete(pending), () => active.delete(pending));
  });
  return {
    stop() { stopping = true; },
    async drain() { while (active.size) await Promise.allSettled([...active]); }
  };
}
function configureModels(runtime, enabled) {
  if (!enabled) {
    runtime.config.effective = () => ({ apiKey: '', baseUrl: '', model: '', profileId: '', telegramApiBase: '' });
    return;
  }
  const saved = privateJson(path.join(runtime.home, 'config.json'));
  const id = saved?.activeProfileId;
  const profiles = Array.isArray(saved?.profiles) ? saved.profiles.filter(profile => profile?.id === id) : [];
  if (typeof id !== 'string' || !id || profiles.length !== 1) fail('--with-model requires one explicitly selected named profile in private node/config.json.');
  const profile = profiles[0];
  if (['apiKey', 'baseUrl', 'model'].some(key => typeof profile[key] !== 'string' || !profile[key].trim()))
    fail('--with-model requires an explicit profile key, baseUrl and model; ambient credentials are not accepted.');
  let url;
  try { url = new URL(profile.baseUrl); } catch (_) { fail('Configured model baseUrl is invalid.'); }
  if ((!['https:'].includes(url.protocol) && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash || profile.model.trim() === 'custom')
    fail('Configured model baseUrl must use HTTPS (or local HTTP) with no credentials, query or fragment, and an explicit model.');
  runtime.config.data = saved;
  const effective = runtime.config.effective.bind(runtime.config);
  const read = () => {
    const value = effective(id);
    if (value.source !== 'profile' || value.profileId !== id || !value.apiKey || !value.baseUrl || !value.model)
      fail('Configured model profile could not be resolved without ambient credentials.');
    return { ...value, apiKey: value.apiKey.trim(), baseUrl: value.baseUrl.trim(), model: value.model.trim(), telegramApiBase: '' };
  };
  read();
  runtime.config.effective = profileId => {
    if (profileId && profileId !== id) fail('Only the explicitly selected preview model profile is available.');
    return read();
  };
}
function seed() {
  const primary = 'HarvisBrain · 联调';
  return { version: 3, activeId: BOT_IDS[0], primaryBotId: BOT_IDS[0], shared: { files: [], skills: [] },
    showToolDetails: false, showProgress: true, bots: BOT_IDS.map((id, i) => ({ id,
      name: i ? 'ScoutBot · 联调' : primary,
      persona: '仅用于手机连接与设备授权联调，不是已有桌面 Bot。',
      model: '', harness: 'legacy', toolsEnabled: false, messages: [], files: [], skills: [],
      channels: {}, memory: { profile: '', journal: [] }, createdAt: Date.now() })) };
}

// 预览开箱自带的两份示例文件：手机「文件」入口第一眼就有东西可看。
// 元数据进 bots.json，字节走 store.writeFile（同一套路径守卫）。
function seedFiles(runtime) {
  const guide = '# 欢迎使用 OpenBot 文件浏览\n\n这是服务器端 Bot 空间里的一个 Markdown 示例。\n\n- 手机点开即可渲染\n- 桌面端查看器同一种口径\n- 执行 Bot 产出的文件也会出现在这里\n\n| 入口 | 位置 |\n| --- | --- |\n| 文件列表 | 头部「文件」 |\n| 查看器 | 点任意文件 |\n\n```js\nconsole.log("hello from the node home");\n```\n';
  const notes = '联调便签：这份文件在 Node home 的 spaces 目录里，经 Hub 同源代理送达手机。\n';
  const written = runtime.store.writeFile(BOT_IDS[0], '使用指南.md', guide);
  if (written.ok) {
    const bot = runtime.state.bots.find(b => b && b.id === BOT_IDS[0]);
    if (bot) bot.files.push({ id: 'f_seed_1', name: written.path && require('path').basename(written.path), size: written.bytes, ts: Date.now() });
  }
  const notesWritten = runtime.store.writeFile(BOT_IDS[0], '联调便签.txt', notes);
  if (notesWritten.ok) {
    const bot = runtime.state.bots.find(b => b && b.id === BOT_IDS[0]);
    if (bot) bot.files.push({ id: 'f_seed_2', name: require('path').basename(notesWritten.path), size: notesWritten.bytes, ts: Date.now() });
  }
  return runtime.replaceState(runtime.state);
}

async function startPreview(options = {}) {
  if (!options.home || !options.hubSource) fail('Explicit --home and --hub-source are required. Existing App data is never adopted.');
  if (options.withModel !== undefined && typeof options.withModel !== 'boolean') fail('withModel must be a boolean; use the explicit --with-model flag.');
  const hubHost = options.hubHost === undefined ? '127.0.0.1' : options.hubHost;
  if (typeof hubHost !== 'string' || !net.isIPv4(hubHost) || hubHost === '0.0.0.0')
    fail('--hub-host must be a specific IPv4 address; wildcard addresses and hostnames are not accepted.');
  const certGiven = options.tlsCert !== undefined, keyGiven = options.tlsKey !== undefined;
  if (certGiven !== keyGiven || (certGiven && [options.tlsCert, options.tlsKey].some(value => typeof value !== 'string' || !value)))
    fail('--tls-cert and --tls-key must be supplied together as explicit file paths.');
  // The existing Hub permits cleartext only on its exact loopback listener.
  // No flag, inferred interface or certificate generation opens a LAN socket.
  if (hubHost !== '127.0.0.1' && !certGiven) fail('A non-default Hub IPv4 listener requires explicit TLS certificate and key files.');
  const loadedTls = certGiven ? await require('../src/preview-tls').loadPreviewTls({
    certFile: path.resolve(options.tlsCert), keyFile: path.resolve(options.tlsKey), host: hubHost
  }) : null;
  const inputHome = path.resolve(options.home);
  const hubSource = fs.realpathSync(path.resolve(options.hubSource));
  for (const file of ['src/hub-store.js', 'node/hub-server.js']) {
    if (!fs.statSync(path.join(hubSource, file)).isFile()) fail('Supplied Hub source is incomplete.');
  }
  const nodePort = portOf(options.nodePort, 14728), hubPort = portOf(options.hubPort, 14828);
  if (nodePort === hubPort) fail('Node and Hub need different ports.');
  const browser = path.resolve(options.browser || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium'));
  fs.accessSync(browser, fs.constants.X_OK);
  privateDir(inputHome);
  const home = fs.realpathSync(inputHome), markerFile = path.join(home, 'preview.json');
  const marker = privateJson(markerFile);
  if (marker ? marker.kind !== KIND || marker.version !== 1 : fs.readdirSync(home).length)
    fail('Home must be empty or an existing marked Android preview; refusing unrelated data.');
  const credentialFile = path.join(home, 'owner.json'), receiptFile = path.join(home, 'receipt.json');
  const nodeUrl = 'http://127.0.0.1:' + nodePort, hubUrl = (loadedTls ? 'https://' : 'http://') + hubHost + ':' + hubPort;
  let owner = privateJson(credentialFile);
  // Issuer is an identity boundary, not a listener setting to migrate on restart.
  // Reject before starting either writer; use a separate LAN development home.
  if (owner && (owner.kind !== KIND || owner.version !== 1 || owner.username !== 'owner' || owner.issuer !== hubUrl ||
      typeof owner.password !== 'string' || owner.password.length < 32))
    fail('Owner record does not match this preview issuer; use a separate home instead of migrating existing accounts.');
  const nodeHome = path.join(home, 'node'), hubHome = path.join(home, 'hub');
  if (Buffer.byteLength(path.join(hubHome, 'hub-instance.sock')) > 100) fail('Hub socket path is too long; use a shorter dedicated --home.');
  privateDir(nodeHome); privateDir(hubHome);
  let nodeLock, hubLock, runtime, node, hub, hubBarrier, closing, receipt;
  function close() {
    if (closing) return closing;
    closing = (async () => {
      hubBarrier?.stop();
      const results = await Promise.allSettled([
        hub ? Promise.allSettled([hub.close(), hubBarrier?.drain()]).then(results => {
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
        }) : undefined,
        node ? node.close() : runtime?.stop()
      ]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason; // keep writer ownership until process exit
      if (receipt) writeJson(receiptFile, { ...receipt, status: 'stopped', stoppedAt: new Date().toISOString() });
      if (hubLock) await hubLock.release();
      if (nodeLock) await nodeLock.release();
    })();
    return closing;
  }
  try {
    nodeLock = await acquireNodeInstanceLock(nodeHome);
    hubLock = await hubSocket(hubHome);
    if (!marker) writeJson(markerFile, { kind: KIND, version: 1, createdAt: new Date().toISOString() });
    runtime = new NodeRuntime({ home: nodeHome, startChannels: false,
      device: loadedTls ? 'Android HTTPS preview' : 'Android USB preview', log() {} });
    // An explicit opt-in reads this preview's private named profile only;
    // default directory/permission checks never borrow ambient credentials.
    configureModels(runtime, options.withModel === true);
    if (runtime.store.lastError) fail('Existing preview Bot data needs manual recovery.');
    if (!fs.existsSync(runtime.store.file)) {
      const saved = runtime.replaceState(seed());
      if (!saved.ok) fail('Cannot initialize preview Bots.');
      const seededFiles = seedFiles(runtime);
      if (!seededFiles.ok) fail('Cannot initialize preview sample files.');
    }
    if (runtime.state.primaryBotId !== BOT_IDS[0] || runtime.state.bots.length !== 2 ||
        runtime.state.bots.some(bot => !BOT_IDS.includes(bot.id) || bot.toolsEnabled || bot.agent || bot.model || Object.keys(bot.channels || {}).length))
      fail('Preview Bot configuration changed; refusing to overwrite it or enable models.');
    runtime.enableExecution({ executablePath: browser });
    const gateway = runtime.enableIntegrations();
    runtime.start();
    node = createNodeServer({ runtime, rateLimit: 0 });
    await node.listen(nodePort, '127.0.0.1');
    const description = runtime.execution.describe();
    if (!description.ok || !description.available) fail('Node browser capability check failed; configure a usable --browser.');
    const { HubStore } = require(path.join(hubSource, 'src/hub-store.js'));
    const { createHubServer } = require(path.join(hubSource, 'node/hub-server.js'));
    const { NodeClient } = require(path.join(hubSource, 'src/remote.js'));
    const store = new HubStore(hubHome);
    if (!owner) {
      if (store.data || store.warning) fail('Existing Hub has no matching private owner record; inspect manually.');
      owner = { version: 1, kind: KIND, username: 'owner', password: crypto.randomBytes(30).toString('base64url'), issuer: hubUrl };
      writeJson(credentialFile, owner);
    }
    if (owner.kind !== KIND || owner.version !== 1 || owner.username !== 'owner' || owner.issuer !== hubUrl ||
        typeof owner.password !== 'string' || owner.password.length < 32) fail('Owner record does not match this preview issuer.');
    if (!store.data && !store.warning) await store.initialize({ issuer: hubUrl,
      node: { url: nodeUrl, token: runtime.token, hostId: description.host.id },
      username: owner.username, password: owner.password, bots: BOT_IDS });
    store.assertReady();
    if (store.data.issuer !== hubUrl || store.data.node.url !== nodeUrl || store.data.node.hostId !== description.host.id ||
        store.data.node.token !== runtime.token || store.data.users.length !== 1 ||
        store.data.users[0].username !== owner.username ||
        [...store.data.users[0].bots].sort().join() !== [...BOT_IDS].sort().join())
      fail('Existing Hub binding differs; refusing to migrate or overwrite it.');
    // This Hub worktree predates Node's global primary metadata. It filters
    // Bot rows by principal but spreads other descriptor fields unchanged.
    // Omit globals for every preview device until Hub owns a proper projection;
    // the existing authorized Bot rows (including isPrimary) still survive.
    class PreviewNodeClient extends NodeClient {
      async executionDescribe(...args) {
        const { primaryBotId, primaryBot, primaryStatus, ...description } = await super.executionDescribe(...args);
        return description;
      }
    }
    hub = createHubServer({ store, tls: loadedTls?.tls, clientFactory: options => new PreviewNodeClient(options) });
    const { createHubChatPreview } = require('../src/hub-chat-preview');
    const { createHubFilesPreview } = require('../src/hub-files-preview');
    // 文件面在前：不匹配 /api/hub/files* 的路径返回 false，落回聊天面。共用同一会话闸门。
    const chatPreview = createHubChatPreview({ store, gateway });
    const filesPreview = createHubFilesPreview({ store, gateway });
    hubBarrier = hubRequestBarrier(hub, (req, res) =>
      Promise.resolve(filesPreview(req, res)).then(handled => handled || chatPreview(req, res)));
    await hub.listen(hubPort, hubHost);
    receipt = { ok: true, mode: KIND, status: 'listening', pid: process.pid, startedAt: new Date().toISOString(),
      nodeUrl, hubUrl, credentialFile, receiptFile, home, hostId: description.host.id, hubId: store.data.id,
      primaryBotId: runtime.state.primaryBotId, bots: runtime.state.bots.map(bot => ({ id: bot.id, name: bot.name })),
      modelCallsEnabled: options.withModel === true, existingAppShared: false, hubHost, tls: loadedTls?.metadata || null,
      network: hubHost !== '127.0.0.1' ? 'explicit IPv4 HTTPS listener; Wi-Fi reachability requires device verification'
        : loadedTls ? 'TLS loopback, not Wi-Fi' : 'loopback/USB reverse, not Wi-Fi',
      profile: hubHost !== '127.0.0.1' ? 'independent LAN HTTPS development profile' : 'independent loopback development profile',
      accountScope: 'This dedicated home only; no existing App or other preview account synchronization.',
      primaryMetadataProjection: 'Global fields omitted before legacy Hub filtering; authorized Bot rows retained.',
      hubSource: { path: hubSource, dependency: 'separate development worktree; not copied or bundled',
        sha256: Object.fromEntries(['src/hub-store.js', 'node/hub-server.js'].map(file => [file,
          crypto.createHash('sha256').update(fs.readFileSync(path.join(hubSource, file))).digest('hex')])) } };
    writeJson(receiptFile, receipt);
    return { receipt, close };
  } catch (error) {
    try { await close(); } catch (_) { /* retain locks; caller must exit */ }
    throw error;
  }
}

async function main() {
  const args = argsOf(process.argv.slice(2));
  let starting, stopRequested = false;
  const stop = signal => {
    if (stopRequested) return;
    stopRequested = true;
    process.stderr.write('Stopping Android preview (' + signal + ')…\n');
    const deadline = setTimeout(() => process.exit(1), 5000);
    Promise.resolve(starting).then(handle => handle?.close()).then(() => {
      clearTimeout(deadline); process.exit(0);
    }, () => process.exit(1));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  starting = startPreview({ home: args.home, hubSource: args['hub-source'], browser: args.browser,
    nodePort: args['node-port'], hubPort: args['hub-port'], hubHost: args['hub-host'],
    tlsCert: args['tls-cert'], tlsKey: args['tls-key'], withModel: args['with-model'] === true });
  const preview = await starting;
  if (!stopRequested) process.stdout.write(JSON.stringify(preview.receipt) + '\n');
}

if (require.main === module) main().catch(error => { process.stderr.write('Android preview: ' + error.message + '\n'); process.exit(1); });
module.exports = { startPreview, argsOf };
