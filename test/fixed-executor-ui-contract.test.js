'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-executor-switch.js'), 'utf8');
function fixture(binding = { executorId: 'agent:codex', transport: 'cli', model: 'first', revision: 3 }) {
  const calls = [], root = { document: { documentElement: { lang: 'en' } } };
  root.window = root;
  const instrumented = source.replace('  root.OpenBotExecutorSwitch = {', `
    root.testHooks = { listMatches, selectedRow, transportKeys, setSelection, renderInitialSelection,
      onTransportChange, canSwitchCurrent, switchExecutor,
      set: (value) => { snapshot=value.snapshot; catalog=value.catalog; selectedId=value.id; selectedTransport=value.transport;
        botId='bot-a'; els={search:{value:''},model:{value:'second'},transport:{value:'acp'}};
        perform=(method,request)=>root.capture(method,request); },
      get: () => ({id:selectedId,transport:selectedTransport,transportValue:els.transport.value}) };
  root.OpenBotExecutorSwitch = {`);
  root.capture = (method, request) => calls.push({ method, request });
  vm.runInNewContext(instrumented, root);
  const catalog = ['agent:codex', 'agent:other'].map(id => ({ id, kind: 'native', available: true,
    transport: 'cli', transports: { cli: true, acp: true, appserver: true },
    transportCapabilities: { cli: { modelSelectionSupported: true }, acp: { modelSelectionSupported: true }, appserver: { modelSelectionSupported: true } } }));
  const state = { snapshot: { binding, state: { status: 'idle' }, busy: false }, catalog, id: binding?.executorId || '', transport: binding?.transport || '' };
  const hooks = root.testHooks; hooks.set(state);
  return { hooks, state, calls };
}
test('daily picker shows only the bound executor and transport, even with an unrestricted catalog', () => {
  const { hooks } = fixture();
  assert.deepEqual(Array.from(hooks.listMatches(), row => row.id), ['agent:codex']);
  assert.deepEqual(Array.from(hooks.transportKeys(hooks.selectedRow())), ['cli']);
  hooks.setSelection('agent:other');
  assert.equal(hooks.get().id, 'agent:codex');
});
test('injected cross-executor or cross-transport selection cannot submit a host mutation', () => {
  for (const delta of [{ id: 'agent:other' }, { transport: 'acp' }]) {
    const { hooks, state, calls } = fixture(); hooks.set({ ...state, ...delta });
    assert.equal(hooks.canSwitchCurrent(), false); hooks.switchExecutor(); assert.equal(calls.length, 0);
  }
});
test('same executor model remains editable and the outgoing request keeps its original transport', () => {
  const { hooks, calls } = fixture();
  assert.equal(hooks.canSwitchCurrent(), true); hooks.switchExecutor();
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'switchExecutor');
  assert.equal(calls[0].request.executorId, 'agent:codex'); assert.equal(calls[0].request.transport, 'cli');
  assert.equal(calls[0].request.model, 'second'); assert.equal(calls[0].request.expectedRevision, 3);
});
test('transport change is restored and initial selection never falls back to catalog defaults', () => {
  const { hooks, state } = fixture(); hooks.set({ ...state, transport: 'acp' }); hooks.onTransportChange();
  assert.equal(hooks.get().transport, 'cli'); assert.equal(hooks.get().transportValue, 'cli');
  hooks.set({ ...state, id: 'agent:other', transport: 'acp' }); hooks.renderInitialSelection(true);
  assert.equal(hooks.get().id, 'agent:codex'); assert.equal(hooks.get().transport, 'cli');
  const missing = fixture(null); missing.hooks.renderInitialSelection(false);
  assert.equal(missing.hooks.get().id, ''); assert.equal(missing.hooks.listMatches().length, 0);
  assert.equal(missing.hooks.canSwitchCurrent(), false);
});
test('actual legacy daily handlers restore injected edits without changing Bot data or invoking the owner', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  for (const binding of [null, { schema: 1, executorId: 'agent:codex', transport: 'cli' }]) {
    const bot = { harness: 'dsh', agent: { id: 'codex', transport: 'cli', model: 'first' }, executorBinding: binding };
    const before = JSON.stringify(bot), handlers = {}, elements = {};
    const context = { b: bot, tr: (_zh, en) => en, fixedExecutorBindingFor: b => b.executorBinding,
      executorShortName: id => id, fixedExecutorTransportLabel: value => value,
      $: selector => elements[selector] ||= { addEventListener: (_event, fn) => { handlers[selector] = fn; } } };
    for (const [start, end] of [["  var transportSel = $('#cfg-transport');", '  var agentModelInput ='],
      ["  var harnessInput = $('#cfg-harness');", '  if(window.OpenBotExecutorAssets)']]) {
      const at = html.indexOf(start); assert(at > 0); vm.runInNewContext(html.slice(at, html.indexOf(end, at)), context);
    }
    handlers['#cfg-transport']({ target: { value: 'acp' } }); handlers['#cfg-harness']({ target: { value: 'pi' } });
    assert.equal(JSON.stringify(bot), before);
  }
});
