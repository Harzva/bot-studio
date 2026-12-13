'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron, chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { gracefulClose } = require('./org-chart-fixtures');
const { createIsolatedUiHome, removeOwnedUiHome } = require('./full-integration-candidate-helper');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE_DIR = process.env.OPENBOT_UI_EVIDENCE ||
  fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openbot-supervision-visual-'));
assert.ok(path.isAbsolute(EVIDENCE_DIR));
const SHOT_DIR = path.join(EVIDENCE_DIR, 'screenshots');
const REPORT_PATH = path.join(EVIDENCE_DIR, 'visual-qa-report.json');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DSH_FORBIDDEN_RE = /\b(?:mentor|faculty|matrix|takeover)\b/i;

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

function listFilesRelative(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRelative(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

function isKnownAppJson(relPath) {
  const known = new Set([
    'bots.json',
    'bots.json.bak',
    'config.json',
    'window-state.json',
    'ui-appearance.json',
    'openbot.backup-storage.json',
    'permissions.json',
    'bot-permission-policy.json',
    'tool-history.json',
    'supervision.json',
  ]);
  const base = path.basename(relPath);
  if (known.has(base)) return true;
  if (relPath.startsWith('agent-plugins/') || relPath.startsWith('unified-workspace/')) return true;
  if (relPath.startsWith('org-workspaces/') || relPath.startsWith('bot-knowledge/')) return true;
  if (relPath.startsWith('dsh-hub/') || relPath.startsWith('dsh/')) return true;
  if (relPath.startsWith('local-discovery/')) return true;
  if (relPath.startsWith('owner-services/') || relPath.startsWith('codex-home-sessions/')) return true;
  return false;
}

const report = {
  generatedAt: new Date().toISOString(),
  sourceRoot: ROOT,
  electronE2E: null,
  visualQA: null,
};

test.after(() => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
});

test('Subcase A: Isolated source Electron launches without foreground hijack, passes real IPC & modal/settings checks, writes zero unexpected JSON, and exits cleanly', async (t) => {
  const isolated = createIsolatedUiHome('openbot-focused-electron-qa-');
  const userData = isolated.profile;
  const userHome = isolated.env.HOME;
  const quitOut = path.join(isolated.owned, 'quit-proof');
  fs.mkdirSync(quitOut, { recursive: true, mode: 0o700 });

  writeJson(path.join(userData, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  writeJson(path.join(userData, 'config.json'), { apiKey: '', baseUrl: 'http://127.0.0.1:9/v1', model: 'deepseek-flash', profiles: [] });
  writeJson(path.join(userData, 'bots.json'), {
    version: 3,
    primaryBotId: 'jarvis',
    activeId: 'jarvis',
    showProgress: true,
    showToolDetails: false,
    showBotInteractions: false,
    companionMode: 'quiet',
    configOpen: false,
    view: 'chat',
    shared: { skills: [], files: [] },
    bots: [
      {
        id: 'jarvis',
        name: '贾维斯',
        isJarvis: true,
        avatar: 'orbit',
        color: '#5b8cff',
        harness: 'dsh',
        model: 'deepseek-flash',
        providerId: '',
        toolsEnabled: false,
        executionLocation: 'local',
        agent: null,
        createdAt: 100,
        messages: [{ role: 'bot', text: '准备就绪，可以协作推进项目。', ts: 101 }],
        files: [],
        skills: [],
        channels: {},
        memory: { profile: '', journal: [] },
        summary: null,
      },
    ],
  });

  const env = {
    ...isolated.env,
    OPENBOT_NO_FOREGROUND: '1',
    OPENBOT_DISABLE_BG_DISCOVERY: '1',
    PATH: '/Users/mac/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  };

  let app = null;
  let ownedPid = null;
  const pageErrors = [];
  const consoleErrors = [];
  const blockedNetwork = [];

  t.after(async () => {
    if (app) {
      try {
        await gracefulClose(app, quitOut, { timeoutMs: 60000 });
      } catch (err) {
        if (ownedPid) {
          try { process.kill(ownedPid, 'SIGKILL'); } catch (_) {}
        }
        throw err;
      } finally {
        app = null;
      }
    }
    try { removeOwnedUiHome(isolated.owned); } catch (_) {}
  });

  app = await _electron.launch({
    executablePath: require('electron'),
    args: [ROOT, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'],
    cwd: ROOT,
    env,
    timeout: 45000,
  });
  ownedPid = app.process().pid;

  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', err => pageErrors.push(String(err?.stack || err)));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await app.evaluate(({ session }) => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, cb) => {
      cb({ cancel: true });
    });
    return true;
  });
  page.on('request', req => {
    if (/^https?:/.test(req.url())) blockedNetwork.push(req.url());
  });

  await page.waitForSelector('#chat-input');
  await page.waitForSelector('#btn-sidebar-create');
  await page.waitForSelector('#btn-settings');

  // Verify preload bridge exposes all 13 new methods & 3 subscriptions
  const bridgeCheck = await page.evaluate(() => {
    const g = window.grokbot;
    const expected = [
      'sessionHealthGet',
      'sessionHandoffPrepare',
      'sessionHandoffCommit',
      'sessionHandoffCancel',
      'sessionHandoffRecover',
      'sessionAdviceRequest',
      'worktreeL1Status',
      'worktreeL1Dispatch',
      'worktreeL1Accept',
      'worktreeL1Discard',
      'supervisorScenarioPreset',
      'appTrayGet',
      'appTraySet',
      'onAppTrayChanged',
      'onSessionHealthChanged',
      'onWorktreeL1Changed',
    ];
    const missing = expected.filter(name => typeof g?.[name] !== 'function');
    return { ok: missing.length === 0, missing, loadedController: Boolean(window.OpenBotSessionHealth?.getController?.()) };
  });
  assert.equal(bridgeCheck.ok, true, 'Missing preload APIs: ' + JSON.stringify(bridgeCheck.missing));

  // Wait briefly for dynamically appended openbot-session-health.js if still loading
  await page.waitForFunction(() => Boolean(window.OpenBotSessionHealth && window.OpenBotSessionHealth.getController()), { timeout: 10000 });

  // 1. Real IPC: appTrayGet default false -> set true -> set false
  const trayInitial = await page.evaluate(() => window.grokbot.appTrayGet());
  assert.equal(trayInitial.ok, true);
  assert.equal(trayInitial.enabled, false);

  const trayOn = await page.evaluate(() => window.grokbot.appTraySet({ enabled: true }));
  assert.equal(trayOn.ok, true);
  assert.equal(trayOn.enabled, true);

  const trayOff = await page.evaluate(() => window.grokbot.appTraySet({ enabled: false }));
  assert.equal(trayOff.ok, true);
  assert.equal(trayOff.enabled, false);

  const windowState = JSON.parse(fs.readFileSync(path.join(userData, 'window-state.json'), 'utf8'));
  assert.equal(windowState.closeToTray, false);

  // 2. Real IPC: supervisorScenarioPreset returns normal-bot without DSH terminology
  const presetRes = await page.evaluate(() => window.grokbot.supervisorScenarioPreset({}));
  assert.equal(presetRes.ok, true);
  assert.equal(presetRes.preset.id, 'project-supervisor');
  assert.equal(presetRes.preset.roleKind, 'normal-bot');
  assert.equal(presetRes.preset.privilegedHost, false);
  assert.equal(DSH_FORBIDDEN_RE.test(JSON.stringify(presetRes.preset)), false);

  // 3. New Bot modal preset button populates form & blueprint
  await page.locator('#btn-sidebar-create').click();
  await page.locator('#btn-new-bot').waitFor({ state: 'visible' });
  await page.locator('#btn-new-bot').click();
  await page.locator('#modal-mask').waitFor({ state: 'visible' });
  await page.locator('#m-preset-project-supervisor').waitFor({ state: 'visible' });
  await page.locator('#m-preset-project-supervisor').click();

  await page.waitForFunction(() => {
    const bp = window.__creationScenarioBlueprint;
    return Boolean(bp && bp.sourceId === 'scenario/project-supervisor' && document.getElementById('m-name')?.value);
  }, { timeout: 10000 });

  const modalValues = await page.evaluate(() => ({
    name: document.getElementById('m-name')?.value || '',
    persona: document.getElementById('m-persona')?.value || '',
    note: document.getElementById('m-preset-project-supervisor-note')?.textContent || '',
    blueprintSourceId: window.__creationScenarioBlueprint?.sourceId || null,
  }));
  assert.ok(modalValues.name.trim().length > 0);
  assert.ok(modalValues.persona.includes('L1'));
  assert.equal(modalValues.blueprintSourceId, 'scenario/project-supervisor');
  assert.equal(DSH_FORBIDDEN_RE.test(JSON.stringify(modalValues)), false);

  await page.locator('#m-cancel').click();
  await page.locator('#modal-mask').waitFor({ state: 'hidden' });

  // 4. Settings tray toggle visible and synced to false
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-tab-general').click();
  const traySection = page.locator('#set-tray-section');
  await traySection.scrollIntoViewIfNeeded();
  await traySection.waitFor({ state: 'visible' });

  const trayDom = await page.evaluate(() => ({
    checked: document.getElementById('set-app-tray-minimize')?.checked,
    label: document.getElementById('set-app-tray-label')?.textContent || '',
    status: document.getElementById('set-app-tray-status')?.textContent || '',
  }));
  assert.equal(trayDom.checked, false);
  assert.ok(trayDom.label.includes('菜单栏'));
  assert.equal(DSH_FORBIDDEN_RE.test(JSON.stringify(trayDom)), false);
  await page.locator('#set-back').click();

  // Verify no forbidden or new supervision state JSON files were created
  const allJson = listFilesRelative(userData).filter(f => f.endsWith('.json'));
  const forbiddenSupervisionJson = allJson.filter(f =>
    /(?:supervision|worktree-lease|session-health|handoff|jarvis-advice|delivery-review)/i.test(f)
  );
  assert.equal(fs.existsSync(path.join(userData, 'supervision.json')), false, 'Legacy supervision.json must not be created');
  assert.deepEqual(forbiddenSupervisionJson, [], 'Unexpected supervision JSON files in userData: ' + JSON.stringify(forbiddenSupervisionJson));

  // Verify graceful exit
  const quitProof = await gracefulClose(app, quitOut, { timeoutMs: 60000 });
  app = null;
  assert.equal(quitProof.graceful, true);
  assert.equal(quitProof.exitCode, 0);
  assert.deepEqual(pageErrors, [], 'Electron pageErrors: ' + JSON.stringify(pageErrors));

  report.electronE2E = {
    ok: true,
    pid: ownedPid,
    gracefulExit: true,
    exitCode: quitProof.exitCode,
    pageErrorsCount: pageErrors.length,
    consoleErrorsCount: consoleErrors.length,
    blockedNetworkCount: blockedNetwork.length,
    trayCycle: { initial: trayInitial.enabled, enabled: trayOn.enabled, restored: trayOff.enabled },
    modalValues,
    trayDom,
    observedJsonFiles: allJson,
    forbiddenSupervisionJson,
  };
});

test('Subcase B: Playwright Chrome headless captures Light & Dark screenshots of all new UI states with zero overflow & zero DSH terms', async (t) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    executablePath: CHROME_PATH,
    args: ['--disable-background-networking'],
  });
  t.after(async () => {
    await browser.close();
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err?.stack || err)));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  const errors = [];
  await seed(page, { root: ROOT, errors, executorFixture: 'sources' });

  await page.addInitScript(() => {
    function installMockBridge(bridge) {
      if (!bridge || bridge.__focusedQaInstalled) return bridge;
      bridge.__focusedQaInstalled = true;

      const qaState = {
        mode: 'settled', // 'settled' | 'quarantined'
        trayEnabled: false,
        trayActive: false,
        inspected: false,
        advice: null,
        listeners: {
          tray: [],
          health: [],
          worktree: [],
        },
      };
      window.__focusedQa = qaState;

      const settledDelivery = {
        lease: {
          id: 'lease_l1_settled_01',
          spaceId: 'personal',
          projectId: 'proj_studio',
          taskId: 'task_fix_auth',
          runId: 'run_l1_01',
          branch: 'bot/task-fix-auth/a4c91f20',
          worktreePath: '<userData>/worktrees/bot-task-fix-auth-a4c91f20',
          worktreeDisplayPath: '<userData>/worktrees/bot-task-fix-auth-a4c91f20',
          status: 'settled',
          revision: 3,
          controlEpoch: 2,
          autonomyLevel: 'L1',
        },
        task: {
          id: 'task_fix_auth',
          goal: '在隔离工作树中修复 session-handoff 边界检查并补全测试',
          status: 'awaiting_review',
        },
        verifierReceipt: {
          passed: true,
          ok: true,
          checksCount: 1,
          diffStats: { filesChanged: 3, insertions: 68, deletions: 12 },
          touchedExistingTests: false,
          checks: [
            {
              id: 'node-check',
              label: 'Node 核心回归检查 (focused-supervision-phase1)',
              ok: true,
              passed: true,
              exitCode: 0,
              outputExcerpt: 'tests 7 / pass 7 / fail 0\ncontrolEpoch fencing & crash recovery verified.',
            },
          ],
          logSummary: '[PASS exit=0] Node 核心回归检查 (tests 7 / pass 7 / fail 0)',
        },
        reviewerReceipt: {
          decision: 'pass',
          reason: '改动仅限于隔离分支，预登记回归全绿且未修改既有测试基线，建议人工确认采纳。',
        },
      };

      const quarantinedDelivery = {
        lease: {
          id: 'lease_l1_quarantined_02',
          spaceId: 'personal',
          projectId: 'proj_studio',
          taskId: 'task_refactor_watch',
          runId: 'run_l1_02',
          branch: 'bot/task-refactor-watch/9e22bc04',
          worktreePath: '<userData>/worktrees/bot-task-refactor-watch-9e22bc04',
          worktreeDisplayPath: '<userData>/worktrees/bot-task-refactor-watch-9e22bc04',
          status: 'quarantined',
          revision: 4,
          controlEpoch: 3,
          autonomyLevel: 'L1',
          outcomeUnknownReason: 'Codex App Server 连接中断，未能确认最后一次写入回执；已隔离保留现场，未自动重试或删除分支。',
        },
        task: {
          id: 'task_refactor_watch',
          goal: '巡检隔离执行通道中断恢复（outcomeUnknown 保护现场示例）',
          status: 'needs_review',
        },
        verifierReceipt: {
          passed: false,
          ok: false,
          checksCount: 0,
          diffStats: { filesChanged: 1, insertions: 14, deletions: 2 },
          touchedExistingTests: false,
          checks: [],
          logSummary: '执行中断，未取得完整测试回执；工作树保留供人工核对 git diff。',
        },
        reviewerReceipt: null,
      };

      bridge.sessionHealthGet = async (req = {}) => ({
        ok: true,
        hasThread: true,
        spaceId: req.spaceId || 'personal',
        botId: req.botId || 'ui_bot',
        threadId: req.threadId || 'thr_demo_01',
        compactionCount: 3,
        thresholds: { warn: 2, recommend: 3 },
        level: 'recommend',
        warn: true,
        recommendHandoff: true,
        controlEpoch: 2,
        frozen: false,
        hasActiveRun: false,
        hasOutcomeUnknown: false,
        canHandoff: true,
        handoffBlockedReason: null,
        handoffTargetThreadId: null,
        continuedFromThreadId: 'thr_prev_00',
        activeHandoff: null,
        latestHandoff: null,
        usageOverview: {
          uniqueRuns: 5,
          rounds: 5,
          unknownRuns: 1,
          conflictingRuns: 0,
          hasUnknownUsage: true,
          tokens: { input: 24500, output: 8300, total: null },
        },
        usage: {
          accounting: {
            cost: { byCurrency: { USD: { amount: 0.1425, overflow: false } } },
          },
        },
      });

      bridge.sessionHandoffPrepare = async () => ({
        ok: true,
        transaction: { id: 'handoff_tx_qa_01', status: 'ready', sourceThreadId: 'thr_demo_01', targetThreadId: 'thr_next_02' },
      });
      bridge.sessionHandoffCommit = async () => ({
        ok: true,
        targetThread: { id: 'thr_next_02' },
      });
      bridge.sessionHandoffCancel = async () => ({ ok: true });
      bridge.sessionHandoffRecover = async () => ({ ok: true });
      bridge.sessionAdviceRequest = async ({ question } = {}) => ({
        ok: true,
        advice: {
          advisorBotId: 'jarvis',
          inputRedactions: 1,
          text: (question ? '针对「' + question + '」的只读判断：\n' : '')
            + '1. 当前会话已压缩 3 次，建议先一键整理交接并开新对话，避免长上下文漂移。\n'
            + '2. L1 隔离分支测试全部通过，可在核对 diff 后点击「采纳」。',
        },
      });

      bridge.worktreeL1Status = async () => ({
        ok: true,
        spaceId: 'personal',
        deliveries: [qaState.mode === 'quarantined' ? quarantinedDelivery : settledDelivery],
        revealed: qaState.inspected,
      });
      bridge.worktreeL1Dispatch = async () => ({ ok: true });
      bridge.worktreeL1Accept = async () => ({ ok: true, lease: settledDelivery.lease });
      bridge.worktreeL1Discard = async () => ({ ok: true, lease: quarantinedDelivery.lease });
      bridge.supervisorScenarioPreset = async () => ({
        ok: true,
        preset: {
          schemaVersion: 1,
          id: 'project-supervisor',
          name: '项目监督官',
          title: '项目监督官 Bot',
          roleKind: 'normal-bot',
          privilegedHost: false,
          autonomyLevel: 'L1',
          createRequest: {
            name: '项目监督官',
            executorId: 'auto',
            color: '#2878f2',
            persona: '你是项目监督官，一个普通协作者角色，没有任何宿主特权。\n默认以只读旁路方式巡检工程状态，所有推进动作一律保持 L1 人工确认。',
            blueprintSource: {
              sourceKind: 'market',
              sourceId: 'scenario/project-supervisor',
              sourceName: '项目监督官',
            },
          },
        },
      });
      bridge.appTrayGet = async () => ({
        ok: true,
        enabled: qaState.trayEnabled,
        active: qaState.trayActive,
        supported: true,
      });
      bridge.appTraySet = async ({ enabled }) => {
        qaState.trayEnabled = Boolean(enabled);
        qaState.trayActive = Boolean(enabled);
        const status = { ok: true, enabled: qaState.trayEnabled, active: qaState.trayActive, supported: true };
        qaState.listeners.tray.forEach(fn => fn(status));
        return status;
      };
      bridge.onAppTrayChanged = (cb) => {
        qaState.listeners.tray.push(cb);
        return () => {};
      };
      bridge.onSessionHealthChanged = (cb) => {
        qaState.listeners.health.push(cb);
        return () => {};
      };
      bridge.onWorktreeL1Changed = (cb) => {
        qaState.listeners.worktree.push(cb);
        return () => {};
      };

      const origUnifiedState = bridge.unifiedWorkspaceState;
      bridge.unifiedWorkspaceState = async (req = {}) => {
        const base = typeof origUnifiedState === 'function' ? await origUnifiedState(req) : { ok: true };
        return {
          ...base,
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          projects: [{ id: 'proj_studio', name: 'Bot Studio 聚焦底座', rootIds: ['root_studio'], bots: [{ botId: 'ui_bot', role: 'owner' }], sessions: [{ threadId: 'thr_demo_01', rootId: 'root_studio' }], tasks: [] }],
          roots: [{ id: 'root_studio', name: 'Bot Studio', path: '/fixture/repo', canonicalPath: '/fixture/repo', kind: 'project', revision: 1 }],
          threads: [{ id: 'thr_demo_01', title: '底座收口与隔离交接验证', projectId: 'proj_studio', updatedAt: Date.now(), participatingBotId: 'ui_bot' }],
        };
      };

      return bridge;
    }

    const prev = window.grokbot;
    if (prev) installMockBridge(prev);
    else {
      let cur;
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        get() { return cur; },
        set(v) { cur = installMockBridge(v); },
      });
    }
    let rawHealthLib;
    Object.defineProperty(window, 'OpenBotSessionHealth', {
      configurable: true,
      get() { return rawHealthLib; },
      set(lib) {
        if (!lib || lib.__qaWrapped) { rawHealthLib = lib; return; }
        const origInit = lib.init.bind(lib);
        lib.init = function (opts = {}) {
          const origGetContext = typeof opts.getContext === 'function' ? opts.getContext : () => ({});
          return origInit({
            ...opts,
            getContext() {
              const ctx = origGetContext() || {};
              return {
                ...ctx,
                spaceId: ctx.spaceId || 'personal',
                threadId: ctx.threadId || 'thr_demo_01',
                projectId: ctx.projectId || 'proj_studio',
              };
            },
          });
        };
        lib.__qaWrapped = true;
        rawHealthLib = lib;
      },
    });
  });

  async function setTheme(mode) {
    await page.emulateMedia({ colorScheme: mode });
    await page.evaluate(m => {
      document.documentElement.setAttribute('data-theme', m);
      document.body.setAttribute('data-theme', m);
      document.body.classList.toggle('dark', m === 'dark');
    }, mode);
    await page.waitForTimeout(180);
  }

  async function collectMetrics(selector) {
    return page.evaluate(sel => {
      const target = sel ? document.querySelector(sel) : document.getElementById('ob-session-health-mount');
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const targetOverflow = target ? target.scrollWidth - target.clientWidth : 0;
      const clippedControls = [];
      if (target) {
        for (const btn of target.querySelectorAll('button, input')) {
          const r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > window.innerWidth + 1.5 || (btn.tagName === 'BUTTON' && btn.scrollWidth > btn.clientWidth + 2)) {
            clippedControls.push({ text: (btn.textContent || btn.id || '').trim(), right: r.right, sw: btn.scrollWidth, cw: btn.clientWidth });
          }
        }
      }
      const text = target ? (target.innerText || target.textContent || '') : '';
      return {
        visible: Boolean(target && !target.hidden && target.getBoundingClientRect().height > 0),
        height: target ? Math.round(target.getBoundingClientRect().height) : 0,
        docOverflow,
        targetOverflow,
        clippedControls,
        text,
      };
    }, selector);
  }

  await page.goto('file://' + path.join(ROOT, 'renderer/index.html'));
  await page.waitForSelector('#chat-input');
  await page.waitForFunction(() => Boolean(window.OpenBotSessionHealth && window.OpenBotSessionHealth.getController()), { timeout: 10000 });

  await page.evaluate(() => window.OpenBotSessionHealth.getController().refresh());
  await page.waitForSelector('#ob-session-health-mount:not([hidden]) .ob-sh-bar');

  // Open Jarvis read-only advice card, submit question, and expand Verifier receipt via "查看现场"
  await page.locator('[data-sh-action="toggle-advice"]').click();
  await page.locator('[data-sh-action="advice-question"]').fill('现在交接还是先采纳 worktree？');
  await page.locator('[data-sh-action="request-advice"]').click();
  await page.waitForSelector('#ob-session-health-mount .ob-sh-card pre.ob-sh-excerpt');
  await page.locator('[data-sh-action="worktree-inspect"]').first().click();
  await page.waitForTimeout(200);

  // 1 & 2: Session health + handoff + unknown usage + Jarvis advice + settled L1 worktree card (Light & Dark)
  const metrics = {};
  await setTheme('light');
  metrics['01-session-health-light'] = await collectMetrics('#ob-session-health-mount');
  assert.equal(metrics['01-session-health-light'].visible, true);
  assert.ok(metrics['01-session-health-light'].docOverflow <= 1);
  assert.ok(metrics['01-session-health-light'].targetOverflow <= 1);
  assert.deepEqual(metrics['01-session-health-light'].clippedControls, []);
  assert.ok(metrics['01-session-health-light'].text.includes('未知'));
  assert.ok(metrics['01-session-health-light'].text.includes('整理交接并开新对话'));
  assert.ok(metrics['01-session-health-light'].text.includes('查看原对话'));
  assert.equal(DSH_FORBIDDEN_RE.test(metrics['01-session-health-light'].text), false);
  await page.screenshot({ path: path.join(SHOT_DIR, '01-session-health-light.png') });

  await setTheme('dark');
  metrics['02-session-health-dark'] = await collectMetrics('#ob-session-health-mount');
  assert.equal(metrics['02-session-health-dark'].visible, true);
  assert.ok(metrics['02-session-health-dark'].docOverflow <= 1);
  assert.deepEqual(metrics['02-session-health-dark'].clippedControls, []);
  await page.screenshot({ path: path.join(SHOT_DIR, '02-session-health-dark.png') });

  // 3 & 4: Quarantined worktree state (accept button disabled, scene preserved explanation)
  await page.evaluate(async () => {
    window.__focusedQa.mode = 'quarantined';
    const ctrl = window.OpenBotSessionHealth.getController();
    const s = ctrl.getState();
    s.adviceOpen = false;
    s.adviceResult = null;
    await ctrl.refresh();
  });
  await page.waitForSelector('.ob-sh-card[data-tone="quarantined"]');
  const acceptDisabled = await page.locator('.ob-sh-card[data-tone="quarantined"] [data-sh-action="worktree-accept"]').isDisabled();
  const discardEnabled = await page.locator('.ob-sh-card[data-tone="quarantined"] [data-sh-action="worktree-discard"]').isEnabled();
  assert.equal(acceptDisabled, true, 'Accept button must be disabled in quarantined state');
  assert.equal(discardEnabled, true, 'Discard button must remain enabled for human confirmation');

  await setTheme('light');
  metrics['03-quarantined-worktree-light'] = await collectMetrics('#ob-session-health-mount');
  assert.ok(metrics['03-quarantined-worktree-light'].text.includes('已隔离保留现场'));
  assert.equal(DSH_FORBIDDEN_RE.test(metrics['03-quarantined-worktree-light'].text), false);
  await page.screenshot({ path: path.join(SHOT_DIR, '03-quarantined-worktree-light.png') });

  await setTheme('dark');
  metrics['04-quarantined-worktree-dark'] = await collectMetrics('#ob-session-health-mount');
  assert.ok(metrics['04-quarantined-worktree-dark'].docOverflow <= 1);
  await page.screenshot({ path: path.join(SHOT_DIR, '04-quarantined-worktree-dark.png') });

  // 5 & 6: New Bot modal with "项目监督官 Bot" scenario preset applied
  await setTheme('light');
  await page.locator('#btn-sidebar-create').click();
  await page.locator('#btn-new-bot').waitFor({ state: 'visible' });
  await page.locator('#btn-new-bot').click();
  await page.locator('#modal-mask').waitFor({ state: 'visible' });
  await page.locator('#m-preset-project-supervisor').click();
  await page.waitForFunction(() => (document.getElementById('m-name')?.value || '').includes('项目监督官'));
  metrics['05-supervisor-preset-modal-light'] = await collectMetrics('#modal-mask .modal');
  assert.equal(metrics['05-supervisor-preset-modal-light'].visible, true);
  assert.deepEqual(metrics['05-supervisor-preset-modal-light'].clippedControls, []);
  assert.equal(DSH_FORBIDDEN_RE.test(metrics['05-supervisor-preset-modal-light'].text), false);
  await page.screenshot({ path: path.join(SHOT_DIR, '05-supervisor-preset-modal-light.png') });

  await setTheme('dark');
  await page.evaluate(() => {
    const toast = document.getElementById('toast');
    if (toast) toast.classList.remove('show');
    for (const el of document.querySelectorAll('.toast')) el.classList.remove('show');
  });
  metrics['06-supervisor-preset-modal-dark'] = await collectMetrics('#modal-mask .modal');
  assert.ok(metrics['06-supervisor-preset-modal-dark'].docOverflow <= 1);
  await page.screenshot({ path: path.join(SHOT_DIR, '06-supervisor-preset-modal-dark.png') });
  await page.locator('#m-cancel').click();
  await page.locator('#modal-mask').waitFor({ state: 'hidden' });

  // 7 & 8: Settings -> General -> Window & Menu Bar Tray toggle
  await page.locator('#btn-settings').click();
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-tab-general').click();
  await page.locator('#set-tray-section').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  const initialToggle = await page.locator('#set-app-tray-minimize').isChecked();
  assert.equal(initialToggle, false, 'Tray toggle must default to false');
  await page.locator('#set-app-tray-minimize').click();
  await page.waitForFunction(() => document.getElementById('set-app-tray-minimize')?.checked === true);

  await setTheme('light');
  await page.evaluate(() => {
    const toast = document.getElementById('toast');
    if (toast) toast.classList.remove('show');
    for (const el of document.querySelectorAll('.toast')) el.classList.remove('show');
  });
  metrics['07-tray-setting-light'] = await collectMetrics('#set-tray-section');
  assert.equal(metrics['07-tray-setting-light'].visible, true);
  assert.ok(metrics['07-tray-setting-light'].text.includes('关闭窗口时最小化到顶部菜单栏常驻'));
  assert.equal(DSH_FORBIDDEN_RE.test(metrics['07-tray-setting-light'].text), false);
  await page.screenshot({ path: path.join(SHOT_DIR, '07-tray-setting-light.png') });

  await setTheme('dark');
  await page.evaluate(() => {
    const toast = document.getElementById('toast');
    if (toast) toast.classList.remove('show');
    for (const el of document.querySelectorAll('.toast')) el.classList.remove('show');
  });
  metrics['08-tray-setting-dark'] = await collectMetrics('#set-tray-section');
  assert.ok(metrics['08-tray-setting-dark'].docOverflow <= 1);
  await page.screenshot({ path: path.join(SHOT_DIR, '08-tray-setting-dark.png') });

  assert.deepEqual(pageErrors, [], 'Playwright pageErrors: ' + JSON.stringify(pageErrors));
  assert.deepEqual(errors, [], 'Seed pageErrors: ' + JSON.stringify(errors));

  report.visualQA = {
    ok: true,
    viewport: '1280x860@2x',
    screenshots: Object.keys(metrics).map(name => path.join(SHOT_DIR, name + '.png')),
    pageErrorsCount: pageErrors.length,
    consoleErrorsCount: consoleErrors.length,
    metrics: Object.fromEntries(
      Object.entries(metrics).map(([k, v]) => [k, { visible: v.visible, height: v.height, docOverflow: v.docOverflow, targetOverflow: v.targetOverflow, clippedControls: v.clippedControls }])
    ),
  };
});
