#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const hiddenLengthOnly = process.env.SMART_ROUTE_LENGTH_ONLY === '1';
const dropOutputLimitEvent = process.env.SMART_ROUTE_DROP_LIMIT_EVENT === '1';
assert.ok(!dropOutputLimitEvent || hiddenLengthOnly);
const appSource = process.env.SMART_ROUTE_E2E_ASAR ? path.resolve(process.env.SMART_ROUTE_E2E_ASAR) : root;
assert.ok(appSource === root || (hiddenLengthOnly && fs.statSync(appSource).isFile() && appSource.endsWith('.asar')));
const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-smart-route-e2e-')));
const userData = path.join(tmpBase, 'data');
const userHome = path.join(tmpBase, 'home');
const binDir = path.join(tmpBase, 'bin');
const evidenceDir = path.resolve(process.env.SMART_ROUTE_E2E_OUT || path.join(root, '..', 'evidence', 'smart-route-e2e'));
fs.mkdirSync(evidenceDir, { recursive: true });
fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true, mode: 0o700 }); // Intentionally NO auth.json -> 401!
fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

const hiddenEntry = path.join(tmpBase, 'hidden-route-entry.cjs');
fs.writeFileSync(hiddenEntry, `
  const { app, BrowserWindow } = require('electron');
  if (process.env.OPENBOT_USERDATA !== ${JSON.stringify(userData)}) throw Error('Hidden runner requires the owned profile');
  app.setActivationPolicy('prohibited');
  BrowserWindow.prototype.show = function () {};
  BrowserWindow.prototype.showInactive = function () {};
  BrowserWindow.prototype.focus = function () {};
  globalThis.droppedOutputLimitEvents = 0;
  if (${dropOutputLimitEvent}) app.on('web-contents-created', (_event, contents) => {
    const send = contents.send.bind(contents);
    contents.send = (channel, ...args) => {
      if (channel === 'llm:error' && args[0]?.code === 'MODEL_OUTPUT_LIMIT' && args[0].settledOutcome === 'failed') {
        globalThis.droppedOutputLimitEvents++;
        return;
      }
      return send(channel, ...args);
    };
  });
  require(${JSON.stringify(path.join(appSource, 'main.js'))});
`);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(60);
  }
  throw new Error('Timeout waiting for: ' + label);
}

// Create a mock `codex` binary that honors CODEX_HOME/cwd auth.json dynamically (401 when absent, ready when present)
const codexStub = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.163.0-fixture'); process.exit(0); }
const codexHome = process.env.CODEX_HOME || process.cwd();
const hasAuth = () => fs.existsSync(path.join(codexHome, 'auth.json'));
const emit = v => process.stdout.write(JSON.stringify(v) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') return emit({ id: m.id, result: { userAgent: 'Codex Desktop/0.163.0' } });
  if (m.method === 'account/read') {
    if (hasAuth()) {
      return emit({ id: m.id, result: { account: { type: 'chatgpt', email: 'test@example.com', planType: 'pro' }, requiresOpenaiAuth: true } });
    }
    return emit({ id: m.id, error: { code: -32001, message: 'HTTP 401 Unauthorized' } });
  }
  if (m.method === 'account/rateLimits/read') {
    if (hasAuth()) {
      return emit({ id: m.id, result: { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 10, windowDurationMins: 300 } } } });
    }
    return emit({ id: m.id, error: { code: -32001, message: 'HTTP 401 Unauthorized' } });
  }
  if (m.method === 'model/list') return emit({ id: m.id, result: { data: [] } });
  if (m.method === 'thread/start') {
    return emit({ id: m.id, result: { thread: { id: 't1', cwd: m.params?.cwd || process.cwd() }, cwd: m.params?.cwd || process.cwd(), model: 'gpt-5', modelProvider: 'openai', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false } } });
  }
  if (m.method === 'turn/start') {
    emit({ id: m.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
    if (hasAuth()) {
      emit({ method: 'item/agentMessage/delta', params: { threadId: 't1', turnId: 'turn-1', itemId: 'item-1', delta: 'CODEX_HOME_READY_OK' } });
      emit({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
    } else {
      emit({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'failed', items: [], error: { message: 'Missing bearer authentication', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } } } });
    }
    return;
  }
  if (m.id != null) emit({ id: m.id, result: {} });
});
`;
fs.writeFileSync(path.join(binDir, 'codex'), codexStub, { mode: 0o700 });

// Installed CLI available for diagnosis only. No real account or request.
fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho "Claude Code 2.1.0-fixture"\n', { mode: 0o700 });

// Seed isolated Kimi subscription with stale default_model + mock kimi & magpie CLIs for R15
fs.mkdirSync(path.join(userHome, '.kimi-code', 'credentials'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(userHome, '.kimi-code', 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'mock-kimi-sub-token' }), { mode: 0o600 });
fs.writeFileSync(path.join(userHome, '.kimi-code', 'config.toml'), [
  'default_model = "magpie/codex/removed-model"',
  '[providers."managed:kimi-code"]',
  'type = "kimi"',
  '[models."kimi-code/kimi-for-coding"]',
  'provider = "managed:kimi-code"'
].join('\n'), { mode: 0o600 });

const kimiStub = `#!${process.execPath}
'use strict';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('kimi 1.9.0-fixture'); process.exit(0); }
if (args[0] === 'login') { console.log('Open https://auth.kimi.example/login?user_code=KIMI-9999'); process.exit(0); }
console.log('ok');
`;
fs.writeFileSync(path.join(binDir, 'kimi'), kimiStub, { mode: 0o700 });

const magpieStateFile = path.join(tmpBase, 'magpie-providers.json');
fs.writeFileSync(magpieStateFile, JSON.stringify({ providers: [] }), { mode: 0o600 });
const magpieStub = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(magpieStateFile)};
const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const write = d => fs.writeFileSync(stateFile, JSON.stringify(d));
if (args[0] === '--version') { console.log('magpie 0.7.2-fixture'); process.exit(0); }
if (args[0] === 'providers') {
  const st = read();
  for (const p of st.providers) console.log('  Provider  ' + p.id + '  api.example.com  ● active');
  process.exit(0);
}
if (args[0] === 'provider' && args[1] === 'add') {
  const st = read();
  const idArg = args.find(a => a.startsWith('id='));
  const id = idArg ? idArg.slice(3) : 'custom';
  if (!st.providers.some(p => p.id === id)) st.providers.push({ id, added: true });
  write(st);
  console.log('added ' + id);
  process.exit(0);
}
if (args[0] === 'provider' && args[1] === 'key') {
  console.log('updated ' + args[2]);
  process.exit(0);
}
if (args[0] === 'accounts' && args[1] === '--json') {
  console.log(JSON.stringify([{ agent: 'codex', user: 'e2e@example.com', plan: 'pro', active: true }]));
  process.exit(0);
}
console.log('ok');
`;
fs.writeFileSync(path.join(binDir, 'magpie'), magpieStub, { mode: 0o700 });

