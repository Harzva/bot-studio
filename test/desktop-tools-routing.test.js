'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DesktopTools } = require('../src/desktop-tools');
const { effectiveBotPermissions } = require('../src/bot-permissions');
const { mergeTaskResults } = require('../src/state');
const delegation = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');
const { newTask, publicTask } = require('../src/tasks');
const { runToolLoop, createToolPolicy, toolSchemas } = require('../src/tools');

function fixture() {
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain', toolsEnabled: true },
    { id: 'worker', toolsEnabled: true, desktopEnabled: true }] };
  const calls = [], settled = [];
  const screen = {
    status: () => ({ screenId: 'desktop_session', generation: 2, inputRevision: 3 }),
    capture: async id => ({ ok: true, botId: id, generation: 2, inputRevision: 3 }),
    ensureSession: async (_id, options) => { options.beforeAcquire(); calls.push('open'); return { ok: true }; },
    launch: async (_id, app, options) => {
      options.beforeDispatch({ type: 'launch', app }); calls.push(app);
      return { ok: false, code: 'TIMEOUT', message: 'ack lost', actionApplied: true,
        actionOutcome: 'unknown', requiresObservation: true };
    }
  };
  const host = { requireCapability(name, target) {
    assert.equal(name, 'desktop-screen'); assert.equal(target.screenDriverId, 'linux-desktop');
  }, screenDriver(target) { assert.equal(target.screenDriverId, 'linux-desktop'); return screen; } };
  const tools = new DesktopTools({ getState: () => state, executionHost: host, nodeLocalExecution: true });
  const deps = tools.depsFor('worker', new Map(), new Set(), { screenDriverId: 'linux-desktop', selfOnly: true });
  return { state, calls, settled, deps };
}

test('desktop grant is independent of primary, browser and container roles', () => {
  const f = fixture();
  assert.equal(effectiveBotPermissions(f.state, 'brain').desktop, false);
  assert.equal(effectiveBotPermissions(f.state, 'worker').desktop, true);
  f.state.bots[1].desktopEnabled = 'true';
  assert.equal(effectiveBotPermissions(f.state, 'worker').desktop, false);
});

test('renderer snapshots cannot grant desktop or revive a revoked grant', () => {
  const make = (enabled, revision) => ({ bots: [{ id: 'worker', desktopEnabled: enabled, permissionRevision: revision }] });
  assert.equal(mergeTaskResults(make(true, 1), make(false, 1)).bots[0].desktopEnabled, false);
  assert.equal(mergeTaskResults(make(true, 1), make(false, 2)).bots[0].desktopEnabled, false);
  assert.equal(mergeTaskResults(make(false, 1), make(true, 2)).bots[0].desktopEnabled, true);
  assert.equal(mergeTaskResults(make(true, 0), { bots: [] }).bots[0].desktopEnabled, false);
});

test('desktop tools select the bound driver and recheck revocation before opening', async () => {
  const f = fixture();
  await f.deps.desktopOpen('worker', {});
  assert.deepEqual(f.calls, ['open']);
  f.state.bots[1].desktopEnabled = false;
  await assert.rejects(f.deps.desktopOpen('worker', {}), { code: 'DESKTOP_PERMISSION_DENIED' });
  await assert.rejects(f.deps.screenCapture('brain', {}), { code: 'SCOPE_DENIED' });
  assert.deepEqual(f.calls, ['open']);
});

test('desktop launch missing acknowledgement stays unknown and browser calls are refused', async () => {
  const f = fixture();
  await f.deps.screenCapture('worker', {});
  const ctx = { actionAuthority: { reserve: request => {
    assert.equal(request.type, 'key'); return { id: 'reservation' };
  }, settle: (_id, result) => f.settled.push(result.state) } };
  await assert.rejects(f.deps.desktopLaunch('worker', 'editor', ctx), e =>
    e.code === 'TIMEOUT' && e.actionApplied && e.actionOutcome === 'unknown' && e.requiresObservation);
  assert.deepEqual(f.settled, ['unknown']);
  assert.equal(f.deps.screenOpen, undefined);
  assert.equal(f.deps.browserSnapshot, undefined);
});

