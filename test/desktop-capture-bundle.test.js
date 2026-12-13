'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const pluginRoot = path.resolve(__dirname, '../plugins/desktop-capture');
const { createHostCapture } = require('../plugins/desktop-capture/host.cjs');
function temp(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'desktop-capture-bundle-'));
  t.after(() => {
    function unlock(dir) { if (!fs.existsSync(dir)) return; fs.chmodSync(dir, 0o700); for (const name of fs.readdirSync(dir)) { const p = path.join(dir, name); if (fs.lstatSync(p).isDirectory()) unlock(p); } }
    unlock(root); fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}
function archive(t) {
  const root = temp(t);
  const result = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root], { cwd: pluginRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout)[0];
  return { root, filename: path.join(root, info.filename), info };
}
async function executeObservation(ctx, id, args, signal = new AbortController().signal) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name: 'app_observe', arguments: JSON.stringify(args) }],
    signal
  });
  assert.equal(batch.results.length, 1);
  assert.equal(batch.results[0].callId, id);
  return batch.results[0].result;
}
async function runtime(t, entry, root, observe) {
  const [{ Context }, { default: Loader }, { default: SystemPrompt }, { default: Tools }, { default: Attachments }] = await Promise.all([
    import('@deepseek-ai/cordis'), import('@deepseek-ai/cordis-plugin-loader'), import('@deepseek-ai/dsh-system-prompt'), import('@deepseek-ai/dsh-tools'), import('@deepseek-ai/dsh-attachment-local')]);
  const ctx = new Context(), fibers = [];
  for (const [plugin, config] of [[SystemPrompt, {}], [Tools, {}], [await import('@deepseek-ai/dsh-tool-executor-native'), {}], [Loader, { baseUrl: pathToFileURL(root + '/').href }], [Attachments, { dshHome: path.join(root, 'isolated-dsh-home') }]]) fibers.push(await ctx.plugin(plugin, config));
  const service = { observe, saveImage: input => ctx.attachments.saveImage(input) };
  fibers.push(await ctx.plugin(host => { host.provide('desktopCapture', service); }));
  const id = await ctx.loader.create({ name: pathToFileURL(entry).href }); await ctx.loader.await();
  t.after(async () => { ctx.loader.remove(id); await ctx.loader.await(); for (const fiber of fibers.reverse()) await fiber.dispose(); });
  return { ctx, service, execute: (args, signal) => executeObservation(ctx, 'capture-test', args, signal) };
}
test('npm pack has only the public whitelist, real signed arm64 helpers, and no host-private paths', t => {
  const { info, filename } = archive(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json')));
  assert.equal(manifest.name, '@openbot/dsh-desktop-capture'); assert.equal(manifest.version, '0.3.5'); assert.equal(manifest.license, 'MIT');assert.match(fs.readFileSync(path.join(pluginRoot,'LICENSE'),'utf8'),/^MIT License\b/);
  const desktopManifest=JSON.parse(fs.readFileSync(path.join(pluginRoot,'desktop-plugin.json')));assert.equal(desktopManifest.version,'0.3.5');
  const expectedHelpers={'lib/app-observation-macos.jxa':'3bb0885503fc9a19b35e6fd40ae7b07cb4e54e943cb33f8ee3a136b1e3fe38af','native/recording-helper':'38a3e8eb94b1ef727ec255011b1bc9e8e66226a6a50ac8fc29ddf06cec96908e','native/demo-ax-helper':'1e3bd884a8267f9631118e5a9321a4f0e397e38d17354d9869deafb614d4653b','helpers/narration.mjs':'2e0bd94e7bc9e8692773432e09cbfdb7b54a81fb5793178132ca97b6617f72b0'};
  assert.deepEqual(Object.fromEntries(desktopManifest.nativeHelpers.map(h=>[h.path,h.sha256])),expectedHelpers);for(const [file,sha] of Object.entries(expectedHelpers))assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(pluginRoot,file))).digest('hex'),sha,file);
  // Independent reviewed pack boundary: do not trust manifest globs to admit
  // arbitrary new files, tests, or native binaries without updating this test.
  const expected = new Set([
    'package.json', 'index.mjs', 'worker.cjs', 'desktop-plugin.json', 'extension-descriptor.json',
    'renderer/openbot-app-observation.js', 'renderer/openbot-app-observation.css',
    'renderer/openbot-app-recording.js', 'renderer/openbot-app-recording.css', 'renderer/package.json', 'README.md', 'LICENSE',
    'lib/app-observation-macos.jxa', 'native/app-recording-macos.swift', 'native/recording-helper',
    'native/demo-ax.swift', 'native/demo-ax-helper', 'demo/action/LibprocBridge.h',
    'demo/narration/index.mjs', 'demo/narration/process.mjs', 'helpers/narration.mjs',
    'scripts/build-native.cjs', 'scripts/build-demo-native.cjs', 'scripts/build-desktop-manifest.cjs'
  ]);
  assert.deepEqual(info.files.map(f => f.path).sort(), [...expected].sort());
  assert.ok(fs.statSync(filename).size > 1000);
  for (const file of info.files) {
    assert.ok(!file.path.includes('node_modules') && !file.path.startsWith('test/') && !file.path.includes('research'));
    const bytes = fs.readFileSync(path.join(pluginRoot, file.path));
    assert.equal(/\/Users\/|WorkBuddy|\.codex-managed|BEGIN PRIVATE KEY|sk-[A-Za-z0-9]{24}/.test(bytes.toString('utf8')), false, file.path);
  }
  for (const name of ['native/recording-helper', 'native/demo-ax-helper']) {
    const helper = path.join(pluginRoot, name), native = fs.readFileSync(helper);
    assert.equal(native.readUInt32LE(0), 0xfeedfacf, name + ' must be a real 64-bit Mach-O');
    assert.equal(native.readUInt32LE(4), 0x100000c, name + ' must target arm64');
    if (process.platform === 'darwin') { const signed = spawnSync('/usr/bin/codesign', ['--verify', '--strict', helper], { encoding: 'utf8' }); assert.equal(signed.status, 0, name + ': ' + signed.stderr); }
  }
});
test('actual admitted bundle loads through real Cordis Loader and DSH tool returns readable persisted image bytes', async t => {
  const { filename } = archive(t), root = temp(t);
  const { installLocalDshBundle } = require('../src/local-dsh-bundle');
  const runtimeModule = require('../src/desktop-plugin-fingerprint');
  const receipt = await installLocalDshBundle({ runtimeModule, sourcePath: filename, storeRoot: path.join(root, 'store'), expectedPackageName: '@openbot/dsh-desktop-capture', expectedVersion: '0.3.5' });
  assert.deepEqual(receipt.requiredServices, ['tools', 'desktopCapture']);
  assert.equal(runtimeModule.fingerprintBundle(receipt.bundlePath).sha256, receipt.bundleSha256);
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 3, height: 2, channels: 4, background: '#a13040' } }).png().toBuffer();
  let calls = 0, callerSignal;
  const run = await runtime(t, path.join(receipt.bundlePath, 'index.mjs'), root, async (args, context) => {
    calls++; callerSignal = context.signal;
    if (args.action === 'list-apps') return { applications: [{ targetId: 'a'.repeat(32), name: 'Fixture window' }] };
    return { source: args.source, dataUrl: 'data:image/png;base64,' + png.toString('base64') };
  });
  assert.equal(run.ctx.tools.schemas().filter(tool => tool.name === 'app_observe').length, 1);
  const result = await run.execute({ source: 'application', targetId: 'a'.repeat(32) });
  assert.equal(result.isError, false, JSON.stringify(result)); assert.equal(calls, 1); assert.ok(callerSignal instanceof AbortSignal);
  const block = result.content.find(block => block.type === 'image'); assert.ok(block?.attachment);
  const actual = await run.ctx.attachments.readImage(block.attachment);
  assert.ok(actual.data.byteLength > 0); assert.equal(actual.ref.width, 3); assert.equal(actual.ref.height, 2);
  assert.equal((await sharp(actual.data).metadata()).format, 'png');
  const listing = await run.execute({ action: 'list-apps' }); assert.equal(listing.isError, false); assert.equal(listing.content.filter(b => b.type === 'image').length, 0);
  for (const bad of [{ source: 'application' }, { source: 'screen', targetId: 'a'.repeat(32) }, { source: 'camera' }, { action: 'record', durationSeconds: 31 }, { action: 'record', durationSeconds: 1.5 }, { captureId: 'b'.repeat(32), source: 'app' }, { extra: true }]) {
    const before = calls; const rejected = await run.execute(bad); assert.equal(rejected.isError, true, JSON.stringify(bad)); assert.equal(calls, before);
  }
});
test('DSH refuses path-only images and missing attachment storage; validates actual malformed bytes', async t => {
  const root = temp(t); let value = { path: '/not-an-image-reference.png' };
  const run = await runtime(t, path.join(pluginRoot, 'index.mjs'), root, async () => value);
  assert.equal((await run.execute({ source: 'app' })).isError, true);
  value = { dataUrl: 'data:image/png;base64,' + Buffer.from('not a PNG').toString('base64') };
  assert.equal((await run.execute({ source: 'app' })).isError, true);
  const png = await require('sharp')({ create: { width: 1, height: 1, channels: 4, background: '#336699' } }).png().toBuffer();
  value = { dataUrl: 'data:image/png;base64,' + png.toString('base64') };
  delete run.service.saveImage;
  assert.equal((await run.execute({ source: 'app' })).isError, true);
  const module = await import(pathToFileURL(path.join(pluginRoot, 'index.mjs')).href);
  assert.deepEqual(module.inject, ['tools', 'desktopCapture']);
});
test('public DSH tool forwards browser start and audio selection without allowing target or lifetime injection', async t => {
  const root = temp(t), received = [], id = 'c'.repeat(32);
  const run = await runtime(t, path.join(pluginRoot, 'index.mjs'), root, async args => {
    received.push(args); return { ok: true, recordingId: id, state: 'recording', systemAudioScope: 'system-wide' };
  });
  for (const audioMode of ['system', 'system-and-microphone']) {
    const args = { action: 'start-browser-recording', audioMode, maxDurationSeconds: 40 };
    const value = await run.execute(args); assert.equal(value.isError, false, JSON.stringify(value));
    assert.deepEqual(received.at(-1), args);
  }
  for (const extra of [{ maxDurationSeconds: 181 }, { maxDurationSeconds: 1.5 }, { audioMode: 'microphone' },
    { source: 'screen' }, { targetId: 'a'.repeat(32) }, { botId: 'other' }, { signal: {} }, { captureId: 'a'.repeat(32) }]) {
    const count = received.length;
    assert.equal((await run.execute({ action: 'start-browser-recording', ...extra })).isError, true);
    assert.equal(received.length, count);
  }
  const png = await require('sharp')({ create: { width: 2, height: 2, channels: 4, background: '#336699' } }).png().toBuffer();
  run.service.observe = async args => { received.push(args); return { recordingId: id, dataUrl: 'data:image/png;base64,' + png.toString('base64') }; };
  const args = { action: 'record', source: 'app', audioMode: 'system', durationSeconds: 1 };
  assert.equal((await run.execute(args)).isError, false); assert.deepEqual(received.at(-1), args);
  for (const bad of [{ source: 'app', audioMode: 'system' }, { action: 'record-room', hallId: 'room', audioMode: 'system' }])
    assert.equal((await run.execute(bad)).isError, true);
});
test('standard example connects only provided device and real DSH attachment service', async t => {
  const root = temp(t), { Context } = await import('@deepseek-ai/cordis'), { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader'), { default: Tools } = await import('@deepseek-ai/dsh-tools'), { default: Prompt } = await import('@deepseek-ai/dsh-system-prompt'), { default: Attachments } = await import('@deepseek-ai/dsh-attachment-local');
  const ctx = new Context(), fibers = [];
  for (const [plugin, config] of [[Prompt, {}], [Tools, {}], [await import('@deepseek-ai/dsh-tool-executor-native'), {}], [Loader, { baseUrl: pathToFileURL(root + '/').href }], [Attachments, { dshHome: root }]]) fibers.push(await ctx.plugin(plugin, config));
  const { connectDesktopCapture } = await import(pathToFileURL(path.join(pluginRoot, 'examples/host.mjs')).href);
  let observed = 0;
  const dispose = await connectDesktopCapture(ctx, { observe: async () => { observed++; return { applications: [] }; }, attachments: ctx.attachments });
  assert.equal(observed, 0);
  assert.equal((await executeObservation(ctx, 'example-list', { action: 'list-apps' })).isError, false);
  assert.equal(observed, 1); await dispose();
  for (const fiber of fibers.reverse()) await fiber.dispose();
});
function hostFixture() {
  let window, release, asked = 0;
  const backend = createHostCapture({ electron: { systemPreferences: { getMediaAccessStatus() { asked++; return 'denied'; } } }, getWindow: () => window });
  window = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, webContents: { capturePage: () => new Promise(resolve => { release = resolve; }) } };
  return { backend, window, setWindow: value => { window = value; }, release: () => release({ isEmpty: () => false }), asked: () => asked };
}
test('host construction is inert and close drains self capture without publishing late image', async () => {
  const f = hostFixture(); assert.equal(f.asked(), 0); assert.equal(f.backend.busy, false);
  const capture = f.backend.captureSelf(f.window); assert.equal(f.backend.busy, true);
  let closed = false; const closing = f.backend.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  f.release(); await assert.rejects(capture, { code: 'APP_OBSERVATION_CLOSED' }); await closing;
  assert.equal(f.backend.busy, false); await f.backend.close();
});
test('host rejects replaced, hidden, minimized, closed or cancelled own window', async () => {
  for (const condition of ['replace', 'hidden', 'minimized', 'destroyed', 'abort']) {
    const f = hostFixture(); const abort = new AbortController();
    const capture = f.backend.captureSelf(f.window, { signal: abort.signal });
    if (condition === 'replace') f.setWindow({}); if (condition === 'hidden') f.window.isVisible = () => false;
    if (condition === 'minimized') f.window.isMinimized = () => true; if (condition === 'destroyed') f.window.isDestroyed = () => true; if (condition === 'abort') abort.abort();
    f.release(); await assert.rejects(capture, { code: condition === 'abort' ? 'ABORTED' : 'APP_OBSERVATION_UNAVAILABLE' }); await f.backend.close();
  }
});
test('host busy includes underlying recording and close propagates unconfirmed shutdown', async () => {
  const f = hostFixture(); f.backend.recording.active = true; assert.equal(f.backend.busy, true);
  const failure = Object.assign(Error('unconfirmed'), { code: 'APP_RECORDING_CLOSE_FAILED' }); let captureClosed = 0;
  f.backend.recording.close = async () => { throw failure; }; f.backend.capture.close = async () => { captureClosed++; };
  await assert.rejects(f.backend.close(), error => error === failure); assert.equal(captureClosed, 1); assert.equal(f.backend.busy, true);
  f.backend.recording.active = false; f.backend.recording.close = async () => {}; await f.backend.close();
});

