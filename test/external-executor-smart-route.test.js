'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { ExternalExecutor } = require('../src/external-executor');
const { Config } = require('../src/config');
const { Store } = require('../src/store');

function makeBot(patch = {}) {
  return {
    id: 'bot_smart_test',
    name: 'SmartRouteBot',
    providerId: '',
    model: 'auto',
    harness: 'dsh',
    toolsEnabled: false,
    persona: 'Test bot',
    messages: [],
    memory: { profile: '', journal: [] },
    files: [],
    skills: [],
    ...patch
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

test('ExternalExecutor.current preserves EXTERNAL_AGENT_UNSUPPORTED and untouched concrete provider/model', t => {
  const home = makeTempDir('openbot-exec-concrete-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.writeFileSync(path.join(home, 'openbot-custom-providers-v1.json'), JSON.stringify({
    providers: [{
      id: 'magpie',
      name: 'Magpie Local',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'magpie',
      models: [{ id: 'group/omini-auto' }]
    }]
  }));

  const config = new Config(home);
  assert.equal(config.upsertProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-deepseek-test',
    model: 'deepseek-flash'
  }).ok, true);
  assert.equal(config.upsertProfile({
    id: 'custom_x',
    name: 'Custom X',
    baseUrl: 'https://custom.example.com/v1',
    apiKey: 'sk-custom-test',
    model: 'claude-sonnet-4-5'
  }).ok, true);

  const botConcrete = makeBot({ id: 'b_concrete', providerId: 'custom_x', model: 'claude-sonnet-4-5' });
  const botAgent = makeBot({ id: 'b_agent', agent: { id: 'codex' }, providerId: 'custom_x', model: 'codex' });
  const runtime = {
    home,
    config,
    store: new Store(home),
    state: { bots: [botConcrete, botAgent], primaryBotId: null, shared: { files: [], skills: [] } }
  };
  const executor = new ExternalExecutor({ runtime });
  t.after(() => executor.close());

  assert.throws(() => executor.current(botAgent), err => err.code === 'EXTERNAL_AGENT_UNSUPPORTED');

  const resolved = executor.current(botConcrete);
  assert.equal(resolved.api.providerId, 'custom_x');
  assert.equal(resolved.api.baseUrl, 'https://custom.example.com/v1');
  assert.equal(resolved.api.apiKey, 'sk-custom-test');
  assert.equal(resolved.api.model, 'claude-sonnet-4-5');

  // Prototype call pattern used by ExternalGateway / hub-chat-preview tests.
  const protoResolved = ExternalExecutor.prototype.current.call({ runtime }, botConcrete);
  assert.equal(protoResolved.api.model, 'claude-sonnet-4-5');
  assert.equal(protoResolved.api.providerId, 'custom_x');
});

test('bot with model=auto & empty providerId resolves to concrete model/provider (never literal auto)', async t => {
  const userDataDir = makeTempDir('openbot-exec-auto-');
  const cliRuntimeHome = path.join(userDataDir, 'cli-bridge', 'runtime');
  fs.mkdirSync(cliRuntimeHome, { recursive: true });
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const config = new Config(userDataDir);
  assert.equal(config.upsertProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-auto-test',
    model: 'auto'
  }).ok, true);
  assert.equal(config.selectProfile('deepseek').ok, true);

  const autoBot = makeBot({ id: 'b_auto', providerId: '', model: 'auto' });
  const calls = [];
  const runtime = {
    home: cliRuntimeHome,
    config,
    store: new Store(cliRuntimeHome),
    state: { bots: [autoBot], primaryBotId: null, shared: { files: [], skills: [] } }
  };
  const executor = new ExternalExecutor({
    runtime,
    llm: {
      chatOnce: async req => {
        calls.push(req);
        return { content: 'ok: ' + req.model, usage: { total_tokens: 5 } };
      }
    }
  });
  t.after(() => executor.close());

  // 1) Without Magpie, falls back to DeepSeek guaranteed backstop (never literal 'auto').
  const withoutMagpie = executor.current(autoBot);
  assert.equal(withoutMagpie.api.model, 'deepseek-flash');
  assert.notEqual(withoutMagpie.api.model, 'auto');
  assert.equal(withoutMagpie.api.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(withoutMagpie.api.providerId, 'deepseek');

  const execRes = await executor.execute({
    id: 'run_auto_backstop',
    botId: 'b_auto',
    messages: [{ role: 'user', text: 'hello' }]
  });
  assert.equal(execRes.text, 'ok: deepseek-flash');
  assert.equal(calls[0].model, 'deepseek-flash');

  // 2) With Magpie in userDataDir (config.dir), prefers Omini route even though runtime.home is cli-bridge/runtime.
  fs.writeFileSync(path.join(userDataDir, 'openbot-custom-providers-v1.json'), JSON.stringify({
    providers: [{
      id: 'magpie',
      name: 'Magpie Local',
      baseUrl: 'http://127.0.0.1:3425/agent/openbot/v1',
      apiKey: 'magpie-secret',
      models: [{ id: 'group/omini-auto' }]
    }]
  }));
  const withMagpie = executor.current(autoBot);
  assert.equal(withMagpie.api.model, 'group/omini-auto');
  assert.equal(withMagpie.api.baseUrl, 'http://127.0.0.1:3425/agent/openbot/v1');
  assert.equal(withMagpie.api.providerId, 'magpie');
});

