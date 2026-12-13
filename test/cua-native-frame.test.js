'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createCuaComputerHost } = require('../src/cua-computer-host');
const { createMacComputerLease } = require('../src/mac-computer-lease');
const response = d => ({ text: '', images: [], isError: false, structuredJson: JSON.stringify(d) });
function png(width, height) {
  const chunk = (name, bytes) => {
    const body = Buffer.concat([Buffer.from(name), bytes]); let crc = 0xffffffff;
    for (const byte of body) { crc ^= byte; for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    const size = Buffer.alloc(4), check = Buffer.alloc(4); size.writeUInt32BE(bytes.length); check.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, body, check]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.alloc(height * (width * 4 + 1)))), chunk('IEND', Buffer.alloc(0))]);
}
const nativePng = png(1920, 986);
function fixture(t, { scale = 1, bounds = { x: -200, y: 30, width: 1920 / scale, height: 986 / scale }, mutate } = {}) {
  const calls = []; let reads = 0, lastObservation;
  const context = { botId: 'native-frame-bot', runId: 'run', hostId: 'host', guard: () => true, approve: async () => true, actionState: {} };
  const host = createCuaComputerHost({ leaseArbiter: createMacComputerLease(), resolveBot: async id => ({ id }), createClient: () => ({
    start: async () => ({ generation: 'native-frame', pid: 42 }),
    close: async () => ({ confirmed: true, generation: 'native-frame', pid: 42, exit: { generation: 'native-frame', code: 0, success: true } }),
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === 'list_windows') return response({ windows: [{ pid: 5, window_id: 9, app_name: 'Fixture', title: 'Owned canvas', bounds }] });
      if (name === 'get_window_state') {
        const d = { pid: 5, window_id: 9, snapshot_id: 's00000001', elements: [], capture_id: 'capture-' + ++reads, screenshot_frame_valid: true,
          screenshot_width: 1920, screenshot_height: 986, screenshot_scale: scale, window_bounds: { ...bounds } };
        const image = { mimeType: 'image/png', dataBase64: nativePng.toString('base64') };
        mutate?.(d, image, reads);
        return { ...response(d), images: [image] };
      }
      return { ...response({}), text: 'Sent unverified; observe to verify.', action: { effect: 2 } };
    }
  }) });
  t.after(() => host.close());
  async function observe() {
    const { targets } = await host.invoke({ operation: 'list' }, context), targetId = targets[0].targetId;
    const observed = await host.invoke({ operation: 'observe', targetId }, context); lastObservation = observed;
    return { targetId, observationId: observed.observationId };
  }
  return { host, context, calls, observe, lastObservation: () => lastObservation };
}
const writes = f => f.calls.filter(c => ['click', 'type_text', 'press_key'].includes(c.name));
const input = (o, operation = 'type') => ({ operation, ...o, x: 960, y: 637, deliveryMode: 'foreground', ...(operation === 'type' ? { text: '新测试文本' } : { key: 'Return' }) });

test('native screenshot type/key preserve image pixels at DPR 1 and 2 without extra click or resize', async t => {
  for (const scale of [1, 2]) for (const operation of ['type', 'key']) {
    const f = fixture(t, { scale }), observed = await f.observe();
    const r = await f.host.invoke(input(observed, operation), f.context);
    const reads = f.calls.filter(c => c.name === 'get_window_state');
    assert.equal(reads.length, 2); assert.ok(reads.every(c => c.args.max_image_dimension === 0));
    assert.equal(reads[0].args.include_accessibility_tree, true); assert.equal(reads[1].args.include_accessibility_tree, false);
    assert.equal(writes(f).length, 1); assert.equal(writes(f)[0].args.x, 960); assert.equal(writes(f)[0].args.y, 637);
    assert.equal(writes(f)[0].args.delivery_mode, 'foreground'); assert.equal(Object.hasOwn(writes(f)[0].args, 'capture_id'), false);
    assert.equal(r.resultStatus, 'unknown'); assert.equal(r.requiresObservation, true); assert.equal(r.nativeCaptureConsumed, false);
  }
});
test('fractional backing scale is accepted only when both dimensions prove the native frame', async t => {
  const f = fixture(t, { scale: 1.5 }), o = await f.observe();
  await f.host.invoke(input(o), f.context); assert.equal(writes(f).length, 1);
});
test('unexpected thumbnail, nonuniform dimensions and missing/invalid native metadata refuse before input', async t => {
  const changes = [
    d => { d.screenshot_width = 1279; d.screenshot_height = 657; },
    d => { d.window_bounds.height += 2; },
    d => { delete d.screenshot_scale; },
    d => { d.screenshot_scale = 0; },
    d => { d.screenshot_scale = -1; },
    d => { d.screenshot_scale = Infinity; },
    d => { d.window_bounds.width = 0; },
    d => { delete d.window_bounds.x; },
    d => { d.screenshot_frame_valid = false; },
    d => { delete d.capture_id; }
  ];
  for (const change of changes) {
    const f = fixture(t, { mutate: (d, image) => { change(d); if (d.screenshot_width === 1279) image.dataBase64 = png(1279, 657).toString('base64'); } });
    await assert.rejects(f.observe(), { code: 'CUA_NATIVE_FRAME' });
    assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
    assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 1);
  }
});
test('native proof is checked again immediately before pixel keyboard dispatch', async t => {
  for (const change of [d => { d.screenshot_scale = 2; }, d => { d.window_bounds.height += 2; }, d => { delete d.screenshot_scale; }]) {
    const f = fixture(t, { mutate: (d, image, read) => { if (read === 2) change(d); } }), o = await f.observe();
    await assert.rejects(f.host.invoke(input(o), f.context), { code: 'CUA_NATIVE_FRAME' });
    assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
    await assert.rejects(f.host.invoke(input(o), f.context), { code: 'CUA_STALE' });
  }
});
test('capture failure during keyboard recheck never dispatches input or retries a resized capture', async t => {
  const f = fixture(t, { mutate: (d, image, read) => { if (read === 2) throw Object.assign(new Error('capture unavailable'), { code: 'CAPTURE_UNAVAILABLE' }); } }), o = await f.observe();
  await assert.rejects(f.host.invoke(input(o), f.context), { code: 'CAPTURE_UNAVAILABLE' });
  assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
  assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 2);
});
test('PNG budget is bounded at 4 MiB on observe and keyboard recheck without a shrink fallback', async t => {
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1); nativePng.copy(oversized);
  for (const failRead of [1, 2]) {
    const f = fixture(t, { mutate: (d, image, read) => { if (read === failRead) image.dataBase64 = oversized.toString('base64'); } });
    if (failRead === 1) await assert.rejects(f.observe(), { code: 'CUA_IMAGE_LIMIT' });
    else { const o = await f.observe(); await assert.rejects(f.host.invoke(input(o), f.context), { code: 'CUA_IMAGE_LIMIT' }); }
    assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
    assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, failRead);
    assert.ok(f.calls.filter(c => c.name === 'get_window_state').every(c => c.args.max_image_dimension === 0));
  }
});

