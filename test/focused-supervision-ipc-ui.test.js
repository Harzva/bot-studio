'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const { validBotId } = require('../src/persistence');
const { registerWorkspaceIpc } = require('../src/main-domains/ipc-workspace');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { SUPERVISION_ACTIONS } = require('../src/unified-workspace-store');
const { createProjectWatchDesktop } = require('../src/project-watch-desktop');
const { getSupervisorBotScenarioPreset } = require('../src/supervisor-bot-scenario');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');

const ROOT = path.resolve(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const WORKSPACE_SOURCE = fs.readFileSync(path.join(ROOT, 'src/main-domains/ipc-workspace.js'), 'utf8');
const PRELOAD_SOURCE = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
const RENDERER_JS = fs.readFileSync(path.join(ROOT, 'renderer/openbot-session-health.js'), 'utf8');
const RENDERER_CSS = fs.readFileSync(path.join(ROOT, 'renderer/openbot-session-health.css'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');

test('production supervision IPC uses the structured text redactor expected by its renderer projections', () => {
  assert.match(MAIN_SOURCE, /registerWorkspaceIpc\(\{ handle, ipcMain, ctx: mainDomainCtx \}\)/);
  const match = WORKSPACE_SOURCE.match(/registerFocusedSupervisionIpc\(\{[\s\S]*?\n\s*\}\);/u);
  const redactor = match?.[0].match(/redactSecrets: require\('\.\.\/([^']+)'\)\.redactSecrets/u);
  assert(redactor, 'Production IPC must explicitly use the structured redactor');
  const { redactSecrets: realRedactor } = require('../src/' + redactor[1]);
  assert.equal(realRedactor('api_key=secret-value-123').text.includes('secret-value-123'), false);
});

function extractSection(source, startMarker, endMarker) {
  const from = source.indexOf(startMarker);
  const to = source.indexOf(endMarker, from + startMarker.length);
  assert.ok(from >= 0 && to > from, `Missing section ${startMarker}..${endMarker}`);
  return source.slice(from + startMarker.length, to);
}

function createFakeDom() {
  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.attributes = Object.create(null);
      this.listeners = Object.create(null);
      this.className = '';
      this.id = '';
      this.type = '';
      this.value = '';
      this.placeholder = '';
      this.title = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this._textContent = '';
    }
    get textContent() {
      if (this.children.length) {
        return this._textContent + this.children.map(c => c.textContent).join('');
      }
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = v == null ? '' : String(v);
      this.children = [];
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = '';
      for (const n of nodes) this.appendChild(n);
    }
    setAttribute(name, val) {
      this.attributes[name] = String(val);
      if (name === 'id') this.id = String(val);
    }
    getAttribute(name) {
      return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    dispatchEvent(event = {}) {
      const evt = { type: event.type || 'click', currentTarget: this, target: this, preventDefault() {}, ...event };
      const list = this.listeners[evt.type] || [];
      for (const fn of list) fn(evt);
    }
    click() {
      if (this.disabled) return;
      if (this.type === 'checkbox') this.checked = !this.checked;
      this.dispatchEvent({ type: this.type === 'checkbox' ? 'change' : 'click' });
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const matches = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) matches.push(child);
          walk(child);
        }
      };
      walk(this);
      return matches;
    }
  }

  function matchesSelector(node, selector) {
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    if (selector.startsWith('.')) return String(node.className || '').split(/\s+/).includes(selector.slice(1));
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      if (attr.startsWith('data-')) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return String(node.dataset[camel] ?? '') === expected;
      }
      return String(node.getAttribute(attr) ?? '') === expected;
    }
    return node.tagName.toLowerCase() === selector.toLowerCase();
  }

  const doc = {
    documentElement: { lang: 'zh-CN' },
    createElement: tag => new FakeElement(tag),
  };
  return { doc, FakeElement };
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@openbot.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'OpenBot Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'console.log("hello");\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return fs.realpathSync(repoDir);
}

