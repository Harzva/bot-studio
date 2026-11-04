'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Config } = require('../src/config');
const { DEFAULT_API_BASE_URL, DEFAULT_API_MODEL } = require('../src/api-defaults');
const { ExecutorCatalog } = require('../src/executor-catalog');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const envNames = ['OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'OPENBOT_API_BASE', 'GROK_API_BASE'];

function fixture(t, data, environment = {}) {
  const previous = Object.fromEntries(envNames.map(key => [key, process.env[key]]));
  for (const key of envNames) delete process.env[key];
  Object.assign(process.env, environment);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-flash-defaults-'));
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    for (const key of envNames) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  });
  if (data !== undefined) fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(data), { mode: 0o600 });
  return new Config(directory);
}

function section(start, end) {
  const from = renderer.indexOf(start), to = renderer.indexOf(end, from);
  assert(from >= 0 && to > from, 'production renderer section exists');
  return renderer.slice(from, to);
}

test('unconfigured installation defaults to DeepSeek Flash without persisting configuration', t => {
  const config = fixture(t), view = config.view();
  assert.equal(view.baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(view.model, DEFAULT_API_MODEL);
  assert.equal(view.summaryModel, DEFAULT_API_MODEL);
  assert.equal(view.hasKey, false);
  assert.equal(view.source, 'none');
  assert.equal(fs.existsSync(config.file), false, 'reading defaults does not migrate saved data');
  assert.equal(require('../src/llm').DEFAULT_BASE_URL, 'https://api.x.ai/v1');
  assert.equal(require('../src/llm').DEFAULT_MODEL, 'grok-4', 'existing transport callers keep their fallback');
});

test('stored key-only legacy connection retains its implicit origin and empty model', t => {
  const data = { apiKey: 'owned-legacy-key' }, config = fixture(t, data);
  assert.equal(config.effective().apiKey, data.apiKey);
  assert.equal(config.view().baseUrl, 'https://api.x.ai/v1');
  assert.equal(config.view().model, '');
  assert.equal(config.view().summaryModel, 'grok-3-mini');
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')), data);
});

test('first key-only setup pins fresh defaults across save and reopen', t => {
  const config = fixture(t);
  assert.equal(config.set({ apiKey: 'owned-new-key' }).ok, true);
  const reopened = new Config(config.dir);
  assert.equal(reopened.effective().apiKey, 'owned-new-key');
  assert.equal(reopened.view().baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(reopened.view().model, DEFAULT_API_MODEL);
  assert.equal(reopened.view().summaryModel, DEFAULT_API_MODEL);
  assert.equal(config.set({ preferLan: true }).ok, true);
  assert.equal(new Config(config.dir).view().model, DEFAULT_API_MODEL);
});

test('summary-only save before first key preserves the selected summary on setup', t => {
  const config = fixture(t);
  assert.equal(config.set({ summaryModel: 'owned-summary' }).ok, true);
  const reopened = new Config(config.dir);
  assert.equal(reopened.view().baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(reopened.view().model, DEFAULT_API_MODEL);
  assert.equal(reopened.view().summaryModel, 'owned-summary');
  assert.equal(reopened.set({ apiKey: 'owned-new-key' }).ok, true);
  const configured = new Config(config.dir).view();
  assert.equal(configured.baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(configured.model, DEFAULT_API_MODEL);
  assert.equal(configured.summaryModel, 'owned-summary');
});

test('first setup accepts an explicit summary and rolls defaults back on failed writes', t => {
  const config = fixture(t);
  const originalWrite = config._write;
  config._write = () => false;
  assert.equal(config.set({ apiKey: 'owned-new-key' }).ok, false);
  assert.deepEqual(config.data, {});
  assert.equal(fs.existsSync(config.file), false);
  config._write = originalWrite;
  assert.equal(config.set({ baseUrl: DEFAULT_API_BASE_URL, apiKey: 'owned-new-key', summaryModel: 'owned-summary' }).ok, true);
  assert.equal(new Config(config.dir).view().summaryModel, 'owned-summary');
});

test('preexisting base and historically inert top-level model retain compatibility semantics', t => {
  const config = fixture(t, { baseUrl: 'https://owned.example/v1', model: 'historically-unused-model' });
  assert.equal(config.set({ apiKey: 'owned-key' }).ok, true);
  const reopened = new Config(config.dir);
  assert.equal(reopened.view().baseUrl, 'https://owned.example/v1');
  assert.equal(reopened.view().model, '');
  assert.equal(reopened.view().summaryModel, 'grok-3-mini');
  assert.equal(reopened.data.defaultApiModel, undefined);
});

for (const keyName of ['OPENBOT_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY']) {
  test(keyName + ' alone retains the previous implicit API origin', t => {
    const config = fixture(t, undefined, { [keyName]: 'owned-env-key' });
    assert.equal(config.effective().apiKey, 'owned-env-key');
    assert.equal(config.view().baseUrl, 'https://api.x.ai/v1');
    assert.equal(config.view().model, '');
    assert.equal(config.view().summaryModel, 'grok-3-mini');
    assert.equal(config.view().source, 'env');
  });
}

test('stored origin and explicit summary preserve precedence over environment', t => {
  const config = fixture(t, { baseUrl: 'https://owned.example/v1', summaryModel: 'owned-summary' },
    { OPENBOT_API_BASE: 'https://env.example/v1', GROK_API_BASE: 'https://other.example/v1' });
  assert.equal(config.view().baseUrl, 'https://owned.example/v1');
  assert.equal(config.view().model, '');
  assert.equal(config.view().summaryModel, 'owned-summary');
});

for (const baseName of ['OPENBOT_API_BASE', 'GROK_API_BASE']) {
  test(baseName + ' without a key remains an explicitly configured origin', t => {
    const config = fixture(t, undefined, { [baseName]: 'https://owned-gateway.example/v1' });
    assert.equal(config.view().baseUrl, 'https://owned-gateway.example/v1');
    assert.equal(config.view().model, '');
    assert.equal(config.view().summaryModel, 'grok-3-mini');
  });
}

test('named profiles and saved summary remain explicit, including missing-profile rejection', t => {
  const data = { activeProfileId: 'owned', summaryModel: 'owned-summary', profiles: [
    { id: 'owned', name: 'Existing', baseUrl: 'https://owned.example/v1', model: 'owned-model', apiKey: 'owned-profile-key' },
    { id: 'blank', name: 'Unconfigured', baseUrl: '', model: '', apiKey: '' }
  ] };
  const config = fixture(t, data);
  assert.equal(config.view().baseUrl, data.profiles[0].baseUrl);
  assert.equal(config.view().model, 'owned-model');
  assert.equal(config.view().summaryModel, 'owned-summary');
  assert.equal(config.effective('blank').model, '');
  assert.equal(config.effective('blank').baseUrl, '');
  assert.throws(() => config.effective('missing'), { code: 'PROFILE_NOT_FOUND' });
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')), data);
});

test('existing profile-only configuration retains the implicit global summary fallback', t => {
  const data = { activeProfileId: 'owned', profiles: [
    { id: 'owned', baseUrl: 'https://owned.example/v1', model: 'owned-profile-model', apiKey: 'owned-profile-key' }
  ] };
  const config = fixture(t, data);
  assert.equal(config.view().summaryModel, 'grok-3-mini');
  assert.equal(config.view().model, 'owned-profile-model');
  assert.equal(config.effective().model, 'owned-profile-model', 'named-profile summary execution uses its own model');
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')), data, 'read does not migrate the old connection');
});

test('fresh named profile setup and reopen retain the selected profile model', t => {
  const config = fixture(t);
  assert.equal(config.upsertProfile({ id: 'flash', name: 'Flash', baseUrl: DEFAULT_API_BASE_URL,
    model: DEFAULT_API_MODEL, apiKey: 'owned-new-profile-key' }).ok, true);
  assert.equal(config.selectProfile('flash').ok, true);
  const reopened = new Config(config.dir);
  assert.equal(reopened.view().model, DEFAULT_API_MODEL);
  assert.equal(reopened.view().baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(reopened.effective().profileId, 'flash');
  assert.equal(reopened.effective().model, DEFAULT_API_MODEL, 'profile summary uses Flash rather than global summary fallback');
  assert.equal(reopened.view().summaryModel, 'grok-3-mini', 'profile-only global compatibility fallback is distinct');
  assert.equal(reopened.set({ summaryModel: 'owned-summary' }).ok, true);
  assert.equal(new Config(config.dir).view().summaryModel, 'owned-summary');
});

test('pinned default summary remains Flash after adding a named profile', t => {
  const config = fixture(t);
  assert.equal(config.set({ apiKey: 'owned-new-key' }).ok, true);
  assert.equal(config.upsertProfile({ id: 'owned', baseUrl: 'https://owned.example/v1', model: 'owned-profile-model' }).ok, true);
  assert.equal(config.selectProfile('owned').ok, true);
  const reopened = new Config(config.dir);
  assert.equal(reopened.view().summaryModel, DEFAULT_API_MODEL);
  assert.equal(reopened.view().model, 'owned-profile-model');
});

test('new installation seeds an explicit DSH Flash primary while saved Bots stay untouched', () => {
  let saves = 0;
  const context = vm.createContext({ state: { bots: [] }, tr: text => text, now: () => 123, uid: () => 'owned-primary', save: () => saves++ });
  vm.runInContext(section('function seed(){', '\nfunction readLocal(){') + '\n' +
    section('function ensureData(){', '\nfunction snapshot(){'), context);
  vm.runInContext('ensureData()', context);
  assert.equal(context.state.primaryBotId, 'owned-primary');
  assert.equal(context.state.bots[0].harness, 'dsh');
  assert.equal(context.state.bots[0].model, DEFAULT_API_MODEL);
  assert.equal(saves, 1);
  const existing = { id: 'existing', harness: 'pi', model: 'owned-model', providerId: 'owned',
    agent: null, messages: [{ role: 'bot', text: 'KEEP' }], memory: { profile: 'KEEP' } };
  context.state = { bots: [structuredClone(existing)], primaryBotId: existing.id, activeId: existing.id };
  const before = JSON.stringify(context.state);
  vm.runInContext('ensureData()', context);
  assert.equal(JSON.stringify(context.state), before);
  assert.equal(saves, 1, 'existing installations are not reseeded or saved');
});

test('Flash is a named model and creation preserves explicit profile/config model precedence', () => {
  const nodes = new Map();
  const context = vm.createContext({
    state: { bots: [] }, cfg: {}, chosenProfile: null, window: {}, COLORS: ['#5b8cff'], creationModalEpoch: 0,
    tr: text => text, esc: text => text, rememberFocus() {}, newCreationRequestId: () => 'owned-request',
    activeProfile: () => context.chosenProfile, renderModalColors() {}, renderModalAvatars() {},
    updateCreationExecutorForm() {}, loadCreationExecutors() {},
    $: selector => {
      if (!nodes.has(selector)) nodes.set(selector, { value: '', disabled: false, innerHTML: '', open: false,
        focus() {}, classList: { toggle() {}, add() {}, remove() {} } });
      return nodes.get(selector);
    }
  });
  vm.runInContext(section('var MODELS = [', '\nvar COLORS =') + '\n' +
    section('function openModal(){', '\nfunction closeModal('), context);
  vm.runInContext('function isKnownModel(id){return MODELS.some(function(model){return model.id===id;});}', context);
  assert.equal(context.MODELS.find(model => model.id === DEFAULT_API_MODEL).label, 'DeepSeek Flash');
  vm.runInContext(section('var cfg = {', '\nvar chStatus ='), context);
  assert.equal(context.cfg.baseUrl, DEFAULT_API_BASE_URL);
  assert.equal(context.cfg.model, DEFAULT_API_MODEL);
  assert.equal(context.cfg.summaryModel, DEFAULT_API_MODEL);
  for (const [profile, cfg, expected] of [
    [null, {}, DEFAULT_API_MODEL], [null, { model: 'owned-config-model' }, 'owned-config-model'],
    [{ model: 'owned-profile-model' }, { model: DEFAULT_API_MODEL }, 'owned-profile-model']
  ]) {
    context.chosenProfile = profile; context.cfg = cfg;
    vm.runInContext('openModal()', context);
    const selected = nodes.get('#m-model').value;
    assert.equal(selected === 'custom' ? nodes.get('#m-model-custom').value : selected, expected);
  }
});

test('catalog default and run preflight preserve explicit existing API bindings', async () => {
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [], getSpec() {}, detectAgents: async () => [] } });
  assert.equal((await catalog.list()).defaultExecutorId, 'dsh');
  const bot = { id: 'existing', harness: 'pi', model: 'owned-model', executorBinding: {
    schema: 1, executorId: 'pi', transport: null, model: 'owned-model', revision: 3, generation: 1 } };
  const before = structuredClone(bot);
  assert.equal((await catalog.preflight({ executorId: 'pi' }, { purpose: 'run', bot })).model, 'owned-model');
  await assert.rejects(catalog.preflight({ executorId: 'dsh', model: DEFAULT_API_MODEL }, { purpose: 'run', bot }), { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.deepEqual(bot, before);
});
