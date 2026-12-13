'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { evolutionLink, parseEvolutionLink } = require('../src/asset-evolution-navigation');
const { reflectionMarkdown } = require('../src/desktop-plugin-knowledge-brokers');
const root = path.resolve(__dirname, '..');
const method = 'method_' + 'a'.repeat(64);
const task = 'clitask_Delivery-1';
const candidate = 'experience_11111111-2222-4333-8444-555555555555';
const vault = 'botstudio://vault/test/thread/thread_' + 'a'.repeat(40);
const target = (kind, id) => ({ type: 'asset-evolution:target', kind, id });

test('old task/candidate links and new Markdown locators accept exactly one typed identifier', () => {
  for (const [kind, id] of [['task', task], ['method', method], ['candidate', candidate]]) {
    const url = 'botstudio://evolution/' + kind + '/' + id;
    assert.equal(evolutionLink(kind, id), url);
    assert.deepEqual(parseEvolutionLink(url), target(kind, id));
    for (const suffix of ['\n', '#open', '?approved=true', '/..', '\u200b', '?botId=a', '%00', '/any', '\u0000']) {
      assert.equal(parseEvolutionLink(url + suffix), null);
      assert.equal(evolutionLink(kind, id + suffix), null);
    }
    assert.equal(parseEvolutionLink(url.replace('://', '://person@')), null);
    assert.equal(parseEvolutionLink(url.replace('_', '%5F')), null);
  }
  for (const [kind, id] of [['candidate', task], ['task', method], ['method', candidate],
    ['task', 'clitask_' + 'a'.repeat(121)], ['method', method.toUpperCase()], ['__proto__', task],
    ['candidate', candidate.replace('-4333', '-1333')], ['candidate', candidate.replace('-8444', '-7444')]]) {
    assert.equal(evolutionLink(kind, id), null);
    assert.equal(parseEvolutionLink('botstudio://evolution/' + kind + '/' + id), null);
  }
  assert.equal(parseEvolutionLink(vault), null);
  const note = reflectionMarkdown({ id: method, title: '[unsafe](file:///x)' });
  assert(!note.includes('[unsafe]'));
  assert.deepEqual(parseEvolutionLink(note.match(/\((botstudio:[^)]+)\)/)[1]), target('method', method));
  assert.throws(() => reflectionMarkdown({ id: method + ')(file:///x)' }));
});

function harness(t, url) {
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'evolution-link-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const file = name => fs.readFileSync(path.join(root, name), 'utf8');
  const main = file('main.js');
  const lifecycle = file('src/main-domains/window-lifecycle.js');
  const startup = /      createWindow\(\);\n      mainCtx\.historyLinkHostReady = true;\n      if \(mainCtx\.pendingHistoryLink\).*\n/.exec(lifecycle);
  assert(startup);
  const app = Object.assign(new EventEmitter(), { getPath: () => profile, requestSingleInstanceLock: () => true });
  const history = [], received = [], sent = [], ipcRenderer = new EventEmitter();
  let bridge;
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, mainFrame: { url: '' }, getURL() { return this.mainFrame.url; },
    isLoadingMainFrame() { return !this.mainFrame.url; },
    send(channel, data) {
      assert.equal(channel, 'plugin-bridge:event');
      sent.push(data);
      ipcRenderer.emit(channel, {}, structuredClone(data));
    },
  });
  const window = { webContents: contents, isDestroyed: () => false };
  const ctx = vm.createContext({
    app, process: { argv: ['app', url] }, require: require('node:module').createRequire(path.join(root, 'main.js')),
    parsePermissionCardArgv: () => false, store: {}, win: null,
    executionClosing: false, shutdownStarted: false, profileWriteBlocked: false,
    createWindow() { assert.equal(ctx.win, null); ctx.win = window; },
    focusStudioWindow() { assert.equal(ctx.win, window); },
    getHistoryNavigation: () => ({ open: async ids => history.push(ids) }),
  });
  const section = main.slice(main.indexOf('const permissionCardSelfTest = parsePermissionCardArgv('),
    main.indexOf('function noForegroundLaunch()'));
  vm.runInContext(section, ctx);
  ctx.mainCtx = vm.runInContext('({get pendingHistoryLink(){return pendingHistoryLink},set pendingHistoryLink(v){pendingHistoryLink=v},set historyLinkHostReady(v){historyLinkHostReady=v},openExternalHistory})', ctx);
  const subscribe = () => {
    vm.runInNewContext(file('preload.js'), {
      process: { platform: 'darwin', argv: [] },
      require: id => {
        assert.equal(id, 'electron');
        return { ipcRenderer, contextBridge: { exposeInMainWorld(name, value) { if (name === 'openbotPluginBridge') bridge = value; } } };
      },
    });
    bridge.onEvent(event => received.push(event));
  };
  const ready = (destination = pathToFileURL(path.join(root, 'renderer/index.html')).href) => {
    contents.mainFrame.url = destination;
    contents.emit('did-finish-load');
  };
  const open = value => {
    let prevented = false;
    app.emit('open-url', { preventDefault() { prevented = true; } }, value);
    return prevented;
  };
  return { ctx, profile, app, history, contents, received, sent, open, subscribe, ready,
    start: () => vm.runInContext(startup[0], ctx) };
}