async function buildHarness(t, options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-focused-ui-'));
  const userDataDir = path.join(tmpDir, 'user-data');
  const workspaceDir = path.join(userDataDir, 'unified-workspace');
  const repoDir = initTempGitRepo(path.join(tmpDir, 'sample-repo'));
  fs.mkdirSync(userDataDir, { recursive: true });

  let desktop = null;
  let service = null;
  t.after(async () => {
    try { if (desktop) await desktop.drain(); } catch (_) {}
    try { if (service) await service.close(); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  const jarvisBot = {
    id: 'jarvis',
    name: '贾维斯',
    isJarvis: true,
    harness: 'dsh',
    model: 'deepseek-flash',
    providerId: 'default',
    executionLocation: 'local',
    toolsEnabled: true,
  };
  const coderBot = {
    id: 'bot_coder',
    name: 'Codex 助手',
    harness: 'dsh',
    model: 'deepseek-flash',
    providerId: 'default',
    executionLocation: 'local',
    toolsEnabled: true,
  };
  const currentState = {
    bots: [jarvisBot, coderBot],
    primaryBotId: 'jarvis',
    activeId: 'bot_coder',
  };

  let executionClosing = false;
  let shutdownStarted = false;
  let winHidden = false;
  let winDestroyed = false;
  let appQuitCalls = 0;
  const workbenchEvents = [];
  const openedPaths = [];
  const trayInstances = [];

  class FakeTray {
    constructor(icon) {
      this.icon = icon;
      this.tooltip = '';
      this.menu = null;
      this.destroyed = false;
      this.handlers = new Map();
      trayInstances.push(this);
    }
    setToolTip(tip) { this.tooltip = tip; }
    setContextMenu(menu) { this.menu = menu; }
    on(event, fn) { this.handlers.set(event, fn); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }

  const fakeWin = {
    isDestroyed: () => winDestroyed,
    hide: () => { winHidden = true; },
    show: () => { winHidden = false; },
    focus: () => {},
    isMinimized: () => false,
    restore: () => {},
    getBounds: () => ({ x: 20, y: 30, width: 1200, height: 800 }),
  };

  const fakeApp = {
    getPath: name => (name === 'userData' ? userDataDir : tmpDir),
    quit: () => { appQuitCalls += 1; },
  };

  const fakeMenu = {
    buildFromTemplate: template => template,
  };

  const fakeNativeImage = {
    createFromPath: filePath => ({ path: filePath, isEmpty: () => false, resize: () => ({ resized: true, setTemplateImage() {} }) }),
    createEmpty: () => ({ empty: true }),
  };

  const trayContext = {
    app: fakeApp,
    fs,
    path,
    __dirname: ROOT,
    process: { platform: 'darwin' },
    win: fakeWin,
    APP_NAME: 'Bot Studio',
    Tray: options.disableTray ? undefined : FakeTray,
    Menu: fakeMenu,
    nativeImage: fakeNativeImage,
    uiText: zh => zh,
    focusStudioWindow: () => { winHidden = false; },
    stateFile: () => path.join(userDataDir, 'window-state.json'),
    unifiedProfileShutdownFence: false,
    get executionClosing() { return executionClosing; },
    profileWriteBlocked: false,
    mcpActivityHud: {
      visible: false, status() { return { windowVisible: this.visible }; },
      show() { this.visible = true; }, hide() { this.visible = false; },
    },
  };
  const trayCode = extractSection(MAIN_SOURCE, '/* FOCUSED_SUPERVISION_TRAY_START */', '/* FOCUSED_SUPERVISION_TRAY_END */');
  vm.runInNewContext(trayCode, trayContext, { filename: 'main.js (tray)' });

  service = new UnifiedWorkspaceService({
    dir: workspaceDir,
    getSnapshot: () => ({ bots: currentState.bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => currentState.bots.find(b => b.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: ({ bot }) => ({ adapterId: 'dsh', transport: 'api', hostId: 'local', requestedModel: bot.model, resolvedModel: bot.model }),
    execute: async () => ({ text: 'ok', finishReason: 'stop' }),
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
  });
  await service.files.ready();
  service.state({ spaceId: 'personal' });

  const registeredChecks = [{
    id: 'node-check',
    label: 'Syntax check',
    title: 'Syntax check',
    command: process.execPath,
    args: ['-c', 'app.js'],
    timeoutMs: 5000,
  }];

  desktop = createProjectWatchDesktop({
    getWorkspace: async () => service,
    getOrg: async () => ({ state: () => ({ spaces: [] }) }),
    getProjectCollaboration: () => ({
      call: async () => ({ ok: true }),
      enable: async () => ({ ok: true }),
    }),
    getState: () => currentState,
    getApi: () => ({ apiKey: 'fixture-local-key', baseUrl: 'https://example.invalid/v1', model: 'deepseek-flash' }),
    assertOpen: () => {
      if (executionClosing) throw Object.assign(new Error('APP_SHUTTING_DOWN：应用正在退出，请重新打开后再执行'), { code: 'APP_SHUTTING_DOWN' });
    },
    registeredChecks,
    runCodexTurn: options.runCodexTurn || (async ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'feature.txt'), 'implemented in isolated worktree\n', 'utf8');
      return { text: '已完成隔离改动并通过语法检查。' };
    }),
    getReviewer: ({ workerBotId }) => (workerBotId === 'jarvis' ? null : { id: 'jarvis', identity: 'jarvis-id', api: { apiKey: 'fixture-local-key', baseUrl: 'https://example.invalid/v1', model: 'deepseek-flash' } }),
    invokeReviewer: async () => ({
      finishReason: 'stop',
      tool_calls: [],
      text: JSON.stringify({
        decision: 'pass',
        reason: 'diff 与验证通过，未触及既有测试文件。',
        quotes: [{ criterion: 0, quote: '已完成隔离改动并通过语法检查。' }],
      }),
    }),
    authorizeReviewText: () => true,
  });

  const seededProject = service.command({
    spaceId: 'personal',
    scopeRevision: 0,
    operationId: 'seed_proj_' + crypto.randomUUID(),
    action: 'createProject',
    name: 'Focused Repo',
    ownerBotRef: service.botReference('personal', 'bot_coder'),
  }).entity;

  service.bindRoot(
    {
      spaceId: 'personal',
      scopeRevision: 0,
      projectId: seededProject.id,
      operationId: 'seed_root_' + crypto.randomUUID(),
    },
    repoDir
  );

  for (const botId of ['bot_coder', 'jarvis']) {
    service.command({
      spaceId: 'personal',
      scopeRevision: 0,
      operationId: 'seed_rel_' + botId + '_' + crypto.randomUUID(),
      action: 'relate',
      subjectRef: service.botReference('personal', botId),
      predicate: botId === 'bot_coder' ? 'bot_owns_project' : 'bot_participates_project',
      objectRef: { type: 'Project', id: seededProject.id },
    });
  }

  const seededThread = service.command({
    spaceId: 'personal',
    scopeRevision: 0,
    operationId: 'seed_thread_' + crypto.randomUUID(),
    action: 'createThread',
    kind: 'task',
    title: '测试会话连续性',
    botRef: service.botReference('personal', 'bot_coder'),
  }).entity;

  service.transcripts.append({
    spaceId: 'personal',
    threadId: seededThread.id,
    operationId: 'seed_msg_' + crypto.randomUUID(),
    messages: [
      { id: 'm1', role: 'user', text: '请排查认证边界 sk-ant-secretvalue1234567890abcd', ts: 1000 },
      { id: 'm2', role: 'bot', text: '已完成首轮排查。', ts: 2000 },
    ],
  });

  const handlers = new Map();
  const handle = (channel, fn) => { handlers.set(channel, fn); };
  const assertExecutionOpen = () => {
    if (executionClosing) throw Object.assign(new Error('APP_SHUTTING_DOWN：应用正在退出，请重新打开后再执行'), { code: 'APP_SHUTTING_DOWN' });
  };

  // Exercise the same domain registration and redactor as the desktop.
  registerWorkspaceIpc({
    handle,
    assertExecutionOpen,
    validBotId,
    botById: id => currentState.bots.find(b => b.id === id) || null,
    config: { effective: () => ({ apiKey: options.noApiKey ? '' : 'fixture-local-key', baseUrl: 'https://example.invalid/v1', model: 'deepseek-flash' }) },
    botApiSettings: (_bot, eff) => eff,
    llm: {
      chatOnce: options.chatOnce || (async ({ messages }) => {
        const sys = messages?.[0]?.content || '';
        if (sys.includes('只读旁路顾问')) {
          return { text: '只读建议：先核对工作树 diff 与单测，不直接提交主分支。', tool_calls: [] };
        }
        return { text: '交接摘要：目标为测试会话连续性，已完成首轮排查。' };
      }),
    },
    withBotActivity: (_meta, fn) => fn(),
    trackExecution: p => p,
    get currentState() { return currentState; },
    primaryIdentity: st => ({ primaryBotId: st.primaryBotId }),
    getUnifiedWorkspaceService: async () => service,
    getProjectWatchDesktop: () => desktop,
    sendWorkbench: (ch, payload) => { workbenchEvents.push({ channel: ch, payload }); },
    shell: {
      openPath: async p => {
        openedPaths.push(p);
        return '';
      },
    },
    fs,
    path,
    os,
    app: fakeApp,
    crypto,
    getAppTrayStatus: trayContext.getAppTrayStatus,
    setAppTrayEnabled: trayContext.setAppTrayEnabled,
    getSupervisorBotScenarioPreset,
    SUPERVISION_ACTIONS,
  });

  // Load real preload.js wired to registered IPC handlers
  const exposedApis = {};
  const preloadListeners = new Map();
  const preloadSandbox = {
    process: { platform: 'darwin', argv: [] },
    require: name => {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld: (key, api) => { exposedApis[key] = api; },
        },
        ipcRenderer: {
          on: (ch, fn) => {
            if (!preloadListeners.has(ch)) preloadListeners.set(ch, []);
            preloadListeners.get(ch).push(fn);
          },
          removeListener: (ch, fn) => {
            const list = preloadListeners.get(ch) || [];
            preloadListeners.set(ch, list.filter(x => x !== fn));
          },
          invoke: async (ch, ...args) => {
            const h = handlers.get(ch);
            assert.ok(h, `Missing main handler for ${ch}`);
            return structuredClone(await h({}, ...structuredClone(args)));
          },
        },
      };
    },
  };
  vm.runInNewContext(PRELOAD_SOURCE, preloadSandbox, { filename: 'preload.js' });

  const emitToRenderer = (ch, payload) => {
    for (const fn of (preloadListeners.get(ch) || [])) fn({}, payload);
  };

  return {
    tmpDir,
    userDataDir,
    repoDir,
    service,
    desktop,
    project: seededProject,
    thread: seededThread,
    bridge: exposedApis.grokbot,
    handlers,
    trayContext,
    trayInstances,
    openedPaths,
    workbenchEvents,
    emitToRenderer,
    setClosing: val => { executionClosing = val; shutdownStarted = val; },
    getQuitCalls: () => appQuitCalls,
    getWinHidden: () => winHidden,
    simulateWindowClose: () => {
      const hide = trayContext.shouldHideWindowOnClose({
        executionClosing,
        shutdownStarted,
        isSmoke: false,
        hardwareKeepAlive: false,
        trayEnabled: trayContext.getAppTrayEnabled(),
      });
      if (hide) fakeWin.hide();
      else winDestroyed = true;
      return { prevented: hide, hidden: winHidden, destroyed: winDestroyed };
    },
  };
}

test('IPC validation, assertExecutionOpen, validBotId, error redaction & multi-solution replies', async t => {
  const h = await buildHarness(t, {
    chatOnce: async () => {
      throw new Error('upstream /Users/alice/private/secret/repo failed with sk-ant-secretvalue1234567890abcd Bearer token_abcdefghijklmnopqrstuvwx');
    },
  });

  // 1. All 13 preload methods exist and pass validBotId / payload checks
  const badBot = await h.bridge.sessionHealthGet({ spaceId: 'personal', threadId: h.thread.id, botId: '../bad' });
  assert.equal(badBot.ok, false);
  assert.equal(badBot.code, 'BOT_ID_INVALID');
  assert.ok(Array.isArray(badBot.solutions) && badBot.solutions.length >= 2);

  const missingBot = await h.bridge.sessionHealthGet({ spaceId: 'personal', threadId: h.thread.id, botId: 'bot_nonexistent' });
  assert.equal(missingBot.ok, false);
  assert.equal(missingBot.code, 'BOT_NOT_FOUND');
  assert.ok(missingBot.solutions.length >= 2);

  // 2. Rejects forbidden function/path injection keys directly at IPC boundary
  const directForbidden = await h.handlers.get('worktree-l1:dispatch')({}, {
    spaceId: 'personal',
    projectId: h.project.id,
    worktreePath: '/tmp/escaped',
    runCodexTurn: () => {},
  });
  assert.equal(directForbidden.ok, false);
  assert.equal(directForbidden.code, 'IPC_FUNCTION_FORBIDDEN');
  assert.ok(directForbidden.solutions.length >= 2);

  // 3. Rejects L2 auto-advance and missing humanConfirmed
  const l2Dispatch = await h.bridge.worktreeL1Dispatch({
    spaceId: 'personal',
    projectId: h.project.id,
    requestedAutonomyLevel: 'L2',
  });
  assert.equal(l2Dispatch.ok, false);
  assert.equal(l2Dispatch.code, 'PW_L2_FORBIDDEN');
  assert.ok(l2Dispatch.solutions.length >= 2);

  const unconfirmedAccept = await h.bridge.worktreeL1Accept({
    spaceId: 'personal',
    leaseId: 'lease_fake',
    action: 'continue_local',
    humanConfirmed: false,
  });
  assert.equal(unconfirmedAccept.ok, false);
  assert.equal(unconfirmedAccept.code, 'WT_HUMAN_CONFIRMATION_REQUIRED');
  assert.ok(unconfirmedAccept.solutions.length >= 2);

  // 4. Error redaction scrubs host paths and secret tokens from advice errors
  const adviceErr = await h.bridge.sessionAdviceRequest({
    spaceId: 'personal',
    threadId: h.thread.id,
    question: '请检查现状',
  });
  assert.equal(adviceErr.ok, false);
  assert.ok(!adviceErr.message.includes('sk-ant-'));
  assert.ok(!adviceErr.message.includes('token_abcdefghijklmnopqrstuvwx'));
  assert.ok(!adviceErr.message.includes('/Users/alice'));
  assert.ok(adviceErr.message.includes('[路径已脱敏]'));
  assert.ok(adviceErr.message.includes('[REDACTED]'));
  assert.ok(Array.isArray(adviceErr.solutions) && adviceErr.solutions.length >= 2);

  // 5. Handoff prepare -> cancel -> recover IPC round-trip works before shutdown
  const prepCancel = await h.bridge.sessionHandoffPrepare({
    spaceId: 'personal',
    sourceThreadId: h.thread.id,
  });
  assert.equal(prepCancel.ok, true);
  assert.ok(prepCancel.transaction?.id);
  const cancelled = await h.bridge.sessionHandoffCancel({
    spaceId: 'personal',
    transactionId: prepCancel.transaction.id,
    reason: 'test_cancel',
  });
  assert.equal(cancelled.ok, true);
  const recovered = await h.bridge.sessionHandoffRecover({ spaceId: 'personal' });
  assert.equal(recovered.ok, true);

  // 6. assertExecutionOpen() blocks all channels once shutting down
  h.setClosing(true);
  const channels = [
    ['sessionHealthGet', [{ spaceId: 'personal', threadId: h.thread.id }]],
    ['sessionHandoffPrepare', [{ spaceId: 'personal', sourceThreadId: h.thread.id }]],
    ['sessionHandoffCommit', [{ spaceId: 'personal', transactionId: 'tx_1' }]],
    ['sessionHandoffCancel', [{ spaceId: 'personal', transactionId: 'tx_1' }]],
    ['sessionHandoffRecover', [{ spaceId: 'personal' }]],
    ['sessionAdviceRequest', [{ spaceId: 'personal', threadId: h.thread.id }]],
    ['worktreeL1Status', [{ spaceId: 'personal' }]],
    ['worktreeL1Dispatch', [{ spaceId: 'personal', projectId: h.project.id }]],
    ['worktreeL1Accept', [{ spaceId: 'personal', leaseId: 'l_1', humanConfirmed: true }]],
    ['worktreeL1Discard', [{ spaceId: 'personal', leaseId: 'l_1', humanConfirmed: true }]],
    ['supervisorScenarioPreset', [{}]],
    ['appTrayGet', []],
    ['appTraySet', [{ enabled: true }]],
  ];
  for (const [method, args] of channels) {
    const res = await h.bridge[method](...args);
    assert.equal(res.ok, false, `${method} must fail when closing`);
    assert.equal(res.code, 'APP_SHUTTING_DOWN', `${method} must return APP_SHUTTING_DOWN`);
    assert.ok(Array.isArray(res.solutions) && res.solutions.length >= 2, `${method} must return >=2 solutions`);
  }
});

test('Tray preference defaults false (unchanged quit) and toggles macOS Tray hide/show/quit safely', async t => {
  const h = await buildHarness(t);

  // Default is false; window close destroys normally without preventing close
  const initial = await h.bridge.appTrayGet();
  assert.equal(initial.ok, true);
  assert.equal(initial.enabled, false);
  assert.equal(initial.active, false);
  assert.equal(h.trayInstances.length, 0);

  const badSet = await h.bridge.appTraySet({ enabled: 'yes' });
  assert.equal(badSet.ok, false);
  assert.equal(badSet.code, 'TRAY_INVALID_INPUT');
  assert.ok(badSet.solutions.length >= 2);

  // Enable tray: persists into window-state.json (zero new JSON files), creates Tray with Show/Quit menu
  const enabledRes = await h.bridge.appTraySet({ enabled: true });
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.enabled, true);
  assert.equal(enabledRes.active, true);
  assert.equal(h.trayInstances.length, 1);
  assert.deepEqual(fs.readdirSync(h.userDataDir).filter(f => f.endsWith('.json')), ['window-state.json']);

  // Window close hides instead of destroying when tray is enabled
  const closeOutcome = h.simulateWindowClose();
  assert.equal(closeOutcome.prevented, true);
  assert.equal(closeOutcome.hidden, true);
  assert.equal(closeOutcome.destroyed, false);

  // Clicking tray Show restores window; clicking tray Quit calls app.quit()
  const menu = h.trayInstances[0].menu;
  assert.equal(menu.length, 4);
  assert.equal(menu[0].label, '显示主窗口');
  menu[0].click();
  assert.equal(h.getWinHidden(), false);
  assert.equal(menu[1].label, '显示或隐藏 MCP 悬浮窗');
  menu[1].click();
  assert.equal(h.trayContext.mcpActivityHud.visible, true);
  menu[1].click();
  assert.equal(h.trayContext.mcpActivityHud.visible, false);
  h.trayContext.profileWriteBlocked = true;
  menu[1].click();
  assert.equal(h.trayContext.mcpActivityHud.visible, false);
  h.trayContext.profileWriteBlocked = false;
  assert.equal(menu[2].type, 'separator');
  assert.equal(menu[3].label, '退出 Bot Studio');
  menu[3].click();
  assert.equal(h.getQuitCalls(), 1);

  // Disabling tray destroys Tray and restores default non-prevented close
  const disabledRes = await h.bridge.appTraySet({ enabled: false });
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.enabled, false);
  assert.equal(disabledRes.active, false);
  assert.equal(h.trayInstances[0].isDestroyed(), true);

  const defaultCloseOutcome = h.simulateWindowClose();
  assert.equal(defaultCloseOutcome.prevented, false);
  assert.equal(defaultCloseOutcome.destroyed, true);
});

