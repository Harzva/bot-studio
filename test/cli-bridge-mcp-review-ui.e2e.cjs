'use strict';

// Real headless Chromium E2E for MCP collaboration task cards & Bot directory UI.
// Strictly synthetic queued / review-blocked / unknown state; zero real task dispatch,
// zero external network requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { denyRendererNetwork } = require('./isolated-renderer-network.cjs');
const { buildTaskStatusHtml, buildBotDirectoryHtml } = require('../src/cli-bridge-mcp-ui');
const { REVIEW_CODE, REVIEW_MESSAGE } = require('../src/executor-queue-state');

const EVIDENCE_DIR = process.env.OPENBOT_UI_EVIDENCE_DIR || '';

function resolveChromiumExecutable() {
  const candidates = [
    process.env.OPENBOT_TEST_BROWSER_EXECUTABLE,
    process.env.OPENBOT_TEST_CHROMIUM,
    process.env.OPENBOT_CHROME_PATH,
    '/Volumes/SanDisk/OpenBot/goal-1.0.39-20261212.cbAPh1wB/chromium-1234/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ];
  try { candidates.push(chromium.executablePath()); } catch (_) {}
  candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const found = candidates.find(candidate => candidate && fs.existsSync(candidate));
  assert.ok(found, 'No local Chrome/Chromium executable found for MCP UI E2E');
  return found;
}

function buildHostHarnessHtml(iframeHtml) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: #e8ecf2; height: 100%; }
  #app-frame { display: block; width: 100%; height: 100vh; border: 0; }
</style>
</head>
<body>
<iframe id="app-frame" sandbox="allow-scripts"></iframe>
<script>
  window.__rpcCalls = [];
  window.__sizeReports = [];
  window.__rpcResponder = null;
  const frame = document.getElementById('app-frame');
  window.addEventListener('message', event => {
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.method === 'ui/notifications/size-changed') {
      window.__sizeReports.push(msg.params);
      return;
    }
    if (msg.method === 'ui/initialize' && msg.id != null) {
      frame.contentWindow.postMessage({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-01-26' } }, '*');
      return;
    }
    if (msg.method === 'tools/call' && msg.id != null) {
      window.__rpcCalls.push({ id: msg.id, name: msg.params?.name, arguments: msg.params?.arguments || {} });
      const respond = result => frame.contentWindow.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      if (typeof window.__rpcResponder === 'function') {
        const custom = window.__rpcResponder(msg.params?.name, msg.params?.arguments || {});
        if (custom) { respond(custom); return; }
      }
      if (msg.params?.name === 'openbot_ui_skin') {
        const skin = msg.params?.arguments?.skin || 'studio';
        respond({ structuredContent: { mcpUiSkin: skin } });
        return;
      }
      respond({ structuredContent: {} });
    }
  });
  window.__pushHostMessage = payload => {
    frame.contentWindow.postMessage(payload, '*');
  };
  frame.srcdoc = ${JSON.stringify(iframeHtml).replace(/</g, '\\u003c')};
</script>
</body>
</html>`;
}

async function openHarness(t, iframeHtml, { width = 1080, height = 860, colorScheme = 'light' } = {}) {
  const browser = await chromium.launch({
    executablePath: resolveChromiumExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-background-networking'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const networkAttempts = [];
  const errors = [];
  await denyRendererNetwork(page, networkAttempts);
  page.on('pageerror', error => errors.push(error.stack || error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  await page.setContent(buildHostHarnessHtml(iframeHtml), { waitUntil: 'load' });
  const frameHandle = await page.waitForSelector('#app-frame');
  const frame = await frameHandle.contentFrame();
  assert.ok(frame, 'MCP App iframe failed to mount');
  await frame.waitForSelector('main.app-shell');

  const pushToolResult = async data => {
    await page.evaluate(payload => {
      window.__pushHostMessage({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: payload },
      });
    }, data);
  };
  const pushHostContext = async ctx => {
    await page.evaluate(payload => {
      window.__pushHostMessage({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: payload,
      });
    }, ctx);
  };
  const rpcCalls = () => page.evaluate(() => window.__rpcCalls.slice());
  const clearRpcCalls = () => page.evaluate(() => { window.__rpcCalls = []; });

  return { browser, context, page, frame, networkAttempts, errors, pushToolResult, pushHostContext, rpcCalls, clearRpcCalls };
}

async function saveEvidence(page, name) {
  if (!EVIDENCE_DIR) return;
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(EVIDENCE_DIR, name);
  await page.screenshot({ path: file, fullPage: true });
}

test('task cards distinguish review-blocked unstarted tasks from ordinary queued and unknown tasks with borderless accessible actions across viewports, themes, and skins', { timeout: 45000 }, async t => {
  const h = await openHarness(t, buildTaskStatusHtml({ initialSkin: 'studio' }), { width: 1080, height: 900, colorScheme: 'light' });
  const now = Date.now();
  const staleCreatedAt = now - 25 * 3600 * 1000;
  const tasks = [
    {
      id: 'ownernative_kimi_blocked',
      requestId: '11111111-2222-4333-8444-555555555501',
      botId: 'kimi_code',
      botName: 'Kimi Code Bot',
      agentId: 'kimi',
      harness: 'acp',
      model: 'kimi-code/kimi-for-coding',
      status: 'queued',
      statusText: '待核对',
      queueBlock: { code: REVIEW_CODE, action: 'review-previous', started: false },
      errorCode: REVIEW_CODE,
      errorMessage: REVIEW_MESSAGE,
      promptPreview: '检查 1.0.39 发布门禁并汇报状态',
      createdAt: staleCreatedAt,
      updatedAt: staleCreatedAt,
      result: { text: '', usage: null },
      activity: { toolCount: 0, stepCount: 0, phase: 'awaiting-review', steps: [] },
    },
    {
      id: 'ownernative_codex_queued',
      requestId: '11111111-2222-4333-8444-555555555502',
      botId: 'codex_healthy',
      botName: 'Codex Bot',
      agentId: 'codex',
      harness: 'appserver',
      model: 'gpt-6.1-codex',
      status: 'queued',
      promptPreview: '排队执行单元测试并汇总结果',
      createdAt: now - 4500,
      updatedAt: now - 4500,
      result: { text: '', usage: null },
      activity: { toolCount: 0, stepCount: 0, phase: 'queued', steps: [] },
    },
    {
      id: 'ownernative_claude_unknown',
      requestId: '11111111-2222-4333-8444-555555555503',
      botId: 'claude_peer',
      botName: 'Claude Code Bot',
      agentId: 'claude',
      harness: 'cli',
      model: 'claude-sonnet',
      status: 'unknown',
      errorCode: 'CLI_NATIVE_OUTCOME_UNKNOWN',
      errorMessage: '上一轮执行中断，未能确认是否已完成，请核对工作区后再决定。',
      promptPreview: '核对上一个提交的边界变更',
      createdAt: now - 42000,
      updatedAt: now - 15000,
      result: { text: '', usage: null },
      activity: { toolCount: 1, stepCount: 1, phase: 'unknown', steps: [] },
    },
  ];

  await h.pushToolResult({ task: tasks[0], recentTasks: tasks });
  await h.frame.waitForSelector('article[data-task-key="id:ownernative_kimi_blocked"]');

  // 1. Semantic and visual separation between review-blocked vs ordinary queued vs unknown
  const cardState = await h.frame.evaluate(() => {
    const inspect = key => {
      const card = document.querySelector(`article[data-task-key="${key}"]`);
      const pill = card?.querySelector('.task-status-group .pill');
      const duration = card?.querySelector('.task-duration');
      const preview = card?.querySelector('.task-preview');
      const chip = card?.querySelector('.tool-count-chip');
      const reviewBar = card?.querySelector('.task-review-bar');
      const reviewButtons = [...(card?.querySelectorAll('.task-review-actions button') || [])].map(b => ({
        action: b.getAttribute('data-review-action'),
        text: b.textContent.trim(),
      }));
      return {
        className: card?.className || '',
        queueBlock: card?.getAttribute('data-queue-block'),
        tone: card?.getAttribute('data-tone'),
        pillText: pill?.textContent.trim() || '',
        hasEqBars: Boolean(card?.querySelector('.eq-bars')),
        hasRunningAvatar: Boolean(card?.querySelector('.avatar-stack.is-running')),
        hasActiveRing: Boolean(card?.querySelector('.progress-ring.active')),
        hasReviewRing: Boolean(card?.querySelector('.progress-ring.review')),
        matrixClass: card?.querySelector('.dot-matrix')?.className || '',
        durationText: duration?.textContent.trim() || '',
        previewText: preview?.textContent.trim() || '',
        chipText: chip?.textContent.trim() || '',
        hasReviewBar: Boolean(reviewBar),
        reviewButtons,
      };
    };
    return {
      kimi: inspect('id:ownernative_kimi_blocked'),
      codex: inspect('id:ownernative_codex_queued'),
      claude: inspect('id:ownernative_claude_unknown'),
      headerNote: document.getElementById('status-note')?.textContent.trim() || '',
    };
  });

  // Review-blocked Kimi card: NOT active, NOT ticking >24h, exposes review + cancel + recheck actions
  assert.match(cardState.kimi.className, /\bis-review-blocked\b/);
  assert.doesNotMatch(cardState.kimi.className, /\bis-active\b/);
  assert.equal(cardState.kimi.queueBlock, REVIEW_CODE);
  assert.equal(cardState.kimi.pillText, '待核对上一轮');
  assert.equal(cardState.kimi.durationText, '未启动');
  assert.equal(cardState.kimi.hasEqBars, false);
  assert.equal(cardState.kimi.hasRunningAvatar, false);
  assert.equal(cardState.kimi.hasActiveRing, false);
  assert.equal(cardState.kimi.hasReviewRing, true);
  assert.equal(cardState.kimi.matrixClass, 'dot-matrix is-warn');
  assert.match(cardState.kimi.previewText, /核查上一轮/);
  assert.equal(cardState.kimi.chipText, '未启动 · 需核查上一轮');
  assert.equal(cardState.kimi.hasReviewBar, true);
  assert.deepEqual(cardState.kimi.reviewButtons.map(b => b.action), ['review', 'cancel', 'recheck']);

  // Ordinary queued Codex card: active queued state, NO review bar
  assert.match(cardState.codex.className, /\bis-active\b/);
  assert.doesNotMatch(cardState.codex.className, /\bis-review-blocked\b/);
  assert.equal(cardState.codex.queueBlock, null);
  assert.equal(cardState.codex.pillText, '排队中');
  assert.equal(cardState.codex.hasEqBars, true);
  assert.equal(cardState.codex.hasRunningAvatar, true);
  assert.equal(cardState.codex.hasActiveRing, true);
  assert.equal(cardState.codex.matrixClass, 'dot-matrix is-active');
  assert.equal(cardState.codex.hasReviewBar, false);

  // Unknown Claude card: outcome unknown review bar, NO cancel button
  assert.match(cardState.claude.className, /\bis-outcome-unknown\b/);
  assert.doesNotMatch(cardState.claude.className, /\bis-active\b/);
  assert.equal(cardState.claude.pillText, '结果待核对');
  assert.equal(cardState.claude.hasReviewBar, true);
  assert.deepEqual(cardState.claude.reviewButtons.map(b => b.action), ['review', 'recheck']);
  assert.match(cardState.headerNote, /1 执行中 · 2 待核对/);

  // 2. Borderless button check (default & hover) + real keyboard :focus-visible check
  const reviewBtn = h.frame.locator('article[data-task-key="id:ownernative_kimi_blocked"] button[data-review-action="review"]');
  const cancelBtn = h.frame.locator('article[data-task-key="id:ownernative_kimi_blocked"] button[data-review-action="cancel"]');
  const recheckBtn = h.frame.locator('article[data-task-key="id:ownernative_kimi_blocked"] button[data-review-action="recheck"]');

  for (const btn of [reviewBtn, cancelBtn, recheckBtn]) {
    const defaultStyle = await btn.evaluate(node => {
      const cs = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return {
        borders: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth],
        height: rect.height,
        width: rect.width,
      };
    });
    assert.deepEqual(defaultStyle.borders, ['0px', '0px', '0px', '0px'], 'review buttons must be borderless by default');
    assert.ok(defaultStyle.height >= 32, `button touch height must be >= 32px, got ${defaultStyle.height}`);

    await btn.hover();
    const hoverBorders = await btn.evaluate(node => {
      const cs = getComputedStyle(node);
      return [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth];
    });
    assert.deepEqual(hoverBorders, ['0px', '0px', '0px', '0px'], 'review buttons must stay borderless on hover');
  }

  // Real keyboard Tab focus into the review button -> verify :focus-visible outline
  await h.frame.locator('article[data-task-key="id:ownernative_kimi_blocked"] .task-select').focus();
  await h.page.keyboard.press('Tab');
  const focusedInfo = await h.frame.evaluate(() => {
    const el = document.activeElement;
    const cs = el ? getComputedStyle(el) : null;
    return {
      action: el?.getAttribute?.('data-review-action') || '',
      matchesFocusVisible: el?.matches?.(':focus-visible') || false,
      outlineStyle: cs?.outlineStyle || '',
      outlineWidth: parseFloat(cs?.outlineWidth || '0'),
    };
  });
  assert.equal(focusedInfo.action, 'review');
  assert.equal(focusedInfo.matchesFocusVisible, true);
  assert.notEqual(focusedInfo.outlineStyle, 'none');
  assert.ok(focusedInfo.outlineWidth >= 2, `expected visible focus outline >= 2px, got ${focusedInfo.outlineWidth}`);

  // Screenshot 1: Desktop Light (comparison cards)
  await saveEvidence(h.page, 'mcp-review-desktop-light.png');

  // Click review button -> opens inspector with guidance panel & steps!
  await reviewBtn.click();
  await h.frame.waitForSelector('.review-guidance-panel');
  const inspectorText = await h.frame.locator('.details-drawer').innerText();
  assert.match(inspectorText, /本次任务尚未启动 · 需先核查上一轮/);
  assert.match(inspectorText, /核查上一轮/);
  assert.match(inspectorText, /尚未启动 · 上一轮结果待核对/);

  // Screenshot 2: Desktop Light (inspector guidance open)
  await saveEvidence(h.page, 'mcp-review-desktop-inspector-light.png');

  // Switch to Receipt tab -> verify original IDs and warn-banner (not crash red)
  await h.frame.locator('.detail-tab', { hasText: '回执详情' }).click();
  const receiptCheck = await h.frame.evaluate(() => ({
    text: document.querySelector('.details-drawer')?.innerText || '',
    hasWarnBanner: Boolean(document.querySelector('.details-drawer .warn-banner')),
    hasRedErrorBanner: Boolean(document.querySelector('.details-drawer .error-banner')),
  }));
  assert.match(receiptCheck.text, /ownernative_kimi_blocked/);
  assert.match(receiptCheck.text, /11111111-2222-4333-8444-555555555501/);
  assert.match(receiptCheck.text, /EXECUTOR_OUTCOME_UNKNOWN/);
  assert.equal(receiptCheck.hasWarnBanner, true);
  assert.equal(receiptCheck.hasRedErrorBanner, false);

  // Switch back to activity tab, check Dark theme + all 4 skins + Narrow 390px geometry!
  await h.frame.locator('.detail-tab', { hasText: '执行动态' }).click();
  await h.pushHostContext({ theme: 'dark' });
  await saveEvidence(h.page, 'mcp-review-desktop-dark.png');

  const checkLayout = async label => {
    const geom = await h.frame.evaluate(() => {
      const root = document.documentElement;
      const buttons = [...document.querySelectorAll('.task-review-actions button, .review-guidance-actions button')].map(btn => {
        const r = btn.getBoundingClientRect();
        return { text: btn.textContent.trim(), x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
      });
      let overlaps = 0;
      for (let i = 0; i < buttons.length; i++) {
        for (let j = i + 1; j < buttons.length; j++) {
          const a = buttons[i], b = buttons[j];
          if (a.x < b.right - 1 && a.right > b.x + 1 && a.y < b.bottom - 1 && a.bottom > b.y + 1) overlaps++;
        }
      }
      return {
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
        buttonCount: buttons.length,
        overlaps,
        minButtonHeight: buttons.length ? Math.min(...buttons.map(b => b.h)) : 0,
      };
    });
    assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `${label}: horizontal overflow ${geom.scrollWidth} > ${geom.clientWidth}`);
    assert.equal(geom.overlaps, 0, `${label}: overlapping review buttons`);
    assert.ok(geom.buttonCount >= 3, `${label}: review buttons must stay visible`);
    assert.ok(geom.minButtonHeight >= 32, `${label}: button height < 32px (${geom.minButtonHeight})`);
  };

  for (const skin of ['studio', 'kimi', 'rail', 'terminal']) {
    await h.frame.evaluate(s => document.documentElement.setAttribute('data-skin', s), skin);
    await checkLayout(`desktop-dark-${skin}`);
  }

  // Narrow viewport 390px (light theme, studio + kimi)
  await h.pushHostContext({ theme: 'light' });
  await h.frame.evaluate(() => document.documentElement.setAttribute('data-skin', 'studio'));
  await h.page.setViewportSize({ width: 390, height: 844 });
  await checkLayout('narrow-390-studio');
  await saveEvidence(h.page, 'mcp-review-narrow-390-light.png');

  await h.frame.evaluate(() => document.documentElement.setAttribute('data-skin', 'kimi'));
  await checkLayout('narrow-390-kimi');

  // Verify ZERO real dispatch RPCs, ZERO errors, ZERO external network requests
  const calls = await h.rpcCalls();
  assert.equal(calls.some(c => c.name === 'openbot_dispatch'), false, 'UI must never dispatch a task');
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.networkAttempts, []);
});

test('review-blocked cards stop automatic polling and route safe recheck & cancel RPCs without dispatch', { timeout: 30000 }, async t => {
  const h = await openHarness(t, buildTaskStatusHtml({ initialSkin: 'studio' }), { width: 960, height: 780, colorScheme: 'light' });
  const now = Date.now();
  const kimiTask = {
    id: 'ownernative_kimi_only',
    requestId: '22222222-3333-4444-8555-666666666601',
    botId: 'kimi_code',
    botName: 'Kimi Code Bot',
    agentId: 'kimi',
    harness: 'acp',
    model: 'kimi-code/kimi-for-coding',
    status: 'queued',
    statusText: '待核对',
    queueBlock: { code: REVIEW_CODE, action: 'review-previous', started: false },
    errorCode: REVIEW_CODE,
    errorMessage: REVIEW_MESSAGE,
    promptPreview: '核验不自动轮询且可取消',
    createdAt: now - 3600 * 1000,
    updatedAt: now - 3600 * 1000,
    result: { text: '', usage: null },
    activity: { toolCount: 0, stepCount: 0, phase: 'awaiting-review', steps: [] },
  };

  await h.page.evaluate(task => {
    window.__rpcResponder = (name, args) => {
      if (name === 'openbot_task' && args.id === task.id) {
        return { structuredContent: { task } };
      }
      if (name === 'openbot_cancel' && args.id === task.id) {
        const canceled = { ...task, status: 'canceled', updatedAt: Date.now() };
        delete canceled.queueBlock;
        delete canceled.errorCode;
        delete canceled.errorMessage;
        delete canceled.statusText;
        return { structuredContent: { task: canceled } };
      }
      return null;
    };
  }, kimiTask);

  await h.pushToolResult({ task: kimiTask, recentTasks: [kimiTask] });
  await h.frame.waitForSelector('article[data-task-key="id:ownernative_kimi_only"]');
  await h.clearRpcCalls();

  // Wait > 2.2s (longer than the 1600ms queued polling interval): ZERO automatic openbot_task polls must fire!
  await new Promise(resolve => setTimeout(resolve, 2200));
  const autoCalls = await h.rpcCalls();
  assert.equal(autoCalls.filter(c => c.name === 'openbot_task').length, 0, 'review-blocked task must not spin-poll openbot_task');
  assert.equal(autoCalls.filter(c => c.name === 'openbot_dispatch').length, 0);

  const headerState = await h.frame.evaluate(() => ({
    streamHidden: document.getElementById('stream-bar')?.hidden,
    timerHidden: document.getElementById('overall-timer')?.hidden,
    progressClass: document.getElementById('header-progress')?.className || '',
    syncText: document.getElementById('sync-state')?.textContent.trim() || '',
    duration: document.querySelector('.task-duration')?.textContent.trim() || '',
  }));
  assert.equal(headerState.streamHidden, true);
  assert.equal(headerState.timerHidden, true);
  assert.match(headerState.progressClass, /\bis-warn\b/);
  assert.doesNotMatch(headerState.progressClass, /\bis-indeterminate\b/);
  assert.equal(headerState.syncText, '待核对 · 已暂停轮询');
  assert.equal(headerState.duration, '未启动');

  // Explicit user click on 核对状态 triggers a single read-only openbot_task lookup
  await h.frame.locator('button[data-review-action="recheck"]').first().click();
  await h.page.waitForFunction(() => window.__rpcCalls.some(c => c.name === 'openbot_task'));
  let calls = await h.rpcCalls();
  assert.deepEqual(calls.map(c => ({ name: c.name, id: c.arguments.id })), [{ name: 'openbot_task', id: 'ownernative_kimi_only' }]);

  // Explicit user click on 取消未启动任务 triggers openbot_cancel and clears the review bar
  await h.frame.locator('button[data-review-action="cancel"]').first().click();
  await h.page.waitForFunction(() => window.__rpcCalls.some(c => c.name === 'openbot_cancel'));
  await h.frame.waitForFunction(() => !document.querySelector('.task-review-bar'));
  const afterCancel = await h.frame.evaluate(() => ({
    pill: document.querySelector('.task-status-group .pill')?.textContent.trim() || '',
    hasReviewBar: Boolean(document.querySelector('.task-review-bar')),
    queueBlock: document.querySelector('article')?.getAttribute('data-queue-block'),
  }));
  assert.equal(afterCancel.pill, '已取消');
  assert.equal(afterCancel.hasReviewBar, false);
  assert.equal(afterCancel.queueBlock, null);

  calls = await h.rpcCalls();
  assert.equal(calls.some(c => c.name === 'openbot_dispatch'), false);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.networkAttempts, []);
});

test('bot directory renders review-blocked Bot with clear human review label instead of raw error code', { timeout: 30000 }, async t => {
  const h = await openHarness(t, buildBotDirectoryHtml({ initialSkin: 'studio' }), { width: 960, height: 680, colorScheme: 'light' });
  await h.pushToolResult({
    lookup: { query: 'code' },
    bots: [
      {
        id: 'kimi_code',
        name: 'Kimi Code Bot',
        agentId: 'kimi',
        harness: 'acp',
        nativeModel: 'kimi-code/kimi-for-coding',
        available: false,
        textAvailable: false,
        workspaceAvailable: false,
        reason: REVIEW_CODE,
        action: 'review-previous',
        message: REVIEW_MESSAGE,
      },
      {
        id: 'codex_healthy',
        name: 'Codex Bot',
        agentId: 'codex',
        harness: 'appserver',
        nativeModel: 'gpt-6.1-codex',
        available: true,
        textAvailable: false,
        workspaceAvailable: true,
      },
    ],
  });
  await h.frame.waitForSelector('article[data-bot-id="kimi_code"]');
  // Expand from compact mode so summary copy is visible
  await h.frame.locator('#btn-dir-mode').click();
  const dirState = await h.frame.evaluate(() => {
    const kimi = document.querySelector('article[data-bot-id="kimi_code"]');
    return {
      pill: kimi?.querySelector('.bot-card-head > .pill')?.textContent.trim() || '',
      summary: kimi?.querySelector('.bot-summary')?.textContent.trim() || '',
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  assert.equal(dirState.pill, '待核对上一轮');
  assert.doesNotMatch(dirState.pill, /EXECUTOR_OUTCOME_UNKNOWN/);
  assert.match(dirState.summary, /核查上一轮/);
  assert.equal(dirState.overflow, false);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.networkAttempts, []);
});
