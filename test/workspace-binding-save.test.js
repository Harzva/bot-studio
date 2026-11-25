'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const agents = require('../src/agents');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { mergeTaskResults } = require('../src/state');
const { validBotId } = require('../src/persistence');
const { protectWorkspaceBindings } = require('../src/agent-workspace-binding');
const { protectExecutorState } = require('../src/executor-state');
const { normalizeHiddenBotIds } = require('../src/bot-scope');
const { normalizePrimary } = require('../src/desktop-tools');
const { protectRendererBotSettings, protectRendererPreferences } = require('../src/bot-settings-state');
const { MemorySummaryReceipts } = require('../src/memory-summary');

const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
function sourceFunction(source, startText, endText) {
  const start = source.indexOf(startText), end = source.indexOf(endText, start);
  assert(start >= 0 && end > start, 'actual production function boundaries must exist');
  return source.slice(start, end);
}
function fixture() {
  const initial = { ownerSettingsRevision: 0, agentWorkspaceRevision: 4, settingsPreferencesRevision: 0,
    activeId: 'worker', primaryBotId: 'brain', hiddenBotIds: [], bots: [] };
  const ordinary = id => ({ id, name: id, avatar: 'pal-ink', model: '', providerId: '', harness: '',
    persona: '', toolsEnabled: false, containerEnabled: false, supervisionEnabled: false, desktopEnabled: false,
    permissionRevision: 0, settingsRevision: 0,
    executionLocation: 'local', messages: [], files: [], skills: [],
    channels: { telegram: { connected: false, token: '' } }, memory: { profile: '', journal: [] }, agent: null });
  // Generate the authoritative agent projection with the real workspace
  // service, then serialize its renderer-normalized echo through the real
  // renderer function. Their property insertion order is intentionally real.
  const bound = AgentWorkspaceService.prototype._hostBot.call({ runtime: agents }, {
    id: 'workspace_core', name: 'Claude Code', model: 'owned-model', reasoningEffort: null, specialties: [],
    binding: { agentId: 'claude', agentInstanceId: 'agent_0123456789abcdef01234567' }
  }, { id: 'aw_owned-save-fixture' }, ordinary('worker'));
  initial.bots = [ordinary('brain'), bound];
  const rendererContext = vm.createContext({ window: { OpenBotAvatars: { normalize: value => value } } });
  vm.runInContext(sourceFunction(renderer, 'function sanitizeAgentModel(', '\nfunction modelLabel('), rendererContext);
  vm.runInContext(sourceFunction(renderer, 'function normalizeBot(', '\nfunction seed('), rendererContext);
  const normalized = state => {
    const incoming = copy(state);
    // JSON round-trip represents the actual IPC serialization boundary and
    // avoids making this test depend on vm object prototype identity.
    incoming.bots = incoming.bots.map(bot => copy(rendererContext.normalizeBot(bot)));
    return incoming;
  };
  const saves = [], pushes = [];
  const context = vm.createContext({ currentState: copy(initial), isDeepStrictEqual, mergeTaskResults,
    JSON, memorySummaryReceipts: new MemorySummaryReceipts(),
    validBotId, protectExecutorState, protectWorkspaceBindings, protectRendererBotSettings, protectRendererPreferences,
    normalizeHiddenBotIds, normalizePrimary,
    store: { save(state) { saves.push(copy(state)); return { ok: true }; }, ensureSpace() {} },
    screenManager: { sessions: new Map() }, screens: { close() { throw new Error('No screen is open'); } },
    syncChannels() {}, remoteTaskProjection: { clear() {} }, remoteExecution: { status: () => ({ epoch: 1 }) },
    sendWorkbench(channel, state) { pushes.push({ channel, state: copy(state) }); }
  });
  context.replaceCurrentState = state => { context.currentState = state; };
  vm.runInContext(sourceFunction(main, 'function saveRendererState(', '\nfunction changeScreenControl('), context);
  return { context, saves, pushes, normalized, save: state => context.saveRendererState(state) };
}

