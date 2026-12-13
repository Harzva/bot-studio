'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const agents = require('../src/agents');
const { ExecutorCatalog, assertFixedExecutorSelection } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { CodexBotHomeService, buildValidAlias } = require('../src/codex-bot-home-service');
const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');

function makeTempFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bot-home-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeFakeCodexBinary(dir, scriptBody) {
  const bin = path.join(dir, 'fake-codex');
  fs.writeFileSync(bin, `#!${process.execPath}\n${scriptBody}\n`, { mode: 0o700 });
  return bin;
}

test('Home with independent provider keeps account truth and exposes only a display hint', async t => {
  const userHome = makeTempFixture(t);
  const dir = path.join(userHome, '.codex');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'config.toml');
  const service = new CodexBotHomeService({ userHome, env: {}, resolveBinary: () => { throw Error('No probe'); } });
  const configured = 'model_provider = "separate_route" # comment\n[model_providers.separate_route]\n' +
    'base_url = "https://not-a-real-provider.invalid/v1"\nrequires_openai_auth = false\n';
  const check = async (config, external) => {
    fs.writeFileSync(file, 'model = "local-gpt"\n' + config);
    const { homes, probedCount } = await service.listHomes();
    assert.equal(probedCount, 0);
    const item = homes.find(h => h.mode === 'default');
    assert.equal(item.externalModelProvider, external);
    assert.equal(item.configuredModel, 'local-gpt');
    assert.equal(item.hasAuth, false);
    assert.equal(item.authState, 'unauthenticated');
    assert.equal(item.subscriptionQuota, null);
    assert.doesNotMatch(JSON.stringify(homes), /separate_route|not-a-real-provider/);
  };
  await check(configured, true);
  await check(configured.replace('false','true'), false);
  await check(configured.replace('requires_openai_auth = false',''), false);
  await check(configured.replace('model_providers.separate_route', 'model_providers.different'), false);
  await check('# '+configured, false);
  await check(configured.replaceAll('separate_route','openai'), false);
  await check(configured.replaceAll('separate_route','openai_chatgpt_plan'), false);
  await check('[profiles.preview]\n'+configured, false);
  await check('profile = "active"\n'+configured, false);
  await check('notes = """\n'+configured+'"""\n', false);
  await check(configured+'requires_openai_auth = true\n', false);
  await check(configured.replaceAll('"separate_route"',"'separate_route'"), true);
  await check('', false);
});

test('buildValidAlias derives valid lowercase-letter-prefixed aliases for digit-leading names', () => {
  const re = /^@[a-z][a-z0-9-]{1,31}$/;
  const digitAlias = buildValidAlias('/tmp/accounts/187-15373d0b', new Set());
  assert.match(digitAlias, re);
  assert.equal(digitAlias, '@h-187');

  const used = new Set(['@harzva']);
  const collide = buildValidAlias('/tmp/accounts/harzva-2a5155e0', used);
  assert.match(collide, re);
  assert.equal(collide, '@harzva-2');
});

test('ExecutorCatalog & ExecutorService support default Home and switching between default and registered Homes', async t => {
  const root = makeTempFixture(t);
  const bin = makeFakeCodexBinary(root, 'process.exit(0);');
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  fs.mkdirSync(homeA);
  fs.mkdirSync(homeB);
  const statA = fs.statSync(homeA);
  const statB = fs.statSync(homeB);
  const descriptors = {
    aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', path: homeA, identity: `${statA.dev}:${statA.ino}`, credentialStore: 'file' },
    bbbbbbbbbbbb: { id: 'bbbbbbbbbbbb', path: homeB, identity: `${statB.dev}:${statB.ino}`, credentialStore: 'file' }
  };

  const specs = structuredClone(agents.CATALOG);
  const runtime = {
    CATALOG: specs,
    getSpec: id => specs.find(s => s.id === id),
    detectAgents: async ({ catalog }) => catalog.map(s => ({ id: s.id, installed: true, path: bin }))
  };
  const catalog = new ExecutorCatalog({
    runtime,
    env: { PATH: root, OPENBOT_CODEX_APP_SERVER_BIN: bin, CODEX_HOME: homeA },
    resolveCodexHome: async id => descriptors[id] || null
  });

  // Strict 2-arg call still throws EXECUTOR_FIXED_BINDING on codexHomeId mutation
  assert.throws(
    () => assertFixedExecutorSelection(
      { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'aaaaaaaaaaaa', codexHomeIdentity: '1:1' },
      { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'bbbbbbbbbbbb' }
    ),
    { code: 'EXECUTOR_FIXED_BINDING' }
  );

  // Bot initially bound to default Home mode
  let state = {
    bots: [{
      id: 'bot-default',
      name: 'Default Codex',
      harness: '',
      model: 'codex',
      settingsRevision: 0,
      permissionRevision: 0,
      agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '' },
      executorBinding: {
        schema: 1,
        executorId: 'agent:codex',
        transport: 'appserver',
        model: '',
        codexHomeMode: 'default',
        revision: 0,
        generation: 0
      },
      messages: []
    }]
  };

  const host = {
    catalog,
    getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true,
    checkpoint: async () => ({ schema: 1 }),
    closeSessions: async () => {},
    execute: async () => ({ text: 'ok' })
  };

  const defaultRun = await catalog.preflight(
    { executorId: 'agent:codex', transport: 'appserver', codexHomeMode: 'default' },
    { purpose: 'run', bot: state.bots[0] }
  );
  assert.equal(defaultRun.codexHomeMode, 'default');
  assert.equal(defaultRun.codexHome ?? null, null);

  const service = new ExecutorService(host);
  const toBound = await service.switch({
    botId: 'bot-default',
    expectedRevision: 0,
    requestId: 'switch-to-b',
    executorId: 'agent:codex',
    transport: 'appserver',
    codexHomeId: 'bbbbbbbbbbbb',
    model: 'gpt-5-codex'
  });
  assert.equal(toBound.binding.codexHomeId, 'bbbbbbbbbbbb');
  assert.equal(toBound.binding.codexHomeIdentity, `${statB.dev}:${statB.ino}`);
  assert.equal(state.bots[0].agent.codexHomeId, 'bbbbbbbbbbbb');

  const backToDefault = await service.switch({
    botId: 'bot-default',
    expectedRevision: toBound.binding.revision,
    requestId: 'switch-back-default',
    executorId: 'agent:codex',
    transport: 'appserver',
    codexHomeMode: 'default'
  });
  assert.equal(backToDefault.binding.codexHomeMode, 'default');
  assert.equal(backToDefault.binding.codexHomeId, undefined);
  assert.equal(state.bots[0].agent.codexHomeId, undefined);
});

