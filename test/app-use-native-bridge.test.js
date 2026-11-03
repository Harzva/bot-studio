'use strict';
// OFFLINE integration only: real service, host, driver, signed fixture store and
// shipped plugin worker. Only native RPC is simulated; no desktop/helper runs.
// Multiline RPC simulation proves flow/body preservation ONLY. The private
// literal setter is simulated; this does NOT validate native AX/IME behavior.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { fixture: pluginFixture } = require('./desktop-plugin-fixture');
const { openDesktopPluginStore, identity: releaseIdentity } = require('../src/desktop-plugin-store');
const { createDesktopPluginService } = require('../src/desktop-plugin-service');
const { createDesktopComputerHost, computerManifest } = require('../src/desktop-plugin-computer-host');
const { AppUseService } = require('../src/app-use-service');
const { createAppUseAdapterRegistry } = require('../src/app-use-registry');
const { inspectAppUseApplication } = require('../src/app-use-application');
const { createAppUseSemanticEvidenceQualifier } = require('../src/app-use-semantic-evidence');
const rawFixture = require('./fixtures/app-use-raw-semantics.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const reference = binding => ({ bindingId: binding.bindingId, revision: binding.revision });
function png(width, height) {
  function chunk(type, data) {
    const content = Buffer.concat([Buffer.from(type), data]); let crc = 0xffffffff;
    for (const byte of content) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); content.copy(out, 4); out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4); return out;
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}
async function bridge(t) {
  const fixture = await pluginFixture(t); fixture.keys[0].pluginIds = ['mac-computer'];
  const executablePath = path.join(fixture.root, 'synthetic-application'); fs.writeFileSync(executablePath, 'synthetic installation bytes; NEVER EXECUTE\n', { mode: 0o755 });
  const selectedIdentity = { bundleId: 'synthetic.controlled.app', executablePath, authorizationId: 'a'.repeat(64), persistable: true };
  const inspected = await inspectAppUseApplication(selectedIdentity);
  const helperBytes = 'OFFLINE native RPC fixture marker; NEVER EXECUTE\n', helperSha256 = sha(helperBytes);
  const width = 1000, height = 800, image = png(width, height), imageSha256 = sha(image);
  const window = { windowId: 67890, pid: 54321, title: 'Owned synthetic messaging fixture', bounds: { x: 20, y: 40, width, height }, isOnScreen: true, onCurrentSpace: true };
  const processBirth = { seconds: '100', microseconds: '1' };
  const state = { binding: null, clients: [], calls: [], raw: [], inputs: [], approvals: [], draft: '', bubbles: [], marked: false, clock: 10000, nextSnapshot: 0 };
  let pluginService, host;
  const store = await openDesktopPluginStore({ home: fixture.home, keys: fixture.keys, host: { osVersion: require('node:os').release() } }); fixture.cleanup.push(() => store.close());
  host = createDesktopComputerHost({ getService: () => pluginService, resolveBot: id => id === 'bridge-bot', approvedStructuredEvidenceHelperHashes: [helperSha256], nativeOptions: { platform: 'darwin', now: () => state.clock }, createClient: options => {
    assert.equal(sha(fs.readFileSync(options.helperPath)), helperSha256); // actual sealed helper verification already ran
    const index = state.clients.length + 1, sessionId = 'native-session-' + index, appHandle = 'native-app-' + index;
    function project(snapshotId, record = true) {
      assert(state.binding);
      const projection = rawFixture.envelope(state.binding, { composer: state.draft, ime: state.marked, bubbles: state.bubbles, at: state.clock, bounds: window.bounds });
      const raw = projection.structuredEvidence, opaque = id => 'session-' + index + ':ax:' + id;
      for (const node of raw.nodes) {
        node.id = opaque(node.id); node.parentId = node.parentId === null ? null : opaque(node.parentId); node.children = node.children.map(opaque);
        for (const attribute of Object.values(node.attributes)) if (attribute.status === 'value' && attribute.type === 'element_array') attribute.value = attribute.value.map(opaque);
      }
      raw.rootId = opaque(raw.rootId); raw.snapshotId = snapshotId; raw.sessionId = sessionId;
      raw.target = { appHandle, pid: window.pid, processBirth: { ...processBirth }, windowId: window.windowId };
      raw.traversal.readCalls = raw.nodes.length * 3; // attrs batch + post-children + unique-ref owner PID
      assert(raw.traversal.readCalls <= 64);
      if (record) state.raw.push({ sessionId, snapshotId, ids: raw.nodes.map(n => n.id), draft: state.draft });
      return { raw, ocr: projection.observation.ocr };
    }
    const client = { closed: false, latestSnapshot: null, async request(method, params, options) {
      state.calls.push({ method, sessionId, structured: params.includeStructuredEvidence === true }); options.signal?.throwIfAborted();
      if (method === 'getCapabilities') return { platform: 'macos', permissions: { accessibility: true, screenRecording: true }, sessionLocked: false, features: { ocr: { supported: true }, continuousClock: { supported: true }, passiveReadiness: { supported: true }, structuredAXEvidence: { schema: 1, supported: true, hostOnly: true }, semanticTextInsertion: { supported: true, hostOnly: true, schema: 1, kind: 'ax-value-empty-v1' } } };
      if (method === 'listApps') return [{ pid: window.pid, bundleId: selectedIdentity.bundleId, name: 'Synthetic Messaging Fixture' }];
      if (method === 'getApp') return { pid: window.pid, appHandle, bundleId: selectedIdentity.bundleId, name: 'Synthetic Messaging Fixture', authorization: { id: selectedIdentity.authorizationId, executablePath, persistable: true } };
      const clock = () => ({ source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: state.clock, bootId: 'offline-boot', sessionId });
      if (method === 'getContinuousClock') return clock();
      assert.equal(params.appHandle, appHandle);
      if (method === 'passiveReadiness') return { kind: 'passive-readiness', mode: 'passive', inputEligible: false, ready: true, reason: 'READY', observationNonce: params.observationNonce, target: { windowId: window.windowId, pid: window.pid, processBirth: { ...processBirth }, authorizationId: selectedIdentity.authorizationId }, clock: clock() };
      if (method === 'listWindows') return [structuredClone(window)];
      if (method === 'getState') {
        const snapshotId = 'native-snapshot-' + ++state.nextSnapshot; client.latestSnapshot = snapshotId;
        const result = { appHandle, pid: window.pid, windowId: window.windowId, snapshotId, tree: 'Unchanged legacy formatted tree; raw-only facts below', focusedWindowId: window.windowId, truncated: false, windows: [structuredClone(window)] };
        if (params.includeStructuredEvidence) result.structuredEvidence = project(snapshotId).raw;
        return result;
      }
      if (method === 'screenshot') {
        assert.equal(params.snapshotId, client.latestSnapshot); assert.equal(params.includeOCR, true);
        const ocr = project(client.latestSnapshot, false).ocr;
        return { mimeType: 'image/png', windowId: window.windowId, coordinateSpace: 'window-points', bounds: window.bounds, pixelWidth: width, pixelHeight: height, data: image.toString('base64'), imageSha256, observationNonce: params.observationNonce,
          ocr: { ...ocr, imageSha256, observationNonce: params.observationNonce } };
      }
      if (method === 'setSemanticText') {
        assert.equal(params.snapshotId, client.latestSnapshot); assert.equal(params.expectedWindowId, window.windowId); assert(Number.isSafeInteger(params.dispatchBudgetMs) && params.dispatchBudgetMs > 0 && params.dispatchBudgetMs <= 1000);
        const current = project(client.latestSnapshot, false).raw, nodes = new Map(current.nodes.map(node => [node.id, node]));
        assert.equal(nodes.get(params.composerNodeId)?.attributes.AXRole.value, 'AXTextArea');
        assert.deepEqual(params.identityAnchors.map(anchor => anchor.kind), ['account', 'conversation', 'type']);
        assert(params.identityAnchors.every(anchor => nodes.has(anchor.nodeId)));
        assert.deepEqual(Object.keys(params).sort(), ['appHandle', 'composerNodeId', 'dispatchBudgetMs', 'expectedWindowId', 'identityAnchors', 'snapshotId', 'text']);
        state.inputs.push({ method, text: params.text, sessionId }); state.draft = params.text;
        return { dispatched: true, verified: false, inputDispatched: true, outcomeUnknown: true, kind: 'ax-value-empty-v1' };
      }
      if (method === 'typeText') throw Error('Semantic flow must never fall back to physical-character typing');
      if (method === 'pressKey') { assert.equal(params.key, 'Enter'); state.inputs.push({ method, sessionId }); state.bubbles.push({ id: 'bubble-' + state.bubbles.length, text: state.draft, own: true }); state.draft = ''; return { dispatched: true, verified: false }; }
      throw Error('Unexpected native method: ' + method);
    }, async close() { client.closed = true; } };
    state.clients.push(client); return client;
  } });
  pluginService = createDesktopPluginService({ store, broker: host.broker, host: { osVersion: require('node:os').release() }, authorize: async () => true });
  fixture.cleanup.push(() => pluginService.close()); fixture.cleanup.push(() => host.close());
  const version = '0.0.0-offline-bridge';
  const artifact = fixture.archive(version, { manifest: computerManifest(version, [{ id: 'computer', path: 'native-helper', sha256: helperSha256 }]), code: fs.readFileSync(path.join(__dirname, '../plugins/mac-computer/worker.cjs'), 'utf8'), files: { 'native-helper': helperBytes } });
  await pluginService.acceptCatalog(fixture.sign([artifact.release])); await pluginService.admit({ publisher: 'test-publisher', id: 'mac-computer', version, sourcePath: artifact.file });
  await pluginService.activate(pluginService.proposal('mac-computer', releaseIdentity(artifact.release)), { enabled: true });
  const adapter = { id: 'synthetic-bridge', semanticProfileId: 'offline-raw-fixture-v1', readVisible() { throw Error('This binding-only fixture does not invoke readVisible'); }, describe: () => ({ id: 'synthetic-bridge', capabilities: ['read_visible', 'act', 'observe', 'prepare_send_text', 'commit_send'] }) };
  const declaration = rawFixture.profile(inspected.bundleId), tuple = { ...rawFixture.tuple({ application: inspected }, declaration), helperSha256 };
  const qualifier = createAppUseSemanticEvidenceQualifier({ profiles: [declaration], reviewedSourceTuples: [tuple] });
  const service = new AppUseService({ home: path.join(fixture.root, 'app-use-home'), hostId: 'bridge-host', getComputer: () => host, registry: createAppUseAdapterRegistry({ adapters: [adapter] }), semanticEvidenceQualifier: qualifier, now: () => state.clock });
  fixture.cleanup.push(() => service.close());
  const controller = new AbortController(), authority = { hostId: 'bridge-host', botId: 'bridge-bot', runId: 'bridge-parent', management: true, signal: controller.signal, turnSignal: controller.signal, guard() { controller.signal.throwIfAborted(); }, approve: async request => { state.approvals.push(request); return { ok: true, id: request.id }; } };
  state.binding = await service.bindApplication(authority, { selectTarget: candidates => candidates[0].targetId, capabilities: ['read_visible', 'act', 'prepare_send_text', 'commit_send'], adapterId: adapter.id });
  const prepare = () => service.prepareSendText(authority, reference(state.binding), { journalEpoch: 1, nonce: 'real-driver-bridge', body: '  e\u0301\r\n🙂 Ａ  ' });
  return { state, service, host, authority, prepare, binding: state.binding };
}
test('real service/host/driver prepare qualifies only raw native RPC facts and duplicate prepare does no native work', async t => {
  const f = await bridge(t), prepared = (await f.prepare()).receipt;
  assert.equal(prepared.intent.body, '  e\u0301\r\n🙂 Ａ  '); // Journal preserves the exact approved body; normalization is comparison-only. assert.equal(prepared.status, 'prepared');
  assert(f.state.raw.length >= 2); assert.equal(f.state.inputs.length, 0); assert(f.state.clients.every(c => c.closed));
  const calls = f.state.calls.length, again = await f.prepare(); assert.equal(again.duplicate, true); assert.equal(f.state.calls.length, calls);
  const raw = f.state.raw.filter((r, index, rows) => index === 0 || r.snapshotId !== rows[index - 1].snapshotId);
  assert.equal(new Set(raw.map(r => r.snapshotId)).size, raw.length); assert.deepEqual(raw[0].ids, raw.at(-1).ids);
});
test('prepare to commit bridges fresh native session IDs and returns observed_in_window without a second dispatch', async t => {
  const f = await bridge(t), prepared = (await f.prepare()).receipt;
  const ref = { ...reference(f.binding), journalEpoch: prepared.intent.journalEpoch, requestId: prepared.intent.requestId, digest: prepared.digest };
  try {
    const committed = await f.service.commitSend(f.authority, ref); assert.equal(committed.receipt.status, 'observed_in_window');
    assert.deepEqual(f.state.inputs.map(i => i.method), ['setSemanticText', 'pressKey']); assert.equal(f.state.inputs[0].text, prepared.intent.body);
    const count = f.state.calls.length, repeated = await f.service.commitSend(f.authority, ref); assert.equal(repeated.duplicate, true); assert.equal(f.state.calls.length, count); assert.equal(f.state.inputs.length, 2);
    const sessions = [...new Set(f.state.raw.map(r => r.sessionId))]; assert(sessions.length >= 2);
    const first = f.state.raw.find(r => r.sessionId === sessions[0]), next = f.state.raw.find(r => r.sessionId === sessions[1]); assert.notDeepEqual(first.ids, next.ids);
  } finally {
    t.diagnostic(JSON.stringify({ scope: 'OFFLINE actual service+host+driver+store/shipped-worker; fake native RPC only', sessions: [...new Set(f.state.raw.map(r => r.sessionId))], rawSnapshots: f.state.raw.map(r => ({ sessionId: r.sessionId, snapshotId: r.snapshotId, ids: r.ids })), inputs: f.state.inputs, allNativeClientsClosed: f.state.clients.every(c => c.closed), serviceSourceSha256: sha(fs.readFileSync(path.join(__dirname, '../src/app-use-service.js'))) }));
  }
});
