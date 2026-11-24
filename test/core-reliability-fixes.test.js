'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const toolLib = require('../src/tools');

test('src/tools.js propagates remediation on failed local_agent_run through encodeResult and tool:event', async () => {
  const remediation = {
    category: 'auth_401',
    code: 'AGENT_AUTH_REQUIRED',
    titleZh: 'Claude Code 未登录或授权已失效 (401)',
    causeZh: 'Claude Code 当前未登录 (Not logged in)。',
    loginCommand: 'claude login',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
    supportsCodexLogin: false,
    agentId: 'claude',
    transport: 'cli',
    stepsZh: ['方案 1 · 重新登录']
  };
  const emitted = [];
  const res = await toolLib.runToolLoop({
    messages: [{ role: 'user', content: 'run claude' }],
    allowedTools: ['local_agent_run'],
    approve: async () => ({ ok: true, approvalId: 'app-1' }),
    onEvent: ev => emitted.push(ev),
    deps: {
      localAgentInvoke: async () => {
        throw Object.assign(new Error('智能体退出（code 1）：Not logged in'), {
          code: 'AGENT_AUTH_REQUIRED',
          remediation
        });
      }
    },
    callModel: async ({ messages }) => {
      if (messages.some(m => m.role === 'tool')) {
        return { content: 'Claude needs login.', usage: {} };
      }
      return {
        content: '',
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'local_agent_run', arguments: JSON.stringify({ agentId: 'claude', prompt: 'hi', timeoutMs: 120000 }) } }],
        usage: {}
      };
    }
  });
  assert.equal(res.stop, 'done');
  assert.equal(res.text, 'Claude needs login.');
  const resultEv = emitted.find(ev => ev.type === 'result' && ev.name === 'local_agent_run');
  assert.ok(resultEv, 'Expected result event for local_agent_run');
  assert.equal(resultEv.ok, false);
  assert.equal(resultEv.code, 'AGENT_AUTH_REQUIRED');
  assert.equal(resultEv.remediation?.loginCommand, 'claude login');
  const toolMsg = res.messages.find(m => m.role === 'tool');
  const parsedToolMsg = JSON.parse(toolMsg.content);
  assert.equal(parsedToolMsg.ok, false);
  assert.equal(parsedToolMsg.code, 'AGENT_AUTH_REQUIRED');
  assert.equal(parsedToolMsg.remediation?.loginCommand, 'claude login');
});