test('CodexBotHomeService lists default + registered + scanned homes, probes quotas, resolves symlinks, and resets session on selectBotHome', async t => {
  const root = makeTempFixture(t);
  const userHome = path.join(root, 'user');
  const externalDefault = path.join(root, 'external-default');
  const dotCodexLink = path.join(userHome, '.codex');
  const managedRoot = path.join(root, 'accounts');
  const registeredDir = path.join(managedRoot, 'harzva-2a5155e0');
  const digitDir = path.join(managedRoot, '187-15373d0b');
  const revokedDir = path.join(managedRoot, 'yanbing-4623b0b9');

  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(externalDefault, { recursive: true });
  fs.symlinkSync(externalDefault, dotCodexLink);
  fs.mkdirSync(registeredDir, { recursive: true });
  fs.mkdirSync(digitDir, { recursive: true });
  fs.mkdirSync(revokedDir, { recursive: true });

  fs.writeFileSync(path.join(registeredDir, 'auth.json'), '{"tokens":{}}');
  fs.writeFileSync(path.join(digitDir, 'auth.json'), '{"tokens":{}}');
  fs.writeFileSync(path.join(revokedDir, 'auth.json'), '{"tokens":{}}');
  fs.writeFileSync(path.join(registeredDir, 'config.toml'), 'model = "gpt-5.4"\n');

  const bin = makeFakeCodexBinary(root, 'process.exit(0);');
  const registry = [
    { id: 'a821c2d78413', alias: '@harzva', label: 'harzva-2a5155e0', path: registeredDir }
  ];
  const plans = new Map();
  let planSeq = 1;
  let changedEvents = 0;
  const resetCalls = [];
  const switchRequests = [];
  let currentRevision = 3;
  let registeredUsage = 58;

  const multiCodexHomes = {
    bridge: {
      list: async () => ({ homes: registry }),
      scan: async () => ([
        { path: registeredDir, hasAuth: true, hasConfig: true },
        { path: digitDir, hasAuth: true, hasConfig: false },
        { path: revokedDir, hasAuth: true, hasConfig: false }
      ]),
      plan: async input => {
        const id = `plan-${planSeq++}`;
        plans.set(id, input);
        return { id, path: input.path, alias: input.alias, label: input.label };
      },
      apply: async id => {
        const plan = plans.get(id);
        const homeId = 'cccccccc1870';
        registry.push({ id: homeId, alias: plan.alias, label: plan.label, path: plan.path });
        return { homeId };
      }
    }
  };

  class MockClient {
    constructor({ cwd }) {
      this.cwd = cwd;
    }
    async initialize() {}
    async readAccount() {
      if (this.cwd === registeredDir) {
        return { account: { type: 'chatgpt', email: 'h@example.com', planType: 'pro' } };
      }
      if (this.cwd === digitDir) {
        return { account: { type: 'chatgpt', email: '187@example.com', planType: 'plus' } };
      }
      return { account: null };
    }
    async request(method) {
      if (method !== 'account/rateLimits/read') return {};
      if (this.cwd === registeredDir) {
        return {
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: registeredUsage, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 2 * 3600 * 1000) / 1000) },
            credits: { hasCredits: true, unlimited: false, balance: '2495.87' }
          }
        };
      }
      if (this.cwd === digitDir) {
        return {
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: 'codex',
            planType: 'plus',
            primary: { usedPercent: 0, windowDurationMins: 300 },
            credits: { hasCredits: false, unlimited: false, balance: '0' }
          }
        };
      }
      const err = new Error('HTTP 401 token_revoked');
      err.rpcCode = -32603;
      throw err;
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes,
    executorService: {
      inspect: () => ({
        revision: currentRevision,
        binding: { executorId: 'agent:codex', transport: 'appserver', codexHomeMode: 'default', revision: currentRevision }
      }),
      switch: async req => {
        switchRequests.push(req);
        currentRevision += 1;
        return { binding: { ...req, revision: currentRevision } };
      }
    },
    codexHomeRuntime: {
      resetBotForHomeSwitch: async (botId, nextHomeId) => {
        resetCalls.push({ botId, nextHomeId });
      }
    },
    userHome,
    env: {},
    resolveBinary: () => bin,
    Client: MockClient,
    onChanged: () => { changedEvents += 1; }
  });

  const listed = await service.listHomes({ refresh: true, probe: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.homes.length, 4);

  const def = listed.homes.find(h => h.mode === 'default');
  assert.equal(def.path, externalDefault);
  assert.equal(def.authState, 'unauthenticated');

  const pro = listed.homes.find(h => h.homeId === 'a821c2d78413');
  assert.equal(pro.authState, 'authenticated');
  assert.equal(pro.planLabel, 'Pro');
  assert.equal(pro.quota.primaryRemainingPercent, 42);
  assert.equal(pro.quota.creditsBalance, 2495.87);
  assert.equal(pro.configuredModel, 'gpt-5.4');
  const boundQuota = await service.readQuota({ mode: 'bound', homeId: pro.homeId });
  assert.deepEqual(Object.keys(boundQuota.account).sort(), ['authState', 'label', 'mode', 'planLabel', 'subscriptionQuota']);
  assert.equal(boundQuota.account.subscriptionQuota.buckets[0].remainingPercent, 42);
  assert.equal(boundQuota.account.subscriptionQuota.observedAt, pro.subscriptionQuota.observedAt);
  assert.ok(Date.parse(pro.subscriptionQuota.observedAt) <= Date.parse(pro.probedAt));
  assert.ok(boundQuota.account.subscriptionQuota.freshUntil > Date.parse(pro.subscriptionQuota.observedAt));
  assert.equal((await service.readQuota({ mode: 'bound', homeId: pro.homeId, identity: '123:456' })).account.authState, 'missing');
  assert.equal((await service.readQuota({ mode: 'bound', homeId: 'abcdef012345' })).account.authState, 'missing');
  assert.equal((await service.readQuota({ mode: 'default' })).account.subscriptionQuota, null);
  fs.writeFileSync(path.join(registeredDir, 'auth-replacement.json'), '{"tokens":{},"fixture":2}');
  fs.renameSync(path.join(registeredDir, 'auth-replacement.json'), path.join(registeredDir, 'auth.json'));
  registeredUsage = 70;
  assert.equal((await service.readQuota({ mode: 'bound', homeId: pro.homeId })).account.subscriptionQuota.buckets[0].remainingPercent, 30);

  const rev = listed.homes.find(h => h.path === revokedDir);
  assert.equal(rev.authState, 'expired');

  // Symlinked dotCodexLink resolves back to default mode without re-importing
  const defaultResolved = await service.ensureRegistered({ path: dotCodexLink });
  assert.equal(defaultResolved.mode, 'default');
  assert.equal(defaultResolved.path, externalDefault);

  // Switching Bot to unregistered digit-leading scanned folder auto-registers with @h-187-... and resets session
  const sel = await service.selectBotHome({
    botId: 'bot-nianhou',
    path: digitDir
  });
  assert.equal(sel.ok, true);
  assert.equal(switchRequests[0].codexHomeId, 'cccccccc1870');
  assert.equal(resetCalls[0].botId, 'bot-nianhou');
  assert.equal(resetCalls[0].nextHomeId, 'cccccccc1870');
  assert.equal(registry.find(r => r.id === 'cccccccc1870').alias, '@h-187');
  assert.ok(changedEvents >= 2);
});