test('desktop dispatch has a separate immutable descriptor and survives task projection', () => {
  const bot = { id: 'worker', toolsEnabled: true, desktopEnabled: true };
  const api = { apiKey: 'owned-fixture', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' };
  const driver = describeAgentDriver('legacy');
  const plan = delegation.planApiDispatch(bot, api, driver, { mode: 'desktop', screenDriverId: 'linux-desktop' });
  assert.equal(plan.apiExecution.version, 3);
  assert.equal(delegation.apiExecutionMode(plan.apiExecution), 'desktop');
  const task = newTask({ ...plan, botId: 'worker', instruction: 'write a file in the cloud desktop' });
  assert.equal(publicTask(task).mode, 'desktop');
  assert.throws(() => delegation.resolveApiDispatch(task, { ...bot, desktopEnabled: false }, api, driver),
    { code: 'API_TASK_CONFIG_CHANGED' });
  assert.throws(() => delegation.validateApiExecution({ ...plan.apiExecution, mode: 'browser' }),
    { code: 'INVALID_API_TASK' });
});

test('tool loop treats app launch as guarded input and never replays after an uncertain result', async () => {
  let round = 0, launched = 0;
  const call = name => ({ id: 'call_' + round, type: 'function', function: {
    name, arguments: JSON.stringify({ botId: 'worker', app: 'editor' }) } });
  const result = await runToolLoop({
    allowedTools: delegation.DESKTOP_TOOLS, messages: [{ role: 'user', content: 'open editor' }],
    callModel: async () => ++round <= 2 ? { content: '', tool_calls: [call('desktop_launch')] } : { content: 'Needs review.' },
    approve: async () => true,
    deps: { desktopLaunch: async () => {
      launched++;
      return { ok: false, code: 'CONNECTION_LOST', message: 'unknown acknowledgement', actionApplied: true, requiresObservation: true };
    } }
  });
  assert.equal(launched, 1);
  assert(result.calls.some(call => call.code === 'SCREEN_NEEDS_OBSERVATION'));
});

test('screen key schemas follow the fixed driver without changing default or parallel browser policies', () => {
  const browserKeys = require('../src/screen').KEYS;
  const { parseAction } = require('../src/desktop-screen-driver');
  const keys = schemas => schemas.find(tool => tool.function.name === 'screen_key').function.parameters.properties.key.enum;
  const policy = screenDriverId => createToolPolicy({ callModel: async () => ({ content: 'unused' }),
    allowedTools: delegation.DESKTOP_TOOLS, context: { screenDriverId } });
  const browser = policy('chromium-browser');
  const desktop = policy('linux-desktop');
  assert.deepEqual(keys(toolSchemas()), browserKeys);
  assert.deepEqual(keys(policy(undefined).schemas), browserKeys);
  assert.deepEqual(keys(policy('unknown-driver').schemas), browserKeys);
  assert.deepEqual(keys(browser.schemas), browserKeys);
  const desktopKeys = keys(desktop.schemas);
  assert.equal(desktopKeys.length, 30);
  assert(desktopKeys.includes('Ctrl+S'));
  assert(desktopKeys.includes('Alt+F4'));
  for (const key of desktopKeys) assert.doesNotThrow(() => parseAction({ type: 'key', key }));
  assert.deepEqual(keys(policy('chromium-browser').schemas), browserKeys);
  assert.deepEqual(keys(browser.schemas), browserKeys);
  assert.deepEqual(keys(toolSchemas()), browserKeys);
});

test('screen key execution uses the advertised driver schema before approval, budget or input', async () => {
  const { parseAction: desktopAction } = require('../src/desktop-screen-driver');
  const { parseAction: browserAction } = require('../src/screen');
  for (const [screenDriverId, key, expected] of [
    [undefined, 'Ctrl+S', 'BAD_ARGS'], ['chromium-browser', 'Alt+F4', 'BAD_ARGS'],
    ['chromium-browser', 'Tab', ''], ['linux-desktop', 'Ctrl+S', '']
  ]) {
    let round = 0, approvals = 0, budgets = 0, inputs = 0;
    const result = await runToolLoop({
      allowedTools: delegation.DESKTOP_TOOLS, context: { screenDriverId },
      callModel: async ({ tools }) => {
        const advertised = tools.find(tool => tool.function.name === 'screen_key').function.parameters.properties.key.enum;
        assert.equal(advertised.includes(key), !expected);
        return ++round === 1 ? { tool_calls: [{ id: 'owned_key', type: 'function', function: {
          name: 'screen_key', arguments: JSON.stringify({ botId: 'worker', key })
        } }] } : { content: 'Needs review.' };
      },
      approve: async () => { approvals++; return true; },
      actionAuthority: { preflight: () => { budgets++; return {}; } },
      deps: {
        screenAct: async (_id, action) => {
          if (screenDriverId === 'linux-desktop') desktopAction(action);
          else assert.equal(browserAction(action).ok, true);
          inputs++; return { ok: true };
        },
        screenCapture: async () => ({ ok: true,
          dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=' })
      }
    });
    assert.equal(result.calls[0].code, expected);
    assert.equal(inputs, expected ? 0 : 1);
    assert.equal(approvals, inputs);
    assert.equal(budgets, inputs);
  }
});
