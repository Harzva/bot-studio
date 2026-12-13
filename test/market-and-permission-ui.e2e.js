#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');

const root = path.resolve(__dirname, '..');
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-market-perm-e2e-')));
const home = path.join(owned, 'userdata');
const isolatedOsHome = path.join(owned, 'oshome');
const evidenceDir = process.env.OPENBOT_E2E_OUT || path.join(
  '/Volumes/SanDisk/OpenBot/auto-routing-dsh-core-20261117/evidence/market-permission-e2e'
);
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.chmodSync(home, 0o700);
fs.mkdirSync(isolatedOsHome, { recursive: true, mode: 0o700 });
fs.chmodSync(isolatedOsHome, 0o700);
fs.mkdirSync(evidenceDir, { recursive: true });

const FIXTURE = path.join(__dirname, 'fixtures', 'market-registry');
const tlsKey = path.join(owned, 'key.pem');
const tlsCert = path.join(owned, 'cert.pem');
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', tlsKey, '-out', tlsCert, '-days', '2',
  '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
], { stdio: 'ignore' });

const registryServer = https.createServer(
  { key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) },
  (req, res) => {
    const target = path.join(FIXTURE, decodeURIComponent(new URL(req.url, 'https://localhost').pathname));
    if (!target.startsWith(FIXTURE) || !fs.existsSync(target)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(fs.readFileSync(target));
  }
);

let llmCalls = [];
let nextScenario = 'plain';
const modelServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (_) {}
    llmCalls.push(body);
    const sysText = (body.messages || []).filter(m => m.role === 'system').map(m => String(m.content || '')).join('\n');
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');

    // HarvisBrain zero-tool security auditor request
    if (sysText.includes('监督主脑 HarvisBrain') && (!body.tools || body.tools.length === 0)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: '{"decision":"allow","reason":"常规本地项目检索与构建验证"}' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
      }));
      return;
    }

    // DSH runtime wraps host tools under openbot_policy_execute or direct tool schema
    const availableTools = Array.isArray(body.tools) ? body.tools : [];
    const policyTool = availableTools.find(t => t?.function?.name === 'openbot_policy_execute');
    const directWrite = availableTools.find(t => t?.function?.name === 'harness_write');
    const directBash = availableTools.find(t => t?.function?.name === 'harness_bash');

    if (!hasToolResult && nextScenario === 'auto_safe_write') {
      nextScenario = 'plain';
      const callPayload = policyTool
        ? {
            id: 'call_auto_write_1',
            type: 'function',
            function: {
              name: 'openbot_policy_execute',
              arguments: JSON.stringify({
                tool: 'harness_write',
                args: { file_path: 'auto-approved-note.txt', content: 'Approved by Auto policy!\n' },
              }),
            },
          }
        : directWrite
          ? {
              id: 'call_auto_write_1',
              type: 'function',
              function: {
                name: 'harness_write',
                arguments: JSON.stringify({ file_path: 'auto-approved-note.txt', content: 'Approved by Auto policy!\n' }),
              },
            }
          : null;
      if (callPayload) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '', tool_calls: [callPayload] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 30, completion_tokens: 18, total_tokens: 48 },
        }));
        return;
      }
    }

    if (!hasToolResult && nextScenario === 'harvis_review_bash') {
      nextScenario = 'plain';
      const callPayload = policyTool
        ? {
            id: 'call_harvis_bash_1',
            type: 'function',
            function: {
              name: 'openbot_policy_execute',
              arguments: JSON.stringify({
                tool: 'harness_bash',
                args: { command: 'node -e "process.stdout.write(String(21*2))"', description: 'Run local Node check' },
              }),
            },
          }
        : directBash
          ? {
              id: 'call_harvis_bash_1',
              type: 'function',
              function: {
                name: 'harness_bash',
                arguments: JSON.stringify({ command: 'node -e "process.stdout.write(String(21*2))"', description: 'Run local Node check' }),
              },
            }
          : null;
      if (callPayload) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '', tool_calls: [callPayload] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        }));
        return;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: { role: 'assistant', content: hasToolResult ? '免弹窗执行成功，已拿到工具真实回执。' : '就绪。' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
    }));
  });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(50);
  }
  throw new Error('Timeout: ' + label);
}