test('DSH forwards cancellation through device observation and never publishes a late image', async t => {
  const root = temp(t), abort = new AbortController(); let received;
  const run = await runtime(t, path.join(pluginRoot, 'index.mjs'), root, async (_args, context) => { received = context.signal; abort.abort(); return { applications: [] }; });
  const result = await run.execute({ action: 'list-apps' }, abort.signal);
  assert.equal(received.aborted, true); assert.equal(result.isError, true);
});
test('Loader keeps bundle pending without required device service and disposal removes the tool', async t => {
  const root = temp(t), { Context } = await import('@deepseek-ai/cordis'), { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader'), { default: Tools } = await import('@deepseek-ai/dsh-tools'), { default: Prompt } = await import('@deepseek-ai/dsh-system-prompt');
  const ctx = new Context(), fibers = [];
  for (const [plugin, config] of [[Prompt, {}], [Tools, {}], [await import('@deepseek-ai/dsh-tool-executor-native'), {}], [Loader, { baseUrl: pathToFileURL(root + '/').href }]]) fibers.push(await ctx.plugin(plugin, config));
  const id = await ctx.loader.create({ name: pathToFileURL(path.join(pluginRoot, 'index.mjs')).href }); await ctx.loader.await();
  assert.equal(ctx.tools.schemas().length, 0);
  const provider = await ctx.plugin(host => { host.provide('desktopCapture', { observe: async () => ({ applications: [] }) }); }); await ctx.loader.await();
  assert.equal(ctx.tools.schemas().filter(tool => tool.name === 'app_observe').length, 1);
  ctx.loader.remove(id); await ctx.loader.await(); assert.equal(ctx.tools.schemas().length, 0);
  await provider.dispose(); for (const fiber of fibers.reverse()) await fiber.dispose();
});