(async () => {
  let chatHits = 0, apiAuthFailures = 0;
  const chatModelsSeen = [];
  const truncatedRequests = [];
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'group/omini-auto' }, { id: 'deepseek-flash' }] }));
      return;
    }
    if (req.url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        chatHits += 1;
        let parsed = {};
        try { parsed = JSON.parse(body); } catch {}
        const model = parsed.model || 'deepseek-flash';
        if (model === 'fixture-expired-model') {
          apiAuthFailures++;
          res.writeHead(401, { 'content-type':'application/json' });
          res.end(JSON.stringify({error:{message:'Invalid API key (HTTP 401)',type:'authentication_error'}}));
          return;
        }
        if (req.headers.authorization === 'Bearer quota-429-key' || model === 'quota-exhausted-model') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Too Many Requests: insufficient_quota', type: 'rate_limit_error' } }));
          return;
        }
        chatModelsSeen.push(model);
        const lastUser = (parsed.messages || []).filter(m => m.role === 'user').pop()?.content || '';
        if (lastUser === '输出长度回归夹具') {
          truncatedRequests.push({ model, maxTokens: parsed.max_tokens, stream: parsed.stream === true, toolCount: parsed.tools?.length || 0 });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              message: { role: 'assistant', tool_calls: [{ id: 'truncated-call', type: 'function', function: { name: 'files_write', arguments: '{' } }] },
              finish_reason: 'length'
            }]
          }));
          return;
        }
        const replyText = `SMART_RESCUED_OK [${model}] :: ${lastUser}`;
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyText } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl_' + chatHits,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  fs.writeFileSync(path.join(userData, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });
  fs.writeFileSync(path.join(userData, 'openbot-custom-providers-v1.json'), JSON.stringify({
    providers: [{
      id: 'magpie',
      name: 'Omini Local Router',
      baseUrl,
      apiKey: 'omini-local-key',
      models: [{ id: 'group/omini-auto' }, { id: 'deepseek-flash' }]
    }]
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    apiKey: 'dsh-local-key',
    baseUrl,
    model: 'deepseek-flash',
    profiles: [
      { id: 'deepseek', name: 'DeepSeek DSH', baseUrl, apiKey: 'dsh-local-key', model: 'deepseek-flash' },
      { id: 'quota_prof', name: '限流配额测试', baseUrl, apiKey: 'quota-429-key', model: 'quota-exhausted-model' },
      { id: 'no_key_prof', name: '未配置 Key 测试', baseUrl, apiKey: '', model: 'fixed-missing-model' }
    ]
  }), { mode: 0o600 });

  fs.writeFileSync(path.join(userData, 'bots.json'), JSON.stringify({
    version: 3,
    primaryBotId: 'bot_dsh_main',
    activeId: hiddenLengthOnly ? 'bot_auto_length' : 'bot_codex_111',
    bots: [
      {
        id: 'bot_auto_length', name: 'Auto 回复长度验收', color: '#5b8cff', avatar: 'orbit',
        harness: 'dsh', model: 'auto', toolsEnabled: false,
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'auto', revision: 1, generation: 1 },
        routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true },
        executorState: { status: 'idle' }, messages: []
      },
      {
        id: 'bot_dsh_main',
        name: 'DSH 主脑',
        color: '#5b8cff',
        avatar: 'orbit',
        persona: '负责全局统筹规划与兜底。',
        harness: 'dsh',
        model: 'deepseek-flash',
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 1, generation: 1 },
        executorState: { status: 'idle' },
        messages: []
      },
      {
        id: 'bot_codex_111',
        name: '111自媒体主编',
        color: '#ec4899',
        avatar: 'berry',
        persona: '负责小红书爆款选题与视频脚本。',
        skills: [{ id: 'sk_wemedia', name: '爆款标题库', content: '使用痛点+反差结构' }],
        harness: '',
        model: 'codex',
        agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '' },
        executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeMode: 'default', revision: 1, generation: 1 },
        executorState: { status: 'idle' },
        messages: [
          { id: 'm_u1', role: 'user', text: '年后选题规划', ts: 1000 },
          { id: 'm_e1', role: 'error', error: true, text: '调用失败：CODEX_TURN_FAILED: 当前 Codex Home 未登录或登录已失效 (HTTP 401)。', ts: 1001 }
        ]
      },
      {
        id: 'bot_api_401', name: '授权过期的测试连接', avatar: 'bolt', color: '#516eb0',
        model: 'fixture-expired-model', harness: 'dsh', toolsEnabled: true,
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'fixture-expired-model', revision: 1, generation: 1 },
        routingPolicy: { harnessMode: 'fixed', modelMode: 'fixed', fallbackEnabled: true, allowedProviderIds: ['magpie'] },
        executorState: { status: 'idle' },
        messages: [
          { id: 'api_q', role: 'user', text: '上次测试', ts: 1000 },
          { id: 'api_e', role: 'error', error: true, text: '调用失败：原连接的 API 授权已过期 (HTTP 401)。', ts: 1001 }
        ]
      },
      {
        id: 'bot_ops_unknown',
        name: '平台运维 Bot',
        color: '#0ea5a4',
        avatar: 'bolt',
        persona: '负责服务器巡检与部署验收。',
        harness: 'dsh',
        model: 'deepseek-flash',
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 2, generation: 1 },
        executorState: {
          status: 'unknown',
          runId: 'stale_zero_effect',
          dispatch: {
            schema: 1,
            attemptId: 'dispatch_stale_zero_effect:1',
            state: 'not-sent',
            boundary: 'before-business-write',
            evidenceRef: 'fixture:pre-write',
            notSentEvidence: {
              trusted: true,
              adapterId: 'dsh',
              evidenceRef: 'fixture:pre-write',
              attemptPersisted: true,
              persistedBeforeBusinessBytes: true,
              boundary: 'before-business-write',
              businessBytesWritten: false,
              partialWrite: false,
              backpressure: false,
              writeThrew: false,
              firstAck: 'not-started',
              modelRequestCount: 0,
              toolEffectCount: 0,
              pluginEffectCount: 0,
              sideEffectHooksEntered: false
            },
            modelCalls: 0,
            toolCalls: 0,
            pluginCalls: 0
          }
        },
        messages: []
      },
      {
        id: 'bot_ops_unknown_locked',
        name: '待核实锁定 Bot',
        color: '#f59e0b',
        avatar: 'shield',
        persona: '用于验证缺乏未发送证据的未知状态必须保持锁定。',
        harness: 'dsh',
        model: 'deepseek-flash',
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 2, generation: 1 },
        executorState: { status: 'unknown', runId: 'stale_unverified', dispatch: {} },
        messages: []
      },
      {
        id: 'bot_claude_local', name: '墨墨 · Claude', avatar: 'orbit', color: '#566abb',
        harness: '', model: '',
        agent: { id: 'claude', name: 'Claude Code', transport: 'cli' },
        executorBinding: { schema: 1, executorId: 'agent:claude', transport: 'cli', model: '', revision: 1, generation: 1 },
        executorState: { status: 'idle' },
        messages: [{ id: 'cl_error', role: 'error', error: true, text: 'Claude Code 登录已失效 (HTTP 401)', ts: 1000 }]
      },
      {
        id: 'bot_kimi_sub',
        name: 'Kimi 订阅助手',
        color: '#8b5cf6',
        avatar: 'orbit',
        persona: '使用本机 Kimi CLI 订阅执行。',
        harness: '',
        model: '',
        agent: { id: 'kimi', name: 'Kimi', transport: 'cli' },
        executorBinding: { schema: 1, executorId: 'agent:kimi', transport: 'cli', model: '', revision: 1, generation: 1 },
        executorState: { status: 'idle' },
        messages: []
      }
    ]
  }, null, 2), { mode: 0o600 });

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_|CODEX_|OPENAI_)/.test(k) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(k)) delete env[k];
  }
  Object.assign(env, {
    OPENBOT_USERDATA: userData,
    OPENBOT_CODEX_APP_SERVER_BIN: path.join(binDir, 'codex'),
    OPENBOT_CLAUDE_BIN: path.join(binDir, 'claude'),
    OPENBOT_KIMI_BIN: path.join(binDir, 'kimi'),
    OPENBOT_MAGPIE_BIN: path.join(binDir, 'magpie'),
    OPENBOT_CLI_HOME: userHome,
    OPENBOT_STARTUP_SPLASH_DELAY_MS: '5000',
    OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
    OPENBOT_CODEX_HISTORY_SOURCES: '[]',
    OPENBOT_AGENT_HISTORY_SOURCES: '[]',
    HOME: userHome,
    PATH: binDir + path.delimiter + '/usr/bin:/bin'
  });

  const pageErrors = [];
  const stderrChunks = [];
  const app = await _electron.launch({ executablePath: require('electron'), args: [hiddenEntry, '--use-mock-keychain'], cwd: root, env, timeout: 45000 });
  app.process().stderr?.on('data', d => stderrChunks.push(d.toString()));
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
    const rendererPath = path.join(appSource, 'renderer/index.html');
    let page = null;
    for (let i = 0; i < 160 && !page; i++) {
      page = app.windows().find(w => {
        try { const u = new URL(w.url()); return u.protocol === 'file:' && decodeURIComponent(u.pathname) === rendererPath; }
        catch { return false; }
      });
      if (!page) await sleep(200);
    }
    if (!page) throw new Error('Main window did not open. stderr:\n' + stderrChunks.join(''));
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 25000 });
    const candidateWindow = await app.browserWindow(page);
    assert.equal(await candidateWindow.evaluate(win => win.isVisible()), false);
    await candidateWindow.evaluate(win => win.setSize(1400, 900));

    if (hiddenLengthOnly) {
      const input = page.locator('#chat-input');
      await until(() => page.evaluate(() => window.activeBot()?.id === 'bot_auto_length'), 'Auto length fixture selected');
      await input.fill('输出长度回归夹具');
      await page.locator('#btn-send').click();
      const limitCard = page.locator('.msg.error').filter({ has: page.locator('[data-diag-kind="output_limit"]') });
      try {
        await limitCard.waitFor({ state: 'visible', timeout: 45000 });
      } catch (error) {
        console.error('Auto length fixture:', { chatHits, chatModelsSeen, truncatedRequests, pageErrors, stderr: stderrChunks.join('').slice(-3500),
          messages: await page.locator('#messages').innerText(),
          executor: await page.evaluate(() => window.grokbot.inspectExecutor('bot_auto_length')) });
        throw error;
      }
      assert.match(await limitCard.innerText(), /回复达到长度上限/);
      assert.doesNotMatch(await limitCard.innerText(), /网络|网关|暂不可达|上一轮结果待核查/);
      assert.doesNotMatch(await page.locator('#companion-bar').innerText(), /执行失败|这一步没完成/);
      assert.equal(await limitCard.locator('.msg-guidance-detail div').isVisible(), false);
      assert.equal(await page.locator('#executor-review-open').isVisible(), false);
      assert.equal(truncatedRequests.length, 1, 'Truncation must not replay the original request automatically');
      assert.equal(truncatedRequests[0].model, 'group/omini-auto');
      assert.equal(truncatedRequests[0].maxTokens, 4096);
      assert.equal(truncatedRequests[0].stream, false);
      assert.ok(truncatedRequests[0].toolCount > 0, 'The fixture must exercise the DSH tool response path');
      const afterTruncation = await until(() => page.evaluate(async () => {
        const executor = await window.grokbot.inspectExecutor('bot_auto_length');
        const state = await window.grokbot.loadState();
        const errors = state.bots.find(bot => bot.id === 'bot_auto_length').messages.filter(message => message.role === 'error');
        return errors.length ? { status: executor.state.status, errorCode: errors[0].errorCode,
          errorCount: errors.length, hostSaved: errors[0].kind === 'executor-failure' &&
            errors[0].id === 'msg_executor_failure_' + executor.state.runId } : null;
      }), 'typed chat error durably saved by the host');
      assert.deepEqual(afterTruncation, { status: 'idle', errorCode: 'MODEL_OUTPUT_LIMIT', errorCount: 1, hostSaved: true });
      assert.equal(await limitCard.count(), 1);
      assert.equal(await limitCard.locator('[data-smart-route-action="dismiss-error"]').count(), 0);
      const droppedLimitEvents = await app.evaluate(() => globalThis.droppedOutputLimitEvents);
      assert.equal(droppedLimitEvents, dropOutputLimitEvent ? 1 : 0);
      await page.screenshot({ path: path.join(evidenceDir, 'auto-output-length.png') });
      await limitCard.locator('[data-smart-route-action="edit-request"]').click();
      assert.equal(await input.inputValue(), '输出长度回归夹具');
      await input.fill('缩短请求后发送');
      await page.locator('#btn-send').click();
      const replyBody = page.locator('.msg.bot:not(.streaming) .msg-body', { hasText: '缩短请求后发送' });
      await replyBody.waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(await page.locator('.msg.bot .msg-body', { hasText: '缩短请求后发送' }).count(), 1);
      assert.equal(await page.locator('#executor-review-open').isVisible(), false);
      const changedRoute = await page.evaluate(async () => {
        const result = await window.grokbot.smartRouteAction({ action: 'apply-route', botId: 'bot_auto_length', routeKind: 'dsh-backstop' });
        return { ok: result && result.ok, code: result && result.code };
      });
      assert.equal(changedRoute.ok, true, JSON.stringify(changedRoute));
      assert.equal(await candidateWindow.evaluate(win => win.isVisible()), false);
      assert.deepEqual(pageErrors, []);
      fs.writeFileSync(path.join(evidenceDir, 'auto-output-length.json'), JSON.stringify({
        request: truncatedRequests[0], afterTruncation, droppedLimitEvents, continued: true, changedRoute: true
      }, null, 2));
      console.log('PASS: Auto output limit is calm and nonblocking, keeps its typed cause, and accepts an edited follow-up');
      return;
    }

    // 1. Verify historical 401 guidance, optional technical details, and recovery actions.
    await page.locator('.msg.error[data-issue-severity="guidance"] .msg-smart-route-bar').waitFor({ state: 'visible' });
    const authDetails = page.locator('.msg.error[data-issue-severity="guidance"] .msg-guidance-detail');
    assert.equal(await authDetails.locator('div').isVisible(), false);
    await authDetails.locator('summary').click();
    await authDetails.locator('div').waitFor({ state: 'visible' });
    const moreRecovery=page.locator('.msg.error[data-issue-severity="guidance"] .msg-recovery-more > summary');
    assert.equal(await page.locator('.msg.error .msg-smart-route-bar button:visible').count(),1);
    await moreRecovery.click();
    await page.locator('.msg.error[data-issue-severity="guidance"] [data-smart-route-action="dismiss-error"]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const card = document.querySelector('.msg.error[data-issue-severity="guidance"]');
      if (!card || !card.isConnected) return false;
      const bar = card.querySelector('.msg-smart-route-bar');
      const detail = card.querySelector('.msg-body.msg-guidance-detail');
      if (!bar || !detail) return false;
      const br = bar.getBoundingClientRect();
      const dr = detail.getBoundingClientRect();
      return br.height > 0 && dr.height > 0 && br.top < dr.top;
    });
    const causeText = await page.locator('.msg.error .msg-smart-route-cause').textContent();
    assert.match(causeText, /Codex 需要登录|Sign in to Codex/);
    const accountHead = page.locator('.msg.error .msg-smart-route-head');
    assert.equal(await accountHead.getAttribute('data-fault-owner'),'external','401 still identifies the external account');
    assert.doesNotMatch(await accountHead.innerText(), /Studio 本机正常|Studio OK/,'A 401 is not a health check');
    assert.match(await accountHead.innerText(),/不会自动转发|forwarded automatically/);
    const pass1VisualCheck = await page.evaluate(() => {
      const card = document.querySelector('.msg.error[data-issue-severity="guidance"]');
      if (!card) return null;
      const severity = card.getAttribute('data-issue-severity');
      const bar = card.querySelector('.msg-smart-route-bar');
      const detail = card.querySelector('.msg-body.msg-guidance-detail');
      const cause = card.querySelector('.msg-smart-route-cause[data-kind="auth_invalid"]');
      const barRect = bar ? bar.getBoundingClientRect() : null;
      const detailRect = detail ? detail.getBoundingClientRect() : null;
      const isCrimson = (rgb) => {
        const m = String(rgb || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return false;
        const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
        return r > 140 && g < 75 && b < 75;
      };
      const csCard = getComputedStyle(card);
      const csCause = cause ? getComputedStyle(cause) : null;
      const csDetail = detail ? getComputedStyle(detail) : null;
      return {
        severity,
        barTop: barRect ? barRect.top : null,
        detailTop: detailRect ? detailRect.top : null,
        barAboveDetail: Boolean(barRect && detailRect && barRect.height > 0 && detailRect.height > 0 && barRect.top < detailRect.top),
        detailVisible: Boolean(detail && detail.textContent.includes('CODEX_TURN_FAILED')),
        cardRed: isCrimson(csCard.color) || isCrimson(csCard.borderTopColor) || isCrimson(csCard.borderLeftColor) || isCrimson(csCard.backgroundColor),
        causeRed: Boolean(csCause && (isCrimson(csCause.color) || isCrimson(csCause.backgroundColor))),
        detailRed: Boolean(csDetail && isCrimson(csDetail.color)),
        hasLoginBtn: Boolean(card.querySelector('[data-codex-remedy="login"]')),
        hasLinkBtn: Boolean(card.querySelector('[data-codex-remedy="link-auth"]')),
        hasSwitchBtn: Boolean(card.querySelector('[data-action="switch-codex-home"]'))
      };
    });
    assert.ok(pass1VisualCheck, 'Guidance card must exist in DOM');
    assert.equal(pass1VisualCheck.severity, 'guidance', JSON.stringify(pass1VisualCheck));
    assert.equal(pass1VisualCheck.barAboveDetail, true, JSON.stringify(pass1VisualCheck));
    assert.equal(pass1VisualCheck.detailVisible, true);
    assert.equal(pass1VisualCheck.cardRed, false, 'Guidance card must have zero red color/border/bg');
    assert.equal(pass1VisualCheck.causeRed, false, 'Guidance auth_invalid badge must have zero red color/bg');
    assert.equal(pass1VisualCheck.detailRed, false, 'Guidance footnote detail must have zero red color');
    assert.equal(pass1VisualCheck.hasLoginBtn, true);
    assert.equal(pass1VisualCheck.hasLinkBtn, true);
    assert.equal(pass1VisualCheck.hasSwitchBtn, true);
    await authDetails.locator('summary').click();
    await moreRecovery.click();
    await page.screenshot({ path: path.join(evidenceDir, '01-error-401-smart-route-bar.png') });
    console.log('PASS 1: Historical 401 shows one Codex action with more remedies, a dismissal and technical details');

    // 2a. The new Codex account contract pins the provider. A sign-in
    // failure must not move this conversation to a different API.
    const hitsBeforeCodex = chatHits;
    await page.locator('#chat-input').fill('请验证当前 Codex 登录');
    await page.locator('#btn-send').click();
    const pinned = await until(async () => page.evaluate(async () => {
      const b = (await window.grokbot.loadState()).bots.find(x => x.id === 'bot_codex_111');
      const last = b.messages.at(-1);
      return last?.errorCode==='CODEX_TURN_FAILED' && last.errorSourceMessageId &&
        b.messages.some(m => m.id===last.errorSourceMessageId && m.text==='请验证当前 Codex 登录') &&
        b.executorState.status==='idle' ? b : null;
    }), 'Pinned Codex Home reports its failure without switching providers', 10000);
    assert.equal(pinned.executorBinding.executorId,'agent:codex');
    assert.equal(pinned.executorBinding.codexHomeMode,'default');
    assert.match(pinned.messages.at(-1).text,/401/);
    assert(!pinned.messages.some(m => m.routeFallback));
    assert.equal(chatHits,hitsBeforeCodex);
    const currentError=page.locator('#messages .msg.error').last();
    await currentError.locator('[data-codex-remedy="login"]').waitFor({state:'visible'});
    await page.screenshot({path:path.join(evidenceDir,'02a-pinned-codex-sign-in.png')});
    console.log('PASS 2a: Codex authentication stayed on the chosen account and offered sign-in');

    // 2b. Exercise the full pre-effect 401 relay on an eligible connection
    // and require the original provenance, single completion and cleanup.
    await page.locator('#bot-list .bot-item[data-id="bot_api_401"] .bot-select').click();
    await until(() => page.evaluate(() => window.activeBot()?.id==='bot_api_401'), 'Selected API 401 fixture');
    await page.locator('#messages .msg.error').waitFor({state:'visible'});
    await page.locator('#chat-input').fill('测试智能续答与自动清理旧报错');
    await page.locator('#btn-send').click();
    try {
      await until(async () => {
        const st = await page.evaluate(() => window.grokbot.loadState());
        const b = st.bots.find(x => x.id === 'bot_api_401');
        return b.messages.some(m => m.role === 'bot' && m.text.includes('SMART_RESCUED_OK') && m.routeFallback);
      }, 'Eligible API 401 turn automatically completed via Omini/DSH relay', 10000);
      assert.equal(apiAuthFailures,1);
      assert.equal(chatHits-hitsBeforeCodex,2,'One failed API request and one approved fallback');
    } catch (err) {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const sr = await page.evaluate(() => window.grokbot.smartRouteAction({ action: 'status', botId: 'bot_api_401' }));
      console.error('DEBUG bot_api_401:', JSON.stringify(st.bots.find(x => x.id === 'bot_api_401'), null, 2));
      console.error('DEBUG smartRoute status:', JSON.stringify(sr, null, 2));
      const domMsgs = await page.locator('#messages').innerText();
      console.error('DEBUG #messages innerText:\n' + domMsgs);
      console.error('DEBUG stderrChunks:\n' + stderrChunks.join(''));
      console.error('DEBUG chatHits:', chatHits, 'pageErrors:', pageErrors);
      throw err;
    }
    await until(async () => (await page.locator('#messages .msg.error').count()) === 0, 'Stale 401 error bubble automatically cleared once subsequent reply succeeded');
    await page.locator('#messages .msg.bot .meta[data-route-completed="dsh"]').waitFor({ state: 'visible' });
    const fbMetaLoc = page.locator('#messages .msg.bot .meta[data-route-completed="dsh"]');
    const fbMetaText = await fbMetaLoc.textContent();
    assert.match(fbMetaText, /by dsh complete ·/);
    assert.match(fbMetaText, /仅提供文字建议 · 未执行文件或命令操作/);
    assert.equal(await fbMetaLoc.getAttribute('data-completion-status'), 'advisory-unexecuted');
    assert.equal(await page.locator('.msg-route-fallback-bar').count(), 0, 'No loud fallback banner in message stream');
    const allMessagesText = await page.locator('#messages').innerText();
    assert.doesNotMatch(allMessagesText, /兜底/, 'Zero developer/jargon "兜底" copy in message stream');
    await page.screenshot({ path: path.join(evidenceDir, '02-auto-rescued-provenance-bar.png') });
    console.log('PASS 2b: Eligible API 401 turn completed via smart relay with subtle "by dsh complete ·" caption & auto-cleared stale error');

    // 3. Test Health Center 0-Token Quick Diagnose + 1-Click Hide Failed-Harness Bots + Unhide
    const hitsBeforeDiag = chatHits;
    await page.locator('#btn-rail-health').click();
    await page.locator('#ob-health-dialog:not([hidden])').waitFor({ state: 'visible' });
    await page.locator('#ob-health-quick-diagnose').click();
    await until(async () => (await page.locator('#ob-health-dialog .ob-health-quickdiag').count()) >= 1, 'Quick diagnose renders per-bot badges');
    assert.equal(chatHits, hitsBeforeDiag, '0-token quick diagnose must make zero LLM chat requests');
    const claudeCard = page.locator('#ob-health-dialog .ob-health-card[data-bot-id="bot_claude_local"]');
    const claudeConnect = claudeCard.getByRole('button', { name: '管理 Claude 连接', exact: true });
    await claudeConnect.waitFor({state:'visible'});
    assert.equal(await claudeCard.locator('.ob-health-repair-btn').count(), 0);
    await claudeConnect.click();
    const claudeDialog = page.locator('dialog.ob-claude-repair[open]');
    await claudeDialog.waitFor({state:'visible'});
    assert.equal(await claudeDialog.getAttribute('data-bot-id'), 'bot_claude_local');
    await page.screenshot({ path: path.join(evidenceDir, '03-claude-connection.png') });
    await page.keyboard.press('Escape');
    await claudeDialog.waitFor({state:'hidden'});
    assert.equal(await claudeConnect.evaluate(el => document.activeElement === el),true);
    assert.equal(chatHits,hitsBeforeDiag,'Opening a connection manager sends no model requests');
    await page.screenshot({ path: path.join(evidenceDir, '03-health-center-quick-diagnose.png') });

    await page.locator('#ob-health-hide-failed-harness').click();
    await page.locator('#ob-health-unhide-bots').waitFor({ state: 'visible' });
    const hiddenAfterHide = await page.evaluate(() => window.__openbotGetHiddenBotCount());
    assert(hiddenAfterHide >= 1, 'Failed-harness Bot hidden from sidebar');
    await page.screenshot({ path: path.join(evidenceDir, '04-health-center-hidden-failed-harness.png') });

    await page.locator('#ob-health-unhide-bots').click();
    await until(async () => (await page.evaluate(() => window.__openbotGetHiddenBotCount())) === 0, 'Hidden Bots restored');
    await page.keyboard.press('Escape');
    console.log('PASS 3: Health Center 0-token quick diagnose, 1-click hide failed-Harness Bots, and restore work');

    // 4. Test verified zero-effect `unknown` Bot auto-unlock AND unverified `unknown` Bot stays locked
    await page.locator('#bot-list .bot-item[data-id="bot_ops_unknown"] .bot-select').click();
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === 'bot_ops_unknown',
      'Switched active Bot to bot_ops_unknown');
    const beforeUnlockHits = chatHits;
    await page.locator('#chat-input').fill('巡检恢复测试');
    await page.locator('#btn-send').click();
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const b = st.bots.find(x => x.id === 'bot_ops_unknown');
      return b.messages.some(m => m.role === 'bot' && m.text.includes('SMART_RESCUED_OK'));
    }, 'Zero-effect unknown Bot auto-unlocked and replied').catch(async err => {
      console.log('Unlock progress', await page.evaluate(async () => {
        const current = (await window.grokbot.loadState()).bots.find(b => b.id === 'bot_ops_unknown');
        return { active: window.activeBot?.()?.id === current.id, status: current.executorState.status,
          roles: current.messages.slice(-3).map(row => row.role), draft: !!document.querySelector('#chat-input').value };
      }), 'requests', chatHits - beforeUnlockHits);
      await page.screenshot({ path: path.join(evidenceDir, '04-unlock-failure.png') });
      throw err;
    });
    await page.locator('#messages .msg.bot .msg-body', { hasText: 'SMART_RESCUED_OK' }).waitFor({ state: 'visible', timeout: 10000 });

    const hitsBeforeLocked = chatHits;
    await page.locator('#bot-list .bot-item[data-id="bot_ops_unknown_locked"] .bot-select').click();
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === 'bot_ops_unknown_locked',
      'Switched active Bot to bot_ops_unknown_locked');
    await page.locator('#chat-input').fill('不可自动解锁测试');
    await page.locator('#btn-send').click();
    const lockedCard = page.locator('#messages .msg.error').filter({ has: page.locator('[data-diag-kind="outcome_unknown"]') });
    await lockedCard.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await lockedCard.locator('[data-smart-route-action*="retry"], [data-chat-action="retry"]').count(), 0);
    assert.doesNotMatch(await lockedCard.innerText(), /尚未产生外部改动|恢复并智能续答/);
    const reviewLink = page.locator('#executor-review-open');
    await reviewLink.waitFor({ state: 'visible' });
    await reviewLink.focus();
    await page.keyboard.press('Enter');
    await page.locator('.ob-executor-switch-review').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    const lockedSt = await page.evaluate(() => window.grokbot.loadState());
    const lockedBot = lockedSt.bots.find(x => x.id === 'bot_ops_unknown_locked');
    assert.equal(lockedBot.executorState.status, 'unknown', 'Unverified unknown Bot must stay locked');
    assert.equal(lockedBot.messages.some(m => m.role === 'bot' && m.text.includes('SMART_RESCUED_OK')), false, 'Unverified unknown Bot must not send or rescue');
    assert.equal(chatHits, hitsBeforeLocked, 'Unverified unknown Bot must make zero LLM chat requests');
    console.log('PASS 4: Verified pre-write unknown Bot auto-unlocked while unverified unknown Bot remained locked');

    // 5. Verify Composer bar stays clean (`#composer-smart-route-btn` hidden) & Auto-Relay switch lives in Settings -> General
    assert.equal(await page.locator('#composer-smart-route-btn').isHidden(), true, 'Bottom composer bar hides smart-route button');
    await page.locator('#btn-settings').click();
    await page.locator('#set-auto-relay-switch').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#set-auto-relay-switch').isChecked(), true, 'Auto-relay switch enabled by default in Settings');
    await page.screenshot({ path: path.join(evidenceDir, '05-settings-auto-relay-switch.png') });
    await page.locator('#set-back').click();
    await until(async () => await page.locator('#set-mask').evaluate(el => el.classList.contains('hidden')), 'Settings closed');
    console.log('PASS 5: Bottom composer stays clean while Auto-Relay switch is configurable in Settings');

    // Clone Role from `111自媒体主编` onto Dual-Auto DSH body
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === 'bot_codex_111');
      item?.querySelector('.bot-select')?.click();
    });
    await until(() => page.evaluate(() => window.activeBot()?.id === 'bot_codex_111'), 'Selected source Bot for clone');
    await page.locator('#btn-sidebar-create').click();
    await page.locator('#sidebar-create-menu [data-sidebar-create="clone-role"]').click();
    await page.locator('#modal-mask:not(.hidden)').waitFor({ state: 'visible' });
    await until(async () => !(await page.locator('#m-create').isDisabled()), 'Clone modal catalog ready');
    await page.locator('#m-harness-auto').check();
    await page.screenshot({ path: path.join(evidenceDir, '06-clone-role-dual-auto-modal.png') });
    await page.locator('#m-create').click();
    await until(async () => await page.locator('#modal-mask').evaluate(el => el.classList.contains('hidden')), 'Clone modal closed');

    const postCloneState = await page.evaluate(() => window.grokbot.loadState());
    const cloned = postCloneState.bots.find(b => b.clonedFrom?.botId === 'bot_codex_111');
    assert(cloned, 'Cloned role Bot created');
    assert.equal(cloned.harness, 'dsh');
    assert.equal(cloned.model, 'auto');
    assert.equal(cloned.skills.length, 1);
    assert.equal(cloned.persona, '负责小红书爆款选题与视频脚本。');
    console.log('PASS 6: Clone Role with New Body preserves persona, skills, and tags onto Dual-Auto DSH');

    // Dual-dimension sidebar grouping
    const harnessGroups = await page.evaluate(() => window.grokbot.smartRouteAction({ action: 'group-bots', dimension: 'harness' }));
    const roleGroups = await page.evaluate(() => window.grokbot.smartRouteAction({ action: 'group-bots', dimension: 'role' }));
    assert(harnessGroups.ok && harnessGroups.groups.length >= 3);
    assert(roleGroups.ok && roleGroups.groups.length >= 3);
    await page.locator('#btn-sidebar-create').click();
    await page.locator('[data-sidebar-create="group-by-harness"]').click();
    await page.locator('#bot-list', { hasText: 'Codex 智能体' }).waitFor({ state: 'visible', timeout: 10000 });
    await page.screenshot({ path: path.join(evidenceDir, '07-sidebar-grouped-by-harness.png') });
    console.log('PASS 7: Dual-dimension sidebar grouping (Harness vs Role) works cleanly');

    // 8. Test per-message Quick Copy + Add to Context + Share to Another Bot
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === 'bot_codex_111');
      item?.querySelector('.bot-select')?.click();
    });
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === 'bot_codex_111',
      'Selected bot_codex_111 for message actions', 10000);
    const firstUserBubble = page.locator('#messages .msg.user').first();
    await firstUserBubble.waitFor({ state: 'visible', timeout: 10000 });
    const moveToPrompt=async()=>{
      const panel=page.locator('#messages'),bounds=await panel.boundingBox();
      await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
      await page.mouse.wheel(0,-Math.max(480,bounds.height));
      await page.waitForFunction(()=>document.getElementById('messages').scrollTop<2);
      await firstUserBubble.hover();
      const hits=await firstUserBubble.evaluate(el=>[...el.querySelectorAll('[data-chat-action="add-to-context"],[data-chat-action="share-to-bot"]')].map(b=>{
        const rect=b.getBoundingClientRect(),p=document.getElementById('messages'),pr=p.getBoundingClientRect();
        const target=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
        return {visible:b.contains(target),hit:target?.className?.baseVal||String(target?.className||''),top:rect.top,bottom:rect.bottom,
          bounds:[pr.top,pr.bottom],scroll:p.scrollTop,bar:document.getElementById('companion-bar')?.getBoundingClientRect().bottom};
      }));
      assert(hits.length===2&&hits.every(x=>x.visible&&x.top>=x.bounds[0]-1&&x.bottom<=x.bounds[1]+1),JSON.stringify(hits));
    };
    await moveToPrompt();
    await firstUserBubble.locator('[data-chat-action="quick-copy"]').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(evidenceDir, '08-message-hover-copy-context-share.png') });
    await firstUserBubble.locator('[data-chat-action="add-to-context"]').click();
    await page.locator('#composer-imported-context-bar:not([hidden])').waitFor({ state: 'visible' });
    const ctxChipText = await page.locator('#composer-imported-context-bar').textContent();
    assert.match(ctxChipText, /年后选题规划/);
    await page.screenshot({ path: path.join(evidenceDir, '09-composer-attached-context-bar.png') });

    // Share message to `DSH 主脑` and import into its context
    await until(async () => (await page.locator('#messages .msg.user').first().isVisible()), 'User bubble visible before share', 5000);
    await moveToPrompt();
    await page.locator('#messages .msg.user').first().locator('[data-chat-action="share-to-bot"]').waitFor({ state: 'visible' });
    await page.locator('#messages .msg.user').first().locator('[data-chat-action="share-to-bot"]').click();
    await page.locator('#share-to-bot-mask:not(.hidden)').waitFor({ state: 'visible' });
    await page.locator('#share-bot-list [data-share-target-bot="bot_dsh_main"]').click();
    await page.screenshot({ path: path.join(evidenceDir, '10-share-to-bot-modal.png') });
    await page.locator('#share-bot-import-ctx').click();
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const mainBot = st.bots.find(x => x.id === 'bot_dsh_main');
      return st.activeId === 'bot_dsh_main' && Array.isArray(mainBot.importedContexts) && mainBot.importedContexts.length === 1;
    }, 'Shared excerpt imported into target Bot context and switched active Bot');

    // Send a message in `DSH 主脑` and verify GrokContext assembled the imported context into the real request!
    const sharedPrompt = '结合刚才分享过来的选题上下文给个大纲';
    const sharedRequests = [];
    const beforeShareHits = chatHits;
    server.on('request', (req) => {
      if (req.url.endsWith('/chat/completions')) {
        let b = '';
        req.on('data', c => { b += c; });
        req.on('end', () => {
          const messages = JSON.parse(b).messages || [];
          const user = messages.findLast(m => m.role === 'user');
          if (JSON.stringify(user?.content || '').includes(sharedPrompt)) sharedRequests.push(messages);
        });
      }
    });
    // Wait for the renderer as well as the persisted selection. An unrelated
    // background request must never satisfy or erase this assertion.
    await until(() => page.evaluate(() => window.activeBot()?.id === 'bot_dsh_main' &&
      document.getElementById('share-to-bot-mask').classList.contains('hidden')), 'Shared target composer is ready');
    await page.locator('#chat-input').fill(sharedPrompt);
    await page.locator('#btn-send').click();
    await until(() => sharedRequests.length, 'Target Bot requested a reply to the shared prompt').catch(async err => {
      console.log('Share progress', await page.evaluate(async () => {
        const main = (await window.grokbot.loadState()).bots.find(row => row.id === 'bot_dsh_main');
        return { active:window.activeBot()?.id === main.id, status:main.executorState.status,
          imported:main.importedContexts?.length, roles:main.messages.slice(-3).map(m => m.role),
          draft:!!document.querySelector('#chat-input').value };
      }), 'requests', chatHits - beforeShareHits);
      await page.screenshot({path:path.join(evidenceDir,'10-share-failure.png')});
      throw err;
    });
    assert.equal(sharedRequests.length, 1);
    assert.ok(sharedRequests[0].some(m => m.role === 'system' && String(m.content || '').includes('年后选题规划')),
      'Assembled LLM request includes the imported conversation context layer');
    console.log('PASS 8: Visible actions add context and share it with a Bot, verified in the loopback request');

    // 9. R11: Right-rail Bot Settings inline Login/Link + 1-click `link-auth` (`ln -s`) + 1-click `accept-recommended-home` -> safe composer prefill (no unconfirmed auto-resend)
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === 'bot_codex_111');
      item?.querySelector('.bot-select')?.click();
    });
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === 'bot_codex_111',
      'Selected bot_codex_111 for Bot Settings inline check');
    await revealInspector(page, '#cfg-codex-login');
    await page.locator('#cfg-codex-login').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('#cfg-codex-link-auth').waitFor({ state: 'visible', timeout: 10000 });

    const healthyCodexDir = path.join(tmpBase, 'healthy-codex-home');
    fs.mkdirSync(healthyCodexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(healthyCodexDir, 'auth.json'), '{"tokens":{"access_token":"fixture-healthy"}}\n', { mode: 0o600 });
    const regHealthy = await page.evaluate(async (dirPath) => {
      const reg = await window.grokbot.codexBotHomeAction({ action: 'ensure-registered', path: dirPath });
      await window.grokbot.codexBotHomeAction({ action: 'probe', path: dirPath, force: true });
      await window.__openbotRefreshCodexBotHomes?.({ forceProbe: true });
      return reg;
    }, healthyCodexDir);
    assert.equal(regHealthy.ok, true);
    const healthyHomeId = regHealthy.homeId;
    assert.ok(healthyHomeId, 'Registered healthy Codex Home ID');

    const linkTestBot = await page.evaluate(async () => {
      const created = await window.grokbot.createBot({
        name: 'Codex 复用登录测试',
        executorId: 'agent:codex'
      });
      if (!created || !created.ok || !created.botId) throw new Error('createBot failed: ' + JSON.stringify(created));
      const st = await window.grokbot.loadState();
      const target = st.bots.find(x => x.id === created.botId);
      target.toolsEnabled = false;
      target.messages = [
        { id: 'r11_u1', role: 'user', text: '请帮我总结今日进展', ts: Date.now() - 2000 },
        { id: 'r11_e1', role: 'error', error: true, text: '调用失败：CODEX_TURN_FAILED: 当前 Codex Home 未登录或登录已失效 (HTTP 401)。', ts: Date.now() - 1000 }
      ];
      st.activeId = created.botId;
      await window.grokbot.saveState(st);
      window.__openbotApplyRemoteState?.(st);
      return created.botId;
    });
    await page.evaluate((id) => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === id);
      item?.querySelector('.bot-select')?.click();
    }, linkTestBot);
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === linkTestBot,
      'Switched active Bot to linkTestBot');
    await page.locator('.msg.error [data-codex-remedy="accept-recommended-home"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.msg.error .msg-recovery-more > summary').click();
    await page.locator('.msg.error [data-codex-remedy="link-auth"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.msg.error [data-codex-remedy="link-auth"]').click();

    await until(async () => (await page.locator('#chat-input').inputValue()) === '请帮我总结今日进展',
      '1-click link-auth prefilled original prompt into composer', 10000);
    await new Promise(r => setTimeout(r, 400));
    const linkStateBeforeConfirm = await page.evaluate(async (id) => {
      const st = await window.grokbot.loadState();
      return st.bots.find(x => x.id === id);
    }, linkTestBot);
    assert.equal(linkStateBeforeConfirm.messages.some(m => m.role === 'bot' && m.text.includes('CODEX_HOME_READY_OK')), false,
      '1-click link-auth must NOT auto-resend before user clicks Send');
    const defaultAuthPath = path.join(userHome, '.codex', 'auth.json');
    assert.equal(fs.lstatSync(defaultAuthPath).isSymbolicLink(), true, 'auth.json must be symlinked via ln -s');
    assert.equal(fs.realpathSync(defaultAuthPath), fs.realpathSync(path.join(healthyCodexDir, 'auth.json')));

    await page.locator('#btn-send').click();
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const b = st.bots.find(x => x.id === linkTestBot);
      return b && b.messages.some(m => m.role === 'bot' && m.text.includes('CODEX_HOME_READY_OK'));
    }, 'User-confirmed Send succeeded after link-auth prefill', 15000);
    await until(async () => (await page.locator('#messages .msg.error').count()) === 0, 'Stale error cleared after confirmed link-auth resend');

    // Remove default auth.json symlink and test 1-click accept-recommended-home -> prefill -> user Send
    fs.unlinkSync(defaultAuthPath);
    await page.evaluate(async () => {
      await window.__openbotRefreshCodexBotHomes?.({ forceProbe: true });
    });
    const recTestBot = await page.evaluate(async () => {
      const created = await window.grokbot.createBot({
        name: 'Codex 推荐账号测试',
        executorId: 'agent:codex'
      });
      if (!created || !created.ok || !created.botId) throw new Error('createBot failed: ' + JSON.stringify(created));
      const st = await window.grokbot.loadState();
      const target = st.bots.find(x => x.id === created.botId);
      target.toolsEnabled = false;
      target.messages = [
        { id: 'r11_u2', role: 'user', text: '切换到推荐账号继续', ts: Date.now() - 2000 },
        { id: 'r11_e2', role: 'error', error: true, text: '调用失败：CODEX_TURN_FAILED: 当前 Codex Home 未登录或登录已失效 (HTTP 401)。', ts: Date.now() - 1000 }
      ];
      st.activeId = created.botId;
      await window.grokbot.saveState(st);
      window.__openbotApplyRemoteState?.(st);
      return created.botId;
    });
    await page.evaluate((id) => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === id);
      item?.querySelector('.bot-select')?.click();
    }, recTestBot);
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === recTestBot,
      'Switched active Bot to recTestBot');
    await page.locator('.msg.error [data-codex-remedy="accept-recommended-home"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('.msg.error [data-codex-remedy="accept-recommended-home"]').click();
    await until(async () => (await page.locator('#chat-input').inputValue()) === '切换到推荐账号继续',
      '1-click accept-recommended-home prefilled original prompt into composer', 10000);
    await new Promise(r => setTimeout(r, 400));
    const recStateBeforeConfirm = await page.evaluate(async (id) => {
      const st = await window.grokbot.loadState();
      return st.bots.find(x => x.id === id);
    }, recTestBot);
    assert.equal(recStateBeforeConfirm.executorBinding?.codexHomeId, healthyHomeId);
    assert.equal(recStateBeforeConfirm.messages.some(m => m.role === 'bot' && m.text.includes('CODEX_HOME_READY_OK')), false,
      '1-click accept-recommended-home must NOT auto-resend before user clicks Send');
    await page.locator('#btn-send').click();
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const b = st.bots.find(x => x.id === recTestBot);
      return b && b.executorBinding?.codexHomeId === healthyHomeId && b.messages.some(m => m.role === 'bot' && m.text.includes('CODEX_HOME_READY_OK'));
    }, '1-click accept-recommended-home bound healthy Home and succeeded on explicit user Send', 15000);
    console.log('PASS 9: Settings, simulated local account selection and recommended accounts prepare editable drafts without sending');

    // 10. R12: Health Center yellow quota_429 + #ob-health-one-click-fix repairs fixables, skips quota_429 yellow, keeps unverified unknown locked
    const r12Bots = await page.evaluate(async () => {
      const quotaRes = await window.grokbot.createBot({
        name: '额度不足提醒 Bot',
        executorId: 'dsh',
        model: 'quota-exhausted-model'
      });
      const noKeyRes = await window.grokbot.createBot({
        name: '缺Key待修复 Bot',
        executorId: 'dsh',
        model: 'fixed-missing-model'
      });
      if (!quotaRes?.ok || !noKeyRes?.ok) throw new Error('R12 createBot failed: ' + JSON.stringify({ quotaRes, noKeyRes }));
      const st = await window.grokbot.loadState();
      const qBot = st.bots.find(x => x.id === quotaRes.botId);
      const nkBot = st.bots.find(x => x.id === noKeyRes.botId);
      if (!qBot || !nkBot) throw new Error('R12 created bots missing from state: ' + JSON.stringify({ quotaRes, noKeyRes, botIds: (st.bots || []).map(b => b.id) }));
      qBot.providerId = 'quota_prof';
      nkBot.providerId = 'no_key_prof';
      const saveRes = await window.grokbot.saveState(st);
      if (!saveRes?.ok) throw new Error('R12 saveState failed: ' + JSON.stringify(saveRes));
      window.__openbotApplyRemoteState?.(st);
      await window.grokbot.botHealthCheck(quotaRes.botId, { force: true });
      return { quotaBotId: quotaRes.botId, noKeyBotId: noKeyRes.botId };
    });

    const hitsBeforeR12Diag = chatHits;
    await page.locator('#btn-rail-health').click();
    await page.locator('#ob-health-dialog:not([hidden])').waitFor({ state: 'visible' });
    await page.locator('#ob-health-quick-diagnose').click();
    await until(async () => {
      const card = page.locator(`#ob-health-dialog .ob-health-card[data-bot-id="${r12Bots.quotaBotId}"]`);
      return (await card.count()) > 0 && (await card.getAttribute('data-overall')) === 'degraded';
    }, 'Health Center shows quota_429 Bot as yellow degraded');
    assert.equal(chatHits, hitsBeforeR12Diag, '0-token quick diagnose must make zero LLM chat requests');

    const healthDialogText = await page.locator('#ob-health-dialog').innerText();
    const missingConnection = page.locator('#ob-health-dialog .ob-health-card[data-bot-id="bot_meeting_presenter_anxiaoxin"]');
    await missingConnection.locator('.ob-health-quickdiag-provider_invalid').waitFor({ state: 'visible' });
    assert.equal(await missingConnection.getAttribute('data-fault-owner'), 'external');
    assert.equal(await missingConnection.getAttribute('data-overall'), 'degraded');
    assert.equal(await missingConnection.locator('.ob-health-repair-btn').count(), 0);
    assert.doesNotMatch(await missingConnection.innerText(), /未配置 API Key|已开启异常自动续答|Studio 本机正常|Studio OK/);
    assert.doesNotMatch(healthDialogText, /Studio 本机正常|Studio 正常|Studio OK/);
    assert.doesNotMatch(healthDialogText, /双 Auto|兜底/, 'Zero developer jargon in Health Center');

    const quotaYellowCheck = await page.locator(`#ob-health-dialog .ob-health-card[data-bot-id="${r12Bots.quotaBotId}"]`).evaluate(card => {
      const isCrimson = (rgb) => {
        const m = String(rgb || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return false;
        const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
        return r > 140 && g < 80 && b < 80;
      };
      const badge = card.querySelector('.ob-health-status');
      const issue = card.querySelector('.ob-health-issue');
      const qdBadge = card.querySelector('.ob-health-quickdiag-badge');
      return {
        overall: card.dataset.overall,
        hasDegradedClass: Boolean(badge && badge.classList.contains('ob-health-status-degraded')),
        badgeText: badge ? badge.textContent.trim() : '',
        badgeRed: badge ? isCrimson(getComputedStyle(badge).color) : false,
        issueRed: issue ? isCrimson(getComputedStyle(issue).color) : false,
        qdBadgeRed: qdBadge ? isCrimson(getComputedStyle(qdBadge).color) : false
      };
    });
    assert.equal(quotaYellowCheck.overall, 'degraded');
    assert.equal(quotaYellowCheck.hasDegradedClass, true);
    assert.match(quotaYellowCheck.badgeText, /额度不足|Quota limited/);
    assert.equal(quotaYellowCheck.badgeRed, false, 'Quota badge must NOT be red');
    assert.equal(quotaYellowCheck.issueRed, false, 'Quota issue text must NOT be red');
    assert.equal(quotaYellowCheck.qdBadgeRed, false, 'Quota quickdiag badge must NOT be red');

    const beforeRepairBots = (await page.evaluate(() => window.grokbot.loadState())).bots;
    const pinnedCodex = beforeRepairBots.find(x => x.id === 'bot_codex_111');
    assert.equal(pinnedCodex.executorBinding.executorId, 'agent:codex');
    const presenter = beforeRepairBots.find(x => x.id === 'bot_meeting_presenter_anxiaoxin');
    assert.equal(presenter?.providerId, 'aliyun-token-plan');
    await page.locator('#ob-health-one-click-fix:not([disabled])').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('#ob-health-one-click-fix').click();
    let lastProgress='';
    await until(async () => {
      const prog = await page.locator('#ob-health-dialog .ob-health-progress').textContent();
      if (prog!==lastProgress) {
        lastProgress=prog;
        console.log('Fleet progress',String(prog||'').slice(0,170));
      }
      return prog && prog.includes('已一键修复') && prog.includes('额度不足');
    }, '1-click auto-repair completes and reports repaired + skipped quota summary', 15000).catch(async e=>{
      await page.screenshot({path:path.join(evidenceDir,'11-health-progress.png')});
      console.log('Fleet outcome',await page.evaluate(async ids=>{
        const s=await window.grokbot.loadState();
        return {providers:Object.values(ids).map(id=>s.bots.find(x=>x.id===id)?.providerId),busy:document.querySelector('#ob-health-one-click-fix').disabled};
      },r12Bots));
      throw e;
    });

    const postRepairState = await page.evaluate(() => window.grokbot.loadState());
    const savedClaude = beforeRepairBots.find(x => x.id === 'bot_claude_local');
    assert.equal(savedClaude.executorBinding.executorId, 'agent:claude');
    for (const saved of [pinnedCodex, presenter, savedClaude]) {
      const current = postRepairState.bots.find(x => x.id === saved.id);
      assert.equal(current.providerId, saved.providerId);
      assert.deepEqual(current.executorBinding, saved.executorBinding);
      assert.deepEqual(current.routingPolicy, saved.routingPolicy);
    }
    const repairedNoKey = postRepairState.bots.find(x => x.id === r12Bots.noKeyBotId);
    const untouchedQuota = postRepairState.bots.find(x => x.id === r12Bots.quotaBotId);
    const stillLockedUnknown = postRepairState.bots.find(x => x.id === 'bot_ops_unknown_locked');
    assert.notEqual(repairedNoKey.providerId, 'no_key_prof', 'no_key Bot was repaired to a healthy provider');
    assert.equal(untouchedQuota.providerId, 'quota_prof', 'quota_429 Bot was NOT altered by auto-repair');
    assert.equal(stillLockedUnknown.executorState.status, 'unknown', 'Unverified unknown Bot stayed locked after auto-repair');
    assert.equal(
      await page.locator(`#ob-health-dialog .ob-health-card[data-bot-id="${r12Bots.quotaBotId}"]`).getAttribute('data-overall'),
      'degraded',
      'quota_429 card remains yellow degraded after 1-click auto-repair'
    );
    console.log('PASS 10: R12 Health Center yellow quota_429 + 1-click auto-repair repairs fixables, skips quota_429, keeps unverified unknown locked');

    // 11. R13-1/2/3/6: Health Center DSH Core badge, non-OOP inspector copy, binary_missing copy/recheck buttons, & scoped @ mention picker
    await page.locator('#ob-health-dialog .ob-health-tab[data-tab="harness"]').click();
    await page.locator('#ob-health-dialog .ob-health-harness[data-harness="dsh"] .ob-health-harnessbadge').waitFor({ state: 'visible' });
    const dshBadge = await page.locator('#ob-health-dialog .ob-health-harness[data-harness="dsh"] .ob-health-harnessbadge').textContent();
    const { DSH_VERSION, DSH_RUNTIME_VERSION } = require('../src/dsh-core-compat');
    assert.equal(dshBadge.trim(), `DSH Core ${DSH_VERSION} · Runtime ${DSH_RUNTIME_VERSION}`);

    const harnessZeroCrimson = await page.evaluate(() => {
      const isCrimson = (rgb) => {
        const m = String(rgb || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return false;
        const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
        return r > 140 && g < 80 && b < 80;
      };
      const tabBadge = document.querySelector('#ob-health-tab-harness .ob-health-tabcount');
      const dshCard = document.querySelector('#ob-health-dialog .ob-health-harness[data-harness="dsh"]');
      const lampEl = dshCard?.querySelector('.ob-health-lamp');
      const lampDot = dshCard?.querySelector('.ob-health-lampdot');
      const lockedChip = dshCard?.querySelector('.ob-health-botchip[data-bot-id="bot_ops_unknown_locked"]');
      return {
        tabBadgeWarn: Boolean(tabBadge && tabBadge.classList.contains('is-warn')),
        tabBadgeCrimson: tabBadge ? isCrimson(getComputedStyle(tabBadge).color) : false,
        cardWarnBorder: Boolean(dshCard && dshCard.classList.contains('ob-health-lampborder-warn') && !dshCard.classList.contains('ob-health-lampborder-bad')),
        lampWarn: Boolean(lampEl && lampEl.classList.contains('ob-health-lamp-warn') && !lampEl.classList.contains('ob-health-lamp-bad')),
        lampDotCrimson: lampDot ? isCrimson(getComputedStyle(lampDot).backgroundColor) : false,
        cardBorderCrimson: dshCard ? isCrimson(getComputedStyle(dshCard).borderColor) : false,
        lockedChipWarn: Boolean(lockedChip && lockedChip.classList.contains('ob-health-botharness-warn') && !lockedChip.classList.contains('ob-health-botharness-bad')),
        lockedChipCrimson: lockedChip ? isCrimson(getComputedStyle(lockedChip).borderColor) : false
      };
    });
    assert.equal(harnessZeroCrimson.tabBadgeWarn, true, 'Harness tab badge must carry .is-warn for non-Studio issues');
    assert.equal(harnessZeroCrimson.tabBadgeCrimson, false, 'Harness tab badge must NOT be crimson');
    assert.equal(harnessZeroCrimson.cardWarnBorder, true, 'DSH harness card must use amber warn border for executor_outcome_unknown');
    assert.equal(harnessZeroCrimson.lampWarn, true, 'DSH harness lamp must use amber warn class');
    assert.equal(harnessZeroCrimson.lampDotCrimson, false, 'DSH harness lamp dot must NOT be crimson');
    assert.equal(harnessZeroCrimson.cardBorderCrimson, false, 'DSH harness card border must NOT be crimson');
    assert.equal(harnessZeroCrimson.lockedChipWarn, true, 'Locked unknown Bot chip must use amber warn class');
    assert.equal(harnessZeroCrimson.lockedChipCrimson, false, 'Locked unknown Bot chip border must NOT be crimson');

    // 11b. R15: Harness Tab Kimi subscription scan/repair + inline API configure + 1-click Magpie sync (zero leaked keys in DOM)
    const kimiScanBtn = page.locator('#ob-health-dialog button[data-harness-scan="agent:kimi"]');
    await kimiScanBtn.waitFor({ state: 'visible' });
    await kimiScanBtn.click();
    const kimiRepairBtn = page.locator('#ob-health-dialog button[data-harness-repair="agent:kimi"]');
    await kimiRepairBtn.waitFor({ state: 'visible' });
    await kimiRepairBtn.click();
    await until(async () => {
      const cardText = await page.locator('#ob-health-dialog .ob-health-harness[data-harness="agent:kimi"]').innerText();
      return cardText.includes('kimi-code/kimi-for-coding') && cardText.includes('已安全修复默认模型');
    }, 'R15 Kimi default_model repaired in Harness tab');
    const repairedToml = fs.readFileSync(path.join(userHome, '.kimi-code', 'config.toml'), 'utf8');
    assert.match(repairedToml, /^default_model = "kimi-code\/kimi-for-coding"/m);

    const apiSecret = 'sk-e2e-secret-never-leak-998877';
    await page.locator('#ob-health-dialog button[data-harness-api-toggle="agent:kimi"]').click();
    const apiForm = page.locator('#ob-health-dialog form[data-harness-api-form="agent:kimi"]');
    await apiForm.waitFor({ state: 'visible' });
    await apiForm.locator('input[type="url"]').fill(baseUrl);
    await apiForm.locator('input[type="text"]').fill('kimi-k2.5');
    await apiForm.locator('input[type="password"]').fill(apiSecret);
    await apiForm.locator('button[type="submit"]').click();
    await until(async () => {
      const t = await page.locator('#ob-health-dialog .ob-health-harness[data-harness="agent:kimi"]').innerText();
      return t.includes('API 已保存') || t.includes('API 配置已保存');
    }, 'R15 inline Harness API configure saved');
    assert.equal((await page.locator('#ob-health-dialog').innerText()).includes(apiSecret), false, 'API key never leaks in Health Center DOM');

    await page.locator('#ob-health-harness-sync-magpie').click();
    await until(async () => {
      const s = await page.locator('#ob-health-harness-magpie-status').innerText();
      return s.includes('已同步至 Magpie');
    }, 'R15 1-click Magpie sync completes cleanly');

    await page.locator('#ob-health-dialog .ob-health-close').click();
    await page.locator('#ob-health-dialog').waitFor({ state: 'hidden' });

    // 11c. Distinguish a genuine gateway error, legacy model-output limit, and an unclassified error in history.
    const netBotId = await page.evaluate(async () => {
      const created = await window.grokbot.createBot({ name: '外部网关波动校验', executorId: 'dsh', model: 'deepseek-flash' });
      const st = await window.grokbot.loadState();
      const b = st.bots.find(x => x.id === created.botId);
      b.messages = [
        { id: 'u_502', role: 'user', text: '测试 502 外部归因', ts: Date.now() - 1000 },
        { id: 'e_502', role: 'error', error: true, text: '请求失败：HTTP 502 Bad Gateway', ts: Date.now() },
        { id: 'u_length', role: 'user', text: '检查输出上限的提醒', ts: Date.now() },
        { id: 'e_length', role: 'error', error: true, text: '调用失败：模型回答达到输出上限，工具请求未完整返回，请调整任务或输出上限', ts: Date.now() },
        { id: 'e_400', role: 'error', error: true, errorCode: 'API_ERROR', text: 'Request failed: HTTP 400 Invalid input', ts: Date.now() }
      ];
      await window.grokbot.saveState(st);
      window.__openbotApplyRemoteState?.(st);
      return created.botId;
    });
    await page.evaluate((id) => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === id);
      item?.querySelector('.bot-select')?.click();
    }, netBotId);
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === netBotId, 'Switched to 502 attribution Bot');
    const netCard = page.locator('.msg.error').filter({ has: page.locator('[data-diag-kind="gateway_error"]') });
    const limitCard = page.locator('.msg.error').filter({ has: page.locator('[data-diag-kind="output_limit"]') });
    const neutralCard = page.locator('.msg.error').filter({ has: page.locator('[data-diag-kind="request_unfinished"]') });
    await netCard.waitFor({ state: 'visible' });
    await limitCard.waitFor({ state: 'visible' });
    await neutralCard.waitFor({ state: 'visible' });
    assert.match(await netCard.locator('.msg-smart-route-cause').textContent(), /模型服务暂时无法完成请求/);
    assert.doesNotMatch(await limitCard.innerText(), /网络|网关|暂不可达/);
    assert.doesNotMatch(await neutralCard.innerText(), /网络|网关|暂不可达/);
    assert.equal(await limitCard.locator('.msg-guidance-detail div').isVisible(), false);
    assert.equal(await limitCard.locator('[data-smart-route-action*="retry"], [data-chat-action="retry"]').count(), 0);
    const hitsBeforeEdit = chatHits;
    await limitCard.locator('[data-smart-route-action="edit-request"]').click();
    assert.equal(await page.locator('#chat-input').inputValue(), '检查输出上限的提醒');
    assert.equal(chatHits, hitsBeforeEdit, 'Editing the original input must make no model requests');
    await page.locator('#chat-input').fill('');
    await page.screenshot({ path: path.join(evidenceDir, '11c-distinct-route-notices.png') });

    // R17 modal-safe bottom #toast while modal is open
    await page.locator('#btn-sidebar-create').click();
    await page.locator('#btn-new-bot').click();
    await page.locator('#modal-mask:not(.hidden)').waitFor({ state: 'visible' });
    const toastModalCheck = await page.evaluate(() => {
      const t = document.querySelector('#toast');
      const modalTitle = document.querySelector('#modal-mask .modal h3');
      t.textContent = 'R17 弹窗底部提示检查';
      t.classList.add('show');
      const tr = t.getBoundingClientRect();
      const mr = modalTitle.getBoundingClientRect();
      const cs = getComputedStyle(t);
      t.classList.remove('show');
      return { zIndex: Number(cs.zIndex), top: cs.top, bottom: cs.bottom, noHeaderOverlap: tr.top > mr.bottom };
    });
    assert.ok(toastModalCheck.zIndex >= 260 && toastModalCheck.noHeaderOverlap, 'R17 toast anchors at bottom without overlapping open modal header');
    await page.keyboard.press('Escape');
    await page.locator('#modal-mask.hidden').waitFor({ state: 'attached' });

    // Verify non-OOP inspector scope note & subtle [data-inspector-bot-name]
    await revealInspector(page, '#cfg-name');
    const scopeNoteText = await page.locator('#config-panel .inspector-scope-note').textContent();
    assert.match(scopeNoteText, /修改直接对当前伙伴生效/);
    assert.doesNotMatch(scopeNoteText, /类修改|空间实例/);

    // Verify binary_missing diagnostic bar renders clipboard copy + recheck buttons without spawning npm
    const missingBotId = await page.evaluate(async () => {
      const created = await window.grokbot.createBot({ name: 'MissingCLI校验', executorId: 'dsh', model: 'deepseek-flash' });
      const st = await window.grokbot.loadState();
      const b = st.bots.find(x => x.id === created.botId);
      b.agent = { id: 'gemini', name: 'Gemini', transport: 'cli' };
      b.executorBinding = { schema: 1, executorId: 'agent:gemini', transport: 'cli', model: '', revision: 1, generation: 1 };
      b.messages = [
        { id: 'u_miss', role: 'user', text: '测试未安装命令提示', ts: Date.now() - 1000 },
        { id: 'e_miss', role: 'error', error: true, text: '调用失败：ENOENT: gemini 命令未安装', ts: Date.now() }
      ];
      await window.grokbot.saveState(st);
      window.__openbotApplyRemoteState?.(st);
      return created.botId;
    });
    await page.evaluate((id) => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === id);
      item?.querySelector('.bot-select')?.click();
    }, missingBotId);
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === missingBotId,
      'Switched active Bot to MissingCLI校验');
    await page.locator('[data-smart-route-action="copy-install-cmd"]').waitFor({ state: 'visible' });
    await page.locator('[data-smart-route-action="recheck-executors"]').waitFor({ state: 'visible' });
    await page.evaluate(()=>{
      window.__fixtureCopy=[];
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__fixtureCopy.push(text);}}});
    });
    await page.locator('[data-smart-route-action="copy-install-cmd"]').click();
    assert.deepEqual(await page.evaluate(()=>window.__fixtureCopy),[await page.locator('[data-smart-route-action="copy-install-cmd"]').getAttribute('data-install-cmd')]);
    await until(async () => (await page.locator('#toast').textContent()).includes('已复制官方安装命令'), 'Copy install command shows toast');

    // Verify #ob-mention-picker opens on '@' and strictly scopes to visibleBotsForScope()
    await page.fill('#chat-input', '@');
    await page.locator('#ob-mention-picker:not([hidden])').waitFor({ state: 'visible' });
    const mentionCount = await page.locator('#ob-mention-picker [role="option"]').count();
    assert(mentionCount >= 1, 'Scoped @ mention picker lists visible Bots');
    await page.keyboard.press('Enter');
    const afterMention = await page.locator('#chat-input').inputValue();
    assert(afterMention.startsWith('@') && afterMention.endsWith(' '), 'Enter selects scoped Bot into #chat-input');
    console.log('PASS 11: R13 DSH badge, non-OOP inspector copy, binary_missing clipboard/recheck, and scoped @ mention picker verified');

    assert.deepEqual(pageErrors, [], 'Zero uncaught renderer page errors');
  } finally {
    try {
      const child = app.process();
      await Promise.race([app.evaluate(({ app: eApp }) => eApp.quit()).catch(() => {}), sleep(5000)]);
      if (child && child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
      await Promise.race([app.close().catch(() => {}), sleep(2000)]);
    } catch (_) {}
    try { server.closeAllConnections?.(); server.close(); } catch (_) {}
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (_) {}
  }
})();