test('actual workspace projection and renderer normalization differ in key order but save without corrective state notification', () => {
  const f = fixture(), incoming = f.normalized(f.context.currentState);
  const hostAgent = f.context.currentState.bots[1].agent, rendererAgent = incoming.bots[1].agent;
  assert.notDeepEqual(Object.keys(hostAgent), Object.keys(rendererAgent), 'reproduce the real service/renderer order difference');
  assert(isDeepStrictEqual(hostAgent, rendererAgent), 'only property order differs');
  assert.equal(f.save(incoming).ok, true);
  assert.equal(f.saves.length, 1);
  assert.equal(f.pushes.length, 0, 'a semantically identical binding must not trigger renderAll/save feedback');
});

test('nested binding key order also has no authority change or corrective notification', () => {
  const f = fixture(), incoming = f.normalized(f.context.currentState);
  const previous = incoming.bots[1].workspaceBinding;
  incoming.bots[1].workspaceBinding = Object.fromEntries(Object.entries(previous).reverse());
  assert(isDeepStrictEqual(incoming.bots[1].workspaceBinding, f.context.currentState.bots[1].workspaceBinding));
  assert.equal(f.save(incoming).ok, true);
  assert.equal(f.pushes.length, 0);
  assert.equal(f.context.currentState.bots[1].toolsEnabled, false);
});

test('one real binding correction converges after the renderer echo instead of scheduling an endless save loop', () => {
  const f = fixture(), incoming = f.normalized(f.context.currentState);
  incoming.bots[1].agent.id = 'kimi';
  assert.equal(f.save(incoming).ok, true);
  assert.equal(f.pushes.length, 1, 'an actual executor correction still refreshes the UI');
  // state:changed → renderer normalizeBot → save. Bound the feedback pump so
  // the pre-fix loop fails deterministically instead of hanging the test.
  let delivered = 0;
  while (delivered < f.pushes.length && delivered < 8) {
    const notification = f.pushes[delivered++];
    assert.equal(notification.channel, 'state:changed');
    assert.equal(f.save(f.normalized(notification.state)).ok, true);
  }
  assert.equal(delivered, 1, 'only the actual correction should cause one renderer redraw/save');
  assert.equal(f.pushes.length, 1, 'the acknowledged, normalized echo must reach a stable state');
  assert.equal(f.saves.length, 2);
  assert.equal(f.context.currentState.bots[1].agent.id, 'claude');
});

test('renderer attempts to change binding, execution mode or permissions remain corrected and notified', () => {
  const f = fixture(), before = copy(f.context.currentState.bots[1]), incoming = f.normalized(f.context.currentState);
  Object.assign(incoming.bots[1], { agent: { id: 'kimi', name: 'wrong executor', transport: 'acp' },
    workspaceBinding: { workspaceId: 'aw_wrong', botId: 'other', agentInstanceId: 'agent_' + 'b'.repeat(24) },
    toolsEnabled: true, executionLocation: 'node', nodeHostId: 'wrong-node' });
  assert.equal(f.save(incoming).ok, true);
  const actual = f.context.currentState.bots[1];
  assert.deepEqual(actual.agent, before.agent); assert.deepEqual(actual.workspaceBinding, before.workspaceBinding);
  assert.equal(actual.toolsEnabled, false); assert.equal(actual.executionLocation, 'local'); assert.equal(actual.nodeHostId, undefined);
  assert.equal(f.pushes.length, 1); assert.equal(f.pushes[0].state.bots[1].toolsEnabled, false);
  assert.equal(incoming.bots[1].toolsEnabled, true, 'do not mutate the caller snapshot to make comparison pass');
});

test('unexpected agent metadata is still a real correction and stale workspace revisions still reject the save', () => {
  const f = fixture(), incoming = f.normalized(f.context.currentState);
  incoming.bots[1].agent.untrustedExtra = true;
  assert.equal(f.save(incoming).ok, true); assert.equal(f.pushes.length, 1);
  assert.equal(f.context.currentState.bots[1].agent.untrustedExtra, undefined);
  const stale = f.normalized(f.context.currentState); stale.agentWorkspaceRevision--;
  assert.equal(f.save(stale).ok, false); assert.equal(f.saves.length, 1);
  assert.equal(f.pushes.length, 2); assert.equal(f.pushes[1].state.agentWorkspaceRevision, 4);
});
