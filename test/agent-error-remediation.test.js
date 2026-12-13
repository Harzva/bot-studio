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
    { id: 'archived_codex', name: 'Archived', archivedAt: 1, agent: { id: 'codex', transport: 'appserver' } },
    { id: 'revoked_codex', name: 'Revoked', revokedAt: 1, agent: { id: 'codex', transport: 'appserver' } },
    { id: 'unsupported_codex', name: 'Unsupported', unsupportedReason: 'Unavailable', agent: { id: 'codex', transport: 'appserver' } },
    { id: 'review_codex', name: 'Review needed', executorReviewNeeded: true, agent: { id: 'codex', transport: 'appserver' } },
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
    hiddenBotIds: ['codex_app_alt'],
    limit: 3
  });
  assert.equal(alts.length, 3);
  assert.equal(alts[0].id, 'codex_app_alt');
  assert.equal(alts[0].executorLabel, 'Codex App Server');
  assert.equal(alts[0].sameAgent, true);
  assert.equal(alts[1].id, 'codex_cli_other');
  assert.equal(alts[2].id, 'claude_worker');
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
    const fakeBin = path.join(tmpDir, 'fake-claude-401.js');
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nprocess.stderr.write('unexpected status 401 Unauthorized: Missing bearer [REDACTED]\\n');\nprocess.exit(1);\n`,
      { mode: 0o755 }
    );
    const spec = { ...getSpec('claude'), id: 'claude', bin: fakeBin };
    await assert.rejects(
      runAgent({ spec, bin: fakeBin, transport: 'cli', prompt: 'hello', cwd: tmpDir, env: process.env }),
      err => {
        assert.match(err.message, /^智能体退出（code 1）/);
        assert.equal(err.code, 'AGENT_AUTH_REQUIRED');
        assert.equal(err.remediation?.category, 'auth_401');
        assert.equal(err.remediation?.loginCommand, 'claude login');
        assert.equal(err.remediation?.supportsCodexLogin, false);
        return true;
      }
    );
    await assert.rejects(
      runAgent({ spec: { ...getSpec('codex'), bin: fakeBin }, bin: fakeBin, transport: 'cli', prompt: 'hello', cwd: tmpDir, env: process.env }),
      { code: 'CODEX_APPSERVER_REQUIRED' }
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

test('diagnoseAgentFailure, agents.js, and renderer handle Claude Not-logged-in, Kimi model_invalid, and explicit ACP model recovery', async t => {
  const dClaude = diagnoseAgentFailure({ error: 'Not logged in · Please run /login', agentId: 'claude', transport: 'cli' });
  assert.equal(dClaude.category, 'auth_401');
  assert.equal(dClaude.code, 'AGENT_AUTH_REQUIRED');
  assert.equal(dClaude.loginCommand, 'claude login');

  const dKimi = diagnoseAgentFailure({
    error: 'error: failed to run prompt: provider.api_error: magpie knows no model "codex/gpt-6.1-sol"',
    agentId: 'kimi',
    transport: 'cli'
  });
  assert.equal(dKimi.category, 'model_invalid');
  assert.equal(dKimi.code, 'AGENT_MODEL_INVALID');
  assert.equal(dKimi.loginCommand, 'kimi login');
  assert.equal(dKimi.options.length, 3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-claude-kimi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Claude <synthetic> assistant error classifies as AGENT_AUTH_REQUIRED without polluting text
  const fakeClaude = path.join(tmpDir, 'fake-claude.js');
  fs.writeFileSync(
    fakeClaude,
    `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-1111-1111-1111-111111111111', cwd: ${JSON.stringify(tmpDir)} }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } }) + '\\n');
process.stdout.write(JSON.stringify({ terminal_reason: 'api_error', session_id: '11111111-1111-1111-1111-111111111111' }) + '\\n');
process.exit(1);
`,
    { mode: 0o755 }
  );
  await assert.rejects(
    runAgent({ spec: { ...getSpec('claude'), bin: fakeClaude }, bin: fakeClaude, transport: 'cli', prompt: 'write snake', cwd: tmpDir, env: process.env }),
    err => {
      assert.equal(err.code, 'AGENT_AUTH_REQUIRED');
      assert.equal(err.remediation?.category, 'auth_401');
      assert.equal(err.remediation?.loginCommand, 'claude login');
      return true;
    }
  );

  // 2. Kimi CLI long stderr keeps head error message rather than losing it to tail truncation
  const fakeKimiCli = path.join(tmpDir, 'fake-kimi-cli.js');
  const padding = 'aliyun-token-plan/model-x, '.repeat(220);
  fs.writeFileSync(
    fakeKimiCli,
    `#!${process.execPath}
