#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-smart-route-e2e-')));
const userData = path.join(tmpBase, 'data');
const userHome = path.join(tmpBase, 'home');
const binDir = path.join(tmpBase, 'bin');
const evidenceDir = path.resolve(process.env.SMART_ROUTE_E2E_OUT || path.join(root, '..', 'evidence', 'smart-route-e2e'));
fs.mkdirSync(evidenceDir, { recursive: true });
fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true, mode: 0o700 }); // Intentionally NO auth.json -> 401!
fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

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

// Create a mock `codex` binary that fails with HTTP 401 when auth.json is absent (exact live reproduction!)
const codexStub = `#!${process.execPath}
'use strict';
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.163.0-fixture'); process.exit(0); }
const emit = v => process.stdout.write(JSON.stringify(v) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') return emit({ id: m.id, result: { userAgent: 'Codex Desktop/0.163.0' } });
  if (m.method === 'account/read' || m.method === 'account/rateLimits/read') {
    return emit({ id: m.id, error: { code: -32001, message: 'HTTP 401 Unauthorized' } });
  }
  if (m.method === 'thread/start') {
    return emit({ id: m.id, result: { thread: { id: 't1', cwd: m.params?.cwd || process.cwd() }, cwd: m.params?.cwd || process.cwd(), model: 'gpt-5', modelProvider: 'openai', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false } } });
  }
  if (m.method === 'turn/start') {
    emit({ id: m.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
    emit({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'failed', items: [], error: { message: 'Missing bearer authentication', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } } } });
    return;
  }
  if (m.id != null) emit({ id: m.id, result: {} });
});
`;
fs.writeFileSync(path.join(binDir, 'codex'), codexStub, { mode: 0o700 });

