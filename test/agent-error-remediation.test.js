'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const {
  AGENT_LOGIN_HINTS,
  buildCodexLoginCommand,
  pickAlternativeWorkerBots,
  diagnoseAgentFailure,
  formatDelegatedTaskFailureBody
} = require('../src/agent-error-remediation');
const { runAgent, getSpec } = require('../src/agents');

function extractHtmlFunctionSource(html, name) {
  const start = html.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'Missing function ' + name + ' in renderer/index.html');
  let depth = 0;
  let inString = '';
  let escaped = false;
  let started = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inString) inString = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inString = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error('Unterminated function ' + name);
}

function extractHtmlVarBlock(html, name) {
  const marker = 'var ' + name + ' = ';
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, 'Missing var ' + name);
  const end = html.indexOf('};', start);
  assert.notEqual(end, -1, 'Unterminated var ' + name);
  return html.slice(start, end + 2);
}

test('buildCodexLoginCommand handles default and isolated Codex Home paths safely', () => {
  assert.equal(buildCodexLoginCommand(''), 'codex login');
  assert.equal(buildCodexLoginCommand('~/.codex'), 'codex login');
  assert.equal(buildCodexLoginCommand(path.join(os.homedir(), '.codex')), 'codex login');
  assert.equal(buildCodexLoginCommand('/tmp/custom home'), 'CODEX_HOME="/tmp/custom home" codex login');
  assert.equal(buildCodexLoginCommand('/tmp/a$b"c'), 'CODEX_HOME="/tmp/a\\$b\\"c" codex login');
});

test('pickAlternativeWorkerBots prioritizes healthy alternate executors/bots and excludes invalid ones', () => {
  const roster = [
    { id: 'harvis', name: 'HarvisBrain', harness: 'dsh', model: 'deepseek-flash' },
    { id: 'failed_codex', name: '长期任务 Codex', agent: { id: 'codex', transport: 'cli' } },
    { id: 'deleted_codex', name: 'Deleted', deleted: true, agent: { id: 'codex', transport: 'appserver' } },
    { id: 'hidden_codex', name: 'Hidden', hidden: true, agent: { id: 'codex', transport: 'appserver' } },
    { id: 'unknown_codex', name: 'Locked', agent: { id: 'codex', transport: 'cli' }, executorState: { status: 'unknown' } },
    { id: 'codex_cli_other', name: '本机验收 Bot', agent: { id: 'codex', transport: 'cli' } },
    { id: 'codex_app_alt', name: '111', executorBinding: { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'harzva-2a5155e0' } },
    { id: 'claude_worker', name: 'Claude Bot', agent: { id: 'claude', transport: 'cli' } },
    { id: 'dsh_worker', name: 'DSH Coder', harness: 'dsh', model: 'deepseek-chat' }
  ];
  const alts = pickAlternativeWorkerBots(roster, {
    failedBotId: 'failed_codex',
    delegatorBotId: 'harvis',
    preferredAgentId: 'codex',
    failedCodexHomeId: '',
    limit: 3
  });
  assert.equal(alts.length, 3);
  assert.equal(alts[0].id, 'codex_app_alt');
  assert.equal(alts[0].executorLabel, 'Codex App Server');
  assert.equal(alts[0].sameAgent, true);
  assert.equal(alts[1].id, 'codex_cli_other');
  assert.equal(alts[2].id, 'claude_worker');
  assert.ok(!alts.some(a => ['harvis', 'failed_codex', 'deleted_codex', 'hidden_codex', 'unknown_codex'].includes(a.id)));
});