test('runCodexWorkspaceTurn surfaces actionable CODEX_TURN_FAILED guidance for 401, usage limit, and 429 without leaking raw secrets', async t => {
  const root = makeTempFixture(t);
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const stat = fs.statSync(home);
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };

  // Test 401 unauthorized via standalone script emitting turn/completed error
  const bin401 = makeFakeCodexBinary(root, `
    const readline = require('node:readline');
    const emit = v => process.stdout.write(JSON.stringify(v) + '\\n');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return emit({ id: m.id, result: { userAgent: 'Codex Desktop/0.163.0' } });
      if (m.method === 'thread/start') return emit({ id: m.id, result: { thread: { id: 't1', cwd: m.params.cwd }, cwd: m.params.cwd, model: 'm', modelProvider: 'openai', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false } } });
      if (m.method === 'turn/start') {
        emit({ id: m.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
        emit({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'failed', items: [], error: { message: 'SYNTHETIC-SECRET-TOKEN', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } } } });
      }
    });
  `);

  await assert.rejects(
    runCodexWorkspaceTurn({
      bin: bin401,
      cwd,
      prompt: 'hi',
      codexHome,
      env: { PATH: '/usr/bin:/bin' },
      beforeExecute: () => {}
    }),
    err => {
      assert.equal(err.code, 'CODEX_TURN_FAILED');
      assert.match(err.message, /未登录|失效|401/);
      assert.match(err.message, /Codex Home/);
      assert.doesNotMatch(err.message, /SYNTHETIC-SECRET/);
      return true;
    }
  );

  // Test usage-limit & 429 via repo fixture
  const fixtureBin = path.join(root, 'codex-fixture');
  const fakeFixture = path.join(__dirname, 'fixtures/codex-app-server.cjs');
  fs.writeFileSync(fixtureBin, `#!${process.execPath}\nrequire(${JSON.stringify(fakeFixture)});\n`, { mode: 0o700 });

  await assert.rejects(
    runCodexWorkspaceTurn({
      bin: fixtureBin,
      cwd,
      prompt: 'hi',
      codexHome,
      env: { PATH: '/usr/bin:/bin', FAKE_MODE: 'usage-limit' },
      beforeExecute: () => {}
    }),
    err => {
      assert.equal(err.code, 'CODEX_TURN_FAILED');
      assert.match(err.message, /额度|上限/);
      assert.doesNotMatch(err.message, /SYNTHETIC-SECRET/);
      return true;
    }
  );

  await assert.rejects(
    runCodexWorkspaceTurn({
      bin: fixtureBin,
      cwd,
      prompt: 'hi',
      codexHome,
      env: { PATH: '/usr/bin:/bin', FAKE_MODE: 'http-limit' },
      beforeExecute: () => {}
    }),
    err => {
      assert.equal(err.code, 'CODEX_TURN_FAILED');
      assert.match(err.message, /429|限流/);
      assert.doesNotMatch(err.message, /SYNTHETIC-SECRET/);
      return true;
    }
  );
});