process.stderr.write('kimi version 2.5.2\\nerror: failed to run prompt: provider.api_error: magpie knows no model "codex/gpt-6.1-sol"; it has ${padding}\\nSee log: /tmp/x.log\\n');
process.exit(1);
`,
    { mode: 0o755 }
  );
  await assert.rejects(
    runAgent({ spec: { ...getSpec('kimi'), bin: fakeKimiCli }, bin: fakeKimiCli, transport: 'cli', prompt: 'write snake', cwd: tmpDir, env: process.env }),
    err => {
      assert.equal(err.code, 'AGENT_MODEL_INVALID');
      assert.equal(err.remediation?.category, 'model_invalid');
      assert.match(err.message, /knows no model/);
      return true;
    }
  );

  // 3. ACP recovery after a read-only fs/read_text_file bootstrap requires an
  //    explicit new selection. No blank or side-effecting turn may be replayed.
  const fakeKimiAcp = path.join(tmpDir, 'fake-kimi-acp.js');
  fs.writeFileSync(
    fakeKimiAcp,
    `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let currentModel = process.env.TEST_STALE_SELECTION === '1' ? 'retired-option' : 'magpie/codex/gpt-6.1-sol';
let pendingPromptId = null;
const opts = [{ value: 'kimi-code/kimi-for-coding', name: 'K2.8' }, { value: 'magpie/codex/gpt-6.1-sol', name: 'Broken' }];
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt' || msg.method === 'session/set_config_option') {
    require('node:fs').appendFileSync('calls.log', msg.method + '\\n');
  }
  if (msg.id === 'req-fs-1' && pendingPromptId !== null) {
    const pid = pendingPromptId;
    pendingPromptId = null;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } }) + '\\n');
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'login', name: 'Login', type: 'terminal', _meta: { 'terminal-auth': { command: 'kimi', args: ['login'] } } }] } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-1', configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/set_config_option') {
    currentModel = msg.params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    if (currentModel === 'kimi-code/kimi-for-coding') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_RECOVERED_OK' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    } else {
      pendingPromptId = msg.id;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'req-fs-1', method: 'fs/read_text_file', params: { sessionId: 'ses-1', path: '/Users/mac/.kimi-code/AGENTS.md' } }) + '\\n');
    }
  }
});
`,
    { mode: 0o755 }
  );
  const request = { spec: { ...getSpec('kimi'), bin: fakeKimiAcp }, bin: fakeKimiAcp,
    transport: 'acp', prompt: 'hi', cwd: tmpDir, env: process.env };
  const calls = () => fs.readFileSync(path.join(tmpDir, 'calls.log'), 'utf8').trim().split('\n');
  const legacyEmpty = diagnoseAgentFailure({ errorCode: 'ACP_EMPTY_TEXT', agentId: 'kimi', transport: 'acp' });
  assert.equal(legacyEmpty.category, 'outcome_unknown');
  assert.equal(legacyEmpty.code, 'ACP_EMPTY_REPLY');
  assert.equal(legacyEmpty.loginCommand, '');
  assert.equal(legacyEmpty.options.length, 1);
  assert.equal(legacyEmpty.options[0].id, 'review_and_unlock');

  await assert.rejects(runAgent(request), err => err.code === 'ACP_EMPTY_REPLY' &&
    err.outcomeUnknown === true && err.remediation?.category === 'outcome_unknown' &&
    !err.remediation.loginCommand && err.remediation.options.length === 1);
  assert.deepEqual(calls(), ['session/prompt']);
  await assert.rejects(runAgent({ ...request, env: { ...process.env, TEST_STALE_SELECTION: '1' } }),
    { code: 'AGENT_MODEL_INVALID' });
  assert.deepEqual(calls(), ['session/prompt'], 'stale selection never dispatches or silently picks the first model');
  const acpOut = await runAgent({ ...request, model: 'kimi-code/kimi-for-coding' });
  assert.deepEqual(calls(), ['session/prompt', 'session/set_config_option', 'session/prompt']);
  assert.equal(acpOut.text, 'ACP_RECOVERED_OK');
  assert.equal(acpOut.transport, 'acp');

  // Persistent AgentRuntime ACP path must uphold the exact same guarantees:
  // stale default model refuses before onDispatch, empty reply preserves
  // ACP_EMPTY_REPLY without silent model switch, and explicit model recovers.
  const { AgentRuntime } = require('../src/agent-runtime');
  const { isVerifiedNativePreEffectTerminal } = require('../src/agents');
  const runtimeDir = path.join(tmpDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const runtime = new AgentRuntime({ dir: runtimeDir });
  t.after(() => runtime.closeAll());
  let runtimeDispatches = 0;
  const staleSignal = new AbortController().signal;
  await assert.rejects(
    runtime.run({
      ...request,
      sessionKey: 'chat:kimi-stale',
      env: { ...process.env, TEST_STALE_SELECTION: '1' },
      executorSignal: staleSignal,
      onDispatch: () => { runtimeDispatches++; }
    }),
    err => err.code === 'AGENT_MODEL_INVALID' && isVerifiedNativePreEffectTerminal(err, staleSignal) === true
  );
  assert.equal(runtimeDispatches, 0, 'persistent ACP stale default model must refuse before onDispatch');
  assert.deepEqual(calls(), ['session/prompt', 'session/set_config_option', 'session/prompt']);

  const emptySignal = new AbortController().signal;
  await assert.rejects(
    runtime.run({
      ...request,
      sessionKey: 'chat:kimi-empty',
      executorSignal: emptySignal,
      onDispatch: () => { runtimeDispatches++; }
    }),
    err => err.code === 'ACP_EMPTY_REPLY' && err.outcomeUnknown === true &&
      err.remediation?.category === 'outcome_unknown' &&
      isVerifiedNativePreEffectTerminal(err, emptySignal) === false
  );
  assert.equal(runtimeDispatches, 1);
  assert.equal(runtime.status('chat:kimi-empty').active, false);
  assert.deepEqual(calls(), ['session/prompt', 'session/set_config_option', 'session/prompt', 'session/prompt']);

  const runtimeRecovered = await runtime.run({
    ...request,
    sessionKey: 'chat:kimi-empty',
    model: 'kimi-code/kimi-for-coding',
    onDispatch: () => { runtimeDispatches++; }
  });
  assert.equal(runtimeRecovered.text, 'ACP_RECOVERED_OK');
  assert.equal(runtimeDispatches, 2);
  assert.deepEqual(calls(), [
    'session/prompt', 'session/set_config_option', 'session/prompt',
    'session/prompt', 'session/set_config_option', 'session/prompt'
  ]);

  const fakeToolKimiAcp = path.join(tmpDir, 'fake-tool-kimi-acp.js');
  fs.writeFileSync(
    fakeToolKimiAcp,
    `#!${process.execPath}
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let currentModel = 'magpie/codex/gpt-6.1-sol';
let prompts = 0;
const opts = [{ value: 'kimi-code/kimi-for-coding', name: 'K2.8' }, { value: 'magpie/codex/gpt-6.1-sol', name: 'Broken' }];
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-tool-1', configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/set_config_option') {
    currentModel = msg.params.value;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: currentModel, options: opts }] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    prompts += 1;
    if (prompts === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-tool-1', update: { sessionUpdate: 'tool_call', kind: 'execute', title: 'Run shell' } } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses-tool-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SHOULD_NOT_REPLAY' } } } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
    { mode: 0o755 }
  );
  await assert.rejects(
    runAgent({ spec: { ...getSpec('kimi'), bin: fakeToolKimiAcp }, bin: fakeToolKimiAcp, transport: 'acp', prompt: 'hi', cwd: tmpDir, env: process.env }),
    err => err.code === 'ACP_EMPTY_REPLY' && err.outcomeUnknown === true && /ACP 智能体没有返回文本/.test(err.message)
  );

  // 4. Renderer smartRouteDiagnoseErrorText + launch-agent-login button + handler
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const launched = [];
  const harvisBot = {
    id: 'wave_brain',
    name: 'HarvisBrain',
    harness: 'legacy',
    model: 'deepseek-flash',
    messages: [{ id: 'u1', role: 'user', text: '让 claude 写一个贪吃蛇' }, { id: 'b1', role: 'bot', text: '需要重新登录 Claude。' }]
  };
  const input = { value: '', focus: () => {}, dispatchEvent: () => {} };
  const context = vm.createContext({
    Event,
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    tr: zh => zh,
    state: { bots: [harvisBot], activeId: harvisBot.id, botMode: 'all', view: 'chat' },
    botHasAgent: () => false,
    botLive: () => true,
    botById: id => id === harvisBot.id ? harvisBot : null,
    activeBot: () => harvisBot,
    $: selector => selector === '#chat-input' ? input : null,
    personalComposerKey: id => id,
    personalComposer: { ready: () => true },
    toast: () => {},
    openExecutorPickerForBot: () => true,
    openSettings: () => true,
    writeClipboardTextWithToast: () => {},
    executorReviewNotice: null,
    executorReviewRunId: '',
    codexGuidanceNotes: Object.create(null),
    codexInlineLoginPending: null,
    codexBotHomesCache: { loaded: true, defaultHome: null, homes: [], byId: {} },
    scheduleCodexHomesWarmup: () => {},
    refreshCodexBotHomes: () => Promise.resolve({ ok: true }),
    applyRemoteState: () => {},
    renderChat: () => {},
    bridge: {
      launchAgentLogin: async req => { launched.push(req); return { ok: true, mode: 'terminal', command: 'claude login' }; },
      smartRouteAction: async () => ({ ok: true })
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

  const dModel = context.smartRouteDiagnoseErrorText('provider.api_error: magpie knows no model', 'AGENT_MODEL_INVALID', '');
  assert.equal(dModel.kind, 'model_invalid');
  assert(dModel.ideas.length >= 3);

  const dAuth = context.smartRouteDiagnoseErrorText('Not logged in · Please run /login', 'AGENT_AUTH_REQUIRED', '');
  assert.equal(dAuth.kind, 'auth_invalid');
  const bar = context.renderSmartRouteErrorBar(harvisBot, dAuth, false, 1, {
    targetBot: harvisBot,
    isDelegatedTask: false,
    toolRemediation: true,
    agentId: 'claude',
    loginCommand: 'claude login',
    bodyHasSolutions: true
  });
  assert.match(bar, /data-smart-route-action="launch-agent-login"[^>]*data-agent-id="claude"/);
  assert.doesNotMatch(bar, /dual-auto-retry|dsh-backstop-retry/);

  const launchBtn = {
    disabled: false,
    dataset: { smartRouteAction: 'launch-agent-login', agentId: 'claude', loginCmd: 'claude login' },
    addEventListener(_, h) { this.click = h; }
  };
  context.bindSmartRouteMessageActions({
    dataset: {},
    querySelectorAll: sel => sel === '[data-smart-route-action]' ? [launchBtn] : []
  }, harvisBot, 1, harvisBot.messages[1]);
  await launchBtn.click();
  assert.deepEqual(JSON.parse(JSON.stringify(launched)), [{ agentId: 'claude' }]);
});

test('diagnoseAgentFailure classifies ACP_AUTH_REQUIRED and Antigravity ACP auth messages as auth_401 with relogin and agy loginCommand', () => {
  const cases = [
    { error: 'Authentication required', errorCode: 'ACP_AUTH_REQUIRED', agentId: 'agy', transport: 'acp' },
    { error: 'Authentication required：请在执行器设置中完成官方登录', errorCode: 'ACP_AUTH_REQUIRED', agentId: 'agy', transport: 'acp' },
    { error: 'Authentication required', agentId: 'agy', transport: 'acp' },
    { error: 'RPC error -32000: unauthenticated session', agentId: 'agy', transport: 'acp' },
    { error: 'Antigravity 当前需要登录后继续', agentId: 'agy', transport: 'acp' },
    { error: 'not signed in', agentId: 'agy', transport: 'acp' }
  ];
  for (const input of cases) {
    const diag = diagnoseAgentFailure(input);
    assert.equal(diag.category, 'auth_401', `expected auth_401 for ${JSON.stringify(input)}`);
    assert.equal(diag.code, 'AGENT_AUTH_REQUIRED');
    assert.equal(diag.options[0]?.id, 'relogin');
    assert.equal(diag.loginCommand, 'agy');
    assert.equal(diag.agentId, 'agy');
    assert.equal(diag.transport, 'acp');
  }

  // Negative check: ACP_AUTH_NOT_REQUIRED ("当前会话没有报告需要登录") must not be misclassified as auth_401.
  const notReq = diagnoseAgentFailure({
    error: '当前会话没有报告需要登录，请先检查连接',
    errorCode: 'ACP_AUTH_NOT_REQUIRED',
    agentId: 'agy',
    transport: 'acp'
  });
  assert.notEqual(notReq.category, 'auth_401');
});
