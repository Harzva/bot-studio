#!/usr/bin/env node
'use strict';

/**
 * End-to-End Real Chrome UI & Wave 3 L3 Sandbox Verification Suite for bot-studio-web.
 *
 * Uses playwright-core + /Applications/Google Chrome.app/Contents/MacOS/Google Chrome.
 * Accepts optional `--screenshots-dir <dir>` to save full-window PNGs.
 * Receipt is written to a private run under BOTSTUDIO_WEB_VERIFICATION_ROOT or the temporary directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const { chromium } = require('playwright-core');

const CHROME_EXECUTABLE = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const WEB_REPLICA_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(WEB_REPLICA_ROOT, 'bin', 'botstudio-web.js');
const run = require('./verification-run').verificationRun('ui-e2e');
const { runtime: RUNTIME_ROOT, receipt: EVIDENCE_PATH } = run;

function parseCliArgs(argv) {
  let screenshotsDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--screenshots-dir' && i + 1 < argv.length) {
      screenshotsDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--screenshots-dir=')) {
      screenshotsDir = path.resolve(arg.slice('--screenshots-dir='.length));
    }
  }
  return { screenshotsDir };
}

async function waitForChildLine(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Server startup timeout. stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);

    const onStdout = (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const urlLine = lines.find((l) => l.startsWith('http://'));
      if (urlLine && !settled) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve({ urlLine, stdout, stderr });
      }
    };

    const onStderr = (chunk) => {
      stderr += chunk.toString('utf8');
    };

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new Error(`Server exited prematurely (code=${code}, signal=${signal}). stderr=${stderr}`));
    };

    function cleanup() {
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
    }

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.on('exit', onExit);
  });
}

async function stopChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch (_) {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function maybeScreenshot(page, screenshotsDir, fileName, screenshotsSaved) {
  if (!screenshotsDir) return null;
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const outPath = path.join(screenshotsDir, fileName);
  await page.screenshot({ path: outPath, fullPage: false });
  screenshotsSaved.push({ name: fileName, path: outPath });
  return outPath;
}

async function scanDomInvariants(page, contextLabel) {
  return page.evaluate((label) => {
    const detailsCount = document.querySelectorAll('details, summary').length;

    // Scan visible UI chrome text (excluding user/assistant markdown content) for disclosure triangles
    const triangleRe = /[▶▼▸▾]/;
    const triangleHits = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest('.bs-markdown, pre, code')) continue;
      const style = window.getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (triangleRe.test(node.nodeValue || '')) {
        triangleHits.push({ tag: parent.tagName, text: String(node.nodeValue).trim().slice(0, 40) });
      }
    }

    // Check for outlined buttons stacked inside full-width tinted bars
    const stackedOutlinedInBars = [];
    const bars = document.querySelectorAll('.topbar, .fenced-banner, .matrix-toolbar, .pane-tabs, .sidebar__footer');
    for (const bar of bars) {
      const barStyle = window.getComputedStyle(bar);
      if (barStyle.display === 'none' || bar.closest('[hidden]')) continue;
      const buttons = [...bar.querySelectorAll('button')].filter((b) => {
        const s = window.getComputedStyle(b);
        if (s.display === 'none' || s.visibility === 'hidden') return false;
        const bw = Number.parseFloat(s.borderTopWidth) || 0;
        const bg = s.backgroundColor;
        const hasVisibleBorder = bw > 0 && s.borderTopStyle !== 'none' && s.borderTopColor !== 'rgba(0, 0, 0, 0)';
        // Primary accent pill/button is solid filled; flag outlined bordered buttons inside bars
        return hasVisibleBorder && bg === 'rgba(0, 0, 0, 0)';
      });
      if (buttons.length >= 2) {
        stackedOutlinedInBars.push({ barClass: bar.className, count: buttons.length });
      }
    }

    const overflowPx = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);

    // Count colorful SVG avatars rendered cleanly
    const avatarEls = [...document.querySelectorAll('.bs-avatar svg, .ob-avatar svg')];
    let renderedAvatars = 0;
    for (const svg of avatarEls) {
      const rect = svg.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        renderedAvatars += 1;
      }
    }

    return {
      label,
      theme: document.documentElement.dataset.theme || 'light',
      viewport: { width: window.innerWidth, height: window.innerHeight },
      detailsCount,
      triangleHits,
      stackedOutlinedInBars,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      overflowPx,
      renderedAvatars,
    };
  }, contextLabel);
}

async function main() {
  const { screenshotsDir } = parseCliArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const checks = [];
  const screenshotsSaved = [];
  const consoleErrors = [];
  const pageErrors = [];
  const sseRequests = [];

  const profileName = 'smoke-e2e';
  const profileDir = path.join(RUNTIME_ROOT, 'profiles', profileName);
  const stateDir = path.join(RUNTIME_ROOT, 'state', profileName);

  let serverProc = null;
  let browser = null;

  const record = (id, title, passed, details = {}) => {
    checks.push({ id, title, passed: Boolean(passed), ...details });
    if (!passed) {
      throw new Error(`Check failed [${id}]: ${title} -> ${JSON.stringify(details)}`);
    }
  };

  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });

    serverProc = spawn(
      process.execPath,
      [
        BIN_PATH,
        '--profile', profileName,
        '--seed-from-prod',
        '--test-echo-llm',
        '--no-open',
        '--port', '0',
        '--print-url',
      ],
      {
        cwd: WEB_REPLICA_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, BOTSTUDIO_WEB_RUNTIME_ROOT: RUNTIME_ROOT },
      }
    );

    const { urlLine } = await waitForChildLine(serverProc, 15000);
    const bootstrapUrl = new URL(urlLine);
    const port = Number.parseInt(bootstrapUrl.port, 10);
    const baseUrl = `http://127.0.0.1:${port}`;
    assert.ok(Number.isInteger(port) && port > 0);

    browser = await chromium.launch({
      executablePath: CHROME_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu-sandbox'],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 940 },
    });
    const page = await context.newPage();

    let probingL3Escape = false;

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text() || '';
        if (
          probingL3Escape &&
          (/connect-src\s+'none'|Content Security Policy|Fetch API cannot load|Failed to fetch/i.test(txt))
        ) {
          return;
        }
        consoleErrors.push(txt);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.stack || err?.message || String(err));
    });
    page.on('request', (req) => {
      try {
        const u = new URL(req.url());
        if (u.pathname === '/api/v1/events') {
          sseRequests.push({ url: req.url(), ts: Date.now() });
        }
      } catch (_) {}
    });

    // ------------------------------------------------------------------
    // A. Bootstrap via /auth/bootstrap?ticket=... -> URL scrubbed, HttpOnly cookie hidden
    // ------------------------------------------------------------------
    await page.goto(urlLine, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('#app-shell', { timeout: 10000 });
    await page.waitForFunction(
      () => Boolean(window.__BOTSTUDIO_WEB__?.store) &&
        window.__BOTSTUDIO_WEB__.store.getState().bots.length >= 48 &&
        window.__BOTSTUDIO_WEB__.store.getState().sseConnected === true,
      null,
      { timeout: 15000 }
    );

    const landedUrl = page.url();
    const docCookie = await page.evaluate(() => document.cookie);
    record(
      'a.bootstrap-and-cookie-isolation',
      'Bootstrap lands on scrubbed / with zero ?ticket= and HttpOnly bs_session hidden from document.cookie',
      landedUrl === `${baseUrl}/` && !landedUrl.includes('ticket=') && !docCookie.includes('bs_session'),
      { landedUrl, docCookieLength: docCookie.length }
    );

    // ------------------------------------------------------------------
    // B. All 48 seeded real Bots + Spaces load cleanly
    // ------------------------------------------------------------------
    const hydrationInfo = await page.evaluate(() => {
      const st = window.__BOTSTUDIO_WEB__.store.getState();
      const visibleBotCount = st.bots.filter((b) => !b.hidden).length;
      const sidebarItems = document.querySelectorAll('#bot-sidebar .bot-item').length;
      return {
        botCount: st.bots.length,
        visibleBotCount,
        sidebarItems,
        spaceCount: st.spaces.length,
        sseConnected: st.sseConnected,
        mode: st.governorStatus?.mode || null,
      };
    });
    record(
      'b.seeded-bots-and-spaces',
      'All 48 seeded real Bots + Spaces load cleanly',
      hydrationInfo.botCount >= 48 &&
        hydrationInfo.sidebarItems === hydrationInfo.visibleBotCount &&
        hydrationInfo.sidebarItems >= 47 &&
        hydrationInfo.spaceCount >= 1,
      hydrationInfo
    );

    // ------------------------------------------------------------------
    // C. DOM invariant scan in Light & Dark themes across 1440x940, 980x800, 640x800
    // ------------------------------------------------------------------
    const scanMatrix = [
      { theme: 'light', width: 1440, height: 940, screenshot: 'light-chat-1440x940.png' },
      { theme: 'dark', width: 1440, height: 940, screenshot: 'dark-chat-1440x940.png' },
      { theme: 'light', width: 980, height: 800, screenshot: null },
      { theme: 'dark', width: 980, height: 800, screenshot: null },
      { theme: 'light', width: 640, height: 800, screenshot: 'narrow-640x800.png' },
      { theme: 'dark', width: 640, height: 800, screenshot: null },
    ];
    const invariantScans = [];

    for (const item of scanMatrix) {
      await page.setViewportSize({ width: item.width, height: item.height });
      await page.evaluate((t) => window.__BOTSTUDIO_WEB__.store.setTheme(t), item.theme);
      await page.waitForTimeout(120);
      const scan = await scanDomInvariants(page, `${item.theme}-${item.width}x${item.height}`);
      invariantScans.push(scan);
      assert.equal(scan.detailsCount, 0, `${scan.label}: expected 0 <details>, got ${scan.detailsCount}`);
      assert.equal(scan.triangleHits.length, 0, `${scan.label}: expected 0 disclosure triangles`);
      assert.equal(scan.stackedOutlinedInBars.length, 0, `${scan.label}: expected 0 stacked outlined buttons in bars`);
      assert.equal(scan.overflowPx, 0, `${scan.label}: horizontal overflow ${scan.overflowPx}px`);
      assert.ok(scan.renderedAvatars >= 32, `${scan.label}: expected >= 32 rendered avatars, got ${scan.renderedAvatars}`);
      if (item.screenshot) {
        await maybeScreenshot(page, screenshotsDir, item.screenshot, screenshotsSaved);
      }
    }
    record('c.dom-invariants-light-dark-responsive', 'DOM invariant scan passed across Light & Dark themes at 1440x940, 980x800, 640x800', true, {
      scans: invariantScans,
    });

    // Reset to 1440x940 Light for interactive flows
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setTheme('light'));
    await page.waitForTimeout(100);

    // ------------------------------------------------------------------
    // D. Chat flow: inline Bot rename, avatar picker switch, send chat -> SSE stream + Stop
    // ------------------------------------------------------------------
    // 1. Inline rename on first bot in sidebar
    const targetBotInfo = await page.evaluate(() => {
      const st = window.__BOTSTUDIO_WEB__.store.getState();
      const bot = st.bots.find((b) => b.id === st.activeBotId && !b.hidden) || st.bots.find((b) => !b.hidden) || st.bots[0];
      return { id: bot.id, name: bot.name, avatar: bot.avatar };
    });

    const firstRowWrap = page.locator(`#bot-sidebar .bot-item-wrap:has([data-bot-id="${targetBotInfo.id}"])`).first();
    await firstRowWrap.hover();
    const renameBtn = firstRowWrap.locator('.bot-item__rename');
    await renameBtn.click({ force: true });
    const renameInput = page.locator('#bot-sidebar input[aria-label="编辑机器人名称"]').first();
    await renameInput.waitFor({ state: 'visible', timeout: 5000 });
    const renamedName = 'E2E 调试助手';
    await renameInput.fill(renamedName);
    await renameInput.press('Enter');
    await page.waitForFunction(
      ({ id, expected }) => {
        const b = window.__BOTSTUDIO_WEB__.store.getState().bots.find((x) => x.id === id);
        return b && b.name === expected;
      },
      { id: targetBotInfo.id, expected: renamedName },
      { timeout: 5000 }
    );

    // 2. Avatar picker switch (open Bot settings tab via topbar avatar button or inline picker)
    await page.locator('.topbar__avatar-btn').click();
    await page.waitForSelector('#right-pane:not([hidden])', { timeout: 5000 });
    let avatarSwitchedTo = null;
    const pickerCellCount = await page.locator('.avatar-picker-cell').count();
    if (pickerCellCount > 1) {
      const nonSelectedCell = page.locator('.avatar-picker-cell:not(.is-selected)').first();
      await nonSelectedCell.click();
      await page.waitForTimeout(200);
      avatarSwitchedTo = await page.evaluate((id) => {
        const b = window.__BOTSTUDIO_WEB__.store.getState().bots.find((x) => x.id === id);
        return b?.avatar || null;
      }, targetBotInfo.id);
    } else {
      // Fallback: look for explicit button to open avatar picker in right pane / chat header
      const openPickerBtn = page.locator('[data-action="pick-avatar"], button:has-text("更换形象"), button:has-text("更换头像"), button:has-text("头像")').first();
      if (await openPickerBtn.count()) {
        await openPickerBtn.click();
        const cell = page.locator('.avatar-picker-cell:not(.is-selected), .avatar-picker-cell').first();
        await cell.waitFor({ state: 'visible', timeout: 3000 });
        await cell.click();
        await page.waitForTimeout(200);
        avatarSwitchedTo = await page.evaluate((id) => {
          const b = window.__BOTSTUDIO_WEB__.store.getState().bots.find((x) => x.id === id);
          return b?.avatar || null;
        }, targetBotInfo.id);
      } else {
        const chatAvatarBtn = page.locator('.chat-avatar-btn').first();
        if (await chatAvatarBtn.count()) {
          await chatAvatarBtn.click();
          const cell = page.locator('.avatar-picker-cell:not(.is-selected)').first();
          await cell.waitFor({ state: 'visible', timeout: 3000 });
          await cell.click();
          await page.waitForTimeout(200);
          avatarSwitchedTo = await page.evaluate((id) => {
            const b = window.__BOTSTUDIO_WEB__.store.getState().bots.find((x) => x.id === id);
            return b?.avatar || null;
          }, targetBotInfo.id);
        }
      }
    }
    // Close right pane so chat reading column is centered
    await page.locator('button[data-action="toggle-workspace"]').click();

    // 3. Send chat -> real SSE stream + Stop (abortRun) -> server abortedCount >= 1
    const chatPane = page.locator('[data-stage-view="chat"]');
    const chatInput = chatPane.locator('.composer-pill__input, textarea').first();
    await chatInput.fill('请输出一段足够长的流式测试文本，用于验证 SSE 中断按钮（abortRun）与实时停止功能。');
    const sendBtn = chatPane.locator('.composer-pill__send').first();
    await sendBtn.click();

    // Wait for active run or stop button, then click Stop / abort
    await page.waitForFunction(
      (id) => Boolean(window.__BOTSTUDIO_WEB__.store.getActiveRunForBot(id)),
      targetBotInfo.id,
      { timeout: 5000 }
    );
    const stopBtn = chatPane.locator('.composer-pill__send.is-stop').first();
    await stopBtn.waitFor({ state: 'visible', timeout: 3000 }).catch(() => null);
    if (await stopBtn.count()) {
      await stopBtn.click().catch(() => null);
    }
    await page.evaluate(async (id) => {
      const run = window.__BOTSTUDIO_WEB__.store.getActiveRunForBot(id);
      if (run?.runId) await window.__BOTSTUDIO_WEB__.store.abortRun(run.runId);
    }, targetBotInfo.id);

    await page.waitForTimeout(250);
    const healthzAfterAbort = await page.evaluate(async () => {
      const r = await fetch('/api/v1/healthz');
      return r.json();
    });

    // Also send a completed chat turn so Light Chat screenshot shows full conversation
    await chatInput.fill('你好，确认一次完整回复。');
    await chatPane.locator('.composer-pill__send').first().click();
    await page.waitForFunction(
      (id) => {
        const msgs = window.__BOTSTUDIO_WEB__.store.getBotMessages(id);
        const last = msgs[msgs.length - 1];
        return last && last.role === 'assistant' && last.status === 'done' && last.content.length > 0;
      },
      targetBotInfo.id,
      { timeout: 10000 }
    );
    await maybeScreenshot(page, screenshotsDir, 'light-chat.png', screenshotsSaved);

    record(
      'd.chat-rename-avatar-sse-abort',
      'Inline rename, avatar picker switch, and SSE chat stream + abortRun (abortedCount >= 1)',
      (healthzAfterAbort.abortedCount || 0) >= 1 && Boolean(avatarSwitchedTo),
      {
        botId: targetBotInfo.id,
        renamedName,
        avatarSwitchedTo,
        abortedCount: healthzAfterAbort.abortedCount,
      }
    );

    // ------------------------------------------------------------------
    // E. Matrix flow at 1440x940: 312x360 cards, 4 simultaneous streams, 1 SSE connection
    // ------------------------------------------------------------------
    await page.locator('.segmented__item[data-view="matrix"]').click();
    await page.waitForSelector('[data-stage-view="matrix"]:not([hidden]) .matrix-card', { timeout: 8000 });

    const cardBoxes = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('[data-stage-view="matrix"] .matrix-card')];
      return cards.slice(0, 6).map((c) => {
        const r = c.getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      });
    });
    assert.ok(cardBoxes.length >= 4, `Expected >= 4 matrix cards, got ${cardBoxes.length}`);
    for (const b of cardBoxes) {
      assert.equal(b.width, 312, `Expected matrix card width 312, got ${b.width}`);
      assert.equal(b.height, 360, `Expected matrix card height 360, got ${b.height}`);
    }

    const matrixCards = page.locator('[data-stage-view="matrix"] .matrix-card');
    const matrixInputs = page.locator('[data-stage-view="matrix"] .matrix-card input[placeholder*="说点什么"], [data-stage-view="matrix"] .matrix-card textarea[placeholder*="说点什么"]');
    const matrixInputCount = await matrixInputs.count();
    assert.ok(matrixInputCount >= 4, `Expected >= 4 independent "说点什么…" inputs in Matrix, got ${matrixInputCount}`);

    const targetCardBotIds = [];
    for (let i = 0; i < 4; i += 1) {
      const card = matrixCards.nth(i);
      const botId = await card.getAttribute('data-bot-id');
      targetCardBotIds.push(botId);
      const input = card.locator('input[placeholder*="说点什么"], textarea[placeholder*="说点什么"]').first();
      await input.fill(`矩阵并发测试消息 #${i + 1}`);
    }

    // Trigger all 4 sends simultaneously without Playwright virtual-mouse pointer collision
    await Promise.all([0, 1, 2, 3].map(async (i) => {
      const card = matrixCards.nth(i);
      const btn = card.locator('button[type="submit"], button[data-action="send"], .composer-pill__send').first();
      if (await btn.count()) {
        await btn.dispatchEvent('click');
      } else {
        const input = card.locator('input[placeholder*="说点什么"], textarea[placeholder*="说点什么"]').first();
        await input.press('Enter');
      }
    }));

    // Wait for all 4 cards to finish streaming concurrently
    await page.waitForFunction(
      (ids) => {
        const st = window.__BOTSTUDIO_WEB__.store;
        return ids.every((id) => {
          const msgs = st.getBotMessages(id);
          const last = msgs[msgs.length - 1];
          return last && last.role === 'assistant' && last.status === 'done' && last.content.length > 0;
        });
      },
      targetCardBotIds,
      { timeout: 15000 }
    );

    const matrixHealthz = await page.evaluate(async () => {
      const r = await fetch('/api/v1/healthz');
      return r.json();
    });
    await maybeScreenshot(page, screenshotsDir, 'light-matrix-1440x940.png', screenshotsSaved);

    record(
      'e.matrix-concurrent-single-sse',
      'Matrix cards measure 312x360, 4 cards stream concurrently over a single /api/v1/events SSE connection',
      sseRequests.length === 1 && matrixHealthz?.sse?.activeSubscribers === 1,
      {
        cardDimensions: cardBoxes.slice(0, 4),
        matrixInputCount,
        targetCardBotIds,
        sseRequestsObserved: sseRequests.length,
        activeSubscribers: matrixHealthz?.sse?.activeSubscribers ?? null,
      }
    );

    // ------------------------------------------------------------------
    // F. Space flow (@mention + private files/skills) & Right Workspace Panel
    // ------------------------------------------------------------------
    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setTheme('dark'));
    await page.locator('.segmented__item[data-view="space"]').click();
    await page.waitForSelector('[data-stage-view="space"]:not([hidden])', { timeout: 5000 });

    const spacePane = page.locator('[data-stage-view="space"]');
    const spaceInput = spacePane.locator('.composer-pill__input, textarea, input[type="text"]').last();
    const spaceMentionText = `@${renamedName} 请在空间确认协作状态`;
    await spaceInput.fill(spaceMentionText);
    const spaceSendBtn = spacePane.locator('.composer-pill__send, button[type="submit"], button:has-text("发送")').first();
    await spaceSendBtn.click();
    await page.waitForFunction(
      (needle) => (document.querySelector('[data-stage-view="space"]')?.textContent || '').includes(needle),
      '请在空间确认协作状态',
      { timeout: 8000 }
    );

    // Check Bot private files / skills section inside Space view or Right Pane
    await page.locator('button[data-action="toggle-workspace"]').click();
    await page.waitForSelector('#right-pane:not([hidden])', { timeout: 5000 });

    const addFileRes = await page.evaluate(async (id) => {
      return window.__BOTSTUDIO_WEB__.store.addBotSpaceFile(id, {
        name: 'e2e-note.md',
        content: '# E2E Private Space File\nVerified.',
      });
    }, targetBotInfo.id);
    const addSkillRes = await page.evaluate(async (id) => {
      return window.__BOTSTUDIO_WEB__.store.addBotSpaceSkill(id, {
        name: 'e2e-skill',
        description: 'E2E verified private skill',
      });
    }, targetBotInfo.id);

    await maybeScreenshot(page, screenshotsDir, 'dark-space.png', screenshotsSaved);

    // Right Workspace Panel: Tasks dispatch + cancel, Skills search, Health/DataGovernor view
    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setTab('tasks'));
    await page.waitForTimeout(150);
    const taskObj = await page.evaluate(async (botId) => {
      return window.__BOTSTUDIO_WEB__.store.dispatchTask({
        bot: botId,
        text: 'E2E 后台任务验证',
        workspace: '/tmp',
      });
    }, targetBotInfo.id);
    assert.ok(taskObj && taskObj.id, 'Expected dispatched task id');
    const cancelledTask = await page.evaluate(async (taskId) => {
      return window.__BOTSTUDIO_WEB__.store.cancelTask(taskId);
    }, taskObj.id);

    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setTab('skills'));
    await page.waitForTimeout(150);
    const skillSearchInput = page.locator('#right-pane input[type="search"], #right-pane input[placeholder*="搜索"]').first();
    if (await skillSearchInput.count()) {
      await skillSearchInput.fill('git');
      await page.waitForTimeout(100);
    }

    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setTab('health'));
    await page.waitForTimeout(150);
    const healthPaneText = await page.locator('#right-pane').textContent();

    record(
      'f.space-and-workspace-panel',
      'Space @mention + private files/skills, Tasks dispatch/cancel, Skills search, Health/DataGovernor view',
      Boolean(addFileRes) && Boolean(addSkillRes) && Boolean(cancelledTask) && (healthPaneText || '').includes('ISOLATED_PROFILE'),
      {
        taskId: taskObj.id,
        cancelledStatus: cancelledTask?.status || null,
        healthContainsMode: (healthPaneText || '').includes('ISOLATED_PROFILE'),
      }
    );

    // ------------------------------------------------------------------
    // G. Wave 3 L3 <iframe sandbox="allow-scripts"> isolation + MessageChannel RPC + 4-skin switch
    // ------------------------------------------------------------------
    await page.evaluate(() => {
      window.__BOTSTUDIO_WEB__.store.setTheme('light');
      window.__BOTSTUDIO_WEB__.store.setTab('slot');
    });
    const iframeLocator = page.locator('iframe.bs-l3-slot-iframe');
    await iframeLocator.waitFor({ state: 'visible', timeout: 10000 });

    const sandboxAttr = await iframeLocator.getAttribute('sandbox');
    assert.equal(sandboxAttr, 'allow-scripts', `Expected exact sandbox="allow-scripts", got "${sandboxAttr}"`);
    assert.ok(!String(sandboxAttr).includes('allow-same-origin'), 'sandbox must NOT include allow-same-origin');

    const iframeHandle = await iframeLocator.elementHandle();
    const slotFrame = await iframeHandle.contentFrame();
    assert.ok(slotFrame, 'Expected accessible Playwright Frame for L3 iframe');

    await slotFrame.waitForFunction(
      () => document.getElementById('rpc-state')?.textContent === '通道已连接',
      null,
      { timeout: 10000 }
    );

    probingL3Escape = true;
    let isolationProbe;
    try {
      isolationProbe = await slotFrame.evaluate(async () => {
        let parentBlocked = false;
        let parentErrorName = null;
        try {
          // Must throw SecurityError due to missing allow-same-origin
          const _doc = window.parent.document;
          void _doc;
        } catch (err) {
          parentBlocked = true;
          parentErrorName = err?.name || String(err);
        }

        let fetchBlocked = false;
        let fetchErrorMsg = null;
        try {
          await fetch('/api/v1/bots');
        } catch (err) {
          fetchBlocked = true;
          fetchErrorMsg = err?.message || String(err);
        }

        return {
          parentBlocked,
          parentErrorName,
          fetchBlocked,
          fetchErrorMsg,
          origin: window.origin,
        };
      });
      await page.waitForTimeout(50);
    } finally {
      probingL3Escape = false;
    }

    assert.equal(isolationProbe.parentBlocked, true, 'window.parent.document inside L3 iframe must throw SecurityError');
    assert.equal(isolationProbe.fetchBlocked, true, 'fetch(/api/v1/bots) inside L3 iframe must fail');

    // Exercise MessageChannel storage + toast RPC inside L3 iframe
    await slotFrame.locator('#slot-memo').fill('Wave 3 L3 isolated memo');
    await slotFrame.locator('#btn-save').click();
    await slotFrame.waitForFunction(
      () => document.getElementById('memo-status')?.textContent === '已隔离保存',
      null,
      { timeout: 5000 }
    );

    // 4-skin switch verification via MessageChannel themeChange RPC
    const skinsTested = [];
    for (const skin of ['studio', 'kimi', 'rail', 'terminal']) {
      await page.evaluate((s) => window.__BOTSTUDIO_WEB__.store.setSkin(s), skin);
      await slotFrame.waitForFunction(
        (s) => document.documentElement.getAttribute('data-skin') === s,
        skin,
        { timeout: 5000 }
      );
      const readout = await slotFrame.locator('#skin-theme-readout').textContent();
      skinsTested.push({ skin, readout });
    }
    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.setSkin('studio'));
    await maybeScreenshot(page, screenshotsDir, 'right-pane-l3-slot.png', screenshotsSaved);

    record(
      'g.wave3-l3-sandbox-and-4-skins',
      'L3 <iframe sandbox="allow-scripts"> blocks parent DOM & API fetch, passes MessageChannel RPC & 4-skin switch',
      isolationProbe.parentBlocked && isolationProbe.fetchBlocked && skinsTested.length === 4,
      {
        sandboxAttr,
        isolationProbe,
        skinsTested,
      }
    );

    // ------------------------------------------------------------------
    // H. Settings full-window overlay + Screenshot
    // ------------------------------------------------------------------
    await page.evaluate(() => window.__BOTSTUDIO_WEB__.store.openSettings('general'));
    await page.waitForSelector('#settings-overlay:not([hidden])', { timeout: 5000 });
    await maybeScreenshot(page, screenshotsDir, 'settings.png', screenshotsSaved);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#settings-overlay', { state: 'hidden', timeout: 5000 });
    record('h.settings-overlay', 'Settings full-window overlay opens & closes via Escape', true);

    // Assert zero console/page errors across entire E2E run
    record(
      'c.zero-console-page-errors',
      'Zero console errors and zero uncaught page errors throughout E2E run',
      consoleErrors.length === 0 && pageErrors.length === 0,
      { consoleErrors, pageErrors }
    );

    const receipt = {
      ok: true,
      suite: 'verify-ui-e2e',
      nodeVersion: process.version,
      startedAt,
      completedAt: new Date().toISOString(),
      summary: {
        totalChecks: checks.length,
        passedChecks: checks.filter((c) => c.passed).length,
        sseRequests: sseRequests.length,
        consoleErrorCount: consoleErrors.length,
        pageErrorCount: pageErrors.length,
      },
      screenshots: screenshotsSaved,
      checks,
    };

    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, receipt: EVIDENCE_PATH, totalChecks: checks.length, screenshots: screenshotsSaved.length }, null, 2));
  } catch (err) {
    const receipt = {
      ok: false,
      suite: 'verify-ui-e2e',
      nodeVersion: process.version,
      startedAt,
      completedAt: new Date().toISOString(),
      error: err?.stack || err?.message || String(err),
      consoleErrors,
      pageErrors,
      screenshots: screenshotsSaved,
      checks,
    };
    try {
      fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
      fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    } catch (_) {}
    console.error(`[verify-ui-e2e] FAILED: ${err?.stack || err?.message || err}`);
    process.exitCode = 1;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (serverProc) {
      await stopChild(serverProc).catch(() => {});
    }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().finally(() => run.close());