test('diagnoseAgentFailure and formatDelegatedTaskFailureBody produce 3 concrete task-completion options across categories', () => {
  const codexErr = '智能体退出（code 1）：Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer [REDACTED] basic authentication in header, url: wss://api.openai.com/v1/responses)';
  const alternativeBots = [
    { id: 'codex_111', name: '111', executorLabel: 'Codex App Server', sameAgent: true },
    { id: 'claude_1', name: 'Claude Bot', executorLabel: 'Claude Code CLI', sameAgent: false }
  ];
  const dCodex = diagnoseAgentFailure({
    error: codexErr,
    agentId: 'codex',
    transport: 'cli',
    botName: '长期任务 Codex',
    alternativeBots
  });
  assert.equal(dCodex.category, 'auth_401');
  assert.equal(dCodex.code, 'AGENT_AUTH_REQUIRED');
  assert.equal(dCodex.supportsCodexLogin, true);
  assert.equal(dCodex.loginCommand, 'codex login');
  assert.equal(dCodex.options.length, 3);
  assert.deepEqual(dCodex.options.map(o => o.id), ['relogin', 'switch_executor_or_bot', 'switch_account']);
  assert.ok(dCodex.stepsZh.some(s => s.includes('登录 Codex')));
  assert.ok(dCodex.stepsZh.some(s => s.includes('111')));
  assert.ok(dCodex.stepsZh.some(s => s.includes('切换至已登录账号')));

  const formatted = formatDelegatedTaskFailureBody({
    rawError: codexErr,
    agentId: 'codex',
    executorId: 'agent:codex',
    transport: 'cli',
    botName: '长期任务 Codex',
    alternativeBots
  });
  assert.match(formatted.text, /401/);
  assert.match(formatted.text, /可选完成方案（任选其一即可继续完成任务）：/);
  assert.match(formatted.text, /方案 1 · 重新登录/);
  assert.match(formatted.text, /方案 2 · 换执行器或改派其他可用 Bot.*111/);
  assert.match(formatted.text, /方案 3 · 换其他账号/);
  assert.match(formatted.text, /codex login/);
  assert.match(formatted.text, /原始错误：/);
  const secondPass = formatDelegatedTaskFailureBody({
    rawError: formatted.text,
    agentId: 'codex',
    transport: 'cli',
    alternativeBots
  });
  assert.equal(secondPass.text, formatted.text, 'formatDelegatedTaskFailureBody must be idempotent');

  for (const [id, expectedCmd] of [
    ['claude', AGENT_LOGIN_HINTS.claude.loginCommand],
    ['gemini', AGENT_LOGIN_HINTS.gemini.loginCommand],
    ['kimi', AGENT_LOGIN_HINTS.kimi.loginCommand],
    ['opencode', AGENT_LOGIN_HINTS.opencode.loginCommand]
  ]) {
    const d = diagnoseAgentFailure({ error: 'HTTP 401 Unauthorized', agentId: id, transport: 'cli', alternativeBots });
    assert.equal(d.category, 'auth_401');
    assert.equal(d.code, 'AGENT_AUTH_REQUIRED');
    assert.equal(d.loginCommand, expectedCmd);
    assert.equal(d.supportsCodexLogin, false);
    assert.equal(d.options.length, 3);
  }

  for (const sample of [
    { error: 'HTTP 429 Too Many Requests: insufficient_quota', agentId: 'codex', cat: 'quota_429', code: 'QUOTA_OR_RATE_LIMIT' },
    { error: 'CODEX_HOME_REQUIRED', errorCode: 'CODEX_HOME_REQUIRED', agentId: 'codex', cat: 'codex_home_required', code: 'CODEX_HOME_REQUIRED' },
    { error: 'spawn ENOENT', agentId: 'claude', cat: 'binary_missing', code: 'BOT_EXECUTOR_UNAVAILABLE' },
    { error: 'OPENCLAW_GATEWAY_UNAVAILABLE', errorCode: 'OPENCLAW_GATEWAY_UNAVAILABLE', agentId: 'openclaw', cat: 'openclaw_gateway_unavailable', code: 'OPENCLAW_GATEWAY_UNAVAILABLE' },
    { error: 'connect ECONNREFUSED 127.0.0.1:443', agentId: 'gemini', cat: 'network_timeout', code: 'UPSTREAM_UNAVAILABLE' },
    { error: 'unexpected process crash', agentId: 'codex', cat: 'generic_failure', code: 'AGENT_FAILURE' }
  ]) {
    const res = diagnoseAgentFailure({ error: sample.error, errorCode: sample.errorCode || '', agentId: sample.agentId, alternativeBots });
    assert.equal(res.category, sample.cat);
    assert.equal(res.code, sample.code);
    assert.equal(res.options.length, 3, 'Every category must return 3 completion schemes: ' + sample.cat);
  }
});