test('CodexBotHomeService.setTuningForBot updates model & reasoningEffort while preserving Codex Home binding', async () => {
  const requests = [];
  let rev = 4;
  let currentBinding = {
    schema: 1,
    executorId: 'agent:codex',
    transport: 'appserver',
    model: '',
    codexHomeId: 'a821c2d78413',
    revision: rev,
    generation: 1
  };
  let changed = 0;
  const service = new CodexBotHomeService({
    multiCodexHomes: { runtimePath: () => '', list: async () => [], scan: async () => [] },
    executorService: {
      inspect: () => ({ binding: currentBinding }),
      switch: async req => {
        requests.push(req);
        rev += 1;
        currentBinding = { ...currentBinding, model: req.model || '', revision: rev };
        return { binding: currentBinding, bot: { id: req.botId, agent: { id: 'codex', transport: 'appserver', model: req.model || '', reasoningEffort: req.reasoningEffort || undefined } } };
      }
    },
    codexHomeRuntime: {},
    onChanged: () => { changed += 1; }
  });

  const updated = await service.action({
    action: 'set-tuning',
    botId: 'bot-nianhou',
    model: 'gpt-5.4',
    reasoningEffort: 'xhigh'
  });
  assert.equal(updated.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].expectedRevision, 4);
  assert.equal(requests[0].codexHomeId, 'a821c2d78413');
  assert.equal(requests[0].model, 'gpt-5.4');
  assert.equal(requests[0].reasoningEffort, 'xhigh');
  assert.equal(changed, 1);

  await assert.rejects(
    service.action({ action: 'set-tuning', botId: 'bot-nianhou', reasoningEffort: 'bogus' }),
    err => err.code === 'EXECUTOR_REQUEST_INVALID'
  );

  for (const effort of ['max', 'ultra']) {
    const res = await service.action({
      action: 'set-tuning',
      botId: 'bot-nianhou',
      model: 'gpt-6.1-sol',
      reasoningEffort: effort
    });
    assert.equal(res.ok, true);
    assert.equal(requests.at(-1).reasoningEffort, effort);
  }
});

test('CodexBotHomeService action("list-models") paginates live model/list results and falls back to config.toml', async t => {
  const root = makeTempFixture(t);
  const defaultDir = path.join(root, 'default-codex');
  const configOnlyDir = path.join(root, 'config-only-codex');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(configOnlyDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'auth.json'), '{"token":"ok"}\n');
  fs.writeFileSync(path.join(defaultDir, 'config.toml'), 'model = "gpt-6-astra"\n');
  fs.writeFileSync(path.join(configOnlyDir, 'auth.json'), '{"token":"ok"}\n');
  fs.writeFileSync(path.join(configOnlyDir, 'config.toml'), 'model = "gpt-5.5"\n');
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  class MockModelListClient {
    constructor({ cwd }) {
      this.cwd = cwd;
    }
    async initialize() {}
    async readAccount() {
      return { account: { type: 'chatgpt', email: 'u@example.com', planType: 'pro' } };
    }
    async request(method, params = {}) {
      if (method === 'account/rateLimits/read') {
        return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro' } };
      }
      if (method === 'model/list') {
        if (this.cwd === configOnlyDir) return { data: [] };
        if (!params.cursor) {
          return {
            data: [
              { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'max' }] },
              { id: 'gpt-internal-hidden', model: 'gpt-internal-hidden', hidden: true }
            ],
            nextCursor: 'page-2'
          };
        }
        if (params.cursor === 'page-2') {
          return {
            data: [
              { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6 Astra', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] },
              { id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol' }
            ],
            nextCursor: null
          };
        }
      }
      return {};
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }) }, runtimePath: () => '', scan: async () => [] },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: defaultDir },
    resolveBinary: () => fakeBin,
    Client: MockModelListClient
  });

  const liveRes = await service.action({ action: 'list-models', mode: 'default', force: true });
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.modelStatus, 'ready');
  assert.equal(liveRes.configuredModel, 'gpt-6-astra');
  assert.equal(liveRes.defaultModel, 'gpt-6.1-sol');
  assert.equal(liveRes.liveCount, 3);
  assert.deepEqual(liveRes.models.map(m => m.id), ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol']);

  const configOnlyRes = await service.action({ action: 'list-models', path: configOnlyDir, force: true });
  assert.equal(configOnlyRes.ok, true);
  assert.equal(configOnlyRes.modelStatus, 'config-only');
  assert.equal(configOnlyRes.configuredModel, 'gpt-5.5');
  assert.equal(configOnlyRes.defaultModel, 'gpt-5.5');
  assert.deepEqual(configOnlyRes.models.map(m => m.id), ['gpt-5.5']);
});

