'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeRoutingPolicy,
  isAutoModel,
  isDualAuto,
  diagnoseRouteError,
  discoverSmartApiRoutes,
  classifyTurnCapabilityNeed,
  evaluateChatFailoverDecision,
  buildRouteFallbackReceipt,
  runSmartRouteFailoverLoop,
  pickHealthyCodexHomes,
  buildRouteSuggestions,
  buildRoleCloneDraft,
  classifyBotsByHarness,
  classifyBotsByRole
} = require('../src/smart-route-engine');
const { BotCreationService } = require('../src/bot-creation-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { protectExecutorState } = require('../src/executor-state');

test('diagnoseRouteError accurately separates 401 auth failure from 429 quota exhaustion and binary missing', () => {
  const auth401 = diagnoseRouteError(new Error('CODEX_TURN_FAILED: 当前 Codex Home 未登录或登录已失效 (HTTP 401)'));
  assert.equal(auth401.category, 'auth_401');
  assert.equal(auth401.recoverablePreEffect, true);
  assert.match(auth401.badgeZh, /401/);

  const quota429 = diagnoseRouteError(new Error('HTTP 429 insufficient_quota: You exceeded your current quota'));
  assert.equal(quota429.category, 'quota_429');
  assert.equal(quota429.recoverablePreEffect, true);
  assert.match(quota429.badgeZh, /429/);

  const missingBin = diagnoseRouteError(Object.assign(new Error('spawn codebuddy ENOENT'), { code: 'ENOENT' }));
  assert.equal(missingBin.category, 'binary_missing');
  assert.equal(missingBin.recoverablePreEffect, true);

  const noKey = diagnoseRouteError(Object.assign(new Error('未配置 API Key'), { code: 'NO_KEY' }));
  assert.equal(noKey.category, 'no_api_key');
  assert.equal(noKey.recoverablePreEffect, true);

  const unknownLock = diagnoseRouteError(Object.assign(new Error('上一轮执行结果未知'), { code: 'EXECUTOR_OUTCOME_UNKNOWN' }));
  assert.equal(unknownLock.category, 'outcome_unknown');
  assert.equal(unknownLock.recoverablePreEffect, true);

  const aborted = diagnoseRouteError(Object.assign(new Error('执行已取消'), { code: 'ABORTED' }));
  assert.equal(aborted.category, 'aborted');
  assert.equal(aborted.recoverablePreEffect, false);
});

test('discoverSmartApiRoutes prioritizes Omini smart route and always preserves DSH DeepSeek Flash backstop', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-route-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'openbot-custom-providers-v1.json'), JSON.stringify({
    providers: [{
      id: 'magpie',
      name: 'Magpie Local',
      baseUrl: 'http://127.0.0.1:3425/agent/openbot/v1',
      apiKey: 'magpie',
      models: [{ id: 'group/omini-auto' }, { id: 'deepseek-chat' }]
    }]
  }));

  const profiles = {
    deepseek: { id: 'deepseek', name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-deepseek-live', model: 'deepseek-flash' },
    qwen: { id: 'qwen', name: '百炼 Coding', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', apiKey: 'sk-qwen-live', model: 'qwen3.7-plus' }
  };
  const mockConfig = {
    view: () => ({ profiles: Object.values(profiles) }),
    effective: id => (id && profiles[id]) ? profiles[id] : profiles.deepseek
  };

  const autoBot = {
    id: 'bot_auto',
    harness: 'dsh',
    model: 'auto',
    routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true }
  };
  assert.equal(isAutoModel(autoBot), true);
  assert.equal(isDualAuto(autoBot), true);

  const routes = discoverSmartApiRoutes({ bot: autoBot, config: mockConfig, userDataDir: dir });
  assert(routes.length >= 3);
  assert.equal(routes[0].tier, 'omini');
  assert.equal(routes[0].model, 'group/omini-auto');
  assert(routes.some(r => r.tier === 'dsh-core' && r.model === 'deepseek-flash' && r.guaranteedBackstop === true));
  assert(routes.some(r => r.tier === 'api-secondary' && r.model === 'qwen3.7-plus'));
});