test('main.js runDesktopToolChat marks too-many-errors as completed when completion != unknown, keeping blocked for unknown/tool-timeout', async () => {
  const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const start = mainSrc.indexOf('function runDesktopToolChat(');
  const end = mainSrc.indexOf('const executions = new Set();', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const fnSource = mainSrc.slice(start, end);

  const collectStart = mainSrc.indexOf('function collectToolRemediation(');
  const collectEnd = mainSrc.indexOf('// The native desktop is a separate authority', collectStart);
  assert.notEqual(collectStart, -1);
  assert.notEqual(collectEnd, -1);
  const collectSource = mainSrc.slice(collectStart, collectEnd);

  async function runCase({ stop, completionStatus, withRemediation }) {
    const staged = [];
    const bot = { id: 'b1', name: 'botstudio', messages: [{ id: 'msg-user-1', role: 'user', text: 'hi' }], toolsEnabled: true };
    const ctx = vm.createContext({
      Promise, Set, Map, Array, Object, Error, String, JSON, Date, AbortController,
      currentState: { primaryBotId: 'wave_brain', bots: [bot] },
      botById: id => id === 'b1' ? bot : null,
      store: { save: () => ({ ok: true }) },
      screens: { describe: () => ({ id: 'browser' }), status: () => ({ running: false }) },
      screenRunHolds: { touch: () => {}, release: () => {}, finish: () => {} },
      actionLedger: { open: () => ({ id: 'act-1' }), begin: () => ({ id: 'act-1' }), inspect: () => ({ id: 'act-1' }), finish: () => {} },
      toolHistory: { begin: () => {}, record: () => {}, updateUsage: () => {}, finish: () => {} },
      win: null,
      executionClosing: false,
      toolLib: { checkAbort: () => {}, failure: (m, c) => Object.assign(new Error(m), { code: c }) },
      llm: { chatOnce: async () => ({ text: 'done' }), chatStream: async () => ({ text: 'done' }) },
      compactModelMessages: m => m,
      executionHost: {
        describe: () => ({ id: 'local' }),
        requireCapability: () => {},
        runAgentTask: async opts => {
          if (withRemediation) {
            opts.onEvent({
              type: 'result',
              name: 'local_agent_run',
              ok: false,
              code: 'AGENT_AUTH_REQUIRED',
              remediation: { category: 'auth_401', code: 'AGENT_AUTH_REQUIRED', agentId: 'codex', loginCommand: 'codex login', causeZh: 'Codex 未登录', stepsZh: ['1. 登录'] }
            });
          }
          return { text: '已停止', stop, steps: 3, usage: null, outputGuard: {} };
        }
      },
      executionTarget: () => ({}),
      assertScreenTarget: () => {},
      botApiSettings: () => ({ apiKey: 'k', baseUrl: 'https://example.com', model: 'deepseek-flash', temperature: 0 }),
      assertDesktopTurn: () => {},
      assertHardwareAdmission: () => {},
      agentDriver: { describeAgentDriver: () => ({ id: 'dsh', version: '1', adapterVersion: '1' }) },
      contractForMessage: () => ({ maxSteps: 8 }),
      appDemoDependencies: () => ({}),
      hardwareRuntime: null,
      syncBrowserFileRun: async () => {},
      closeBrowserFileRun: () => {},
      closeAndroidPhoneTurn: async () => {},
      browserToolOptions: opts => ({ allowedTools: [], deps: {}, onEvent: opts.onEvent }),
      openDesktopDshHubRun: null,
      desktopWemediaScope: () => false,
      bindAppDemoTurn: () => null,
      closeAppDemoTurn: async () => {},
      closeBrowserRecordingTurn: async () => {},
      desktopTools: { assertScope: () => {} },
      checkActionCompletion: async () => ({ status: completionStatus }),
      browserRecordingHost: null,
      guardBotGeneratedResult: (_id, val) => val,
      getAppRpaEngine: () => ({ buildBotAppRpaPromptBlock: () => '' }),
      resolveMainTurnSkills: null,
      buildTurnSkillMetadata: null,
      organization: { isOrganizationTurn: () => false, instructions: () => '', cancelDelegatedTasks: () => {} },
      organizationState: {},
      streams: new Map(),
      toolRuns: new Map(),
      screenClaims: new Map(),
      desktopTurnCanPublish: () => true,
      sendWorkbench: () => {},
      stageDesktopTerminal: (_ev, _ctrl, channel, payload, notificationKind) => {
        staged.push({ channel, payload, notificationKind });
      },
      finishCompanionRun: () => {},
      trackExecution: p => p,
      console
    });
    vm.runInContext(collectSource + '\n' + fnSource, ctx);
    const controller = new AbortController();
    controller.execution = null;
    await ctx.runDesktopToolChat(
      { sender: {} },
      'run-1',
      { messages: [{ role: 'user', content: 'hi' }], streamId: 'run-1', botId: 'b1', sourceMessageId: 'msg-user-1' },
      bot,
      { id: 'dsh', capabilities: ['tools'] },
      { controller, isCurrent: () => true, trackDependency: () => {}, drainDependencies: async () => {} }
    );
    await controller.execution;
    return { staged: staged[0], savedMsg: bot.messages.find(m => m.id === 'msg_tool_run-1') };
  }

  const cleanTooMany = await runCase({ stop: 'too-many-errors', completionStatus: 'not-required', withRemediation: true });
  assert.equal(cleanTooMany.staged.notificationKind, 'completed');
  assert.equal(cleanTooMany.staged.payload.toolRemediations?.[0]?.agentId, 'codex');
  assert.equal(cleanTooMany.savedMsg.toolRemediations?.[0]?.loginCommand, 'codex login');

  const unconfirmed = await runCase({ stop: 'done', completionStatus: 'unknown', withRemediation: false });
  assert.equal(unconfirmed.staged.notificationKind, 'blocked');

  const timedOut = await runCase({ stop: 'tool-timeout', completionStatus: 'not-required', withRemediation: false });
  assert.equal(timedOut.staged.notificationKind, 'blocked');
});

test('main.js resolveHealthyDefaultCodexEnv auto-heals missing ~/.codex/auth.json unless explicitly disabled', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-heal-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const missingDefault = path.join(tmpDir, 'default-codex');
  const healthyHome = path.join(tmpDir, 'harzva-2a5155e0');
  fs.mkdirSync(missingDefault, { recursive: true });
  fs.mkdirSync(healthyHome, { recursive: true });
  fs.writeFileSync(path.join(healthyHome, 'auth.json'), '{}');

  const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const start = mainSrc.indexOf('async function resolveHealthyDefaultCodexEnv(');
  const end = mainSrc.indexOf('async function maybeUnlockZeroEffectUnknownBot(', start);
  const fnSource = mainSrc.slice(start, end);
  const smartRouteEngine = require('../src/smart-route-engine');

  const ctx = vm.createContext({
    fs,
    path,
    process,
    require,
    sanitizedHostCodexEnv: env => ({ ...env }),
    smartRouteEngine,
    codexBotHomes: () => ({
      listHomes: async () => ({
        ok: true,
        homes: [
          { mode: 'default', path: missingDefault, hasAuth: false, authState: 'unauthenticated', available: true },
          { mode: 'bound', homeId: 'a821c2d78413', path: healthyHome, hasAuth: true, authState: 'authenticated', available: true, quota: { state: 'available', primaryRemainingPercent: 90 } }
        ]
      })
    })
  });
  vm.runInContext(fnSource, ctx);

  // Bot without routingPolicy (or default fixed mode) SHOULD auto-heal to healthy registered home
  const healed = await ctx.resolveHealthyDefaultCodexEnv({ CODEX_HOME: missingDefault }, { id: 'harvis' });
  assert.equal(healed.autoHealedHome?.homeId, 'a821c2d78413');
  assert.equal(healed.env.CODEX_HOME, healthyHome);
  assert.equal(healed.healthyHomes.length, 1);

  // Bot with explicit allowAccountFallback: false MUST NOT auto-heal
  const optedOut = await ctx.resolveHealthyDefaultCodexEnv(
    { CODEX_HOME: missingDefault },
    { id: 'strict', routingPolicy: { harnessMode: 'fixed', allowAccountFallback: false } }
  );
  assert.equal(optedOut.autoHealedHome, null);
  assert.equal(optedOut.healthyHomes.length, 0);
});

