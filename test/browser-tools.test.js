'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runToolLoop, TOOLS, getTool, missingRequired } = require('../src/tools');
const { DesktopTools } = require('../src/desktop-tools');
const { ActionLedger, normalizeContract } = require('../src/action-ledger');

const snapshot = (id = 'snap_1', revision = 0) => ({ ok: true, botId: 'worker', screenId: 'screen_worker',
  generation: 3, inputRevision: revision, snapshotId: id, pageId: 'page_1', documentId: 'doc_1',
  observationSource: 'browser-dom', nodes: [{ ref: 'ref_1', role: 'textbox', name: 'Note' }], text: 'Note' });
const tool = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify({ botId: 'worker', ...args }) } });
const model = replies => async () => replies.shift() || { content: 'done' };
const call = (name, args) => ({ content: '', tool_calls: [tool(name, args)] });

test('browser tools expose bounded element actions and opaque attachment identifiers', () => {
  const names = ['snapshot', 'click', 'fill', 'select', 'wait', 'tabs', 'tab', 'dialog', 'files', 'upload'].map(name => 'browser_' + name);
  for (const name of names) {
    const spec = getTool(name);
    assert.ok(spec, name);
    assert.equal(spec.params.additionalProperties, false);
    assert.ok(!Object.keys(spec.params.properties).some(key => /script|cookie|path|hostId|snapshotId/.test(key)));
  }
  assert.deepEqual(missingRequired(getTool('browser_fill'), { botId: 'worker', ref: 'ref_1', value: '' }), []);
  assert.equal(new Set(TOOLS.map(spec => spec.name)).size, TOOLS.length);
});

test('DOM fill supports clearing a field, preserves observation, and hides input in history', async () => {
  const inputs = [], preflight = [], events = [];
  let revision = 0;
  const result = await runToolLoop({ messages: [{ role: 'user', content: 'clear note' }], approve: async () => true,
    callModel: model([call('browser_snapshot'), call('browser_fill', { ref: 'ref_1', value: '' }), { content: 'done' }]),
    actionAuthority: { preflight: value => { preflight.push(value); return {}; } },
    onEvent: value => events.push(value), deps: {
      browserSnapshot: async () => snapshot('snap_' + revision, revision),
      browserAct: async (_id, action) => { inputs.push(action); return { ok: true, actionApplied: true, generation: 3, inputRevision: ++revision }; }
    } });
  assert.equal(result.calls[1].ok, true);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].value, '');
  assert.equal(preflight[0].type, 'type');
  assert.equal(result.calls[1].args.value, '[已隐藏输入内容]');
  assert.equal(events.find(event => event.type === 'call' && event.name === 'browser_fill').args.value, '[已隐藏输入内容]');
  assert.equal(JSON.parse(result.messages.findLast(message => message.role === 'tool').content).data.observationSource, 'browser-dom');
});

test('web element actions require the same human approval channel', async () => {
  let dispatched = 0, reads = 0;
  const result = await runToolLoop({ messages: [], approve: async () => false,
    callModel: model([call('browser_click', { ref: 'ref_1' }), { content: 'denied' }]),
    deps: { browserAct: async () => { dispatched++; }, browserSnapshot: async () => { reads++; return snapshot(); } } });
  assert.equal(result.calls[0].code, 'DENIED');
  assert.equal(dispatched, 0);
  assert.equal(reads, 0);
});

test('browser form and prompt values stay out of persisted call projections and model feedback echoes', async () => {
  const secret = 'owned-private-form-value', events = [];
  const result = await runToolLoop({ messages: [], approve: async () => true, onEvent: event => events.push(event),
    callModel: model([call('browser_fill', { ref: 'ref_1', value: secret }), { content: 'done' }]),
    deps: { browserAct: async () => ({ ok: true, actionApplied: true }), browserSnapshot: async () => ({ ...snapshot(), text: secret }) } });
  assert.ok(!JSON.stringify(result.calls).includes(secret));
  assert.ok(!JSON.stringify(events).includes(secret));
  assert.ok(!result.messages.find(message => message.role === 'tool').content.includes(secret));
});

test('DOM and coordinate input share the per-browser batch barrier', async () => {
  let dom = 0, coordinates = 0;
  const result = await runToolLoop({ messages: [], approve: async () => true,
    callModel: model([{ tool_calls: [tool('browser_click', { ref: 'ref_1' }), tool('screen_click', { x: 1, y: 2 })] }, { content: 'done' }]),
    deps: { browserAct: async () => { dom++; return { ok: true, actionApplied: true }; }, browserSnapshot: async () => snapshot(),
      screenAct: async () => { coordinates++; return { ok: true }; } } });
  assert.equal(result.calls[0].ok, true);
  assert.equal(result.calls[1].code, 'OBSERVATION_REQUIRED');
  assert.equal(dom, 1);
  assert.equal(coordinates, 0);
});