test('agents.js runCli attaches AGENT_AUTH_REQUIRED remediation metadata on 401 exit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-agent-remediation-'));
  try {
    const fakeBin = path.join(tmpDir, 'fake-codex-401.js');
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nprocess.stderr.write('unexpected status 401 Unauthorized: Missing bearer [REDACTED]\\n');\nprocess.exit(1);\n`,
      { mode: 0o755 }
    );
    const spec = { ...getSpec('codex'), id: 'codex', bin: fakeBin };
    await assert.rejects(
      runAgent({ spec, bin: fakeBin, transport: 'cli', prompt: 'hello', cwd: tmpDir, env: process.env }),
      err => {
        assert.match(err.message, /^智能体退出（code 1）/);
        assert.equal(err.code, 'AGENT_AUTH_REQUIRED');
        assert.equal(err.remediation?.category, 'auth_401');
        assert.equal(err.remediation?.loginCommand, 'codex login');
        assert.equal(err.remediation?.supportsCodexLogin, true);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderer supports Codex CLI direct auth errors and delegated task failure remediation targeting workerBot', async () => {
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const harvisBot = {
    id: 'wave_brain',
    name: 'HarvisBrain',
    harness: 'dsh',
    model: 'deepseek-flash',
    agent: null,
    executorBinding: { executorId: 'dsh', transport: null, model: 'deepseek-flash' },
    messages: [
      { id: 'u1', role: 'user', text: '让 codex 写一个 贪吃蛇' },
      {
        id: 'msg_task_1',
        role: 'bot',
        kind: 'task',
        taskId: 'task_1',
        agent: '长期任务 Codex',
        taskStatus: 'failed',
        taskErrorCode: 'AGENT_AUTH_REQUIRED',
        taskRawError: '401 Unauthorized: Missing bearer',
        taskTargetBotId: 'bot_codex_cli',
        taskTargetExecutorId: 'agent:codex',
        taskRemediation: { loginCommand: 'codex login' },
        text: '派单失败 · 用 Python 写一个可运行的贪吃蛇游戏'
      }
    ]
  };
  const workerBot = {
    id: 'bot_codex_cli',
    name: '长期任务 Codex',
    harness: '',
    agent: { id: 'codex', name: 'Codex', transport: 'cli' },
    executorBinding: { executorId: 'agent:codex', transport: 'cli', model: 'gpt-5.6-sol' }
  };
  const altCodexBot = {
    id: 'bot_codex_111',
    name: '111',
    harness: '',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', codexHomeId: 'harzva-2a5155e0' },
    executorBinding: { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'harzva-2a5155e0', model: 'gpt-5.6-sol' }
  };
  const altClaudeBot = {
    id: 'bot_claude',
    name: 'Claude Bot',
    harness: '',
    agent: { id: 'claude', name: 'Claude Code', transport: 'cli' },
    executorBinding: { executorId: 'agent:claude', transport: 'cli', model: 'claude-sonnet-4-6' }
  };
  const bots = [harvisBot, workerBot, altCodexBot, altClaudeBot];
  const smartCalls = [];
  const copied = [];
  const events = [];
  const notices = [];
  const input = { value: '', focus: () => events.push('focus'), dispatchEvent: e => events.push(e.type) };

  const context = vm.createContext({
    Event,
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    tr: zh => zh,
    state: { bots, activeId: harvisBot.id, botMode: 'all', view: 'chat' },
    botHasAgent: bot => Boolean(bot && (bot.agent || String(bot.executorBinding?.executorId || '').startsWith('agent:'))),
    botLive: bot => Boolean(bot && (bot.agent || bot.executorBinding?.executorId || bot.model)),
    botById: id => bots.find(b => b.id === id) || null,
    activeBot: () => harvisBot,
    $: selector => selector === '#chat-input' ? input : null,
    personalComposerKey: id => id,
    personalComposer: { ready: id => id === harvisBot.id },
    toast: msg => notices.push(msg),
    openExecutorPickerForBot: () => true,
    openSettings: () => true,
    writeClipboardTextWithToast: text => copied.push(text),
    executorReviewNotice: null,
    executorReviewRunId: '',
    codexGuidanceNotes: Object.create(null),
    codexInlineLoginPending: null,
    codexBotHomesCache: {
      loaded: true,
      defaultHome: { mode: 'default', key: 'default', path: '/tmp/.codex', authState: 'unauthenticated', hasAuth: false },
      homes: [
        { mode: 'default', key: 'default', path: '/tmp/.codex', authState: 'unauthenticated', hasAuth: false },
        { mode: 'bound', key: 'id:aaa111bbb222', homeId: 'aaa111bbb222', path: '/tmp/home-a', shortTag: 'Harzva', authState: 'authenticated', hasAuth: true, available: true, quota: { primaryRemainingPercent: 95 } }
      ],
      byId: {
        aaa111bbb222: { mode: 'bound', key: 'id:aaa111bbb222', homeId: 'aaa111bbb222', path: '/tmp/home-a', shortTag: 'Harzva', authState: 'authenticated', hasAuth: true, available: true, quota: { primaryRemainingPercent: 95 } }
      }
    },
    scheduleCodexHomesWarmup: () => {},
    refreshCodexBotHomes: () => Promise.resolve({ ok: true }),
    applyRemoteState: () => {},
    renderChat: () => {},
    bridge: {
      codexBotHomeAction: async () => ({ ok: true, login: { path: '/tmp/.codex' } }),
      smartRouteAction: async payload => { smartCalls.push(payload); return { ok: true }; }
    }
  });

  vm.runInContext([
    extractHtmlVarBlock(html, 'OFFICIAL_INSTALL_COMMANDS'),
    extractHtmlVarBlock(html, 'OFFICIAL_LOGIN_COMMANDS'),
    extractHtmlFunctionSource(html, 'isCodexBot'),
    extractHtmlFunctionSource(html, 'isCodexAppServerBot'),
    extractHtmlFunctionSource(html, 'isManagedChatgptPlanHome'),
    extractHtmlFunctionSource(html, 'resolveBotCodexHomeRef'),
    extractHtmlFunctionSource(html, 'pickCodexHomeRemedies'),
    extractHtmlFunctionSource(html, 'formatRecommendedHomeQuota'),
    extractHtmlFunctionSource(html, 'officialInstallCommandForBot'),
    extractHtmlFunctionSource(html, 'officialLoginCommandForBot'),
    extractHtmlFunctionSource(html, 'extractFailedTaskTitle'),
    extractHtmlFunctionSource(html, 'pickAlternativeBotsForRecovery'),
    extractHtmlFunctionSource(html, 'smartRouteDiagnoseErrorText'),
    extractHtmlFunctionSource(html, 'executorReviewNeeded'),
    extractHtmlFunctionSource(html, 'smartRouteBlocksReplay'),
    extractHtmlFunctionSource(html, 'isHostChatFailureId'),
    extractHtmlFunctionSource(html, 'findPrecedingUserPrompt'),
    extractHtmlFunctionSource(html, 'renderSmartRouteErrorBar'),
    extractHtmlFunctionSource(html, 'prefillRecoveryPrompt'),
    extractHtmlFunctionSource(html, 'bindSmartRouteMessageActions')
  ].join('\n'), context);

  // 1. Direct Codex CLI bot recognition + all 12 diag branches provide >= 3 next-step ideas
  assert.equal(context.isCodexAppServerBot(workerBot), false);
  assert.equal(context.isCodexBot(workerBot), true);
  for (const [sampleText, sampleCode, sampleOutcome] of [
    ['Request failed', 'EXECUTOR_OUTCOME_UNKNOWN', 'unknown'],
    ['Ended', 'AGENT_CLEANUP_FAILED', 'blocked'],
    ['Too long', 'MODEL_OUTPUT_LIMIT', ''],
    ['Busy', 'BOT_BUSY', ''],
    ['TypeError: oops', '', ''],
    ['HTTP 401 Unauthorized', 'AGENT_AUTH_REQUIRED', ''],
    ['HTTP 429 Too Many Requests', '', ''],
    ['spawn ENOENT', '', ''],
    ['Missing key', 'NO_KEY', ''],
    ['Codex failed', 'CODEX_TURN_FAILED', ''],
    ['HTTP 502 Bad Gateway', 'NETWORK', ''],
    ['Stream ended', 'STREAM_INCOMPLETE', ''],
    ['Stopped', 'ABORTED', ''],
    ['Unknown error', '', '']
  ]) {
    const d = context.smartRouteDiagnoseErrorText(sampleText, sampleCode, sampleOutcome);
    assert(Array.isArray(d.ideas) && d.ideas.length >= 3, 'Missing >=3 next-step ideas for ' + d.kind);
  }

  // 2. Delegated task failure remediation HTML covers all 3 options
  const diag = context.smartRouteDiagnoseErrorText('401 Unauthorized: Missing bearer', 'AGENT_AUTH_REQUIRED', '');
  assert.equal(diag.kind, 'auth_invalid');
  const bar = context.renderSmartRouteErrorBar(harvisBot, diag, true, 1, {
    targetBot: workerBot,
    isDelegatedTask: true,
    loginCommand: 'codex login'
  });
  assert.match(bar, /执行 Bot：长期任务 Codex/);
  assert.match(bar, /msg-smart-route-ideas-list/);
  assert.match(bar, /data-codex-remedy="accept-recommended-home"/);
  assert.match(bar, /data-codex-remedy="login"/);
  assert.match(bar, /data-codex-remedy="link-auth"/);
  assert.match(bar, /data-smart-route-action="copy-login-cmd"/);
  assert.match(bar, /data-smart-route-action="reassign-task-bot"[^>]*data-reassign-bot-id="bot_codex_111"/);
  assert.match(bar, /data-action="switch-executor"/);
  assert.match(bar, /data-smart-route-action="edit-request"/);
  assert.match(bar, /data-action="switch-codex-home"/);
  assert.doesNotMatch(bar, /dual-auto-retry|dsh-backstop-retry|dismiss-error/);

  // 2b. Direct non-Codex 401 includes next-step ideas, switch-executor, and open-model-settings
  const directBar = context.renderSmartRouteErrorBar(altClaudeBot, diag, false, 0);
  assert.match(directBar, /msg-smart-route-ideas-list/);
  assert.match(directBar, /data-action="switch-executor"/);
  assert.match(directBar, /data-action="open-model-settings"/);

  // 3. Binding actions route accept-recommended-home to workerBot, copy-login-cmd, and reassign-task-bot prefills cleanly
  const acceptBtn = {
    disabled: false,
    dataset: { codexRemedy: 'accept-recommended-home', homeKey: 'id:aaa111bbb222', homeId: 'aaa111bbb222', homePath: '/tmp/home-a' },
    addEventListener(_, h) { this.click = h; }
  };
  const copyLoginBtn = {
    disabled: false,
    dataset: { smartRouteAction: 'copy-login-cmd', loginCmd: 'codex login' },
    addEventListener(_, h) { this.click = h; }
  };
  const reassignBtn = {
    disabled: false,
    dataset: { smartRouteAction: 'reassign-task-bot', reassignBotId: 'bot_codex_111', reassignBotName: '111', workerName: '长期任务 Codex', taskTitle: '用 Python 写一个可运行的贪吃蛇游戏' },
    addEventListener(_, h) { this.click = h; }
  };
  const fakeNode = {
    dataset: { taskRemediationBot: workerBot.id },
    querySelectorAll: sel => sel === '[data-codex-remedy]' ? [acceptBtn] : (sel === '[data-smart-route-action]' ? [copyLoginBtn, reassignBtn] : [])
  };
  context.bindSmartRouteMessageActions(fakeNode, harvisBot, 1, harvisBot.messages[1]);
  await acceptBtn.click();
  assert.equal(smartCalls.length, 1);
  assert.equal(smartCalls[0].botId, 'bot_codex_cli');
  assert.equal(input.value, '让 codex 写一个 贪吃蛇');
  copyLoginBtn.click();
  assert.deepEqual(copied, ['codex login']);

  input.value = '';
  reassignBtn.click();
  assert.match(input.value, /111/);
  assert.match(input.value, /让 codex 写一个 贪吃蛇/);
  assert.equal(smartCalls.length, 1, 'reassign-task-bot must prefill without auto-sending');

  input.value = 'User custom draft';
  reassignBtn.click();
  assert.equal(input.value, 'User custom draft', 'reassign-task-bot must preserve existing user draft');
});