function personalSessionHarness(t, options = {}) {
  const { doc } = createFakeDom();
  const mount = doc.createElement('div');
  const ctx = { spaceId: 'personal', scopeRevision: 1, botId: 'sage' };
  const health = { ok: true, hasThread: true, threadId: 'first-thread', level: 'ok',
    canHandoff: true, compactionCount: 0 };
  const bridge = { sessionHealthGet: async () => ({ ...health }), ...options.bridge };
  const env = { document: doc, grokbot: bridge, OpenBotI18n: { t: zh => zh }, setTimeout, clearTimeout };
  vm.runInNewContext(RENDERER_JS, env, { filename: 'renderer/openbot-session-health.js' });
  const navigations = [];
  const ctrl = env.OpenBotSessionHealth.init({
    document: doc, mount, bridge, getContext: () => ctx, canOpenDetails: () => options.entry !== false,
    onNavigateThread: nav => navigations.push(nav),
  });
  t.after(() => ctrl.destroy());
  return { ctrl, ctx, mount, health, bridge, navigations };
}

test('Ordinary personal chat keeps handoff and usage accessible without a persistent empty banner', async t => {
  const { ctrl, ctx, mount, health } = personalSessionHarness(t);
  await ctrl.refresh();
  assert.equal(mount.hidden, true);
  assert.equal(ctrl.hasPersonalDetails(), true);
  assert.equal(ctrl.openPersonalDetails(), true);
  assert.equal(mount.hidden, false);
  assert.match(mount.textContent, /尚未获取到用量回执|暂无用量数据|真实用量：未知/);
  assert.ok(mount.querySelector('[data-sh-action="handoff-new"]'));
  assert.ok(mount.querySelector('[data-sh-action="toggle-advice"]'));
  await ctrl.refresh();
  assert.equal(mount.hidden, false, 'a live refresh keeps requested details open');
  mount.querySelector('[data-sh-action="collapse-details"]').click();
  assert.equal(mount.hidden, true);
  health.usageOverview = { rounds: 3, tokens: { total: 377, input: 312, output: 65 } };
  await ctrl.refresh();
  ctrl.openPersonalDetails();
  assert.match(mount.textContent, /377/);
  ctx.botId = 'ink';
  assert.equal(ctrl.hasPersonalDetails(), false, 'cannot open a stale Bot on switch');
  assert.equal(ctrl.openPersonalDetails(), false);
  health.threadId = 'second-thread';
  await ctrl.refresh();
  assert.equal(mount.hidden, true);
  health.hasThread = false;
  await ctrl.refresh();
  assert.equal(ctrl.hasPersonalDetails(), false);
  assert.equal(ctrl.openPersonalDetails(), false);
});