(async () => {
  let chatHits = 0;
  const chatModelsSeen = [];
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
        chatModelsSeen.push(model);
        const lastUser = (parsed.messages || []).filter(m => m.role === 'user').pop()?.content || '';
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
      { id: 'deepseek', name: 'DeepSeek DSH', baseUrl, apiKey: 'dsh-local-key', model: 'deepseek-flash' }
    ]
  }), { mode: 0o600 });

  fs.writeFileSync(path.join(userData, 'bots.json'), JSON.stringify({
    version: 3,
    primaryBotId: 'bot_dsh_main',
    activeId: 'bot_codex_111',
    bots: [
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
    OPENBOT_STARTUP_SPLASH_DELAY_MS: '5000',
    HOME: userHome,
    PATH: binDir + path.delimiter + '/usr/bin:/bin'
  });

  const pageErrors = [];
  const stderrChunks = [];
  const app = await _electron.launch({ executablePath: require('electron'), args: [root, '--use-mock-keychain'], cwd: root, env, timeout: 45000 });
  app.process().stderr?.on('data', d => stderrChunks.push(d.toString()));
  try {
    const rendererPath = path.join(root, 'renderer/index.html');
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
    await (await app.browserWindow(page)).evaluate(w => { w.setSize(1400, 900); w.setFocusable(false); w.showInactive(); });

    // 1. Verify historical 401 error bubble renders accurate 401 root-cause diagnosis, smart route actions, and manual dismiss button
    await page.locator('.msg.error .msg-smart-route-bar').waitFor({ state: 'visible' });
    await page.locator('.msg.error [data-smart-route-action="dismiss-error"]').waitFor({ state: 'visible' });
    const causeText = await page.locator('.msg.error .msg-smart-route-cause').textContent();
    assert.match(causeText, /当前账号未登录或已过期|401/);
    await page.screenshot({ path: path.join(evidenceDir, '01-error-401-smart-route-bar.png') });
    console.log('PASS 1: Historical 401 bubble displays accurate root-cause badge, smart route actions & dismiss button');

    // 2. Send a new message to Codex 401 Bot `111` -> verify automatic pre-effect smart failover to Omini / DSH, auto-clearing of old error bubble, and subtle `by dsh complete` caption!
    await page.locator('#chat-input').fill('测试智能续答与自动清理旧报错');
    await page.locator('#btn-send').click();
    try {
      await until(async () => {
        const st = await page.evaluate(() => window.grokbot.loadState());
        const b = st.bots.find(x => x.id === 'bot_codex_111');
        return b.messages.some(m => m.role === 'bot' && m.text.includes('SMART_RESCUED_OK') && m.routeFallback);
      }, 'Codex 401 turn automatically completed via Omini/DSH relay', 10000);
    } catch (err) {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const sr = await page.evaluate(() => window.grokbot.smartRouteAction({ action: 'status', botId: 'bot_codex_111' }));
      console.error('DEBUG bot_codex_111:', JSON.stringify(st.bots.find(x => x.id === 'bot_codex_111'), null, 2));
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
    console.log('PASS 2: Codex 401 turn completed via smart relay with subtle "by dsh complete ·" caption & auto-cleared stale error');

    // 3. Test Health Center 0-Token Quick Diagnose + 1-Click Hide Failed-Harness Bots + Unhide
    const hitsBeforeDiag = chatHits;
    await page.locator('#btn-rail-health').click();
    await page.locator('#ob-health-dialog:not([hidden])').waitFor({ state: 'visible' });
    await page.locator('#ob-health-quick-diagnose').click();
    await until(async () => (await page.locator('#ob-health-dialog .ob-health-quickdiag').count()) >= 1, 'Quick diagnose renders per-bot badges');
    assert.equal(chatHits, hitsBeforeDiag, '0-token quick diagnose must make zero LLM chat requests');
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
    await page.locator('#chat-input').fill('巡检恢复测试');
    await page.locator('#btn-send').click();
    await until(async () => {
      const st = await page.evaluate(() => window.grokbot.loadState());
      const b = st.bots.find(x => x.id === 'bot_ops_unknown');
      return b.messages.some(m => m.role === 'bot' && m.text.includes('SMART_RESCUED_OK'));
    }, 'Zero-effect unknown Bot auto-unlocked and replied');
    await page.locator('#messages .msg.bot .msg-body', { hasText: 'SMART_RESCUED_OK' }).waitFor({ state: 'visible', timeout: 10000 });

    const hitsBeforeLocked = chatHits;
    await page.locator('#bot-list .bot-item[data-id="bot_ops_unknown_locked"] .bot-select').click();
    await until(async () => (await page.evaluate(() => window.activeBot?.()?.id)) === 'bot_ops_unknown_locked',
      'Switched active Bot to bot_ops_unknown_locked');
    await page.locator('#chat-input').fill('不可自动解锁测试');
    await page.locator('#btn-send').click();
    await page.locator('#messages .msg.error .msg-smart-route-bar[data-diag-kind="outcome_unknown"]').waitFor({ state: 'visible', timeout: 15000 });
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
    await page.locator('#btn-more').click();
    await page.locator('#btn-clone-role').click();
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
    await page.screenshot({ path: path.join(evidenceDir, '07-sidebar-grouped-by-harness.png') });
    console.log('PASS 7: Dual-dimension sidebar grouping (Harness vs Role) works cleanly');

    // 8. Test per-message Quick Copy + Add to Context + Share to Another Bot
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === 'bot_codex_111');
      item?.querySelector('.bot-select')?.click();
    });
    const firstUserBubble = page.locator('#messages .msg.user').first();
    await firstUserBubble.hover();
    await firstUserBubble.locator('[data-chat-action="quick-copy"]').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(evidenceDir, '08-message-hover-copy-context-share.png') });
    await firstUserBubble.locator('[data-chat-action="add-to-context"]').click();
    await page.locator('#composer-imported-context-bar:not([hidden])').waitFor({ state: 'visible' });
    const ctxChipText = await page.locator('#composer-imported-context-bar').textContent();
    assert.match(ctxChipText, /年后选题规划/);
    await page.screenshot({ path: path.join(evidenceDir, '09-composer-attached-context-bar.png') });

    // Share message to `DSH 主脑` and import into its context
    await firstUserBubble.hover();
    await firstUserBubble.locator('[data-chat-action="share-to-bot"]').click();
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
    let lastRequestMessages = [];
    server.on('request', (req) => {
      if (req.url.endsWith('/chat/completions')) {
        let b = '';
        req.on('data', c => { b += c; });
        req.on('end', () => { try { lastRequestMessages = JSON.parse(b).messages || []; } catch {} });
      }
    });
    await page.locator('#chat-input').fill('结合刚才分享过来的选题上下文给个大纲');
    await page.locator('#btn-send').click();
    await until(() => lastRequestMessages.some(m => m.role === 'system' && String(m.content || '').includes('年后选题规划')),
      'Assembled LLM request includes the imported conversation context layer');
    console.log('PASS 8: Quick Copy, Add to Context, and Share to Bot work end-to-end with real LLM prompt injection');

    assert.deepEqual(pageErrors, [], 'Zero uncaught renderer page errors');
  } finally {
    await app.close().catch(() => {});
    server.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
})();