test('failed post-action snapshot blocks subsequent input without repeating the mutation', async () => {
  let dispatched = 0, approvals = 0;
  const result = await runToolLoop({ messages: [], approve: async () => { approvals++; return true; },
    callModel: model([call('browser_click', { ref: 'ref_1' }), call('browser_click', { ref: 'ref_1' }), { content: 'unknown' }]),
    deps: { browserAct: async () => { dispatched++; return { ok: true, actionApplied: true }; },
      browserSnapshot: async () => ({ ok: false, code: 'STALE_BROWSER_SNAPSHOT', message: 'page changed' }) } });
  assert.equal(result.calls[0].actionApplied, true);
  assert.equal(result.calls[1].code, 'SCREEN_NEEDS_OBSERVATION');
  assert.equal(dispatched, 1);
  assert.equal(approvals, 1);
});

test('large browser observations keep valid bounded JSON and element refs', async () => {
  const value = snapshot();
  value.nodes = Array.from({ length: 500 }, (_, index) => ({ ref: 'ref_' + index, role: 'button', name: 'x'.repeat(200) }));
  value.text = 'x'.repeat(50000);
  const result = await runToolLoop({ messages: [], callModel: model([call('browser_snapshot'), { content: 'done' }]), deps: { browserSnapshot: async () => value } });
  const content = result.messages.find(message => message.role === 'tool').content;
  assert.ok(content.length <= 4000);
  const body = JSON.parse(content);
  assert.equal(body.data.truncated, true);
  assert.equal(body.data.snapshotId, 'snap_1');
  assert.equal(body.data.nodes[0].ref, 'ref_0');
});

test('bounded snapshots retain human-edited ordinary fields while suppressing secret field values', async () => {
  const value = snapshot();
  value.nodes = [
    ...Array.from({ length: 100 }, (_, index) => ({ role: 'text', name: 'Long page prose ' + index + ' ' + 'x'.repeat(150) })),
    { ref: 'human_note', role: 'textbox', name: 'Order note', value: 'Changed by the human' },
    { ref: 'secret_field', role: 'textbox', type: 'password', name: 'Password', value: 'never_return_this' }
  ];
  const result = await runToolLoop({ messages: [], callModel: model([call('browser_snapshot'), { content: 'done' }]), deps: { browserSnapshot: async () => value } });
  const content = result.messages.find(message => message.role === 'tool').content, body = JSON.parse(content);
  assert.equal(body.data.nodes.find(node => node.ref === 'human_note').value, 'Changed by the human');
  assert.ok(!content.includes('never_return_this'));
  assert.equal(body.data.truncated, true);
});

function fixture() {
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain' }, { id: 'worker', toolsEnabled: true }, { id: 'other', toolsEnabled: true }] };
  const observations = new Map(), seen = [], reservations = [], settlements = [];
  const screens = { status: () => ({ screenId: 'screen_worker', generation: 3, inputRevision: 0 }),
    browserSnapshot: async () => snapshot(),
    browserTabs: async () => ({ ok: true, tabs: [] }), browserFiles: async () => ({ ok: true, files: [] }),
    browserAct: async (id, action, options) => {
      options.beforeDispatch?.(action);
      seen.push({ id, action, options });
      return { ok: true, actionApplied: true, generation: 3, inputRevision: 1 };
    },
    capture: async () => ({ ok: true, generation: 3, inputRevision: 0 }) };
  const runtime = new DesktopTools({ getState: () => state, screens });
  const deps = runtime.depsFor('worker', observations, new Set(), { selfOnly: true });
  const authority = { reserve: value => { reservations.push(value); return { id: 'reserve_1' }; }, settle: (id, value) => settlements.push({ id, value }) };
  return { state, screens, runtime, observations, deps, seen, reservations, settlements, authority };
}

test('DesktopTools carries manager snapshot identity and reserves the existing type budget before dispatch', async () => {
  const f = fixture();
  await f.deps.browserSnapshot('worker', {});
  await f.deps.browserAct('worker', { type: 'fill', ref: 'ref_1', value: 'owned' }, { actionAuthority: f.authority, callId: 'fill_1' });
  assert.equal(f.seen[0].action.snapshotId, 'snap_1');
  assert.equal(f.seen[0].options.generation, 3);
  assert.equal(f.seen[0].options.inputRevision, 0);
  assert.equal(f.reservations[0].type, 'type');
  assert.equal(f.reservations[0].inputRevision, 1);
  assert.equal(f.settlements[0].value.state, 'applied');
  assert.equal(f.observations.has('worker'), false);
});