test('pickHealthyCodexHomes excludes 401/exhausted homes and ranks healthy signed-in homes first', () => {
  const homes = [
    { key: 'default', mode: 'default', path: '/Users/mac/.codex', authState: 'unauthenticated', shortTag: '.codex' },
    { key: 'id:h_expired', homeId: 'h_expired', mode: 'custom', path: '/homes/expired', authState: 'expired', shortTag: '@expired' },
    { key: 'id:h_zero', homeId: 'h_zero', mode: 'custom', path: '/homes/zero', authState: 'authenticated', shortTag: '@zero', quota: { state: 'exhausted', primaryRemainingPercent: 0 } },
    { key: 'id:h_low', homeId: 'h_low', mode: 'custom', path: '/homes/low', authState: 'authenticated', planType: 'pro', shortTag: '@harzva', quota: { state: 'low', primaryRemainingPercent: 15 } },
    { key: 'id:h_full', homeId: 'h_full', mode: 'custom', path: '/homes/full', authState: 'authenticated', planType: 'plus', shortTag: '@187', quota: { state: 'available', primaryRemainingPercent: 100 } }
  ];
  const healthy = pickHealthyCodexHomes(homes);
  assert.deepEqual(healthy.map(h => h.homeId), ['h_full', 'h_low']);

  const codexBot = { id: 'b_111', name: '111', agent: { id: 'codex', transport: 'appserver', codexHomeMode: 'default' } };
  const apiRoutes = [{ id: 'dsh-core:deepseek', tier: 'dsh-core', providerId: 'deepseek', model: 'deepseek-flash', guaranteedBackstop: true }];
  const built = buildRouteSuggestions({
    bot: codexBot,
    error: new Error('CODEX_TURN_FAILED: HTTP 401'),
    codexHomes: homes,
    apiRoutes
  });
  assert.equal(built.diagnosis.category, 'auth_401');
  assert(built.suggestions.some(s => s.kind === 'dual-auto'));
  assert(built.suggestions.some(s => s.kind === 'dsh-backstop'));
  assert(built.suggestions.some(s => s.kind === 'codex-home' && s.homeId === 'h_full'));
});

test('buildRoleCloneDraft and dual-dimension sidebar classifiers preserve role persona & skills across Harness bodies', () => {
  const wemediaCodex = {
    id: 'bot_src',
    name: '小红书自媒体主编',
    persona: '负责小红书爆款选题、标题打磨与脚本分镜。',
    color: '#ec4899',
    avatar: 'berry',
    temperature: 0.6,
    skills: [{ id: 'sk_1', name: '爆款标题公式', content: '...' }],
    pinnedShortcuts: [{ id: 'sc_1', title: '选题表' }],
    tags: ['自媒体', '内容'],
    agent: { id: 'codex', transport: 'appserver' },
    messages: [{ id: 'm1', role: 'error', text: '401' }]
  };
  const draft = buildRoleCloneDraft(wemediaCodex, { executorId: 'dsh', model: 'deepseek-flash' });
  assert.equal(draft.persona, wemediaCodex.persona);
  assert.equal(draft.skills.length, 1);
  assert.equal(draft.pinnedShortcuts.length, 1);
  assert.deepEqual(draft.tags, ['自媒体', '内容']);
  assert.equal(draft.executorId, 'dsh');
  assert.match(draft.name, /DSH/);

  const fleet = [
    wemediaCodex,
    { id: 'bot_dsh_ops', name: '平台运维巡检', harness: 'dsh', model: 'deepseek-flash', persona: '监控 SSH 与服务器健康' },
    { id: 'bot_auto_biz', name: '电商客服顾问', harness: 'dsh', model: 'auto', routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true }, persona: '负责电商售前客服与调研' }
  ];
  const byHarness = classifyBotsByHarness(fleet);
  assert(byHarness.some(g => g.id === 'grp-harness-auto' && g.botIds.includes('bot_auto_biz')));
  assert(byHarness.some(g => g.id === 'grp-harness-dsh' && g.botIds.includes('bot_dsh_ops')));
  assert(byHarness.some(g => g.id === 'grp-harness-codex' && g.botIds.includes('bot_src')));

  const byRole = classifyBotsByRole(fleet);
  assert(byRole.some(g => g.id === 'grp-role-media' && g.botIds.includes('bot_src')));
  assert(byRole.some(g => g.id === 'grp-role-eng' && g.botIds.includes('bot_dsh_ops')));
  assert(byRole.some(g => g.id === 'grp-role-biz' && g.botIds.includes('bot_auto_biz')));
});