test('Handoff warnings, resumable work, projects and sessions with no details entry stay visible', async t => {
  const { ctrl, ctx, mount, health } = personalSessionHarness(t);
  for (const patch of [
    { compactionCount: 2 }, { level: 'warn' }, { level: 'recommend' }, { recommendHandoff: true },
    { hasOutcomeUnknown: true }, { frozen: true }, { handoffTargetThreadId: 'target' },
    { continuedFromThreadId: 'previous' }, { activeHandoff: { status: 'prepared', id: 'restore' } },
  ]) {
    const orig = { ...health };
    Object.assign(health, patch);
    await ctrl.refresh();
    assert.equal(mount.hidden, false, JSON.stringify(patch));
    assert.equal(mount.querySelector('[data-sh-action="collapse-details"]'), null);
    if (patch.activeHandoff) assert.ok(mount.querySelector('[data-sh-action="handoff-recover"]'));
    for (const k of Object.keys(patch)) delete health[k];
    Object.assign(health, orig);
    await ctrl.refresh();
    assert.equal(mount.hidden, true, 'after recovery only');
  }
  for (const projectId of ['project', null]) {
    ctx.projectId = projectId;
    ctx.threadId = projectId ? null : 'thread';
    await ctrl.refresh();
    assert.equal(mount.hidden, false);
    assert.equal(ctrl.hasPersonalDetails(), false);
  }
  const noEntry = personalSessionHarness(t, { entry: false });
  await noEntry.ctrl.refresh();
  assert.equal(noEntry.mount.hidden, false);
});