test('ExternalExecutor.current handles config without .view() and empty model with effective.model=auto', t => {
  const home = makeTempDir('openbot-exec-noview-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const emptyBot = makeBot({ id: 'b_empty_eff_auto', providerId: '', model: '' });
  const qwenBot = makeBot({ id: 'b_qwen_auto', providerId: '', model: 'auto' });

  // Config mock lacking .view(), with effective.model === 'auto' on DeepSeek.
  const deepseekMockConfig = {
    effective: () => ({
      apiKey: 'sk-ds-noview',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'auto',
      profileId: 'deepseek'
    })
  };
  const dsExec = new ExternalExecutor({
    runtime: {
      home,
      config: deepseekMockConfig,
      store: new Store(home),
      state: { bots: [emptyBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => dsExec.close());

  const resolvedDs = dsExec.current(emptyBot);
  assert.equal(resolvedDs.api.model, 'deepseek-flash');
  assert.equal(resolvedDs.api.providerId, 'deepseek');

  // Config mock lacking .view(), exposing profiles array with only a concrete non-DeepSeek named profile.
  const qwenMockConfig = {
    profiles: [{
      id: 'qwen',
      name: 'Qwen',
      baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
      apiKey: 'sk-qwen-noview',
      model: 'qwen3.7-plus'
    }],
    effective: id => id === 'qwen'
      ? { apiKey: 'sk-qwen-noview', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', model: 'qwen3.7-plus', profileId: 'qwen' }
      : { apiKey: '', baseUrl: '', model: '', profileId: '' }
  };
  const qwenExec = new ExternalExecutor({
    runtime: {
      home,
      config: qwenMockConfig,
      store: new Store(home),
      state: { bots: [qwenBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => qwenExec.close());

  const resolvedQwen = qwenExec.current(qwenBot);
  assert.equal(resolvedQwen.api.model, 'qwen3.7-plus');
  assert.equal(resolvedQwen.api.providerId, 'qwen');

  // Config with only literal 'auto' on a non-DeepSeek endpoint and no concrete route must refuse rather than send 'auto'.
  const unroutableExec = new ExternalExecutor({
    runtime: {
      home,
      config: {
        effective: () => ({ apiKey: 'sk-other', baseUrl: 'https://custom.example.com/v1', model: 'auto', profileId: '' })
      },
      store: new Store(home),
      state: { bots: [qwenBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => unroutableExec.close());
  assert.throws(() => unroutableExec.current(qwenBot), err => err.code === 'API_TASK_NOT_CONFIGURED');
});

test('bot with model=group/omini-auto & empty providerId selects Magpie when present and falls back to backstop when absent', async t => {
  const homeWithProfile = makeTempDir('openbot-exec-group-prof-');
  const homeFallback = makeTempDir('openbot-exec-group-fb-');
  t.after(() => {
    fs.rmSync(homeWithProfile, { recursive: true, force: true });
    fs.rmSync(homeFallback, { recursive: true, force: true });
  });

  // 1) Local Magpie HTTP server + Magpie profile alongside active DeepSeek profile.
  const magpieCalls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    magpieCalls.push({ url: req.url, auth: req.headers.authorization, model: body.model });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'resp_1',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'magpie-routed' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }
    }));
  });
  const port = await listen(server);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const groupBot = makeBot({ id: 'b_group', providerId: '', model: 'group/omini-auto' });
  const splitBot = makeBot({ id: 'b_split', providerId: '', model: 'group/smart-split' });

  const cfgMagpie = new Config(homeWithProfile);
  assert.equal(cfgMagpie.upsertProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-should-not-get-group',
    model: 'deepseek-chat'
  }).ok, true);
  assert.equal(cfgMagpie.selectProfile('deepseek').ok, true);
  assert.equal(cfgMagpie.upsertProfile({
    id: 'magpie_local',
    name: 'Magpie Gateway',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'magpie-local-token',
    model: 'auto'
  }).ok, true);

  const execWithMagpie = new ExternalExecutor({
    runtime: {
      home: homeWithProfile,
      config: cfgMagpie,
      store: new Store(homeWithProfile),
      state: { bots: [groupBot, splitBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => execWithMagpie.close());

  const currentGroup = execWithMagpie.current(groupBot);
  assert.equal(currentGroup.api.baseUrl, `http://127.0.0.1:${port}/v1`);
  assert.equal(currentGroup.api.model, 'group/omini-auto');
  assert.equal(currentGroup.api.providerId, 'magpie_local');

  const currentSplit = execWithMagpie.current(splitBot);
  assert.equal(currentSplit.api.baseUrl, `http://127.0.0.1:${port}/v1`);
  assert.equal(currentSplit.api.model, 'group/smart-split');
  assert.equal(currentSplit.api.providerId, 'magpie_local');

  const liveRes = await execWithMagpie.execute({
    id: 'run_group_magpie_live',
    botId: 'b_group',
    messages: [{ role: 'user', text: 'route via magpie' }]
  });
  assert.equal(liveRes.text, 'magpie-routed');
  assert.equal(magpieCalls.length, 1);
  assert.equal(magpieCalls[0].model, 'group/omini-auto');
  assert.equal(magpieCalls[0].auth, 'Bearer magpie-local-token');

  // 2) Fallback when NO Magpie route exists: must select DeepSeek backstop, never sending 'group/omini-auto' to DeepSeek.
  const cfgNoMagpie = new Config(homeFallback);
  assert.equal(cfgNoMagpie.upsertProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-backstop',
    model: 'deepseek-flash'
  }).ok, true);
  assert.equal(cfgNoMagpie.selectProfile('deepseek').ok, true);

  const execFallback = new ExternalExecutor({
    runtime: {
      home: homeFallback,
      config: cfgNoMagpie,
      store: new Store(homeFallback),
      state: { bots: [groupBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => execFallback.close());

  const resolvedFallback = execFallback.current(groupBot);
  assert.equal(resolvedFallback.api.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(resolvedFallback.api.model, 'deepseek-flash');
  assert.equal(resolvedFallback.api.providerId, 'deepseek');
  assert.notEqual(resolvedFallback.api.model, 'group/omini-auto');
});

test('routingPolicy.allowedProviderIds is strictly enforced across auto, group/*, and effective fallbacks', t => {
  const home = makeTempDir('openbot-exec-allowlist-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.writeFileSync(path.join(home, 'openbot-custom-providers-v1.json'), JSON.stringify({
    providers: [{
      id: 'magpie',
      name: 'Magpie Local',
      baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: 'magpie-secret',
      models: [{ id: 'group/omini-auto' }]
    }]
  }));

  const config = new Config(home);
  assert.equal(config.upsertProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-ds-disallowed',
    model: 'deepseek-flash'
  }).ok, true);
  assert.equal(config.selectProfile('deepseek').ok, true);
  assert.equal(config.upsertProfile({
    id: 'qwen',
    name: 'Qwen',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    apiKey: 'sk-qwen-allowed',
    model: 'qwen3.7-plus'
  }).ok, true);
  assert.equal(config.upsertProfile({
    id: 'magpie_local',
    name: 'Magpie Profile',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: 'magpie-profile-key',
    model: 'auto'
  }).ok, true);

  const botAutoQwen = makeBot({
    id: 'b_auto_qwen',
    providerId: '',
    model: 'auto',
    routingPolicy: { harnessMode: 'fixed', modelMode: 'auto', allowedProviderIds: ['qwen'] }
  });
  const botGroupQwen = makeBot({
    id: 'b_group_qwen',
    providerId: '',
    model: 'group/omini-auto',
    routingPolicy: { harnessMode: 'fixed', modelMode: 'fixed', allowedProviderIds: ['qwen'] }
  });
  const botAutoBlocked = makeBot({
    id: 'b_auto_blocked',
    providerId: '',
    model: 'auto',
    routingPolicy: { harnessMode: 'fixed', modelMode: 'auto', allowedProviderIds: ['missing_allowed'] }
  });
  const botGroupBlocked = makeBot({
    id: 'b_group_blocked',
    providerId: '',
    model: 'group/omini-auto',
    routingPolicy: { harnessMode: 'fixed', modelMode: 'fixed', allowedProviderIds: ['missing_allowed'] }
  });
  const botExplicitMagpieBlocked = makeBot({
    id: 'b_explicit_magpie_blocked',
    providerId: 'magpie_local',
    model: 'group/omini-auto',
    routingPolicy: { harnessMode: 'fixed', modelMode: 'fixed', allowedProviderIds: ['missing_allowed'] }
  });

  const executor = new ExternalExecutor({
    runtime: {
      home,
      config,
      store: new Store(home),
      state: {
        bots: [botAutoQwen, botGroupQwen, botAutoBlocked, botGroupBlocked, botExplicitMagpieBlocked],
        primaryBotId: null,
        shared: { files: [], skills: [] }
      }
    }
  });
  t.after(() => executor.close());

  assert.equal(executor.current(botAutoQwen).api.providerId, 'qwen');
  assert.equal(executor.current(botAutoQwen).api.model, 'qwen3.7-plus');
  assert.equal(executor.current(botGroupQwen).api.providerId, 'qwen');
  assert.equal(executor.current(botGroupQwen).api.model, 'qwen3.7-plus');

  assert.throws(() => executor.current(botAutoBlocked), err => err.code === 'API_TASK_NOT_CONFIGURED');
  assert.throws(() => executor.current(botGroupBlocked), err => err.code === 'API_TASK_NOT_CONFIGURED');
  assert.throws(() => executor.current(botExplicitMagpieBlocked), err => err.code === 'API_TASK_NOT_CONFIGURED');

  // Config lacking .view() whose effective() returns DeepSeek/Magpie must still respect allowedProviderIds.
  const noViewDsConfig = {
    effective: () => ({
      apiKey: 'sk-ds-raw-effective',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      profileId: 'deepseek'
    })
  };
  const noViewExec = new ExternalExecutor({
    runtime: {
      home: makeTempDir('openbot-exec-allow-noview-'),
      config: noViewDsConfig,
      store: new Store(home),
      state: { bots: [botAutoBlocked, botGroupBlocked], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => {
    fs.rmSync(noViewExec.runtime.home, { recursive: true, force: true });
    noViewExec.close();
  });
  assert.throws(() => noViewExec.current(botAutoBlocked), err => err.code === 'API_TASK_NOT_CONFIGURED');
  assert.throws(() => noViewExec.current(botGroupBlocked), err => err.code === 'API_TASK_NOT_CONFIGURED');
});

test('auto model resolution refuses non-Magpie group/* routes', t => {
  const home = makeTempDir('openbot-exec-nonmagpie-group-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const config = new Config(home);
  assert.equal(config.upsertProfile({
    id: 'non_magpie_proxy',
    name: 'Non-Magpie Proxy',
    baseUrl: 'https://proxy.example.com/v1',
    apiKey: 'sk-proxy',
    model: 'group/omini-auto'
  }).ok, true);

  const autoBot = makeBot({ id: 'b_auto_skip_group', providerId: '', model: 'auto' });
  const executor = new ExternalExecutor({
    runtime: {
      home,
      config,
      store: new Store(home),
      state: { bots: [autoBot], primaryBotId: null, shared: { files: [], skills: [] } }
    }
  });
  t.after(() => executor.close());

  assert.throws(() => executor.current(autoBot), err => err.code === 'API_TASK_NOT_CONFIGURED');
});
