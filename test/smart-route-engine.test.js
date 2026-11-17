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
    fallbackEnabled: true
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