test('CodexBotHomeService action("login") starts browser login, opens URL, and re-probes on account/login/completed', async t => {
  const root = makeTempFixture(t);
  const defaultDir = path.join(root, 'default-codex');
  fs.mkdirSync(defaultDir, { recursive: true });
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  const openedUrls = [];
  let changedEvents = 0;
  let signedIn = false;
  let loginHandler = null;
  let canceledLoginId = null;

  class MockLoginClient {
    constructor({ onAccountNotification }) {
      if (onAccountNotification) loginHandler = onAccountNotification;
    }
    async initialize() {}
    async login({ type }) {
      assert.equal(type, 'chatgpt');
      return {
        type: 'chatgpt',
        loginId: 'login-test-123',
        authUrl: 'https://auth.openai.com/authorize?test=1'
      };
    }
    async cancelLogin(id) {
      canceledLoginId = id;
      return { status: 'canceled' };
    }
    async readAccount() {
      if (!signedIn) return { account: null, requiresOpenaiAuth: true };
      return { account: { type: 'chatgpt', email: 'login@example.com', planType: 'pro' }, requiresOpenaiAuth: true };
    }
    async request(method) {
      if (method === 'account/rateLimits/read') {
        if (!signedIn) {
          const err = new Error('HTTP 401 token_revoked');
          err.rpcCode = -32603;
          throw err;
        }
        return {
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: 10, windowDurationMins: 300 }
          }
        };
      }
      if (method === 'model/list') return { data: [] };
      return {};
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: defaultDir },
    resolveBinary: () => fakeBin,
    Client: MockLoginClient,
    openExternal: async url => { openedUrls.push(url); },
    onChanged: () => { changedEvents += 1; }
  });

  const started = await service.action({ action: 'login', mode: 'default', type: 'chatgpt' });
  assert.equal(started.ok, true);
  assert.equal(started.login.status, 'pending');
  assert.equal(started.login.loginId, 'login-test-123');
  assert.deepEqual(openedUrls, ['https://auth.openai.com/authorize?test=1']);
  assert.equal(started.homes[0].login.status, 'pending');

  // Complete login notification triggers forced re-probe + onChanged
  signedIn = true;
  fs.writeFileSync(path.join(defaultDir, 'auth.json'), '{"ok":true}\n');
  loginHandler({ method: 'account/login/completed', loginId: 'login-test-123', success: true });

  await new Promise(resolve => setTimeout(resolve, 60));
  const after = await service.action({ action: 'list', probe: false });
  assert.equal(after.homes[0].authState, 'authenticated');
  assert.equal(after.homes[0].quota.primaryRemainingPercent, 90);
  assert.equal(after.homes[0].login, null);
  assert(changedEvents >= 2);

  // Also check cancel-login when a login is pending
  signedIn = false;
  await service.action({ action: 'login', mode: 'default', type: 'chatgpt' });
  const canceled = await service.action({ action: 'cancel-login' });
  assert.equal(canceled.ok, true);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceledLoginId, 'login-test-123');
  assert.equal(canceled.homes[0].login, null);
});

test('CodexBotHomeService action("link-auth") creates default dir (0o700), symlinks auth.json, clears probe cache, re-probes, and notifies', async t => {
  const root = makeTempFixture(t);
  const defaultDir = path.join(root, 'missing-default-codex');
  const sourceDir = path.join(root, 'healthy-source');
  fs.mkdirSync(sourceDir, { recursive: true, mode: 0o700 });
  const sourceAuth = path.join(sourceDir, 'auth.json');
  fs.writeFileSync(sourceAuth, '{"tokens":{"access_token":"src-ok"}}\n', { mode: 0o600 });
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');
  let changed = 0;

  class MockLinkClient {
    constructor({ cwd }) { this.cwd = cwd; }
    async initialize() {}
    async readAccount() {
      const has = fs.existsSync(path.join(this.cwd, 'auth.json'));
      return has
        ? { account: { type: 'chatgpt', email: 'linked@example.com', planType: 'pro' } }
        : { account: null };
    }
    async request(method) {
      if (method === 'account/rateLimits/read') {
        if (!fs.existsSync(path.join(this.cwd, 'auth.json'))) {
          throw Object.assign(new Error('HTTP 401 unauthorized'), { rpcCode: -32603 });
        }
        return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 15, windowDurationMins: 300 } } };
      }
      if (method === 'model/list') return { data: [] };
      return {};
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: defaultDir },
    resolveBinary: () => fakeBin,
    Client: MockLinkClient,
    onChanged: () => { changed += 1; }
  });

  // Seed stale probeCache for defaultDir if created first? Missing dir creates 0o700 dir.
  const res = await service.action({ action: 'link-auth', mode: 'default', sourcePath: sourceDir });
  assert.equal(res.ok, true);
  assert.equal(res.symlinked, true);
  assert.equal(res.authState, 'authenticated');
  assert.equal(res.linkedFrom, fs.realpathSync(sourceAuth));
  assert.equal(res.targetPath, fs.realpathSync(defaultDir));
  assert.equal((fs.statSync(defaultDir).mode & 0o777), 0o700);
  const targetAuth = path.join(defaultDir, 'auth.json');
  assert.equal(fs.lstatSync(targetAuth).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(targetAuth), fs.realpathSync(sourceAuth));
  assert.equal(res.homes[0].authState, 'authenticated');
  assert.equal(res.homes[0].quota.primaryRemainingPercent, 85);
  assert.equal(changed, 1);
});

test('CodexBotHomeService action("link-auth") backs up existing auth.json to 0o600 .bak and replaces old symlinks cleanly', async t => {
  const root = makeTempFixture(t);
  const targetDir = path.join(root, 'target-home');
  const srcA = path.join(root, 'src-a');
  const srcB = path.join(root, 'src-b');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(srcA, { recursive: true });
  fs.mkdirSync(srcB, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'auth.json'), '{"expired":true}\n', { mode: 0o644 });
  fs.writeFileSync(path.join(srcA, 'auth.json'), '{"token":"A"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(srcB, 'auth.json'), '{"token":"B"}\n', { mode: 0o600 });
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  class MockClient {
    async initialize() {}
    async readAccount() { return { account: { type: 'chatgpt', email: 'a@example.com', planType: 'plus' } }; }
    async request(m) {
      if (m === 'account/rateLimits/read') return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 5, windowDurationMins: 300 } } };
      return { data: [] };
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: targetDir },
    resolveBinary: () => fakeBin,
    Client: MockClient
  });

  await service.action({ action: 'link-auth', path: targetDir, sourcePath: srcA });
  const bakPath = path.join(targetDir, 'auth.json.bak');
  assert.equal(fs.existsSync(bakPath), true);
  assert.equal(fs.readFileSync(bakPath, 'utf8'), '{"expired":true}\n');
  assert.equal((fs.statSync(bakPath).mode & 0o777), 0o600);
  assert.equal(fs.realpathSync(path.join(targetDir, 'auth.json')), fs.realpathSync(path.join(srcA, 'auth.json')));

  // Re-linking over an existing symlink removes old symlink without overwriting .bak
  await service.action({ action: 'link-auth', path: targetDir, sourcePath: srcB });
  assert.equal(fs.lstatSync(path.join(targetDir, 'auth.json')).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(path.join(targetDir, 'auth.json')), fs.realpathSync(path.join(srcB, 'auth.json')));
  assert.equal(fs.readFileSync(bakPath, 'utf8'), '{"expired":true}\n');
});

