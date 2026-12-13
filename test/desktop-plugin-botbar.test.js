'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const {EventEmitter} = require('node:events');
const {fixture} = require('./desktop-plugin-fixture');
const protocol = require('../src/desktop-plugin-botbar-protocol');
const {createDesktopBotBarHost} = require('../src/desktop-plugin-generic-host');
const {openDesktopPluginStore, identity} = require('../src/desktop-plugin-store');
const {createDesktopPluginService} = require('../src/desktop-plugin-service');
const {validateManifest, assertCompatible} = require('../src/desktop-plugin-contract');
const {botbarView} = require('../src/botbar-state');
const source = path.join(__dirname, '../plugins/botbar');
test('BotBar manifest matches its host contract and explicitly rejects Host API 1.0', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'desktop-plugin.json')));
  assert.deepEqual(manifest, protocol.manifest(require('../plugins/botbar/package.json').version)); validateManifest(manifest);
  assert.throws(() => assertCompatible(manifest, {api: '1.0.0'}), {code: 'DESKTOP_PLUGIN_INCOMPATIBLE'});
  assertCompatible(manifest, {api: '1.1.0', osVersion: require('node:os').release()});
  assertCompatible(require('../plugins/superterminal/desktop-plugin.json'), {api: '1.1.0', osVersion: require('node:os').release()});
  assertCompatible(require('../plugins/desktop-capture/desktop-plugin.json'), {api: '1.1.0', osVersion: require('node:os').release()});
});
async function hostFixture(t, worker) {
  const f = await fixture(t); f.keys[0].pluginIds = ['botbar'];
  const store = await openDesktopPluginStore({home: f.home, keys: f.keys}); f.cleanup.push(() => store.close());
  const state = {bots: [{id: 'one', name: 'First', messages: ['SECRET']}, {id: 'two', name: 'Second'}]}, handles = new Map();
  const windows = [];
  class Window extends EventEmitter {
    constructor(options) { super(); this.bounds = options; this.webContents = new EventEmitter(); this.webContents.mainFrame = {}; this.webContents.send = () => {}; this.webContents.setWindowOpenHandler = () => {}; windows.push(this); }
    isDestroyed() { return !!this.dead; } loadFile() {} showInactive() {} getBounds() { return this.bounds; } setBounds(b) { this.bounds = b; }
    destroy() { this.dead = true; this.emit('closed'); }
  }
  const screen = new EventEmitter(); screen.getAllDisplays = () => [{id: 1, workArea: {x: 0, y: 20, width: 1200, height: 800}}];
  let service;
  const host = createDesktopBotBarHost({getService: () => service, resolveBot: id => state.bots.some(b => b.id === id),
    nativeOptions: {BrowserWindow: Window, ipcMain: {handle: (name, fn) => handles.set(name, fn), removeHandler: name => handles.delete(name)},
      screen, root: path.resolve(__dirname, '..'), dir: path.join(f.root, 'ui'), getView: () => botbarView(state), openMain() {}}});
  f.cleanup.push(() => host.close());
  service = createDesktopPluginService({store, broker: host.broker, authorize: async () => true, onChanged: () => host.sync(), processOptions: {deadlineMs: 5000}});
  f.cleanup.push(() => service.close());
  const artifact = f.archive('0.1.0', {manifest: protocol.manifest('0.1.0'), code: worker || fs.readFileSync(path.join(source, 'worker.cjs'), 'utf8')});
  await service.acceptCatalog(f.sign([artifact.release])); await service.admit({publisher: 'test-publisher', id: 'botbar', version: '0.1.0', sourcePath: artifact.file});
  await service.activate(service.proposal('botbar', identity(artifact.release)), {enabled: true});
  const context = {scope: {botId: 'one', cwd: '/owned/one'}, capabilities: ['botbar.read', 'botbar.display', 'botbar.configure']};
  const invoke = (method, input = {}, ctx = context) => service.invoke('botbar', 'botbar.' + method, input, ctx);
  return {...f, store, host, service, artifact, context, invoke, windows, state, handles};
}
test('real admitted worker opens a host-owned window, exposes summary only, and disable releases it', async t => {
  const f = await hostFixture(t);
  assert.equal(f.windows.length, 0);
  const show = await f.invoke('show'); assert.equal(show.visible, true); assert.equal(show.botCount, 2);
  assert(!JSON.stringify(show).includes('SECRET')); assert(!Object.hasOwn(show, 'bots'));
  assert.equal(f.service.list().plugins[0].runtime.resources, 1); assert.equal(f.service.list().plugins[0].runtime.activeResources, 0);
  await f.invoke('configure', {name: 'BOT 仓', motion: false}); assert.equal((await f.invoke('status')).name, 'BOT 仓');
  await f.service.setEnabled('botbar', false); assert.equal(f.windows[0].isDestroyed(), true); assert.equal(f.host.native.window, null);
  await assert.rejects(f.invoke('show'), {code: 'DESKTOP_PLUGIN_DISABLED'});
  await f.service.setEnabled('botbar', true); assert.equal(f.windows.length, 1); // No automatic replay.
  assert.equal((await f.invoke('show')).name, 'BOT 仓'); assert.equal(f.windows.length, 2);
  await f.service.uninstall('botbar'); assert.equal(f.windows[1].isDestroyed(), true);
  assert(fs.existsSync(f.host.native.file));
});
test('capability denial and stale BOT scopes cannot create native windows', async t => {
  const f = await hostFixture(t);
  await assert.rejects(f.invoke('show', {}, {...f.context, capabilities: ['botbar.read']}));
  assert.equal(f.windows.length, 0);
  await assert.rejects(f.invoke('show', {}, {...f.context, scope: {botId: 'deleted', cwd: '/owned/deleted'}}), {code: 'DESKTOP_PLUGIN_BOTBAR_SCOPE'});
  assert.equal(f.windows.length, 0);
});
test('plugin update and rollback close old windows without losing the display settings', async t => {
  const f = await hostFixture(t);
  await f.invoke('show'); await f.invoke('configure', {name: 'Kept'});
  const newer = f.archive('0.1.1', {manifest: protocol.manifest('0.1.1'), code: fs.readFileSync(path.join(source, 'worker.cjs'), 'utf8')});
  await f.service.acceptCatalog(f.sign([f.artifact.release, newer.release], {sequence: 2}));
  await f.service.admit({publisher: 'test-publisher', id: 'botbar', version: '0.1.1', sourcePath: newer.file});
  await f.service.activate(f.service.proposal('botbar', identity(newer.release)), {enabled: true});
  assert.equal(f.windows[0].isDestroyed(), true); assert.equal(f.host.native.window, null);
  assert.equal((await f.invoke('show')).name, 'Kept'); const latest = f.windows[1];
  await f.service.activate(f.service.proposal('botbar', 'previous', {rollback: true}), {enabled: true});
  assert.equal(latest.isDestroyed(), true); assert.equal((await f.invoke('status')).name, 'Kept');
});
test('active drag prevents update and user disable cancels it with native cleanup', async t => {
  const f = await hostFixture(t); await f.invoke('show'); f.host.native.startDrag({x: 500, y: 780});
  const newer = f.archive('0.1.1', {manifest: protocol.manifest('0.1.1'), code: fs.readFileSync(path.join(source, 'worker.cjs'), 'utf8')});
  await f.service.acceptCatalog(f.sign([f.artifact.release, newer.release], {sequence: 2}));
  await f.service.admit({publisher: 'test-publisher', id: 'botbar', version: '0.1.1', sourcePath: newer.file});
  await assert.rejects(f.service.activate(f.service.proposal('botbar', identity(newer.release)), {enabled: true}), {code: 'DESKTOP_PLUGIN_BUSY'});
  await f.service.setEnabled('botbar', false); assert.equal(f.host.native.drag, null); assert.equal(f.windows[0].isDestroyed(), true);
});
test('an actual worker crash releases its native window and does not replay Show', async t => {
  const f = await hostFixture(t, "exports.createPlugin=async()=>({invoke:async(method,input,ctx)=>{const result=await ctx.call('botbar.'+method,input);if(method==='show')setTimeout(()=>process.exit(23),60);return result;}});");
  await f.invoke('show');
  const deadline = Date.now() + 3000;
  while (!f.windows[0].isDestroyed() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.windows[0].isDestroyed(), true); assert.equal(f.host.native.window, null);
  await assert.rejects(f.invoke('status'));
});
