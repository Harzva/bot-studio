'use strict';

// Real renderer in isolated headless Chrome with an in-memory bridge only.
// No Electron host, external account, Bot execution or approval decision.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const file = 'file://' + path.join(root, 'renderer', 'index.html');
const evidence = process.env.OPENBOT_UI_EVIDENCE_DIR || path.join(require('node:os').tmpdir(), 'approval-card-ui-evidence');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });

function chromePath() {
  const candidates = [process.env.OPENBOT_CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  try { candidates.push(chromium.executablePath()); } catch (_) {}
  const result = candidates.find(candidate => candidate && fs.existsSync(candidate));
  if (!result) throw new Error('No local Chrome/Chromium executable found');
  return result;
}

async function main() {
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
  const errors = [];
  const externalRequests = [];
  const checks = [];
  const check = (name, ok, detail) => {
    assert.ok(ok, name + (detail ? ': ' + JSON.stringify(detail) : ''));
    checks.push({ name, detail: detail || null });
    console.log('PASS ' + name);
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, colorScheme: 'light', reducedMotion: 'reduce' });
    page.on('pageerror', error => errors.push(error.stack || error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('request', request => { if (/^https?:/i.test(request.url())) externalRequests.push(request.url()); });
    await page.addInitScript(() => {
      const handlers = { approval: [], tool: [], delta: [], done: [], error: [], status: [], state: [], task: [] };
      const state = {
        version: 6, activeId: 'approval-bot', primaryBotId: 'approval-bot', configOpen: false, view: 'chat',
        showProgress: true, showToolDetails: false, orgMinimal: false,
        bots: [{
          id: 'approval-bot', name: '验收助手', color: '#5b8cff', avatar: 'orbit', model: 'fixture-model',
          providerId: 'fixture', temperature: 0.7, persona: '', toolsEnabled: true,
          channels: { telegram: { connected: false, token: '' } }, messages: [], files: [], skills: [],
          memory: { profile: '', journal: [] }, summary: null
        }],
        shared: { files: [], skills: [] }
      };
      const config = { hasKey: true, apiKeyMasked: '••••', baseUrl: 'https://fixture.invalid/v1', source: 'test', profiles: [], activeProfileId: '' };
      window.__approvalUiCalls = [];
      const on = name => fn => { handlers[name].push(fn); return () => {}; };
      const api = {
        isDesktop: true,
        loadState: async () => state,
        saveState: async next => { Object.assign(state, next); return { ok: true }; },
        getConfig: async () => config,
        setConfig: async () => ({ ok: true, view: config }),
        listTasks: async () => ({ ok: true, tasks: [] }),
        listBotShortcuts: async () => ({ ok: true, revision: 0, items: [] }),
        unifiedWorkspaceState: async input => ({
          ok: true, spaceId: input?.spaceId || 'personal', scopeRevision: input?.scopeRevision ?? 0, revision: 1,
          preferences: { navigationView: 'bots', experimentalMainPerspective: 'bots' },
          bots: [], projects: [], tasks: [], threads: [], roots: [], spaces: [], instances: [], legacyTasks: []
        }),
        channelStatus: async () => ({}),
        chat: async args => { window.__approvalUiChat = args; return { ok: true, streamId: args.streamId }; },
        listBotPages: async () => ({ items: [], references: {} }),
        toolApprove: async request => { window.__approvalUiCalls.push(request); return { ok: true }; },
        onToolApproval: on('approval'), onToolEvent: on('tool'), onDelta: on('delta'), onDone: on('done'),
        onError: on('error'), onStatus: on('status'), onStateChanged: on('state'), onTaskUpdate: on('task'),
        onChannelStatus: () => () => {}, onChannelMessage: () => () => {},
        emitApproval: request => handlers.approval.forEach(fn => fn(request)),
        emitTool: event => handlers.tool.forEach(fn => fn(event))
      };
      window.grokbot = new Proxy(api, {
        get(target, key, receiver) {
          if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
          if (typeof key === 'string' && /^on[A-Z]/.test(key)) return () => () => {};
          if (typeof key === 'string') return async () => ({ ok: true, tasks: [], status: {}, state });
          return undefined;
        }
      });
    });
    await page.goto(file, { waitUntil: 'load' });
    await page.locator('#chat-input').waitFor();
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      window.grokbot.emitApproval({
        id: 'approval-file-fixture', botId: 'approval-bot', name: 'files_read',
        title: '读取 Bot 文件', summary: 'Bot “验收助手”：读取 Bot 文件 · approval-marker.txt',
        args: { path: 'approval-marker.txt', token: 'fixture-secret' }, risk: 'confirm'
      });
      window.grokbot.emitTool({ kind: 'call', botId: 'approval-bot', summary: 'approval-marker.txt' });
      const messages = document.querySelector('#messages');
      const status = document.createElement('div');
      status.className = 'msg status'; status.dataset.pendingStatusGeneric = 'true'; status.textContent = '正在处理';
      messages.appendChild(status);
      const typing = document.createElement('div');
      typing.className = 'typing'; typing.innerHTML = '<span></span><span></span><span></span>';
      messages.appendChild(typing);
      const event = document.createElement('div');
      event.className = 'tool-event'; event.dataset.pendingStatusGeneric = 'true'; event.textContent = '正在处理';
      messages.appendChild(event);
    });

    const card = page.locator('.tool-approval-card.pending[data-approval-id="approval-file-fixture"]');
    await card.waitFor({ state: 'visible' });
    const text = await card.innerText();
    check('Approval card keeps title, filename and scope with an explicit waiting state',
      text.includes('读取 Bot 文件') && text.includes('approval-marker.txt') && text.includes('验收助手') &&
      text.includes('等待你确认') && text.includes('未获批准前不会执行此操作') && !text.includes('风险：confirm') &&
      !text.includes('fixture-secret'));
    for (const [label, selector] of [
      ['allow once', '[data-approval-allow="approval-file-fixture"]'],
      ['deny', '[data-approval-deny="approval-file-fixture"]'],
      ['stop', '[data-approval-stop="approval-file-fixture"]']
    ]) check('Pending approval retains ' + label, await card.locator(selector).isVisible());
    check('Opening a pending approval does not authorize it automatically', await page.evaluate(() => window.__approvalUiCalls.length === 0));

    const hiddenProgress = await page.evaluate(() => Object.fromEntries(
      ['.msg.status', '.typing', '.tool-event'].map(selector => {
        const element = document.querySelector('#messages ' + selector);
        return [selector, { text: element?.textContent || '', marker: element?.dataset.pendingStatusGeneric || '', display: element ? getComputedStyle(element).display : '' }];
      })
    ));
    check('Generic Processing copy and dots are hidden only while the approval card is pending',
      hiddenProgress['.msg.status'].text === '正在处理' && hiddenProgress['.msg.status'].marker === 'true' &&
      hiddenProgress['.msg.status'].display === 'none' && hiddenProgress['.typing'].display === 'none' &&
      hiddenProgress['.tool-event'].text === '正在处理' && hiddenProgress['.tool-event'].marker === 'true' &&
      hiddenProgress['.tool-event'].display === 'none', hiddenProgress);

    const approve = card.locator('[data-approval-allow="approval-file-fixture"]');
    await approve.hover();
    check('Ordinary approval controls have no hover border', await approve.evaluate(node => getComputedStyle(node).borderTopWidth === '0px'));
    await approve.focus();
    check('Keyboard focus remains visible on the approval action', await approve.evaluate(node => {
      const style = getComputedStyle(node);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
    }));
    await page.screenshot({ path: path.join(evidence, 'approval-file-pending-desktop.png'), fullPage: true });

    await page.evaluate(() => window.grokbot.emitApproval({
      id: 'approval-danger-fixture', botId: 'approval-bot', name: 'files_write', title: '写入共享文件',
      summary: '将批准的内容写入 runbook.md', args: { path: 'runbook.md' }, risk: 'danger'
    }));
    const danger = page.locator('.tool-approval-card.pending[data-approval-id="approval-danger-fixture"]');
    await danger.waitFor({ state: 'visible' });
    check('High risk remains explicit and readable', (await danger.innerText()).includes('风险：高风险操作') && !(await danger.innerText()).includes('风险：danger'));
    await page.screenshot({ path: path.join(evidence, 'approval-danger-pending-desktop.png'), fullPage: true });

    const closeRightPane = page.locator('#bot-pane-close');
    if (await closeRightPane.isVisible()) await closeRightPane.click();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await card.scrollIntoViewIfNeeded();
    const narrow = await page.evaluate(() => {
      const root = document.querySelector('#messages');
      const target = document.querySelector('.tool-approval-card.pending[data-approval-id="approval-file-fixture"]');
      const targetRect = target?.getBoundingClientRect();
      const actions = [...document.querySelectorAll('.tool-approval-card.pending[data-approval-id="approval-file-fixture"] .tool-approval-actions .btn')].map(button => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { label: button.innerText, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, display: getComputedStyle(button).display,
          hitApprovalCard: Boolean(hit?.closest('.tool-approval-card.pending')) };
      });
      return { width: root.clientWidth, scrollWidth: root.scrollWidth, viewport: innerWidth, actions,
        targetText: target?.innerText || '', targetRect: targetRect && { top: targetRect.top, bottom: targetRect.bottom, left: targetRect.left, right: targetRect.right },
        paneHidden: document.querySelector('#bot-right-pane')?.hidden || getComputedStyle(document.querySelector('#bot-right-pane')).display === 'none' };
    });
    check('Narrow dark approval cards fit without horizontal overflow and retain visible decisions',
      narrow.width > 0 && narrow.scrollWidth <= narrow.width && narrow.width <= narrow.viewport &&
      narrow.paneHidden && narrow.actions.length === 3 && narrow.actions.every(action => action.display !== 'none' &&
        action.left >= 0 && action.right <= narrow.viewport && action.hitApprovalCard), narrow);
    await page.screenshot({ path: path.join(evidence, 'approval-pending-narrow-dark.png'), fullPage: true });
    check('No external request or renderer runtime error occurred', externalRequests.length === 0 && errors.length === 0, { externalRequests, errors });
    fs.writeFileSync(path.join(evidence, 'approval-card-ui-report.json'), JSON.stringify({ ok: true, checks, hiddenProgress, narrow, errors, externalRequests }, null, 2) + '\n', { mode: 0o600 });
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