test('BotCreationService keeps DSH default and supports Dual-Auto creation + host-owned routingPolicy preservation', async () => {
  let state = { version: 3, primaryBotId: 'p1', activeId: 'p1', bots: [{ id: 'p1', name: 'Primary', harness: 'dsh', model: 'deepseek-flash', messages: [] }] };
  const executorCatalog = new ExecutorCatalog({
    runtime: { CATALOG: [], getSpec: () => null, detectAgents: async () => [] },
    checkApi: () => true
  });
  const list = await executorCatalog.list();
  assert.equal(list.defaultExecutorId, 'dsh');

  const creation = new BotCreationService({
    executorCatalog,
    getState: () => state,
    commitState: next => { state = next; return { ok: true }; },
    ensureSpace: () => {}
  });

  const created = await creation.create({
    requestId: 'req_dual_auto_1',
    name: '全智能助手',
    executorId: 'auto',
    persona: '测试双 Auto 创建'
  });
  assert.equal(created.ok, true);
  const bot = created.state.bots.find(b => b.id === created.botId);
  assert.equal(bot.harness, 'dsh');
  assert.equal(bot.model, 'auto');
  assert.equal(bot.executorBinding.executorId, 'dsh');
  assert.equal(bot.executorBinding.model, 'auto');
  assert.deepEqual(normalizeRoutingPolicy(bot.routingPolicy), {
    schema: 1,
    harnessMode: 'auto',
    modelMode: 'auto',
    fallbackEnabled: true,
    allowAccountFallback: false,
    allowedProviderIds: []
  });

  // Verify stale renderer snapshots cannot clobber host-owned routingPolicy
  const staleIncoming = {
    ...created.state,
    bots: created.state.bots.map(b => b.id === bot.id ? { ...b, routingPolicy: undefined } : b)
  };
  const preserved = protectExecutorState(staleIncoming, created.state);
  const afterSaveBot = preserved.bots.find(b => b.id === bot.id);
  assert.equal(afterSaveBot.routingPolicy.harnessMode, 'auto');
  assert.equal(afterSaveBot.routingPolicy.modelMode, 'auto');
});

test('normalizeRoutingPolicy scopes allowAccountFallback and allowedProviderIds cleanly', () => {
  const fixed = normalizeRoutingPolicy({ harnessMode: 'fixed', modelMode: 'fixed' });
  assert.equal(fixed.allowAccountFallback, false);
  assert.deepEqual(fixed.allowedProviderIds, []);

  const auto = normalizeRoutingPolicy({ harnessMode: 'auto', allowedProviderIds: [' deepseek ', '', 'deepseek', 'qwen'] });
  assert.equal(auto.allowAccountFallback, false);
  assert.deepEqual(auto.allowedProviderIds, ['deepseek', 'qwen']);

  const legacyFlag = normalizeRoutingPolicy({ harnessMode: 'fixed', allowAccountFallback: true });
  assert.equal(legacyFlag.allowAccountFallback, false);
  const binding = { executorId: 'agent:codex', transport: 'appserver', codexHomeMode: 'default', model: 'fixed-model', revision: 1, generation: 2 };
  const approval = { schema: 1, homeId: '123456789abc', homeIdentity: '1:2', botId: 'local',
    accountDigest: 'a'.repeat(64), model: binding.model, revision: 1, generation: 2 };
  const explicitlySelected = normalizeRoutingPolicy({ harnessMode: 'fixed', allowAccountFallback: true, codexAccountGrant: approval },
    { id: 'local', executorBinding: binding });
  assert.equal(explicitlySelected.allowAccountFallback, true);
  assert.equal(explicitlySelected.accountFallbackHomeId, approval.homeId);

  const profiles = {
    deepseek: { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-1', model: 'deepseek-flash' },
    qwen: { id: 'qwen', name: 'Qwen', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', apiKey: 'sk-2', model: 'qwen3.7-plus' }
  };
  const mockConfig = {
    view: () => ({ profiles: Object.values(profiles) }),
    effective: id => (id && profiles[id]) ? profiles[id] : profiles.deepseek
  };
  const filtered = discoverSmartApiRoutes({
    bot: { id: 'b_wl', routingPolicy: { harnessMode: 'auto', modelMode: 'auto', allowedProviderIds: ['qwen'] } },
    config: mockConfig
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].providerId, 'qwen');
});

test('classifyTurnCapabilityNeed and evaluateChatFailoverDecision gate execution capability and pre-effect failover', () => {
  const codexBot = { id: 'b_codex', agent: { id: 'codex', transport: 'appserver' }, routingPolicy: { harnessMode: 'fixed', fallbackEnabled: true } };
  const chatBot = { id: 'b_chat', harness: 'dsh', toolsEnabled: false };

  assert.equal(classifyTurnCapabilityNeed({ bot: codexBot, taskText: '修改 main.js 并运行测试' }), 'tool-execution');
  assert.equal(classifyTurnCapabilityNeed({ bot: codexBot, taskText: '请总结一下这段文案的亮点' }), 'chat-only');
  assert.equal(classifyTurnCapabilityNeed({ bot: chatBot, taskText: '修改文件', computerUse: false }), 'chat-only');
  assert.equal(classifyTurnCapabilityNeed({ bot: chatBot, taskText: '看一下页面', computerUse: true }), 'tool-execution');

  const err401 = new Error('HTTP 401 Unauthorized');
  const pinned = evaluateChatFailoverDecision({ bot: codexBot, error: err401, taskText: '修改代码并测试', executorStatus: 'idle' });
  assert.equal(pinned.eligible, false);
  assert.equal(pinned.reason, 'codex-provider-pinned');
  const okDecision = evaluateChatFailoverDecision({ bot: { ...codexBot, agent: { id: 'claude' } }, error: err401, taskText: '修改代码并测试', executorStatus: 'idle' });
  assert.equal(okDecision.eligible, true);
  assert.equal(okDecision.reason, 'eligible');
  assert.equal(okDecision.capabilityNeed, 'tool-execution');

  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: err401, aborted: true }).reason, 'aborted');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: err401, steering: true }).reason, 'steering');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: err401, computerUse: true }).reason, 'computer-use');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: err401, streamedText: 'partial' }).reason, 'already-streamed');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: Object.assign(new Error('cleanup'), { code: 'AGENT_CLEANUP_FAILED' }) }).reason, 'cleanup-failed');
  assert.equal(evaluateChatFailoverDecision({ bot: { ...codexBot, routingPolicy: { fallbackEnabled: false } }, error: err401 }).reason, 'fallback-disabled');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: err401, executorStatus: 'unknown' }).reason, 'executor-not-idle');
  assert.equal(evaluateChatFailoverDecision({ bot: codexBot, error: new Error('random uncategorized failure') }).reason, 'not-recoverable-pre-effect');
});