test('cold start waits for the subscribing renderer, then delivers only the latest locator through the real preload', t => {
  const f = harness(t, evolutionLink('task', task));
  f.start();
  assert.equal(f.ctx.mainCtx.pendingHistoryLink, null);
  assert.equal(f.open(evolutionLink('candidate', candidate)), true);
  assert.equal(f.open(evolutionLink('task', task) + '?approved=true'), false);
  assert.deepEqual(f.sent, []);
  assert.equal(f.contents.listenerCount('did-finish-load'), 1);
  f.contents.emit('did-fail-load', {}, -1, '', 'about:blank', false);
  f.subscribe();
  f.ready();
  f.ready();
  assert.deepEqual(f.received, [target('candidate', candidate)]);
  f.app.emit('second-instance', {}, ['app', evolutionLink('method', method)]);
  assert.deepEqual(f.received, [target('candidate', candidate), target('method', method)]);
  assert.deepEqual(f.sent, f.received);
  assert.deepEqual(f.history, []);
  assert.equal(f.open(vault), true);
  assert.equal(f.history[0].vaultId, 'test');
  assert.equal(f.received.length, 2);
});

test('pending evolution navigation never crosses a window, loading failure, profile replacement or newer history target', t => {
  for (const mutate of [
    f => { f.ctx.win = { ...f.ctx.win }; },
    f => { f.ctx.store = {}; },
    f => { f.ctx.profileWriteBlocked = true; },
    f => { f.ctx.shutdownStarted = true; },
    f => { f.contents.emit('render-process-gone'); },
    f => { f.contents.emit('did-fail-load', {}, -1, '', 'about:blank', true); },
    f => { f.contents.emit('destroyed'); },
    f => { f.ready('file:///tmp/other.html'); },
    f => { f.ready('https://example.invalid/renderer/index.html'); },
    f => { fs.rmdirSync(f.profile); fs.mkdirSync(f.profile); },
    f => { assert(f.open(vault)); assert.equal(f.history[0].vaultId, 'test'); },
  ]) {
    const f = harness(t, evolutionLink('task', task));
    f.start();
    f.subscribe();
    mutate(f);
    f.ready();
    assert.deepEqual(f.sent, []);
  }
});

test('profile replacement between command-line acceptance and initial window creation invalidates the locator', t => {
  const f = harness(t, evolutionLink('method', method));
  fs.rmdirSync(f.profile);
  fs.mkdirSync(f.profile);
  f.start();
  f.subscribe();
  f.ready();
  assert.deepEqual(f.sent, []);
});