test('main.js agent:launch-login strictly validates agentId and routes codex to codexBotHomes OAuth', async () => {
  const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const start = mainSrc.indexOf("handle('agent:launch-login'");
  const end = mainSrc.indexOf("handle('smart-route:action'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = mainSrc.slice(start, end);

  const handlers = {};
  const codexCalls = [];
  const ctx = vm.createContext({
    require: id => require(id.startsWith('./') ? path.join(root, id) : id),
    process: { ...process, platform: 'linux' },
    assertExecutionOpen: () => {},
    uiText: zh => zh,
    desktopEnvironment: env => env,
    codexBotHomes: () => ({
      action: async req => { codexCalls.push(req); return { ok: true, login: { status: 'pending' } }; }
    }),
    handle: (ch, fn) => { handlers[ch] = fn; }
  });
  vm.runInContext(block, ctx);
  const handler = handlers['agent:launch-login'];
  assert.equal(typeof handler, 'function');

  const bad = await handler(null, { agentId: 'claude; rm -rf /' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_AGENT_ID');

  const codexRes = await handler(null, { agentId: 'codex' });
  assert.equal(codexRes.ok, true);
  assert.equal(codexRes.mode, 'oauth');
  assert.deepEqual(JSON.parse(JSON.stringify(codexCalls)), [{ action: 'login', type: 'chatgpt', mode: 'default' }]);

  const claudeManual = await handler(null, { agentId: 'claude' });
  assert.equal(claudeManual.ok, false);
  assert.equal(claudeManual.mode, 'manual');
  assert.equal(claudeManual.command, 'claude login');
});