test('buildRouteFallbackReceipt and runSmartRouteFailoverLoop preserve provider attribution and abort/settings guards', async () => {
  const diag = diagnoseRouteError(new Error('HTTP 429 Too Many Requests'));
  const r1 = { providerId: 'magpie', providerLabel: 'Omini', baseUrl: 'http://127.0.0.1:1/v1', model: 'group/omini-auto', tier: 'omini' };
  const r2 = { providerId: 'deepseek', providerLabel: 'DSH · DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', tier: 'dsh-core' };

  const receipt = buildRouteFallbackReceipt({ fromExecutor: 'Codex (appserver)', diag, route: r2, degradedTextOnly: true, at: 12345 });
  assert.equal(receipt.toProviderId, 'deepseek');
  assert.equal(receipt.degradedTextOnly, true);
  assert.equal(receipt.capabilityStatus, 'advisory-unexecuted');
  assert.equal(receipt.completionStatus, 'unexecuted');

  const seen = [];
  const res = await runSmartRouteFailoverLoop({
    candidates: [r1, r2],
    skipEndpoint: { baseUrl: r1.baseUrl, model: r1.model },
    primaryError: new Error('primary'),
    attemptRoute: async (route) => {
      seen.push(route.providerId);
      return { text: 'ok' };
    }
  });
  assert.deepEqual(seen, ['deepseek']);
  assert.equal(res.route.providerId, 'deepseek');

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    runSmartRouteFailoverLoop({ candidates: [r2], signal: ac.signal, primaryError: new Error('primary'), throwOnAbort: true, attemptRoute: async () => ({ text: 'ok' }) }),
    { code: 'ABORTED' }
  );
  await assert.rejects(
    runSmartRouteFailoverLoop({ candidates: [r2], signal: ac.signal, primaryError: new Error('primary-kept'), throwOnAbort: false, attemptRoute: async () => ({ text: 'ok' }) }),
    { message: 'primary-kept' }
  );
  await assert.rejects(
    runSmartRouteFailoverLoop({
      candidates: [r1, r2],
      primaryError: new Error('primary'),
      attemptRoute: async () => { throw Object.assign(new Error('changed'), { code: 'SETTINGS_CHANGED' }); }
    }),
    { code: 'SETTINGS_CHANGED' }
  );
});

test('discoverSmartApiRoutes preserves named profiles over dsh-effective:default and avoids fabricating deepseek-flash on custom endpoints', () => {
  const profiles = {
    broken_401: { id: 'broken_401', name: 'Broken', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'key-401', model: 'shared-model' },
    healthy_p: { id: 'healthy_p', name: 'Healthy', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'key-healthy', model: 'shared-model' }
  };
  const mockConfig = {
    view: () => ({ profiles: Object.values(profiles) }),
    effective: id => (id && profiles[id]) ? profiles[id] : { profileId: '', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'key-healthy', model: 'shared-model' }
  };
  const routes = discoverSmartApiRoutes({ config: mockConfig });
  assert.equal(routes.some(r => r.providerId === 'healthy_p' && r.apiKey === 'key-healthy'), true);
  assert.equal(routes.some(r => r.providerId === 'broken_401' && r.apiKey === 'key-401'), true);
  assert.equal(routes.some(r => r.id === 'dsh-effective:default'), false);

  const customNoModelConfig = {
    view: () => ({ profiles: [] }),
    effective: () => ({ profileId: '', baseUrl: 'https://custom.example.com/v1', apiKey: 'sk-custom', model: '' })
  };
  const customRoutes = discoverSmartApiRoutes({ config: customNoModelConfig });
  assert.equal(customRoutes.length, 0);
});
