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
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(20000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  try {
    await page.addInitScript(() => {
      const noop = () => {};
      window.grokbot = {
        isDesktop: true,
        loadState: async () => ({ bots: [] }),
        saveState: async () => ({ ok: true }),
        getConfig: async () => ({ hasKey: false, profiles: [] }),
        channelStatus: async () => ({}),
        info: async () => ({ version: 'test' }),
        listTasks: async () => ({ ok: true, tasks: [] }),
        onDelta: noop, onDone: noop, onError: noop,
        onGameRoomRecordingChanged: noop, onTaskUpdate: noop
      };
    });
    await page.goto(FILE, { waitUntil: 'load' });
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
      const state = { version: 7, bots: [baseBot('existing', 'Existing Bot')], activeId: 'existing', primaryBotId: 'existing', shared: { files: [], skills: [] } };
      const fixture = window.__fixture = { state, createRequests: [], chatRequests: [] };
      const noop = () => {};
      window.grokbot = {
        isDesktop: true,
        info: async () => ({ version: 'test' }),
        loadState: async () => state,
        saveState: async next => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => ({ hasKey: false, profiles: [], model: '' }),
        channelStatus: async () => ({}),
        listTasks: async () => ({ ok: true, tasks: [] }),
        listAgents: async () => ({ ok: true, agents: [] }),
        listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [
          { id: 'dsh', name: 'DeepSeek', kind: 'api', available: true, authentication: 'api-config' },
          { id: executorId, name: 'New Remote Agent', kind: 'agui', available: true, authentication: 'host-config' }
        ] }),
        createBot: async request => {
          fixture.createRequests.push(JSON.parse(JSON.stringify(request)));
          const bot = Object.assign(baseBot('created-agui', request.name), {
            harness: executorId, agent: null,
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
    await creationPage.goto(FILE, { waitUntil: 'load' });
    await creationPage.waitForTimeout(450);
    const newBotHitTest = await creationPage.evaluate(() => {
      const button = document.getElementById('btn-new-bot');
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { button: button.id, hit: hit && (hit.id || hit.className || hit.tagName), target: !!hit && (hit === button || button.contains(hit)) };
    });
    if (!newBotHitTest.target) process.stdout.write('Pointer hit test: #btn-new-bot center intercepted by ' + newBotHitTest.hit + '; keyboard path tested instead.\n');
    await creationPage.locator('#btn-new-bot').focus();
    await creationPage.keyboard.press('Enter');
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
    const createRequest = await creationPage.evaluate(() => window.__fixture.createRequests.at(-1));
    assert.equal(createRequest.name, 'New Remote Bot');
    assert.equal(createRequest.executorId, 'agui:cccccccccccccccc');
    assert.equal(createRequest.persona, '');
    assert.equal(createRequest.model, undefined, 'AG-UI Bot creation must omit API model selection');
    assert.match(createRequest.requestId, /^[a-f0-9-]{36}$/i);
    assert.match(await creationPage.locator('#bot-header').innerText(), /External Agent · bound|外部 Agent · 已绑定/);
    await creationPage.fill('#chat-input', 'Headless AG-UI request');
    await creationPage.click('#btn-send');
    await creationPage.waitForFunction(() => window.__fixture.chatRequests.length === 1);
    const chatRequest = await creationPage.evaluate(() => window.__fixture.chatRequests[0]);
    assert.equal(chatRequest.botId, 'created-agui', 'the production composer must dispatch the created AG-UI Bot');
    assert.ok(chatRequest.messages.some((message) => message.role === 'user' && (message.content || message.text) === 'Headless AG-UI request'),
      'the dispatched chat request must include the submitted user message');
    await creationPage.evaluate(() => {
      const id = 'cccccccccccccccc';
      const bot = window.__fixture.state.bots.find((item) => item.id === 'created-agui');
      const bridge = {
        listExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: [
          { id: 'agui:' + id, kind: 'agui', name: 'New Remote Agent', available: true, capabilities: { modelSelectionSupported: true } }
        ] }),
        inspectExecutor: async () => ({ ok: true, binding: { executorId: 'agui:' + id, transport: 'agui', model: '', revision: 1, generation: 1 }, state: { status: 'running', runId: 'ui-run-1' }, busy: true }),
        switchExecutor: async () => ({ ok: true }),
        stopExecutor: async () => ({ ok: true, binding: { executorId: 'agui:' + id, transport: 'agui', model: '', revision: 1, generation: 1 }, state: { status: 'unknown', runId: 'ui-run-1', reason: 'Remote outcome is not confirmed.' }, busy: false })
      };
      window.grokbot = bridge;
      window.bridge = bridge;
      window.OpenBotExecutorSwitch.init({ bridge, getActiveBot: () => bot, isChatView: () => true });
      window.__aguiExecutorBridge = bridge;
    });
    await creationPage.click('#btn-more');
    await creationPage.click('#toggle-config');
    await creationPage.waitForFunction(() => document.querySelector('#config-panel').classList.contains('agui-executor'));
    assert.equal(await creationPage.locator('#cfg-model').count(), 0, 'AG-UI Bot inspector must not render API model fields');
    assert.equal(await creationPage.locator('#cfg-provider').count(), 0, 'AG-UI Bot inspector must not render API connection fields');
    assert.equal(await creationPage.locator('#cfg-tools-enabled').isHidden(), true, 'AG-UI Bot inspector must hide tool controls');
    assert.equal(await creationPage.locator('#cfg-harness').isHidden(), true, 'AG-UI Bot inspector must hide local runtime controls');
    assert.equal(await creationPage.locator('#cfg-temp').isHidden(), true, 'AG-UI Bot inspector must hide model generation settings');
    await creationPage.locator('#bot-header [data-executor-switch-trigger]').click();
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

    assert.deepEqual(pageErrors, [], 'renderer should not produce page errors');
    process.stdout.write('Synthetic-bridge screenshots: ' + evidenceDir + '\n');
  } finally {
    await browser.close();
  }
});