test('Advice belongs to one Bot and thread, including close, late failure, and A to B to A', async t => {
  let finish;
  const { ctrl, ctx, mount, health, bridge } = personalSessionHarness(t, {
    bridge: { sessionAdviceRequest: () => new Promise(resolve => { finish = resolve; }) },
  });
  await ctrl.refresh();
  for (const result of [{ ok: true, advice: { summary: 'only for the previous Bot' } }, { ok: false, message: 'previous failure' }]) {
    ctrl.openPersonalDetails();
    ctrl.getState().adviceQuestion = 'only for the first thread';
    const pending = ctrl.requestAdvice();
    ctx.botId = 'other';
    await ctrl.refresh();
    assert.equal(ctrl.getState().adviceQuestion, '');
    assert.equal(ctrl.getState().adviceOpen, false);
    ctx.botId = 'sage';
    await ctrl.refresh();
    finish(result);
    await pending;
    assert.equal(ctrl.getState().adviceResult, null);
    assert.equal(mount.hidden, true);
    assert.doesNotMatch(mount.textContent, /previous/);
  }
  ctrl.openPersonalDetails();
  const original = ctrl.requestAdvice();
  health.threadId = 'new-thread-same-bot';
  await ctrl.refresh();
  finish({ ok: true, advice: { summary: 'old thread' } });
  await original;
  assert.equal(ctrl.getState().adviceResult, null);
  assert.equal(mount.hidden, true);
  bridge.sessionAdviceRequest = async () => ({ ok: true, advice: { summary: 'valid answer' } });
  ctrl.openPersonalDetails();
  await ctrl.requestAdvice();
  assert.ok(ctrl.getState().adviceResult);
  mount.querySelector('[data-sh-action="close-advice"]').click();
  assert.equal(mount.querySelector('.ob-sh-advice-form'), null);
  assert.ok(mount.querySelector('[data-sh-action="handoff-new"]'));
  mount.querySelector('[data-sh-action="collapse-details"]').click();
  assert.equal(mount.hidden, true);
});