test('DesktopTools refuses cross-Bot and workspace-instance profile reuse', async () => {
  const f = fixture();
  await assert.rejects(f.deps.browserSnapshot('other', {}), { code: 'SCOPE_DENIED' });
  await assert.rejects(f.deps.browserSnapshot('worker', { orgSpaceId: 'space_a' }), { code: 'BROWSER_SCOPE_UNSUPPORTED' });
  await assert.rejects(f.deps.browserAct('worker', { type: 'click', ref: 'ref_1' }, {}), { code: 'STALE_BROWSER_SNAPSHOT' });
  await f.deps.screenCapture('worker', {});
  await assert.rejects(f.deps.browserAct('worker', { type: 'click', ref: 'ref_1' }, {}), { code: 'STALE_BROWSER_SNAPSHOT' });
  assert.equal(f.seen.length, 0);
});

test('queued DOM action rechecks revoked permission before reserving or dispatching', async () => {
  const f = fixture();
  await f.deps.browserSnapshot('worker', {});
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.screens.browserAct = async (_id, action, options) => { enter(); await gate; options.beforeDispatch(action); f.seen.push(action); return { ok: true, actionApplied: true }; };
  const pending = f.deps.browserAct('worker', { type: 'click', ref: 'ref_1' }, { actionAuthority: f.authority });
  await entered;
  f.state.bots[1].toolsEnabled = false;
  release();
  await assert.rejects(pending, { code: 'SCREEN_PERMISSION_DENIED' });
  assert.equal(f.reservations.length, 0);
  assert.equal(f.seen.length, 0);
});

test('throwing late DOM dependency settles a durable reservation as unknown', async () => {
  const f = fixture();
  await f.deps.browserSnapshot('worker', {});
  f.screens.browserAct = async (_id, action, options) => { options.beforeDispatch(action); throw Object.assign(new Error('late'), { code: 'ABORTED', actionApplied: true }); };
  await assert.rejects(f.deps.browserAct('worker', { type: 'click', ref: 'ref_1' }, { actionAuthority: f.authority }), { code: 'ABORTED' });
  assert.equal(f.settlements[0].value.state, 'unknown');
  assert.equal(f.observations.has('worker'), false);
});

for (const [label, receipt, expected, remaining] of [
  ['confirmed dispatch', { ok: true, actionApplied: true }, 'applied', 0],
  ['timeout after dispatch', { ok: false, code: 'TIMEOUT', actionApplied: true, requiresObservation: true }, 'unknown', 0],
  ['refused before dispatch', { ok: false, code: 'BROWSER_REF_STALE', actionApplied: false }, 'not-applied', 1],
  ['missing acknowledgement', { ok: true }, 'unknown', 0]
]) test('real action ledger keeps ' + label + ' as ' + expected + ' without repeating inputs', async () => {
  const f = fixture(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-ledger-'));
  try {
    const ledger = new ActionLedger(dir), task = ledger.open({ botId: 'worker', sourceMessageId: 'owned_message', runId: 'owned_run',
      contract: normalizeContract({ rules: [{ screenBotId: 'worker', limits: { click: 1 } }] }) });
    const authority = { reserve: value => ledger.reserve(task.id, { ...value, runId: 'owned_run' }),
      settle: (id, value) => ledger.settle(task.id, id, value) };
    let inputs = 0;
    f.screens.browserAct = async (_id, action, options) => { options.beforeDispatch(action); inputs++; return receipt; };
    await f.deps.browserSnapshot('worker', {});
    const pending = f.deps.browserAct('worker', { type: 'click', ref: 'ref_1' }, { actionAuthority: authority, callId: 'owned_call' });
    if (receipt.ok) await pending;
    else await assert.rejects(pending, { code: receipt.code });
    const record = ledger.inspect(task.id);
    assert.equal(record.reservations[0].state, expected);
    assert.equal(record.remaining.find(item => item.type === 'click').remaining, remaining);
    await f.deps.browserSnapshot('worker', {});
    if (remaining === 0) assert.throws(() => ledger.preflight(task.id, { screenBotId: 'worker', type: 'click', units: 1 }), { code: 'ACTION_BUDGET_EXCEEDED' });
    assert.equal(inputs, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