test('CodexBotHomeService action("link-auth") supports auto-discovery, sourceHomeId, and pick:true fallback', async t => {
  const root = makeTempFixture(t);
  const defaultDir = path.join(root, 'default-codex');
  const expiredDir = path.join(root, 'expired-home');
  const healthyDir = path.join(root, 'healthy-home');
  const pickedDir = path.join(root, 'picked-home');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(expiredDir, { recursive: true });
  fs.mkdirSync(healthyDir, { recursive: true });
  fs.mkdirSync(pickedDir, { recursive: true });
  fs.writeFileSync(path.join(expiredDir, 'auth.json'), '{"expired":1}\n');
  fs.writeFileSync(path.join(healthyDir, 'auth.json'), '{"healthy":1}\n');
  fs.writeFileSync(path.join(pickedDir, 'auth.json'), '{"picked":1}\n');
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  const reg = [
    { id: '111111111111', alias: '@exp', label: 'expired', path: expiredDir },
    { id: '222222222222', alias: '@ok', label: 'healthy', path: healthyDir }
  ];

  class MockClient {
    constructor({ cwd }) { this.cwd = cwd; }
    async initialize() {}
    async readAccount() {
      if (this.cwd === expiredDir) return { account: null };
      if (fs.existsSync(path.join(this.cwd, 'auth.json'))) {
        return { account: { type: 'chatgpt', email: 'ok@example.com', planType: 'pro' } };
      }
      return { account: null };
    }
    async request(m) {
      if (m === 'account/rateLimits/read') {
        if (this.cwd === expiredDir) throw Object.assign(new Error('HTTP 401 token_revoked'), { rpcCode: -32603 });
        if (!fs.existsSync(path.join(this.cwd, 'auth.json'))) throw Object.assign(new Error('HTTP 401'), { rpcCode: -32603 });
        return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 10, windowDurationMins: 300 } } };
      }
      return { data: [] };
    }
    async close() {}
  }

  let pickReturn = null;
  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: reg }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: defaultDir },
    resolveBinary: () => fakeBin,
    Client: MockClient,
    pickDirectory: async () => pickReturn
  });

  // Auto-discovery picks healthyDir and skips expiredDir
  const autoRes = await service.action({ action: 'link-auth', mode: 'default' });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.linkedFrom, fs.realpathSync(path.join(healthyDir, 'auth.json')));

  // Remove healthy & symlink, then verify pick:true canceled & selected flows
  fs.unlinkSync(path.join(defaultDir, 'auth.json'));
  reg.length = 0;
  pickReturn = null;
  const canceled = await service.action({ action: 'link-auth', mode: 'default', pick: true });
  assert.deepEqual(canceled, { ok: true, canceled: true });

  pickReturn = pickedDir;
  const pickedRes = await service.action({ action: 'link-auth', mode: 'default', pick: true });
  assert.equal(pickedRes.ok, true);
  assert.equal(pickedRes.linkedFrom, fs.realpathSync(path.join(pickedDir, 'auth.json')));

  // Without pick:true and no source, rejects with CODEX_AUTH_SOURCE_MISSING
  fs.unlinkSync(path.join(defaultDir, 'auth.json'));
  await assert.rejects(
    service.action({ action: 'link-auth', mode: 'default' }),
    err => err.code === 'CODEX_AUTH_SOURCE_MISSING'
  );
});

test('CodexBotHomeService action("link-auth") enforces isolation guard against chatgpt-plan-homes / managedRoot / created homes', async t => {
  const root = makeTempFixture(t);
  const managedRoot = path.join(root, 'openbot.codex-homes');
  const createdHome = path.join(managedRoot, 'acct-1');
  const planPathDir = path.join(root, 'chatgpt-plan-homes', 'acct-2');
  const symlinkIntoPlan = path.join(root, 'alias-to-plan');
  const srcDir = path.join(root, 'src-dir');
  fs.mkdirSync(createdHome, { recursive: true });
  fs.mkdirSync(planPathDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.symlinkSync(planPathDir, symlinkIntoPlan);
  fs.writeFileSync(path.join(srcDir, 'auth.json'), '{"token":"ok"}\n');

  const reg = [
    { id: 'aaaaaaaaaaaa', alias: '@plan', label: 'plan', path: createdHome, origin: 'created', authKind: 'chatgpt-plan' }
  ];
  const service = new CodexBotHomeService({
    multiCodexHomes: {
      bridge: { managedRoot, list: async () => ({ homes: reg }), scan: async () => [] },
      describeHome: async id => (id === 'aaaaaaaaaaaa' ? { authKind: 'chatgpt-plan' } : null)
    },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: {}
  });

  for (const req of [
    { action: 'link-auth', path: createdHome, sourcePath: srcDir },
    { action: 'link-auth', homeId: 'aaaaaaaaaaaa', sourcePath: srcDir },
    { action: 'link-auth', path: planPathDir, sourcePath: srcDir },
    { action: 'link-auth', path: symlinkIntoPlan, sourcePath: srcDir }
  ]) {
    await assert.rejects(service.action(req), err => err.code === 'CODEX_AUTH_LINK_ISOLATED_TARGET');
  }
  assert.equal(fs.existsSync(path.join(createdHome, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(planPathDir, 'auth.json')), false);
});

test('CodexBotHomeService action("link-auth") rejects relative paths, self-links, symlink self-loops, and missing sources', async t => {
  const root = makeTempFixture(t);
  const targetDir = path.join(root, 'target');
  const dirAlias = path.join(root, 'target-alias');
  const loopSrcDir = path.join(root, 'loop-src');
  const emptySrcDir = path.join(root, 'empty-src');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(loopSrcDir, { recursive: true });
  fs.mkdirSync(emptySrcDir, { recursive: true });
  fs.symlinkSync(targetDir, dirAlias);
  fs.writeFileSync(path.join(targetDir, 'auth.json'), '{"target":1}\n');
  fs.symlinkSync(path.join(targetDir, 'auth.json'), path.join(loopSrcDir, 'auth.json'));

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: {}
  });

  await assert.rejects(
    service.action({ action: 'link-auth', path: 'relative/path', sourcePath: emptySrcDir }),
    err => err.code === 'CODEX_HOME_INVALID'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', path: path.join(root, 'missing-dir'), sourcePath: emptySrcDir }),
    err => err.code === 'CODEX_HOME_INVALID'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', path: targetDir, sourcePath: targetDir }),
    err => err.code === 'CODEX_AUTH_SELF_LINK'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', path: targetDir, sourcePath: dirAlias }),
    err => err.code === 'CODEX_AUTH_SELF_LINK'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', path: targetDir, sourcePath: loopSrcDir }),
    err => err.code === 'CODEX_AUTH_SELF_LINK'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', path: targetDir, sourcePath: emptySrcDir }),
    err => err.code === 'CODEX_AUTH_SOURCE_MISSING'
  );
});