(async () => {
  let app;
  const pageErrors = [];
  try {
    await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
    await new Promise(r => registryServer.listen(0, '127.0.0.1', r));
    const modelBaseUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;
    const registryUrl = `https://localhost:${registryServer.address().port}/registry/index.json`;
    const caFile = path.join(owned, 'ca.pem');
    fs.copyFileSync(tlsCert, caFile);

    // Seed clean profile with HarvisBrain primary + Miniapp Worker Bot + local fixture market source
    const cfg = new Config(home);
    cfg.set({ apiKey: 'sk-local-e2e-key-123456', baseUrl: modelBaseUrl, summaryModel: 'deepseek-flash' });

    fs.mkdirSync(path.join(home, 'market'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'market', 'sources.json'),
      JSON.stringify({
        schema: 1,
        sources: [{ id: 'awesome-bot', url: registryUrl, label: 'Harzva Awesome Bot', builtin: true, enabled: true }],
        audit: [],
      }, null, 2) + '\n'
    );

    const store = new Store(home);
    store.save({
      primaryBotId: 'bot_harvis_brain',
      activeId: 'bot_miniapp_worker',
      view: 'chat',
      configOpen: false,
      sidebarNavigationMode: 'views',
      bots: [
        {
          id: 'bot_harvis_brain',
          name: 'HarvisBrain',
          persona: '监督主脑',
          model: 'deepseek-flash',
          harness: 'dsh',
          providerId: '',
          temperature: 0.2,
          toolsEnabled: false,
          containerEnabled: false,
          permissionRevision: 0,
          settingsRevision: 0,
          executionLocation: 'local',
          executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 },
          messages: [],
          files: [],
          skills: [],
          channels: {},
          memory: { profile: '', journal: [] },
          createdAt: 1000,
        },
        {
          id: 'bot_miniapp_worker',
          name: '小程序交付 Bot',
          persona: '负责小程序与前端工程检索交付',
          model: 'deepseek-flash',
          harness: 'dsh',
          providerId: '',
          temperature: 0.4,
          toolsEnabled: false,
          containerEnabled: false,
          permissionRevision: 0,
          settingsRevision: 0,
          executionLocation: 'local',
          executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 },
          messages: [],
          files: [],
          skills: [],
          channels: {},
          memory: { profile: '', journal: [] },
          createdAt: 2000,
        },
      ],
      shared: { files: [], skills: [] },
    });

    const env = { ...process.env, HOME: isolatedOsHome, OPENBOT_USERDATA: home, NODE_EXTRA_CA_CERTS: caFile, OPENBOT_STARTUP_SPLASH_DELAY_MS: '5000' };
    for (const k of Object.keys(env)) {
      if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(k)) delete env[k];
    }

    const stderrChunks = [];
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [root, '--use-mock-keychain'],
      cwd: root,
      env,
      timeout: 25000,
    });
    app.process().stderr?.on('data', d => stderrChunks.push(d.toString()));
    const rendererPath = path.join(root, 'renderer/index.html');
    const rendererRealPath = fs.realpathSync(rendererPath);
    let page = null;
    for (let i = 0; i < 160 && !page; i++) {
      page = app.windows().find(w => {
        try {
          const u = new URL(w.url());
          const p = decodeURIComponent(u.pathname);
          return u.protocol === 'file:' && (p === rendererPath || p === rendererRealPath);
        } catch { return false; }
      });
      if (!page) await sleep(200);
    }
    if (!page) throw new Error('Main window did not open. stderr:\n' + stderrChunks.join(''));
    page.setDefaultTimeout(15000);
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.waitForFunction(() => !!window.grokbot);
    await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 25000 });
    await page.locator('.bot-item').first().waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('#btn-sidebar-create').waitFor({ state: 'visible' });

    // 1. Verify Left Sidebar `+` Menu shows `Awesome Bot 市场（一键创建）` in 3-view mode!
    await page.locator('#btn-sidebar-create').click();
    await page.locator('#btn-harzva-bot-market').waitFor({ state: 'visible' });
    const marketMenuLabel = await page.locator('#btn-harzva-bot-market').textContent();
    assert.match(marketMenuLabel, /Awesome Bot 市场/);
    await page.screenshot({ path: path.join(evidenceDir, '01-sidebar-plus-harzva-market-menu.png') });
    console.log('PASS | 1. Left rail + menu exposes Awesome Bot Market item in workspace views mode');

    // 2. Click `Harzva Bot 市场（一键创建）` -> opens Market on Bot Templates -> 1-click creates Bot!
    await page.locator('#btn-harzva-bot-market').click();
    await page.locator('dialog#ob-market[open]').waitFor({ state: 'visible' });
    await until(async () => (await page.locator('#ob-market .ob-market-row').count()) > 0, 'Harzva market rows loaded');
    await page.locator('#ob-market-quick-create').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(evidenceDir, '02-harzva-market-1click-create-dialog.png') });

    const botsBefore = (await page.evaluate(() => window.grokbot.loadState())).bots.length;
    await page.locator('#ob-market-quick-create').click();
    await until(async () => !(await page.locator('dialog#ob-market[open]').count()), 'Market closes after 1-click create');
    const stateAfterCreate = await until(async () => {
      const s = await page.evaluate(() => window.grokbot.loadState());
      return s.bots.length === botsBefore + 1 && s.activeId === s.bots[0]?.id ? s : null;
    }, 'New Bot persisted from 1-click market creation');
    const createdMarketBot = stateAfterCreate.bots[0];
    assert.equal(stateAfterCreate.activeId, createdMarketBot.id, 'Newly created market Bot is immediately active');
    assert.equal(createdMarketBot.routingPolicy?.harnessMode, 'auto', 'Market 1-click Bot uses Dual-Auto DSH routing');
    assert.equal(createdMarketBot.blueprintSource?.sourceKind, 'market', 'Market 1-click Bot persists blueprintSource');
    assert.equal(typeof createdMarketBot.blueprintSource?.digest, 'string', 'Market 1-click Bot persists blueprint digest');
    console.log('PASS | 2. Harzva Bot Market 1-click create spawns Dual-Auto DSH Bot and opens it immediately:', createdMarketBot.name);

    // 3. Open Settings -> General -> Verify 4-tier Default Bot Permission Policy & confirmed Apply All
    await page.locator('#btn-settings').click();
    await page.locator('#set-bot-permission-section').waitFor({ state: 'visible' });
    for (const id of ['#set-perm-mode-ask', '#set-perm-mode-auto', '#set-perm-mode-harvis', '#set-perm-mode-always']) {
      assert.equal(await page.locator(id).isVisible(), true, `Radio ${id} visible`);
    }
    await page.locator('label[for="set-perm-mode-auto"]').click();
    await until(async () => {
      const snap = await page.evaluate(() => window.grokbot.botPermissionPolicyAction({ action: 'get' }));
      return snap.defaultMode === 'auto' && snap.autoEnableTools === true;
    }, 'Global default permission saved as Auto');
    await page.screenshot({ path: path.join(evidenceDir, '03-settings-4tier-bot-permissions.png') });

    await page.locator('#set-perm-apply-all').click();
    await page.locator('#set-perm-confirm').waitFor({ state: 'visible' });
    await page.locator('#set-perm-confirm-apply').click();
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.loadState());
      const worker = s.bots.find(b => b.id === 'bot_miniapp_worker');
      return worker && worker.toolsEnabled === true;
    }, 'Confirmed apply-all enables tools on existing local API Bots');
    await page.locator('#set-back').click();
    await until(async () => await page.locator('#set-mask').evaluate(el => el.classList.contains('hidden')), 'Settings closed');
    console.log('PASS | 3. Settings 4-tier Default Bot Permission Policy + confirmed Apply All verified');

    // 4. Switch to `小程序交付 Bot` (keep toolsEnabled=false for coding tool path check) & verify `2 · Auto` executes `harness_write` with ZERO approval popup!
    await page.evaluate(async () => {
      const s = await window.grokbot.loadState();
      const w = s.bots.find(b => b.id === 'bot_miniapp_worker');
      w.toolsEnabled = false;
      await window.grokbot.saveState(s);
    });
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('#bot-list .bot-item')].find(el => el.dataset.id === 'bot_miniapp_worker');
      item?.querySelector('.bot-select')?.click();
    });

    // Also verify per-Bot permission selector inside `#config-panel`
    await page.locator('#btn-bot-sessions').click();
    await page.locator('#bot-pane-tab-profile').click();
    if (await page.locator('#inspector-advanced').isHidden()) {
      await page.locator('#inspector-advanced-toggle').click();
    }
    if (!(await page.locator('#inspector-tools').evaluate(el => el.open))) {
      await page.locator('#inspector-tools-toggle').click();
    }
    await page.locator('#cfg-bot-permission-mode').waitFor({ state: 'visible' });
    const inheritedText = await page.locator('#cfg-bot-permission-mode option[value="inherit"]').textContent();
    assert.match(inheritedText, /2 · Auto 智能授权/);
    await page.screenshot({ path: path.join(evidenceDir, '04-per-bot-permission-selector.png') });
    console.log('PASS | 4. Per-Bot permission mode dropdown reflects global Auto default');

    // Run real turn under `2 · Auto` mode -> `harness_write` (`RISK.confirm`) auto-approved with 0 popups!
    nextScenario = 'auto_safe_write';
    await page.locator('#chat-input').fill('帮我在工作区记录一下项目位置');
    await page.locator('#btn-send').click();
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.loadState());
      const w = s.bots.find(b => b.id === 'bot_miniapp_worker');
      return (w?.messages || []).some(m => m.role === 'bot' && m.text.includes('免弹窗执行成功'));
    }, 'Auto mode completes harness_write without manual approval popup', 20000);
    assert.equal(await page.locator('.tool-approval.pending').count(), 0, 'Zero pending manual approval cards under Auto');
    console.log('PASS | 5. Auto permission mode auto-approved workspace write with zero manual popup');

    // 5. Switch `小程序交付 Bot` to `3 · Harvis 主脑授权` -> non-allowlisted `node -e` command reviewed & approved by HarvisBrain automatically!
    await page.locator('#cfg-bot-permission-mode').selectOption('harvis');
    await until(async () => {
      const snap = await page.evaluate(() => window.grokbot.botPermissionPolicyAction({ action: 'get' }));
      return snap.perBot?.bot_miniapp_worker?.mode === 'harvis';
    }, 'Worker Bot overridden to harvis mode');

    const callsBeforeHarvis = llmCalls.length;
    nextScenario = 'harvis_review_bash';
    await page.locator('#chat-input').fill('运行一次本地 Node 计算验收');
    await page.locator('#btn-send').click();
    await until(async () => {
      const s = await page.evaluate(() => window.grokbot.loadState());
      const w = s.bots.find(b => b.id === 'bot_miniapp_worker');
      const botReplies = (w?.messages || []).filter(m => m.role === 'bot' && m.text.includes('免弹窗执行成功'));
      return botReplies.length >= 2;
    }, 'Harvis Brain auto-reviewed and approved harness_bash without manual popup', 20000);
    assert.equal(await page.locator('.tool-approval.pending').count(), 0, 'Zero pending manual approval cards under Harvis review');

    const auditHistory = JSON.parse(fs.readFileSync(path.join(home, 'tool-history.json'), 'utf8'));
    assert.ok(
      auditHistory.events.some(ev => ev.code === 'AUTO_SAFE_APPROVED' && ev.decision === 'allowed'),
      'Audit log recorded AUTO_SAFE_APPROVED'
    );
    assert.ok(
      auditHistory.events.some(ev => ev.code === 'HARVIS_AUTO_APPROVED' && ev.decision === 'allowed'),
      'Audit log recorded HARVIS_AUTO_APPROVED'
    );
    assert.ok(llmCalls.length > callsBeforeHarvis + 1, 'HarvisBrain reviewer LLM call executed');
    await page.screenshot({ path: path.join(evidenceDir, '05-harvis-brain-auto-approved-chat.png') });
    console.log('PASS | 6. Harvis Brain supervisor mode reviewed & approved command with full audit receipt');

    // 7. Verify in-app `/compare` has been removed from Desktop App (R8 Part A)
    assert.equal(await page.locator('#btn-open-compare').count(), 0, '#btn-open-compare removed from create menu');
    assert.equal(await page.locator('dialog#ob-compare-dialog').count(), 0, 'dialog#ob-compare-dialog removed');
    await page.locator('#btn-sidebar-create').click();
    await page.locator('#sidebar-create-menu').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar-create-menu [data-sidebar-create="compare"]').count(), 0, 'No compare item in create menu');
    await page.keyboard.press('Escape');
    console.log('PASS | 7. In-app /compare entry points and dialog confirmed removed (R8 Part A)');

    // 8. Test Right-Rail Plugins Tab ("插件", unified DSH plugins + Workbench) + Visual UI Stage
    if (!(await page.locator('#bot-right-pane').isVisible())) {
      await page.locator('#btn-bot-sessions').click();
    }
    assert.equal(await page.locator('#bot-pane-tab-projects').isVisible(), false, 'Separate Projects tab retired');
    assert.equal(await page.locator('#bot-pane-tab-workbench').isVisible(), false, 'Separate Workbench tab folded into Plugins');
    await page.locator('#bot-pane-tab-dsh').click();
    assert.equal((await page.locator('#bot-pane-tab-dsh').textContent()).trim(), '插件');
    assert.equal((await page.locator('#bot-right-pane').textContent()).includes('DSH_PROFILE_REVISION_MISSING'), false, 'No developer error code in Plugins tab');
    await page.locator('#workbench-dsh-open-market').waitFor({ state: 'visible' });
    await page.locator('#workbench-dsh-open-ui-stage').waitFor({ state: 'visible' });

    // Open dsh.fish Market -> select 5th plugin kind `workbench` -> 1-click install `求职工作台`
    await page.locator('#workbench-dsh-open-market').click();
    await page.locator('dialog.ob-dsh-hub[open]').waitFor({ state: 'visible' });
    const hubFrame = page.frameLocator('dialog.ob-dsh-hub iframe.ob-dsh-hub__frame');
    await hubFrame.locator('select.dshFish__select').waitFor({ state: 'visible' });
    assert.equal(await hubFrame.locator('select.dshFish__select option[value="workbench"]').count(), 1, 'Workbench option present in dsh.fish filter');
    await hubFrame.locator('select.dshFish__select').selectOption('workbench');
    const upcvCard = hubFrame.locator('.dshFish__card').filter({ hasText: '求职工作台' }).first();
    await upcvCard.waitFor({ state: 'visible', timeout: 15000 });
    await upcvCard.getByRole('button', { name: '安装', exact: true }).click();
    await upcvCard.getByRole('button', { name: '卸载', exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    await hubFrame.getByRole('tab', { name: '已安装', exact: true }).click();
    const installedPanel = hubFrame.locator('[role="tabpanel"][id$="-panel-installed"]');
    const installedUpcv = installedPanel.locator('.dshFish__card').filter({ hasText: '求职工作台' }).first();
    await installedUpcv.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await installedPanel.locator('.dshFish__cardName').filter({ hasText: /^wb-1445688048-dsh-upcv-workspace$/ }).count(), 0, 'Installed tab shows friendly displayName instead of raw wb-... ID');
    await page.locator('dialog.ob-dsh-hub').getByRole('button', { name: '完成并返回', exact: true }).click();
    await until(async () => !(await page.locator('dialog.ob-dsh-hub[open]').count()), 'DSH Hub dialog closed');

    // Verify installed Workbench renders in right-rail `工作台` and inside `#ob-dsh-visual-stage`
    const railWbCard = page.locator('#bot-workbench-panel [data-workbench-id="wb-1445688048-dsh-upcv-workspace"]');
    await railWbCard.waitFor({ state: 'visible', timeout: 15000 });
    assert.match(await railWbCard.textContent(), /求职工作台/);
    await page.locator('#workbench-dsh-open-ui-stage').click();
    await page.locator('dialog#ob-dsh-visual-stage[open]').waitFor({ state: 'visible' });
    const stageText = await page.locator('#ob-dsh-visual-stage').textContent();
    assert.doesNotMatch(stageText, /bot_miniapp_worker/, 'Zero raw Bot ID leaked in visual DSH stage');
    assert.match(stageText, /小程序交付 Bot/, 'Visual DSH stage displays friendly Bot name');
    assert.match(stageText, /求职工作台/, 'Visual DSH stage displays installed Workbench');
    await page.screenshot({ path: path.join(evidenceDir, '08-dsh-visual-ui-workbench-stage.png') });
    await page.keyboard.press('Escape');
    console.log('PASS | 8. Right-rail DSH Workbench + 5th plugin type (Workbench) + Visual UI Stage verified cleanly');

    assert.deepEqual(pageErrors, [], 'Zero uncaught renderer page errors');
  } finally {
    if (app) {
      try {
        const child = app.process();
        await Promise.race([
          app.evaluate(({ app: electronApp }) => electronApp.quit()),
          sleep(5000),
        ]).catch(() => {});
        await until(() => child.exitCode !== null, 'Electron exit', 5000).catch(() => {
          try { child.kill('SIGKILL'); } catch (_) {}
        });
      } catch (_) {
        try { app.process().kill('SIGKILL'); } catch (_) {}
      }
    }
    modelServer.close();
    registryServer.close();
    try { fs.rmSync(owned, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch (_) {}
  }
})().catch(err => {
  console.error('FAIL | market-and-permission-ui.e2e.js:', err);
  process.exit(1);
});
