'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const FILE = 'file://' + path.join(ROOT, 'renderer', 'index.html');

function chromiumPath() {
  const candidates = [process.env.OPENBOT_TEST_CHROMIUM];
  try { candidates.push(chromium.executablePath()); } catch (_) {}
  candidates.push(
    path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  );
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

test('external AG-UI settings, creation picker, and executor switch use the controlled connection contract', { timeout: 90000 }, async () => {
  const executablePath = chromiumPath();
  assert.ok(executablePath, 'Chromium is required for the headless renderer check');
  const evidenceDir = process.env.OPENBOT_UI_EVIDENCE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-agui-ui-'));
  fs.mkdirSync(evidenceDir, { recursive: true });
  const browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
  const externalRequests = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (/^https?:/i.test(url)) { externalRequests.push(url); return route.abort(); }
    return route.continue();
  });
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(20000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  async function openLocationInspector(target) {
    if (!await target.locator('#cfg-name').isVisible()) {
      await target.click('#btn-more');
      await target.click('#toggle-config');
    }
    const toolsToggle = target.locator('#inspector-tools-toggle');
    await toolsToggle.waitFor({ state: 'visible' });
    if (await toolsToggle.getAttribute('aria-expanded') !== 'true') await toolsToggle.click();
    await target.locator('#cfg-execution-location').waitFor({ state: 'visible' });
  }

  try {
    await page.addInitScript(() => {
      const noop = () => {};
      window.grokbot = {
        isDesktop: true,
        loadState: async () => ({ bots: [] }),
        saveState: async () => ({ ok: true }),
        getConfig: async () => ({ hasKey: false, profiles: [] }),
        channelStatus: async () => ({}),
        listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [], features: [] }),
        info: async () => ({ version: 'test' }),
        listTasks: async () => ({ ok: true, tasks: [] }),
        agentWorkspaceSnapshot: async () => ({ workspace: { name: 'Synthetic local agents' }, agents: [], bots: [], errors: [] }),
        nasPlugin: async () => ({ ok: true, plugin: { installed: false, enabled: false, state: 'not-installed' }, overview: { nodes: [] } }),
        onDelta: noop, onDone: noop, onError: noop,
        onGameRoomRecordingChanged: noop, onTaskUpdate: noop
      };
    });
    // Match the explicit English launches below, independent of the host locale.
    await page.goto(FILE + '?uiLanguage=zh-CN', { waitUntil: 'load' });
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    await page.waitForTimeout(250);
    await page.click('#btn-settings');
    await page.click('#set-tab-apps');
    await page.evaluate(() => window.OpenBotDialogs.settings('apps', true));

    await page.evaluate(() => {
      const store = [
        { id: 'aaaaaaaaaaaaaaaa', name: 'Research Agent', endpoint: 'https://agent.example/stream', revision: 2, enabled: true, hasCredential: true },
        { id: 'bbbbbbbbbbbbbbbb', name: 'Dormant Agent', endpoint: 'https://dormant.example/stream', revision: 4, enabled: false, hasCredential: false }
      ];
      const calls = [];
      const disclosure = {
        text: '纯文字；不支持工具、续接或远程取消。',
        textEn: 'Text only; tools, resume, and remote cancellation are unsupported.',
        remoteCancel: false,
        tools: false,
        resume: false
      };
      const clone = (value) => JSON.parse(JSON.stringify(value));
      const bridge = {
        aguiConnectionsStatus: async () => ({ ok: true, connections: clone(store), disclosure: clone(disclosure) }),
        aguiConnectionsAction: async (request) => {
          calls.push(clone(request));
          if (request.action === 'disable') {
            const current = store.find((item) => item.id === request.id);
            if (!current || current.revision !== request.expectedRevision) return { ok: false, code: 'AGUI_STALE_REVISION', message: '连接已变化，请重新读取。' };
            current.enabled = false;
            current.revision += 1;
            return { ok: true };
          }
          if (request.action === 'save') {
            let current = request.id ? store.find((item) => item.id === request.id) : null;
            if (request.id && (!current || current.revision !== request.expectedRevision)) return { ok: false, code: 'AGUI_STALE_REVISION', message: '连接已变化，请重新读取。' };
            const isNew = !current;
            if (isNew) {
              current = { id: 'cccccccccccccccc', revision: 0, enabled: true, hasCredential: false };
              store.push(current);
            }
            current.name = request.name;
            current.endpoint = request.endpoint;
            current.enabled = request.enabled === true;
            if (request.credential.operation === 'set') current.hasCredential = true;
            if (request.credential.operation === 'clear') current.hasCredential = false;
            current.revision = isNew ? 1 : current.revision + 1;
            return { ok: true };
          }
          return { ok: false, message: 'Unsupported action' };
        },
        listCreationExecutors: async () => ({
          ok: true,
          defaultExecutorId: 'dsh',
          executors: [
            { id: 'dsh', name: 'DeepSeek', kind: 'api', available: true, authentication: 'api-config' },
            ...store.map((item) => ({ id: 'agui:' + item.id, name: item.name, kind: 'agui', available: item.enabled, authentication: 'host-config' }))
          ]
        })
      };
      window.__aguiStore = store;
      window.__aguiCalls = calls;
      window.__aguiBridge = bridge;
      window.grokbot = bridge;
      window.bridge = bridge;
      window.OpenBotAguiConnections.init({ bridge });
    });

    await page.waitForFunction(() => document.querySelectorAll('#agui-connections-list .agui-connection-row').length === 2);
    assert.match(await page.locator('#agui-connections-disclosure').innerText(), /不支持工具|tools.*unsupported/i);
    assert.equal(await page.locator('#agui-connection-token').getAttribute('type'), 'password');
    assert.deepEqual(await page.locator('#agui-connections-list .agui-connection-state').allInnerTexts(), ['已启用', '已停用']);
    await page.screenshot({ path: path.join(evidenceDir, 'agui-connections-settings.png'), fullPage: false });

    const secret = 'test-only-bearer-fixture';
    const callsBeforeInvalid = await page.evaluate(() => window.__aguiCalls.length);
    assert.equal(await page.locator('#agui-connections-editor-summary').isHidden(), true,
      'the add state must not show a second interactive add summary beside the Add connection button');
    await page.click('#agui-connections-add');
    assert.equal(await page.locator('#agui-connections-editor-summary').isHidden(), true,
      'the add button is the only visible add entry point while the new connection form is open');
    await page.fill('#agui-connection-name', 'n'.repeat(65));
    assert.equal(await page.locator('#agui-connection-name').getAttribute('maxlength'), '64');
    assert.equal((await page.locator('#agui-connection-name').inputValue()).length, 64, 'the browser should enforce the host name limit');

    await page.fill('#agui-connection-name', 'New Remote Agent');
    await page.fill('#agui-connection-endpoint', 'http://public.example/stream');
    await page.click('#agui-connection-save');
    assert.match(await page.locator('#agui-connections-status').innerText(), /HTTP.*仅允许|HTTP.*loopback/i);
    assert.equal(await page.evaluate(() => window.__aguiCalls.length), callsBeforeInvalid, 'invalid HTTP endpoints must not reach the bridge');
    await page.fill('#agui-connection-endpoint', 'http://127.1/stream');
    await page.click('#agui-connection-save');
    assert.match(await page.locator('#agui-connections-status').innerText(), /HTTP.*仅允许|HTTP.*loopback/i);
    assert.equal(await page.evaluate(() => window.__aguiCalls.length), callsBeforeInvalid, 'non-literal loopback spellings must not reach the bridge');

    await page.fill('#agui-connection-endpoint', 'https://new-agent.example/stream');
    await page.fill('#agui-connection-token', secret);
    await page.click('#agui-connection-save');
    await page.waitForFunction(() => document.querySelectorAll('#agui-connections-list .agui-connection-row').length === 3);
    const createdCall = await page.evaluate(() => window.__aguiCalls.at(-1));
    assert.deepEqual(createdCall, {
      action: 'save', name: 'New Remote Agent', endpoint: 'https://new-agent.example/stream', enabled: true,
      credential: { operation: 'set', token: secret }
    });
    assert.equal(await page.locator('#agui-connection-token').inputValue(), '', 'secret input must clear after save');
    assert.equal((await page.locator('body').innerText()).includes(secret), false, 'secret must not appear in rendered text');

    const researchRow = page.locator('#agui-connections-list .agui-connection-row').filter({ hasText: 'Research Agent' });
    await researchRow.locator('.agui-connection-edit').click();
    assert.equal(await page.locator('#agui-connections-editor-summary').isHidden(), false,
      'editing keeps its summary so the current edit target remains clear');
    assert.match(await page.locator('#agui-connections-editor-summary').innerText(), /编辑：Research Agent/);
    assert.equal(await page.locator('#agui-connection-token').inputValue(), '', 'saved credentials must never be read back into the password field');
    await page.fill('#agui-connection-endpoint', 'https://changed.example/stream');
    const callsBeforeEndpointChange = await page.evaluate(() => window.__aguiCalls.length);
    await page.click('#agui-connection-save');
    assert.match(await page.locator('#agui-connections-status').innerText(), /端点已更改|Endpoint changed/i);
    assert.equal(await page.evaluate(() => window.__aguiCalls.length), callsBeforeEndpointChange, 'endpoint changes with a saved credential require a new token or explicit clear');
    await page.fill('#agui-connection-token', secret);
    await page.click('#agui-connection-save');
    await page.waitForFunction(() => document.querySelector('#agui-connections-list .agui-connection-row code').textContent.includes('changed.example'));
    assert.deepEqual(await page.evaluate(() => window.__aguiCalls.at(-1).credential), { operation: 'set', token: secret });

    const dormantRow = page.locator('#agui-connections-list .agui-connection-row').filter({ hasText: 'Dormant Agent' });
    await dormantRow.locator('.agui-connection-toggle').click();
    await page.waitForFunction(() => document.querySelector('#agui-connections-list .agui-connection-row[role="listitem"]') &&
      Array.from(document.querySelectorAll('#agui-connections-list .agui-connection-row')).some((row) => row.innerText.includes('Dormant Agent') && row.innerText.includes('已启用')));
    const enabledCall = await page.evaluate(() => window.__aguiCalls.at(-1));
    assert.deepEqual(enabledCall.credential, { operation: 'keep' });
    assert.equal(enabledCall.action, 'save');

    const researchRowAfterSave = page.locator('#agui-connections-list .agui-connection-row').filter({ hasText: 'Research Agent' });
    await researchRowAfterSave.locator('.agui-connection-edit').click();
    await page.check('#agui-connection-clear-token');
    await page.click('#agui-connection-save');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#agui-connections-list .agui-connection-row')).some((row) => row.innerText.includes('Research Agent') && row.innerText.includes('无 Bearer')));
    assert.deepEqual(await page.evaluate(() => window.__aguiCalls.at(-1).credential), { operation: 'clear' });

    const researchRowForDisable = page.locator('#agui-connections-list .agui-connection-row').filter({ hasText: 'Research Agent' });
    await researchRowForDisable.locator('.agui-connection-toggle').click();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#agui-connections-list .agui-connection-row')).some((row) => row.innerText.includes('Research Agent') && row.innerText.includes('已停用')));
    const disableCall = await page.evaluate(() => window.__aguiCalls.at(-1));
    assert.equal(disableCall.action, 'disable');
    assert.equal(disableCall.id, 'aaaaaaaaaaaaaaaa');
    assert.equal(disableCall.expectedRevision, 4);

    const creationPage = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
    await creationPage.route('**/*', route => {
      const url = route.request().url();
      if (/^https?:/i.test(url)) { externalRequests.push(url); return route.abort(); }
      return route.continue();
    });
    creationPage.setDefaultTimeout(10000);
    creationPage.setDefaultNavigationTimeout(20000);
    creationPage.on('pageerror', (error) => pageErrors.push(error.message));
    // The production renderer captures window.grokbot once during startup.
    // Seed a complete synthetic bridge before the inline renderer script runs.
    await creationPage.addInitScript(() => {
      const connectionId = 'cccccccccccccccc';
      const executorId = 'agui:' + connectionId;
      const baseBot = (id, name) => ({ id, name, color: '#5b8cff', avatar: 'orbit', model: '', persona: '', temperature: .7,
        harness: 'dsh', agent: null, toolsEnabled: false, executionLocation: 'local', messages: [], files: [], skills: [],
        channels: { telegram: { connected: false, token: '' } }, memory: { profile: '', journal: [] } });
      const nodeBot = Object.assign(baseBot('existing', 'Existing Bot'), {
        executionLocation: 'node', nodeHostId: 'fixture-host', settingsRevision: 5,
        messages: [{ role: 'bot', text: 'Preserved Node chat history' }]
      });
      const restoredState = sessionStorage.getItem('__aguiNodeState');
      const state = restoredState ? JSON.parse(restoredState)
        : { version: 7, bots: [nodeBot], activeId: 'existing', primaryBotId: 'existing', shared: { files: [], skills: [] } };
      const fixture = window.__fixture = { state, createRequests: [], chatRequests: [], nodeBindRequests: [], switchRequests: [] };
      const noop = () => {};
      window.grokbot = {
        isDesktop: true,
        info: async () => ({ version: 'test' }),
        loadState: async () => state,
        saveState: async next => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => ({ hasKey: false, profiles: [], model: '' }),
        channelStatus: async () => ({}),
        listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [], features: [] }),
        listTasks: async () => ({ ok: true, tasks: [] }),
        agentWorkspaceSnapshot: async () => ({ workspace: { name: 'Synthetic local agents' }, agents: [], bots: [], errors: [] }),
        nasPlugin: async () => ({ ok: true, plugin: { installed: false, enabled: false, state: 'not-installed' }, overview: { nodes: [] } }),
        listAgents: async () => ({ ok: true, agents: [] }),
        listExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [
          { id: 'dsh', kind: 'api', name: 'DeepSeek', available: true },
          { id: executorId, kind: 'agui', name: 'New Remote Agent', available: true, capabilities: { modelSelectionSupported: true } }
        ] }),
        inspectExecutor: async botId => {
          const bot = state.bots.find(item => item.id === botId);
          const isAgui = !!(bot && (bot.executorBinding?.transport === 'agui' || bot.harness === executorId));
          return { ok: true, binding: isAgui
            ? { executorId, transport: 'agui', model: '', revision: bot?.executorBinding?.revision || 1, generation: bot?.executorBinding?.generation || 1 }
            : { executorId: bot?.executorBinding?.executorId || bot?.harness || 'dsh', transport: bot?.executorBinding?.transport || '', model: '', revision: bot?.executorBinding?.revision || 3, generation: 1 },
            state: isAgui ? { status: 'running', runId: 'ui-run-1' } : { status: 'idle' }, busy: isAgui };
        },
        switchExecutor: async request => { fixture.switchRequests.push(JSON.parse(JSON.stringify(request))); return { ok: true }; },
        stopExecutor: async () => ({ ok: true, binding: { executorId, transport: 'agui', model: '', revision: 1, generation: 1 }, state: { status: 'unknown', runId: 'ui-run-1', reason: 'Remote outcome is not confirmed.' }, busy: false }),
        nodeGet: async () => ({ id: 'fixture-node', hostId: 'fixture-host', name: 'Fixture Node', defaultNodeId: 'fixture-node',
          nodes: [{ id: 'fixture-node', hostId: 'fixture-host', name: 'Fixture Node' }] }),
        nodeExecutionStatus: async () => ({ defaultNodeId: 'fixture-node', nodes: [{ id: 'fixture-node', nodeId: 'fixture-node', hostId: 'fixture-host', connected: true,
          bots: [{ id: 'existing', available: true, toolsEnabled: true }, { id: 'created-agui', available: true, toolsEnabled: true }] }] }),
        nodeBindBot: async request => {
          fixture.nodeBindRequests.push(JSON.parse(JSON.stringify(request)));
          const target = state.bots.find(item => item.id === request.botId);
          if (!target || (target.settingsRevision || 0) !== request.expectedRevision) return { ok: false, message: 'Bot settings changed.' };
          if (request.executionLocation !== 'local' || Object.prototype.hasOwnProperty.call(request, 'hostId')) return { ok: false, message: 'Fixture accepts only explicit local binding.' };
          target.executionLocation = 'local';
          target.settingsRevision++;
          return { ok: true, state: JSON.parse(JSON.stringify(state)) };
        },
        listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [
          { id: 'dsh', name: 'DeepSeek', kind: 'api', available: true, authentication: 'api-config' },
          { id: executorId, name: 'New Remote Agent', kind: 'agui', available: true, authentication: 'host-config' }
        ] }),
        createBot: async request => {
          fixture.createRequests.push(JSON.parse(JSON.stringify(request)));
          const bot = Object.assign(baseBot('created-agui', request.name), {
            harness: executorId, agent: null,
            messages: [{ role: 'bot', text: 'Preserved AG-UI history fixture' }],
            executorBinding: { schema: 1, executorId, transport: 'agui', model: '', revision: 1, generation: 1, connectionId, connectionRevision: 1 }
          });
          state.bots.unshift(bot);
          state.activeId = bot.id;
          return { ok: true, botId: bot.id, state };
        },
        chat: async request => { fixture.chatRequests.push(JSON.parse(JSON.stringify(request))); return { ok: true }; },
        onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
        onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop
      };
    });
    await creationPage.goto(FILE + '?uiLanguage=zh-CN', { waitUntil: 'load' });
    assert.equal(await creationPage.locator('html').getAttribute('lang'), 'zh-CN');
    await creationPage.waitForTimeout(450);
    await creationPage.click('#btn-sidebar-create');
    await creationPage.waitForFunction(() => !document.querySelector('#sidebar-create-menu').hidden);
    const newBotHitTest = await creationPage.evaluate(() => {
      const button = document.getElementById('btn-new-bot');
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { button: button.id, hit: hit && (hit.id || hit.className || hit.tagName), target: !!hit && (hit === button || button.contains(hit)) };
    });
    if (!newBotHitTest.target) process.stdout.write('Pointer hit test: #btn-new-bot center intercepted by ' + newBotHitTest.hit + '; keyboard path tested instead.\n');
    await creationPage.locator('#btn-new-bot').focus();
    await creationPage.keyboard.press('Enter');
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-new-bot-trigger-state.png'), fullPage: false });
    await creationPage.waitForFunction(() => !document.querySelector('#m-executor-trigger').disabled);
    await creationPage.click('#m-executor-trigger');
    await creationPage.fill('#m-executor-search', 'New Remote Agent');
    const creationOption = creationPage.locator('#m-executor-options [data-executor-id="agui:cccccccccccccccc"]');
    await creationOption.waitFor({ state: 'visible' });
    assert.equal(await creationOption.locator('.executor-status').isHidden(), true, 'AG-UI selection must not show a model/service availability light');
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-new-bot-picker.png'), fullPage: false });
    await creationOption.click();
    assert.equal(await creationPage.locator('#m-model-row').isHidden(), true, 'AG-UI Bots do not expose model controls');
    assert.match(await creationPage.locator('#m-executor-note').innerText(), /已保存的外部 Agent|saved external Agent/i);
    await creationPage.fill('#m-name', 'New Remote Bot');
    await creationPage.click('#m-create');
    await creationPage.locator('#modal-mask').waitFor({ state: 'hidden' });
    const createdBot = await creationPage.evaluate(() => window.__fixture.state.bots.find((bot) => bot.id === 'created-agui'));
    assert.ok(createdBot, 'creating from the external Agent selection should open the newly created Bot');
    assert.equal(createdBot.harness, 'agui:cccccccccccccccc');
    assert.equal(createdBot.agent, null);
    assert.equal(createdBot.model, '');
    assert.match(await creationPage.locator('#bot-list .bot-item[data-id="created-agui"] .bsub').innerText(), /AG-UI · 已绑定/,
      'the sidebar must describe the external binding instead of implying a missing API model');
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-created-bot-header.png'), fullPage: false });
    const createRequest = await creationPage.evaluate(() => window.__fixture.createRequests.at(-1));
    assert.equal(createRequest.name, 'New Remote Bot');
    assert.equal(createRequest.executorId, 'agui:cccccccccccccccc');
    assert.equal(createRequest.persona, '');
    assert.equal(createRequest.model, undefined, 'AG-UI Bot creation must omit API model selection');
    assert.match(createRequest.requestId, /^[a-f0-9-]{36}$/i);
    assert.match(await creationPage.locator('#bot-header').innerText(), /外部 Agent|External agent/i,
      'the header must identify an external Agent using the current product label');
    assert.match(await creationPage.locator('#composer-executor-mount [data-executor-switch-trigger]').innerText(), /外部 AG-UI|External AG-UI/i,
      'the composer executor control must identify the current AG-UI transport');
    await openLocationInspector(creationPage);
    await creationPage.waitForFunction(() => document.querySelector('#config-panel').classList.contains('agui-executor'));
    await creationPage.waitForFunction(() => document.querySelector('#cfg-execution-location option[value="host:fixture-host"]'));
    assert.equal(await creationPage.locator('#cfg-execution-location').inputValue(), 'local');
    assert.equal(await creationPage.locator('#cfg-execution-location option[value="node"]').isDisabled(), true,
      'AG-UI Bots must not select the default cloud host');
    assert.equal(await creationPage.locator('#cfg-execution-location option[value="host:fixture-host"]').isDisabled(), true,
      'AG-UI Bots must not select a pinned cloud host');
    assert.match(await creationPage.locator('#cfg-execution-location-note').innerText(), /使用本机客户端.*云端主机选项已禁用.*先切换到其他执行器/);
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-local-location.png'), fullPage: false });
    await creationPage.click('#btn-more');
    await creationPage.click('#toggle-config');
    await creationPage.fill('#chat-input', 'Headless AG-UI request');
    await creationPage.click('#btn-send');
    await creationPage.waitForFunction(() => window.__fixture.chatRequests.length === 1);
    const chatRequest = await creationPage.evaluate(() => window.__fixture.chatRequests[0]);
    assert.equal(chatRequest.botId, 'created-agui', 'the production composer must dispatch the created AG-UI Bot');
    assert.ok(chatRequest.messages.some((message) => message.role === 'user' && (message.content || message.text) === 'Headless AG-UI request'),
      'the dispatched chat request must include the submitted user message');
    await creationPage.click('#btn-more');
    await creationPage.click('#toggle-config');
    await creationPage.waitForFunction(() => document.querySelector('#config-panel').classList.contains('agui-executor'));
    assert.equal(await creationPage.locator('#cfg-model').count(), 0, 'AG-UI Bot inspector must not render API model fields');
    assert.equal(await creationPage.locator('#cfg-provider').count(), 0, 'AG-UI Bot inspector must not render API connection fields');
    assert.equal(await creationPage.locator('#cfg-tools-enabled').isHidden(), true, 'AG-UI Bot inspector must hide tool controls');
    assert.equal(await creationPage.locator('#cfg-harness').isHidden(), true, 'AG-UI Bot inspector must hide local runtime controls');
    assert.equal(await creationPage.locator('#cfg-temp').isHidden(), true, 'AG-UI Bot inspector must hide model generation settings');
    await creationPage.locator('#composer-executor-mount [data-executor-switch-trigger]').click();
    await creationPage.locator('#ob-executor-switch-overlay:not([hidden])').waitFor();
    await creationPage.waitForFunction(() => document.querySelector('#ob-executor-switch-options [data-executor-id="agui:cccccccccccccccc"]'));
    await creationPage.waitForFunction(() => {
      const status = document.querySelector('.ob-executor-switch-status');
      return status && status.dataset.state && status.dataset.state !== 'loading';
    });
    const executorStatus = await creationPage.locator('.ob-executor-switch-status').evaluate((node) => ({ state: node.dataset.state, text: node.textContent }));
    assert.equal(executorStatus.state, 'running', JSON.stringify(executorStatus));
    assert.equal(await creationPage.locator('.ob-executor-switch-settings').isHidden(), true, 'AG-UI has no model or transport configuration controls');
    assert.equal(await creationPage.locator('[data-executor-switch-stop]').innerText(), '停止等待');
    assert.match(await creationPage.locator('.ob-executor-switch-running').innerText(), /远端任务已停止/);
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-executor-switch-running.png'), fullPage: false });
    await creationPage.click('[data-executor-switch-stop]');
    await creationPage.locator('.ob-executor-switch-review:not([hidden])').waitFor();
    assert.match(await creationPage.locator('.ob-executor-switch-status').innerText(), /远端任务是否停止尚未确认/);
    assert.equal(await creationPage.locator('.ob-executor-switch-review').isVisible(), true, 'unknown outcomes must remain on the existing manual review path');
    await creationPage.locator('[data-executor-switch-close]').click();
    await creationPage.evaluate(() => {
      const select = document.querySelector('#cfg-execution-location');
      select.value = 'node';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await creationPage.waitForFunction(() => document.querySelector('#cfg-execution-location-note').textContent.includes('switch') ||
      document.querySelector('#cfg-execution-location-note').textContent.includes('切换到其他执行器'));
    assert.equal(await creationPage.evaluate(() => window.__fixture.nodeBindRequests.length), 0,
      'the renderer guard must refuse cloud routing even if a disabled option is programmatically selected');
    await creationPage.locator('#bot-list .bot-item[data-id="existing"]').click();
    await creationPage.waitForFunction(() => window.__fixture.state.activeId === 'existing');
    assert.doesNotMatch(await creationPage.locator('#bot-header').innerText(), /外部 Agent|External agent/i,
      'a Node-bound Bot must not inherit the AG-UI connection label');
    assert.doesNotMatch(await creationPage.locator('#bot-list .bot-item[data-id="existing"] .bsub').innerText(), /AG-UI · 已绑定/,
      'the sidebar must not label the Node-bound Bot as AG-UI');
    assert.equal(await creationPage.locator('#composer-executor-mount [data-executor-switch-trigger]').count(), 0,
      'a Node-bound Bot hides the local executor switch until it is explicitly returned to this Mac');
    await openLocationInspector(creationPage);
    await creationPage.locator('#cfg-execution-location').scrollIntoViewIfNeeded();
    assert.equal(await creationPage.locator('#cfg-execution-location').inputValue(), 'host:fixture-host');
    const localRevision = await creationPage.evaluate(() => window.__fixture.state.bots.find(bot => bot.id === 'existing').settingsRevision);
    const nodeHistory = await creationPage.evaluate(() => JSON.parse(JSON.stringify(window.__fixture.state.bots.find(bot => bot.id === 'existing').messages)));
    await creationPage.locator('#cfg-execution-location').selectOption('local');
    await creationPage.waitForFunction(() => window.__fixture.nodeBindRequests.length === 1);
    const localBindRequest = await creationPage.evaluate(() => window.__fixture.nodeBindRequests[0]);
    assert.deepEqual(localBindRequest, { botId: 'existing', expectedRevision: localRevision, executionLocation: 'local' },
      'Node-to-local must use the explicit local bind shape without hostId');
    await creationPage.waitForFunction(() => window.__fixture.state.bots.find(bot => bot.id === 'existing').executionLocation === 'local');
    const returnedLocalBot = await creationPage.evaluate(() => window.__fixture.state.bots.find(bot => bot.id === 'existing'));
    assert.deepEqual(returnedLocalBot.messages, nodeHistory, 'applying the host service state must preserve existing chat history');
    assert.equal(returnedLocalBot.nodeHostId, 'fixture-host', 'the local transition retains the saved host pin for explicit future use');

    await creationPage.evaluate(() => {
      const fixture = window.__fixture;
      const bot = fixture.state.bots.find(item => item.id === 'created-agui');
      bot.executionLocation = 'node';
      bot.nodeHostId = 'fixture-host';
      bot.settingsRevision = (bot.settingsRevision || 0) + 1;
      fixture.state.activeId = bot.id;
      fixture.state.configOpen = false;
      sessionStorage.setItem('__aguiNodeState', JSON.stringify(fixture.state));
    });
    await creationPage.reload();
    await creationPage.waitForFunction(() => document.querySelector('#chat-input'));
    await openLocationInspector(creationPage);
    await creationPage.waitForFunction(() => document.querySelector('#config-panel').classList.contains('agui-executor'));
    assert.equal(await creationPage.locator('#cfg-execution-location').inputValue(), 'host:fixture-host');
    assert.equal(await creationPage.locator('#cfg-execution-location option[value="local"]').isDisabled(), false,
      'an AG-UI Bot in an inconsistent Node state must still offer an explicit local return');
    assert.match(await creationPage.locator('#cfg-execution-location-note').innerText(), /仍绑定节点.*结束或核查节点工作.*切回本机.*对话和待核查记录会保留/,
      JSON.stringify(await creationPage.evaluate(() => ({ activeId: window.__fixture.state.activeId, bot: window.__fixture.state.bots.find(bot => bot.id === 'created-agui') }))));
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-node-location-return.png'), fullPage: false });
    await creationPage.setViewportSize({ width: 980, height: 760 });
    await creationPage.emulateMedia({ colorScheme: 'dark' });
    await creationPage.locator('#cfg-execution-location-note').scrollIntoViewIfNeeded();
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-node-location-return-dark-zh-980.png'), fullPage: false });
    await creationPage.emulateMedia({ colorScheme: 'light' });
    await creationPage.setViewportSize({ width: 1440, height: 940 });
    assert.equal(await creationPage.locator('#cfg-execution-location option[value="host:fixture-host"]').isDisabled(), true,
      'an inconsistent AG-UI Bot remains barred from cloud-host selection');
    const aguiNodeRevision = await creationPage.evaluate(() => window.__fixture.state.bots.find(bot => bot.id === 'created-agui').settingsRevision);
    const aguiNodeHistory = await creationPage.evaluate(() => JSON.parse(JSON.stringify(window.__fixture.state.bots.find(bot => bot.id === 'created-agui').messages)));
    await creationPage.locator('#cfg-execution-location').selectOption('local');
    await creationPage.waitForFunction(() => window.__fixture.nodeBindRequests.length === 1);
    assert.deepEqual(await creationPage.evaluate(() => window.__fixture.nodeBindRequests[0]),
      { botId: 'created-agui', expectedRevision: aguiNodeRevision, executionLocation: 'local' },
      'the inconsistent AG-UI+Node state must return through the explicit local API without hostId');
    await creationPage.waitForFunction(() => window.__fixture.state.bots.find(bot => bot.id === 'created-agui').executionLocation === 'local');
    const returnedAguiLocalBot = await creationPage.evaluate(() => window.__fixture.state.bots.find(bot => bot.id === 'created-agui'));
    assert.deepEqual(returnedAguiLocalBot.messages, aguiNodeHistory,
      'the explicit local return must apply the authoritative state without deleting the Bot history');

    await creationPage.evaluate(() => {
      const fixture = window.__fixture;
      fixture.state.configOpen = true;
      sessionStorage.setItem('__aguiNodeState', JSON.stringify(fixture.state));
    });
    await creationPage.goto(FILE + '?uiLanguage=en', { waitUntil: 'load' });
    await creationPage.waitForFunction(() => document.documentElement.lang === 'en' && document.querySelector('#chat-input'));
    await openLocationInspector(creationPage);
    await creationPage.setViewportSize({ width: 980, height: 760 });
    assert.match(await creationPage.locator('#cfg-execution-location-note').innerText(), /Cloud host options are disabled/);
    await creationPage.locator('#cfg-execution-location-note').scrollIntoViewIfNeeded();
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-local-location-light-en-980.png'), fullPage: false });
    await creationPage.evaluate(() => {
      const fixture = window.__fixture;
      const bot = fixture.state.bots.find(item => item.id === 'existing');
      bot.executionLocation = 'node';
      bot.nodeHostId = 'fixture-host';
      fixture.state.activeId = 'existing';
      fixture.state.configOpen = false;
      sessionStorage.setItem('__aguiNodeState', JSON.stringify(fixture.state));
    });
    await creationPage.goto(FILE + '?uiLanguage=en', { waitUntil: 'load' });
    await creationPage.waitForFunction(() => document.documentElement.lang === 'en' && document.querySelector('#chat-input'));
    assert.doesNotMatch(await creationPage.locator('#bot-header').innerText(), /外部 Agent|External agent/i,
      'a Node-bound Bot must not inherit the AG-UI connection label');
    assert.doesNotMatch(await creationPage.locator('#bot-list .bot-item[data-id="existing"] .bsub').innerText(), /AG-UI · 已绑定/,
      'the sidebar must not label the Node-bound Bot as AG-UI');
    assert.equal(await creationPage.locator('#composer-executor-mount [data-executor-switch-trigger]').count(), 0,
      'the English Node-bound view must also omit the local executor switch');
    await creationPage.setViewportSize({ width: 980, height: 760 });
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-node-bound-light-en-980.png'), fullPage: false });
    await creationPage.setViewportSize({ width: 1440, height: 940 });
    await creationPage.emulateMedia({ colorScheme: 'dark' });
    await creationPage.screenshot({ path: path.join(evidenceDir, 'agui-node-bound-dark-en-1440.png'), fullPage: false });

    assert.deepEqual(pageErrors, [], 'renderer should not produce page errors');
    assert.deepEqual(externalRequests, [], 'No external requests are allowed in the synthetic UI run.');
    process.stdout.write('Synthetic-bridge screenshots: ' + evidenceDir + '\n');
  } finally {
    await browser.close();
  }
});