test('CodexBotHomeService action("link-auth") falls back to 0o600 copy on EPERM/EXDEV', async t => {
  const root = makeTempFixture(t);
  const targetDir = path.join(root, 'target');
  const srcDir = path.join(root, 'src');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'auth.json'), '{"copied":true}\n', { mode: 0o600 });
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  class MockClient {
    async initialize() {}
    async readAccount() { return { account: { type: 'chatgpt', email: 'copy@example.com', planType: 'pro' } }; }
    async request(m) {
      if (m === 'account/rateLimits/read') return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 5, windowDurationMins: 300 } } };
      return { data: [] };
    }
    async close() {}
  }

  t.mock.method(fs, 'symlinkSync', () => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  });

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: [] }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: targetDir },
    resolveBinary: () => fakeBin,
    Client: MockClient
  });

  const res = await service.action({ action: 'link-auth', mode: 'default', sourcePath: srcDir });
  assert.equal(res.ok, true);
  assert.equal(res.symlinked, false);
  assert.equal(res.authState, 'authenticated');
  const destAuth = path.join(targetDir, 'auth.json');
  assert.equal(fs.lstatSync(destAuth).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(destAuth, 'utf8'), '{"copied":true}\n');
  assert.equal((fs.statSync(destAuth).mode & 0o777), 0o600);
});

test('CodexBotHomeService fails closed on CHATGPT_STORE_UNAVAILABLE and exposes origin/isIsolated metadata', async t => {
  const root = makeTempFixture(t);
  const userCodexHomes = path.join(root, 'userData.codex-homes');
  const createdOutside = path.join(userCodexHomes, 'created-acct');
  const storeErrDir = path.join(root, 'store-err-home');
  const srcDir = path.join(root, 'src');
  fs.mkdirSync(createdOutside, { recursive: true });
  fs.mkdirSync(storeErrDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'auth.json'), '{"token":"src"}\n');

  const reg = [
    { id: 'aaaaaaaaaaaa', alias: '@created', label: 'created', path: createdOutside, origin: 'created' },
    { id: 'bbbbbbbbbbbb', alias: '@storeerr', label: 'storeerr', path: storeErrDir }
  ];

  const service = new CodexBotHomeService({
    multiCodexHomes: {
      bridge: { list: async () => ({ homes: reg }), scan: async () => [] },
      describeHome: async id => {
        if (id === 'bbbbbbbbbbbb') throw Object.assign(new Error('Keychain unavailable'), { code: 'CHATGPT_STORE_UNAVAILABLE' });
        return null;
      }
    },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: {}
  });

  const listed = await service.listHomes({ refresh: true, probe: false });
  const createdEntry = listed.homes.find(h => h.homeId === 'aaaaaaaaaaaa');
  const errEntry = listed.homes.find(h => h.homeId === 'bbbbbbbbbbbb');
  assert.equal(createdEntry.origin, 'created');
  assert.equal(createdEntry.isIsolated, true);
  assert.equal(errEntry.isIsolated, true);

  await assert.rejects(
    service.action({ action: 'link-auth', homeId: 'aaaaaaaaaaaa', sourcePath: srcDir }),
    err => err.code === 'CODEX_AUTH_LINK_ISOLATED_TARGET'
  );
  await assert.rejects(
    service.action({ action: 'link-auth', homeId: 'bbbbbbbbbbbb', sourcePath: srcDir }),
    err => err.code === 'CODEX_AUTH_LINK_ISOLATED_TARGET'
  );
  assert.equal(fs.existsSync(path.join(createdOutside, 'auth.json')), false);
  assert.equal(fs.existsSync(path.join(storeErrDir, 'auth.json')), false);
});