test('Leaving an in-progress handoff never commits a prepared draft or navigates another conversation', async t => {
  let finish, committed = 0;
  const { ctrl, ctx, navigations, mount, bridge } = personalSessionHarness(t, { bridge: {
    sessionHandoffPrepare: () => new Promise(resolve => { finish = resolve; }),
    sessionHandoffCommit: async () => { committed++; return { ok: true, targetThread: { id: 'new' } }; },
  } });
  await ctrl.refresh();
  const prepared = ctrl.runOneClickHandoff();
  ctx.botId = 'ink';
  await ctrl.refresh();
  finish({ ok: true, transaction: { id: 'ready' } });
  await prepared;
  assert.equal(committed, 0);
  assert.equal(navigations.length, 0);
  assert.equal(mount.hidden, true);
  bridge.sessionHandoffPrepare = async () => ({ ok: true, transaction: { id: 'ready2' } });
  let completing;
  bridge.sessionHandoffCommit = () => new Promise(resolve => { completing = resolve; });
  const inflight = ctrl.runOneClickHandoff();
  await new Promise(resolve => setImmediate(resolve));
  ctx.botId = 'sage';
  await ctrl.refresh();
  completing({ ok: true, targetThread: { id: 'new' } });
  await inflight;
  assert.equal(navigations.length, 0);
  assert.equal(mount.hidden, true);
});

