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

test('diagnoseAgentFailure and formatDelegatedTaskFailureBody produce actionable fixes across agents', () => {
  const codexErr = '智能体退出（code 1）：Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer [REDACTED] basic authentication in header, url: wss://api.openai.com/v1/responses)';
  const dCodex = diagnoseAgentFailure({
    error: codexErr,
    agentId: 'codex',
    transport: 'cli',
    botName: '长期任务 Codex'
  });
  assert.equal(dCodex.category, 'auth_401');
  assert.equal(dCodex.code, 'AGENT_AUTH_REQUIRED');
  assert.equal(dCodex.supportsCodexLogin, true);
  assert.equal(dCodex.loginCommand, 'codex login');
  assert.ok(dCodex.stepsZh.some(s => s.includes('登录 Codex')));

  const formatted = formatDelegatedTaskFailureBody({
    rawError: codexErr,
    agentId: 'codex',
    executorId: 'agent:codex',
    transport: 'cli',
    botName: '长期任务 Codex'
  });
  assert.match(formatted.text, /401/);
  assert.match(formatted.text, /建议处理：/);
  assert.match(formatted.text, /codex login/);
  assert.match(formatted.text, /原始错误：/);
  const secondPass = formatDelegatedTaskFailureBody({
    rawError: formatted.text,
    agentId: 'codex',
    transport: 'cli'
  });
  assert.equal(secondPass.text, formatted.text, 'formatDelegatedTaskFailureBody must be idempotent');

  for (const [id, expectedCmd] of [
    ['claude', AGENT_LOGIN_HINTS.claude.loginCommand],
    ['gemini', AGENT_LOGIN_HINTS.gemini.loginCommand],
    ['kimi', AGENT_LOGIN_HINTS.kimi.loginCommand],
    ['opencode', AGENT_LOGIN_HINTS.opencode.loginCommand]
  ]) {
    const d = diagnoseAgentFailure({ error: 'HTTP 401 Unauthorized', agentId: id, transport: 'cli' });
    assert.equal(d.category, 'auth_401');
    assert.equal(d.code, 'AGENT_AUTH_REQUIRED');
    assert.equal(d.loginCommand, expectedCmd);
    assert.equal(d.supportsCodexLogin, false);
  }

  const dQuota = diagnoseAgentFailure({ error: 'HTTP 429 Too Many Requests: insufficient_quota', agentId: 'codex' });
  assert.equal(dQuota.category, 'quota_429');
  assert.equal(dQuota.code, 'QUOTA_OR_RATE_LIMIT');

  const dMissing = diagnoseAgentFailure({ error: 'spawn ENOENT', agentId: 'claude' });
  assert.equal(dMissing.category, 'binary_missing');
  assert.equal(dMissing.code, 'BOT_EXECUTOR_UNAVAILABLE');
  assert.equal(dMissing.installCommand, AGENT_LOGIN_HINTS.claude.installCommand);

  const dNet = diagnoseAgentFailure({ error: 'connect ECONNREFUSED 127.0.0.1:443', agentId: 'gemini' });
  assert.equal(dNet.category, 'network_timeout');
  assert.equal(dNet.code, 'UPSTREAM_UNAVAILABLE');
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
  const bots = [harvisBot, workerBot];
  const smartCalls = [];
  const copied = [];
  const events = [];
  const input = { value: '', focus: () => events.push('focus'), dispatchEvent: e => events.push(e.type) };

  const context = vm.createContext({
    Event,
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    tr: zh => zh,
    botHasAgent: bot => Boolean(bot && (bot.agent || String(bot.executorBinding?.executorId || '').startsWith('agent:'))),
    botById: id => bots.find(b => b.id === id) || null,
    activeBot: () => harvisBot,
    $: selector => selector === '#chat-input' ? input : null,
    personalComposerKey: id => id,
    personalComposer: { ready: id => id === harvisBot.id },
    toast: () => {},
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
    extractHtmlFunctionSource(html, 'smartRouteDiagnoseErrorText'),
    extractHtmlFunctionSource(html, 'executorReviewNeeded'),
    extractHtmlFunctionSource(html, 'smartRouteBlocksReplay'),
    extractHtmlFunctionSource(html, 'isHostChatFailureId'),
    extractHtmlFunctionSource(html, 'findPrecedingUserPrompt'),
    extractHtmlFunctionSource(html, 'renderSmartRouteErrorBar'),
    extractHtmlFunctionSource(html, 'prefillRecoveryPrompt'),
    extractHtmlFunctionSource(html, 'bindSmartRouteMessageActions')
  ].join('\n'), context);

  // 1. Direct Codex CLI bot recognition
  assert.equal(context.isCodexAppServerBot(workerBot), false);
  assert.equal(context.isCodexBot(workerBot), true);

  // 2. Delegated task failure remediation HTML
  const diag = context.smartRouteDiagnoseErrorText('401 Unauthorized: Missing bearer', 'AGENT_AUTH_REQUIRED', '');
  assert.equal(diag.kind, 'auth_invalid');
  const bar = context.renderSmartRouteErrorBar(harvisBot, diag, true, 1, {
    targetBot: workerBot,
    isDelegatedTask: true,
    loginCommand: 'codex login'
  });
  assert.match(bar, /执行 Bot：长期任务 Codex/);
  assert.match(bar, /data-codex-remedy="accept-recommended-home"/);
  assert.match(bar, /data-codex-remedy="login"/);
  assert.match(bar, /data-codex-remedy="link-auth"/);
  assert.match(bar, /data-smart-route-action="copy-login-cmd"/);
  assert.match(bar, /data-smart-route-action="edit-request"/);
  assert.match(bar, /data-action="switch-codex-home"/);
  assert.doesNotMatch(bar, /dual-auto-retry|dsh-backstop-retry|dismiss-error/);

  // 3. Binding actions routes accept-recommended-home to workerBot and copy-login-cmd to clipboard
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
  const fakeNode = {
    dataset: { taskRemediationBot: workerBot.id },
    querySelectorAll: sel => sel === '[data-codex-remedy]' ? [acceptBtn] : (sel === '[data-smart-route-action]' ? [copyLoginBtn] : [])
  };
  context.bindSmartRouteMessageActions(fakeNode, harvisBot, 1, harvisBot.messages[1]);
  await acceptBtn.click();
  assert.equal(smartCalls.length, 1);
  assert.equal(smartCalls[0].botId, 'bot_codex_cli');
  assert.equal(input.value, '让 codex 写一个 贪吃蛇');
  copyLoginBtn.click();
  assert.deepEqual(copied, ['codex login']);
});