test('CodexBotHomeService link-auth probes unprobed healthy homes when cached home has primaryRemainingPercent 0 and serializes concurrent calls', async t => {
  const root = makeTempFixture(t);
  const defaultDir = path.join(root, 'default-codex');
  const zeroCachedDir = path.join(root, 'zero-cached-home');
  const healthyUnprobedDir = path.join(root, 'healthy-unprobed-home');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.mkdirSync(zeroCachedDir, { recursive: true });
  fs.mkdirSync(healthyUnprobedDir, { recursive: true });
  fs.writeFileSync(path.join(zeroCachedDir, 'auth.json'), '{"zero":1}\n');
  fs.writeFileSync(path.join(healthyUnprobedDir, 'auth.json'), '{"healthy":1}\n');
  const fakeBin = makeFakeCodexBinary(root, 'process.exit(0);');

  const reg = [
    { id: '111111111111', alias: '@zero', label: 'zero', path: zeroCachedDir },
    { id: '222222222222', alias: '@fresh', label: 'fresh', path: healthyUnprobedDir }
  ];

  class MockClient {
    constructor({ cwd }) { this.cwd = cwd; }
    async initialize() {}
    async readAccount() {
      return { account: { type: 'chatgpt', email: 'ok@example.com', planType: 'pro' } };
    }
    async request(m) {
      if (m === 'account/rateLimits/read') {
        const used = this.cwd === zeroCachedDir ? 100 : 12;
        return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: used, windowDurationMins: 300 } } };
      }
      return { data: [] };
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    multiCodexHomes: { bridge: { list: async () => ({ homes: reg }), scan: async () => [] } },
    executorService: { inspect: () => ({}) },
    userHome: root,
    env: { ...process.env, CODEX_HOME: defaultDir },
    resolveBinary: () => fakeBin,
    Client: MockClient
  });

  // Seed probeCache so zeroCachedDir has authState:'authenticated', quota.state:'available', primaryRemainingPercent:0
  service.probeCache.set(fs.realpathSync(zeroCachedDir), {
    observedAtMs: Date.now(),
    observedAt: new Date().toISOString(),
    hasAuthDisk: true,
    authState: 'authenticated',
    accountType: 'chatgpt',
    email: 'zero@example.com',
    planType: 'pro',
    planLabel: 'Pro',
    quota: { state: 'available', primaryUsedPercent: 100, primaryRemainingPercent: 0 },
    models: []
  });

  const res = await service.action({ action: 'link-auth', mode: 'default' });
  assert.equal(res.ok, true);
  assert.equal(res.linkedFrom, fs.realpathSync(path.join(healthyUnprobedDir, 'auth.json')));

  // Concurrent link-auth calls targeting the same directory serialize cleanly without EEXIST
  const [r1, r2] = await Promise.all([
    service.action({ action: 'link-auth', mode: 'default', sourcePath: zeroCachedDir }),
    service.action({ action: 'link-auth', mode: 'default', sourcePath: healthyUnprobedDir })
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
});

test('only a fresh verified native Codex login is eligible for a new Bot, without probing on ordinary listings', async t => {
  const root = makeTempFixture(t);
  const home = path.join(root, '.codex');
  fs.mkdirSync(home);
  let now = Date.now(), login = true, offline = false, probes = 0, allowed = true;
  class OwnedClient {
    async initialize() { if (offline) throw new Error('Offline fixture'); }
    async readAccount() { probes++; return { account: login ? { type: 'chatgpt', planType: 'plus' } : null }; }
    async request(method) {
      if (method === 'account/rateLimits/read') return { ordinaryUsageAllowed: allowed,
        rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300,
          resetsAt: Math.floor(now / 1000) + 3600 } } };
      return {};
    }
    async close() {}
  }
  const service = new CodexBotHomeService({ userHome: root, env: {}, now: () => now, probeTtlMs: 500,
    resolveBinary: () => process.execPath, Client: OwnedClient });
  assert.equal(service.creationDefaultKey(), null);
  const list = async force => (await service.listHomes({ forceProbe: force })).homes[0];
  assert.equal((await list(false)).creationDefaultUntil, undefined);
  assert.equal(probes, 0);
  assert.equal((await list(true)).creationDefaultUntil, now + 500);
  assert.equal(service.creationDefaultKey(), 'default');
  assert.equal(probes, 1);
  now += 501;
  assert.equal(service.creationDefaultKey(), null);
  await list(true);
  assert.equal(service.creationDefaultKey(), 'default');
  offline = true;
  assert.equal((await list(true)).creationDefaultUntil, undefined);
  assert.equal(service.creationDefaultKey(), null);
  offline = false;
  allowed = false;
  assert.equal((await list(true)).creationDefaultUntil, undefined);
  allowed = true;
  login = false;
  assert.equal((await list(true)).creationDefaultUntil, undefined);
  login = true;
  assert.equal((await list(true)).creationDefaultUntil, now + 500);
  fs.renameSync(home, home + '-old');
  fs.mkdirSync(home);
  assert.equal(service.creationDefaultKey(), null);
});

test('a unique registered Codex Home can be suggested, but discovery, isolated plans and ambiguous accounts are excluded', async t => {
  const root = makeTempFixture(t);
  const paths = ['one', 'two', 'scan', 'plan'].map(name => path.join(root, name));
  for (const dir of paths) fs.mkdirSync(dir);
  const row = i => ({ id: String(i + 1).repeat(12), alias: '@test' + i, path: paths[i], available: true,
    origin: i === 3 ? 'created' : 'imported', authKind: i === 3 ? 'chatgpt-plan' : 'native-codex' });
  let registered = [row(3)];
  const service = new CodexBotHomeService({ userHome: root, env: {}, multiCodexHomes: {
    bridge: { list: async () => ({ homes: registered }), scan: async () => [row(2)] },
  } });
  for (const dir of paths) service.probeCache.set(dir, {
    observedAtMs: Date.now(), accountReadVerified: true, hasAuthDisk: false, accountType: 'chatgpt',
    authState: 'authenticated', quota: { state: 'available', primaryRemainingPercent: 62 },
  });
  const pick = async () => {
    const { homes } = await service.listHomes();
    const selected = homes.filter(home => home.creationDefaultUntil);
    assert.equal(selected.length, service.creationDefaultKey() ? 1 : 0);
    return service.creationDefaultKey();
  };
  assert.equal(await pick(), null);
  registered.push(row(0));
  assert.equal(await pick(), 'id:' + row(0).id);
  registered.push(row(1));
  assert.equal(await pick(), null);
});