test('End-to-end renderer UI flow: compaction thresholds, unknown usage, handoff jump, readonly advice, L1 delivery & preset', async t => {
  const h = await buildHarness(t);
  const { doc } = createFakeDom();

  const mountNode = doc.createElement('div');
  const trayCheckbox = doc.createElement('input');
  trayCheckbox.type = 'checkbox';
  const trayStatus = doc.createElement('span');

  const modalEl = doc.createElement('div');
  const presetBtn = doc.createElement('button');
  presetBtn.id = 'm-preset-project-supervisor';
  const presetNote = doc.createElement('small');
  presetNote.id = 'm-preset-project-supervisor-note';
  modalEl.appendChild(presetBtn);
  modalEl.appendChild(presetNote);

  const rendererWindow = {
    document: doc,
    grokbot: h.bridge,
    OpenBotI18n: { t: zh => zh },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(RENDERER_JS, rendererWindow, { filename: 'renderer/openbot-session-health.js' });

  let activeThreadId = h.thread.id;
  let activeBotId = 'bot_coder';
  const navCalls = [];
  const toasts = [];
  const ctrl = rendererWindow.OpenBotSessionHealth.init({
    document: doc,
    bridge: h.bridge,
    mount: mountNode,
    getContext: () => ({
      spaceId: 'personal',
      threadId: activeThreadId,
      projectId: h.project.id,
      botId: activeBotId,
    }),
    onNavigateThread: nav => {
      navCalls.push(nav);
      if (nav?.threadId) activeThreadId = nav.threadId;
    },
    onToast: msg => toasts.push(msg),
  });

  // Record 2 compactions -> warn threshold = 2, plus unknown legacy usage run (must show 未知, never 0)
  h.service.put('personal', 'seed_unknown_run_1', {
    type: 'Run',
    id: 'run_unknown_1',
    threadId: h.thread.id,
    adapterId: 'dsh',
    hostId: 'local',
    executorBotRef: h.service.botReference('personal', 'bot_coder'),
    status: 'done',
    writeCapable: false,
    accounting: {
      version: 1,
      rounds: 0,
      unknownRuns: 1,
      tokens: {
        input: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
        output: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
        total: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
      },
      cache: {
        hit: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
        miss: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
        write: { value: null, known: 0, missing: 0, sources: {}, overflow: false },
      },
      cost: { known: 0, missing: 0, byCurrency: {} },
      reported: [],
      reportedDropped: 0,
    },
  });

  h.service.handoffs.recordCompaction({ spaceId: 'personal', threadId: h.thread.id, operationId: 'cmp_1' });
  h.service.handoffs.recordCompaction({ spaceId: 'personal', threadId: h.thread.id, operationId: 'cmp_2' });
  await ctrl.refresh();
  assert.ok(mountNode.textContent.includes('已压缩 2 次'));
  assert.ok(mountNode.textContent.includes('真实用量：未知'), `Expected unknown usage label, got: ${mountNode.textContent}`);

  // 3rd compaction -> recommend threshold = 3
  h.service.handoffs.recordCompaction({ spaceId: 'personal', threadId: h.thread.id, operationId: 'cmp_3' });
  await ctrl.refresh();
  assert.ok(mountNode.textContent.includes('已压缩 3 次 · 建议交接'));

  // Request read-only Jarvis advice
  const adviceRes = await ctrl.requestAdvice('请评估是否应该交接');
  assert.equal(adviceRes.ok, true);
  assert.equal(adviceRes.readOnly, true);
  assert.equal(adviceRes.toolsAllowed, false);
  assert.ok(mountNode.textContent.includes('只读建议'));

  // One-click handoff -> commits target thread & navigates; target shows 查看原对话
  const handoffBtn = mountNode.querySelector('[data-sh-action="handoff-new"]');
  assert.ok(handoffBtn);
  await ctrl.runOneClickHandoff();
  assert.equal(navCalls.length, 1);
  assert.notEqual(activeThreadId, h.thread.id);
  await ctrl.refresh();
  assert.ok(mountNode.querySelector('[data-sh-action="jump-source"]'), 'Target thread should expose source jump');

  // Jump back to source thread -> shows 前往新对话 and freezes old thread
  activeThreadId = h.thread.id;
  await ctrl.refresh();
  assert.ok(mountNode.querySelector('[data-sh-action="jump-target"]'), 'Source thread should expose target jump');

  // Personal L1 worktree dispatch -> delivery card shows branch, sanitized directory, verifier & Jarvis evidence
  ctrl.getState().dispatchGoal = '在隔离目录实现 feature.txt';
  const dispatchRes = await ctrl.dispatchWorktreeL1();
  assert.equal(dispatchRes.ok, true, JSON.stringify(dispatchRes));
  assert.equal(dispatchRes.verifierReceipt?.checksCount, 1);
  assert.equal(dispatchRes.verifierReceipt?.checks?.[0]?.id, 'node-check');
  assert.equal(dispatchRes.verifierReceipt?.checks?.[0]?.ok, true);
  await ctrl.refresh();

  const delivery = ctrl.getState().worktreeStatus.deliveries[0];
  const lease = delivery.lease;
  assert.equal(delivery.verifierReceipt?.checksCount, 1);
  assert.ok(String(delivery.verifierReceipt?.logSummary || '').includes('Syntax check'));
  assert.ok(lease.branch.startsWith('bot/'));
  assert.ok(!lease.worktreePath.includes(os.homedir()), 'Renderer lease worktreePath must be display-sanitized');
  assert.ok(mountNode.textContent.includes(lease.branch));
  assert.ok(mountNode.textContent.includes('通过'));
  assert.ok(mountNode.textContent.includes('pass'));

  // Inspect scene calls main shell.openPath via opaque leaseId and expands check output
  await ctrl.inspectWorktree(lease);
  assert.equal(h.openedPaths.length, 1);
  assert.ok(mountNode.textContent.includes('Syntax check'));

  // Accept delivery explicitly with L1 manual confirmation
  const acceptBtn = mountNode.querySelector('[data-sh-action="worktree-accept"]');
  assert.ok(acceptBtn && !acceptBtn.disabled);
  const acceptRes = await ctrl.acceptWorktree(lease, 'continue_local');
  assert.equal(acceptRes.ok, true);

  // Quarantined outcomeUnknown lease disables Accept and shows preservation notice + Discard
  const baseQLease = {
    type: 'WorktreeLease',
    id: 'lease_q_1',
    projectId: h.project.id,
    taskId: 'task_q_1',
    repoCommonDir: path.join(h.repoDir, '.git'),
    worktreePath: path.join(h.tmpDir, 'worktrees', 'wt_q_1'),
    branch: 'bot/q-task/deadbeef',
    baseCommit: '0123456789abcdef0123456789abcdef01234567',
    status: 'active',
    controlEpoch: 0,
    autonomyLevel: 'L1',
  };
  const activeQ = h.service.put('personal', 'seed_quarantine_init_' + crypto.randomUUID(), baseQLease);
  const qLease = h.service.put('personal', 'seed_quarantine_' + crypto.randomUUID(), {
    ...baseQLease,
    status: 'quarantined',
    outcomeUnknownReason: '执行器进程中断，结果未知',
    quarantinedAt: new Date().toISOString(),
  }, activeQ);
  await ctrl.refresh();
  assert.ok(mountNode.textContent.includes('结果未知，已隔离保留分支与目录'));
  const qAccept = mountNode.querySelector(`[data-lease-id="${qLease.id}"]`)?.querySelector('[data-sh-action="worktree-accept"]');
  assert.equal(qAccept.disabled, true);

  // Project Supervisor Bot scenario preset applies without DSH terms
  let appliedPreset = null;
  ctrl.bindBotScenarioPreset(modalEl, { onApply: preset => { appliedPreset = preset; } });
  presetBtn.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(appliedPreset && appliedPreset.id === 'project-supervisor');
  assert.equal(appliedPreset.privilegedHost, false);
  assert.equal(appliedPreset.autonomyLevel, 'L1');
  assert.doesNotMatch(JSON.stringify(appliedPreset), /\b(?:mentor|faculty|matrix|takeover)\b/i);

  // Tray setting switch updates main process tray status
  ctrl.bindTraySetting(trayCheckbox, trayStatus);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(trayCheckbox.checked, false);
  trayCheckbox.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await h.bridge.appTrayGet()).enabled, true);

  // Context sync dedupes unchanged re-renders and refreshes on Bot/context change
  assert.equal(ctrl.syncContext(), false);
  activeBotId = 'jarvis';
  activeThreadId = null;
  assert.equal(ctrl.syncContext(), true);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ctrl.getState().health?.botId, 'jarvis');

  // Unified workspace & project watch events trigger throttled refresh for matching space/project and ignore unrelated spaces
  activeBotId = 'bot_coder';
  activeThreadId = h.thread.id;
  await ctrl.refresh();
  let healthCalls = 0;
  const origHealthGet = h.bridge.sessionHealthGet;
  h.bridge.sessionHealthGet = async (...args) => {
    healthCalls += 1;
    return origHealthGet(...args);
  };
  try {
    h.emitToRenderer('unified-workspace:changed', { spaceId: 'team_other', projectId: 'other_proj' });
    h.emitToRenderer('project-watch:changed', { spaceId: 'personal', projectId: 'other_proj' });
    await new Promise(resolve => setTimeout(resolve, 220));
    assert.equal(healthCalls, 0, 'Unrelated space/project events should be ignored');

    // Burst of 3 matching events should coalesce within throttle window
    h.emitToRenderer('unified-workspace:changed', { spaceId: 'personal' });
    h.emitToRenderer('project-watch:changed', { spaceId: 'personal', projectId: h.project.id });
    h.emitToRenderer('unified-workspace:changed', { spaceId: 'personal' });
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.ok(healthCalls >= 1 && healthCalls <= 2, `Expected throttled/coalesced refresh, got ${healthCalls} calls`);
  } finally {
    h.bridge.sessionHealthGet = origHealthGet;
    ctrl.destroy();
  }
});

test('UI guard & DSH terminology hygiene check', () => {
  const baseline = checkUiBaseline(ROOT);
  assert.equal(baseline.ok, true);
  assert.equal(baseline.inlineStyleBlocks, 1);

  const styleMatches = INDEX_HTML.match(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi) || [];
  assert.equal(styleMatches.length, 1, 'renderer/index.html must keep exactly 1 <style> block');

  for (const marker of ['ob-session-health-mount', 'm-supervisor-preset-box', 'set-tray-section', 'openbot-session-health.js', 'syncSessionHealthContext()']) {
    assert.ok(INDEX_HTML.includes(marker), `Expected ${marker} in renderer/index.html`);
  }

  for (const content of [RENDERER_JS, RENDERER_CSS]) {
    assert.doesNotMatch(content, /\b(?:mentor|faculty|matrix|takeover)\b/i);
  }
});