test('observation keeps same-snapshot AX grants when native pixels are unavailable', async t => {
  for (const reason of ['CUA_IMAGE_LIMIT', 'CUA_NATIVE_FRAME']) {
    const f = fixture(t, { mutate: (d, image) => {
      d.elements = [{ element_token: 's00000001:18' }, { element_token: 's00000002:19' }];
      d.tree_markdown = '- [18] AXButton "Increment counter"\n';
      if (reason === 'CUA_NATIVE_FRAME') delete d.screenshot_scale;
      else image.dataBase64 = Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64');
    } });
    let o = await f.observe(), observed = f.lastObservation();
    assert.equal(observed.degraded, true); assert.equal(observed.pixelUnavailableCode, reason);
    assert.equal(observed.inputAvailable, true); assert.equal(observed.dataUrl, undefined);
    assert.equal(observed.captureProvenance.pixelInputAvailable, false); assert.equal(observed.captureProvenance.officialCaptureId, undefined);
    assert.deepEqual(observed.elements, [{ elementToken: 's00000001:18' }]);
    assert.equal(observed.officialSnapshotId, 's00000001');
    await assert.rejects(f.host.invoke(input(o), f.context), { code: 'CUA_PROVENANCE' });
    assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
    o = await f.observe();
    await f.host.invoke({ operation: 'click', ...o, elementToken: 's00000001:18' }, f.context);
    assert.equal(writes(f).length, 1); assert.equal(writes(f)[0].name, 'click');
    assert.equal(writes(f)[0].args.element_token, 's00000001:18');
    assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 2, 'no resized retry');
  }
});
test('corrupt PNG and unusable AX grants do not enable AX-only degradation', async t => {
  for (const kind of ['corrupt', 'foreign-only', 'malformed-token']) {
    const f = fixture(t, { mutate: (d, image) => {
      d.elements = [{ element_token: kind === 'foreign-only' ? 's00000002:18' : kind === 'malformed-token' ? 'arbitrary' : 's00000001:18' }];
      if (kind === 'corrupt') image.dataBase64 = Buffer.alloc(50).toString('base64');
      else delete d.screenshot_scale;
    } });
    await assert.rejects(f.observe(), { code: kind === 'corrupt' ? 'CUA_RESULT' : 'CUA_NATIVE_FRAME' });
    assert.equal(writes(f).length, 0);
  }
});
test('keyboard recheck never downgrades its failing image even when AX tokens exist', async t => {
  for (const reason of ['CUA_IMAGE_LIMIT', 'CUA_NATIVE_FRAME']) {
    const f = fixture(t, { mutate: (d, image, read) => {
      d.elements = [{ element_token: 's00000001:18' }];
      if (read === 2) {
        if (reason === 'CUA_NATIVE_FRAME') delete d.screenshot_scale;
        else image.dataBase64 = Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64');
      }
    } }), o = await f.observe();
    assert.equal(f.lastObservation().pixelUnavailableCode, undefined);
    await assert.rejects(f.host.invoke(input(o), f.context), { code: reason });
    assert.equal(writes(f).length, 0); assert.equal(f.context.actionState.actionApplied, undefined);
    assert.equal(f.calls.filter(c => c.name === 'get_window_state').length, 2);
  }
});
