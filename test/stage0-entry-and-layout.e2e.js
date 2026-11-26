#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { gracefulClose, until } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const canonicalApp = '/Users/mac/Applications/Bot Studio.app';
const profileImportOnly = process.env.OPENBOT_TEST_PROJECT_PROFILE_IMPORT === '1';
assert.notEqual(fs.realpathSync(root), '/Users/mac/Library/Application Support/openbot');

const nonce = crypto.randomBytes(6).toString('hex');
const runBase = path.resolve(root, '..', 'evidence', 'stage0-e2e-' + nonce);
const userData = path.join(runBase, 'userdata');
const userHome = path.join(runBase, 'home');
const xdgData = path.join(runBase, 'xdg-data');
const xdgConfig = path.join(runBase, 'xdg-config');
const xdgCache = path.join(runBase, 'xdg-cache');
const tmpDir = path.join(runBase, 'tmp');
const shotsDir = path.join(runBase, 'screenshots');
const projectsDir = path.resolve(root, '..', 'test-projects', nonce);
const discoveredRepo = path.join(projectsDir, 'alpha-project');
const offlineRepo = path.join(projectsDir, 'beta-offline-project');
const claudeHome = path.join(userHome, '.claude');
const claudeProjectsDir = path.join(claudeHome, 'projects', 'alpha-project');

for (const dir of [runBase, userData, userHome, xdgData, xdgConfig, xdgCache, tmpDir, shotsDir, discoveredRepo, offlineRepo, claudeProjectsDir]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

fs.writeFileSync(path.join(discoveredRepo, 'package.json'), JSON.stringify({ name: 'Alpha Stage0 Project' }));
fs.writeFileSync(path.join(discoveredRepo, 'README.md'), '# Alpha Stage0 Project\n');
fs.writeFileSync(path.join(offlineRepo, 'package.json'), JSON.stringify({ name: 'Beta Offline Project' }));
fs.writeFileSync(path.join(offlineRepo, 'README.md'), '# Beta Offline Project\n');
fs.writeFileSync(
  path.join(claudeProjectsDir, 'session-alpha-1.jsonl'),
  [
    JSON.stringify({ type: 'session', sessionId: 'session-alpha-1', cwd: discoveredRepo, timestamp: new Date().toISOString() }),
    JSON.stringify({ type: 'user', sessionId: 'session-alpha-1', uuid: 'u1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Review stage 0 entry' } })
  ].join('\n') + '\n',
  { mode: 0o600 }
);
fs.writeFileSync(
  path.join(claudeProjectsDir, 'session-beta-1.jsonl'),
  [
    JSON.stringify({ type: 'session', sessionId: 'session-beta-1', cwd: offlineRepo, timestamp: new Date(Date.now() - 1000).toISOString() }),
    JSON.stringify({ type: 'user', sessionId: 'session-beta-1', uuid: 'u2', timestamp: new Date(Date.now() - 1000).toISOString(), message: { role: 'user', content: 'Review offline project lifecycle' } })
  ].join('\n') + '\n',
  { mode: 0o600 }
);
if (profileImportOnly) {
  for (let index = 0; index < 17; index++) {
    const cwd = path.join(projectsDir, 'history-folder-' + index);
    fs.mkdirSync(cwd, { recursive: true });
    const sessionId = 'history-session-' + index;
    fs.writeFileSync(path.join(claudeProjectsDir, sessionId + '.jsonl'), JSON.stringify({
      type: 'session', sessionId, cwd, timestamp: new Date().toISOString(),
    }) + '\n');
  }
}

let analysisRequests = 0;
const profileModel = profileImportOnly ? http.createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/chat/completions');
    let raw = '';
    for await (const part of request) raw += part;
    const input = JSON.parse(raw);
    const batch = input.messages.filter(message => message.role === 'user').map(message => {
      try { return JSON.parse(message.content); } catch (_) { return null; }
    }).find(message => message?.metadata?.projects);
    assert.equal(input.model, 'deepseek-flash');
    assert.equal(input.tools?.length || 0, 0);
    assert(!raw.includes(projectsDir));
    const projects = batch.metadata.projects;
    assert.equal(projects.length, 19);
    const bots = projects.map((project, index) => ({ id: 'analysis-bot-' + index, name: '工程分析 BOT ' + index,
      role: '按工程证据检查当前依赖和交付状态。', action: 'create', projectIds: [project.id], skillIds: [],
      evidenceRefs: project.evidenceRefs, reason: '来自工程清单和已授权的历史工作目录' }));
    const modelOutput = JSON.stringify({ schemaVersion: 'openbot.discovery-recommendations/1', bots, skills: [], continuity: [],
      workspaces: [{ id: 'analysis-workspace', name: '工程验证', projectIds: projects.map(project => project.id),
        botIds: bots.map(bot => bot.id), evidenceRefs: [projects[0].evidenceRefs[0]], reason: '验证工程建议' }] });
    analysisRequests++;
    if (input.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: modelOutput }, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: modelOutput }, finish_reason: 'stop' }] }));
    }
  } catch (error) {
    console.error('Profile analysis fixture', error.message);
    response.writeHead(500).end('{}');
  }
}) : null;

// Seed 49 resident BOTs with 1,568 total messages (>= 1,534) + 4 Vaults metadata file
const bots = [];
let totalSeedMessages = 0;
for (let i = 0; i < 49; i++) {
  const botId = i === 0
    ? 'bot_primary_jarvis'
    : (i === 1 ? 'bot_meeting_presenter_anxiaoxin' : `bot_resident_${String(i).padStart(2, '0')}`);
  const msgs = [];
  for (let m = 0; m < 32; m++) {
    msgs.push({
      id: `seed_msg_${i}_${m}`,
      role: m % 2 === 0 ? 'user' : 'bot',
      text: `Resident history ${i}-${m}`,
      ts: 1700000000000 + i * 1000 + m
    });
    totalSeedMessages++;
  }
  bots.push({
    id: botId,
    name: i === 0 ? 'Jarvis 主控' : (i === 1 ? '安小新' : `伙伴 Bot ${i}`),
    avatar: 'orbit',
    color: '#075bff',
    model: 'deepseek-flash',
    providerId: 'flash-fixture',
    harness: 'dsh',
    executionLocation: 'local',
    toolsEnabled: false,
    containerEnabled: false,
    persona: 'Resident fixture bot',
    messages: profileImportOnly && i === 0 ? [] : msgs,
    files: [],
    skills: [],
    channels: {},
    memory: { profile: '', journal: [] },
    createdAt: 1700000000000 + i
  });
}
assert.equal(bots.length, 49);
assert.ok(totalSeedMessages >= 1534);

const initialState = {
  bots,
  activeId: bots[0].id,
  primaryBotId: bots[0].id,
  configOpen: false,
  botMode: 'all',
  activeSpaceId: '',
  view: 'chat',
  sidebarViews: ['bots', 'projects', 'files'],
  sidebarSwitchStyle: 'tabs',
  showProgress: true,
  showToolDetails: false,
  showBotInteractions: true,
  chatHistorySide: 'left',
  companionMode: 'natural',
  boardLayout: 'grid',
  boardDrafts: {},
  shared: { files: [], skills: [] }
};
assert.equal(new Store(userData).save(initialState).ok, true);
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  activeProfileId: 'flash-fixture',
  profiles: [{ id: 'flash-fixture', name: 'Flash Fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-key', model: 'deepseek-flash' }]
}), { mode: 0o600 });
fs.writeFileSync(path.join(userData, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }), { mode: 0o600 });

const vaultMetadata = {
  schema: 1,
  vaults: [
    { id: 'canonical', label: 'Canonical' },
    { id: 'engineering', label: 'Engineering' },
    { id: 'research-content', label: 'Research' },
    { id: 'profile-ae23a02b46d81883', label: 'Panorama' }
  ]
};
const vaultMetaPath = path.join(userData, 'studio-vaults.json');
fs.writeFileSync(vaultMetaPath, JSON.stringify(vaultMetadata, null, 2), { mode: 0o600 });
const preVaultSha = crypto.createHash('sha256').update(fs.readFileSync(vaultMetaPath)).digest('hex');

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|CODEX_HOME/i.test(key)) {
    delete env[key];
  }
}
Object.assign(env, {
  HOME: userHome,
  USERPROFILE: userHome,
  XDG_DATA_HOME: xdgData,
  XDG_CONFIG_HOME: xdgConfig,
  XDG_CACHE_HOME: xdgCache,
  TMPDIR: tmpDir,
  OPENBOT_USERDATA: userData,
  OPENBOT_NO_FOREGROUND: '1',
  OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'claude', path: claudeHome, label: 'Claude Code' }]),
  OPENBOT_DISCOVERY_AGENT_HOMES_JSON: JSON.stringify([{ runtime: 'claude', path: claudeHome, label: 'Claude Code' }])
});

(async () => {
  if (profileModel) {
    await new Promise(resolve => profileModel.listen(0, '127.0.0.1', resolve));
    const config = new Config(userData);
    assert.equal(config.upsertProfile({ id: 'flash-fixture', name: 'Flash Fixture', baseUrl: 'http://127.0.0.1:' + profileModel.address().port + '/v1',
      apiKey: 'fixture-key', model: 'deepseek-flash' }).ok, true);
    assert.equal(config.selectProfile('flash-fixture').ok, true);
  }
  const watchdog = setTimeout(() => {
    console.error('TIMEOUT stage0-entry-and-layout.e2e.js exceeded 75s');
    process.exit(1);
  }, 75000);
  watchdog.unref();
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, '--use-mock-keychain'],
    cwd: root,
    env,
    timeout: 45000
  });
  const childProc = app.process();
  app.process().stderr.on('data', d => process.stderr.write('[E2E ERR] ' + d));
  app.process().stdout.on('data', d => process.stdout.write('[E2E OUT] ' + d));
  const pageErrors = [];
  let closed = false;
  try {
    const page = await app.firstWindow({ timeout: 25000 });
    page.on('pageerror', err => pageErrors.push(err.message));

    await app.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        const u = details.url || '';
        const allowed = u.startsWith('file://') || u.startsWith('devtools://') || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('http://127.0.0.1');
        callback({ cancel: !allowed });
      });
    });

    // Verify background-only launch (win.isVisible() === false under OPENBOT_NO_FOREGROUND=1)
    const isWindowVisible = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isVisible()));
    assert.equal(isWindowVisible, false, 'OPENBOT_NO_FOREGROUND=1 must keep window hidden without stealing focus');

    await page.locator('#btn-recent-projects').waitFor({ state: 'attached', timeout: 15000 });
    await page.locator('#bot-list .bot-item').first().waitFor({ state: 'attached', timeout: 15000 });

    if (profileImportOnly) {
      const entry = page.locator('#messages [data-action="import-projects"]');
      await entry.waitFor({ timeout: 12000 });
      await page.screenshot({ path: path.join(shotsDir, 'welcome.png') });
      await entry.click();
      const count = page.locator('[data-owld-importable-count]');
      try { await count.waitFor({ timeout: 12000 }); }
      catch (error) {
        await page.screenshot({ path: path.join(shotsDir, 'discovery-error.png') });
        const dialog = page.locator('.owld-dialog');
        console.error('Discovery did not produce a review:', await dialog.count() ? await dialog.innerText() : 'dialog was not opened', pageErrors);
        throw error;
      }
      assert.equal(await count.getAttribute('data-owld-importable-count'), '19');
      assert.equal(await page.locator('[data-owld-bot-assignment]').count(), 19);
      await page.screenshot({ path: path.join(shotsDir, 'history-count.png') });
      const row = page.locator('[data-owld-import-project]').filter({ hasText: discoveredRepo });
      await page.locator('[data-owld-import-clear-all]').click();
      await row.locator('input[type=checkbox]').check();
      await page.getByRole('button', { name: '按工程生成 Bot Profile' }).click();
      await row.getByText('工程分析推荐', { exact: false }).waitFor({ timeout: 20000 });
      assert.equal(analysisRequests, 1);
      assert.equal(await row.locator('input[type=checkbox]').isChecked(), true);
      const profile = row.locator('[data-owld-recommended-profile]');
      await row.locator('[data-owld-import-bot]').selectOption(':recommended-bot');
      await page.locator('[data-owld-bot-assignment]').filter({ hasText: 'Alpha Stage0 Project' }).getByText(/拟新建 工程分析 BOT/).waitFor();
      assert.equal(await profile.evaluate(node => node.open), true);
      assert.match(await profile.innerText(), /Auto/);
      const [name, , persona] = await profile.locator('dd').allTextContents();
      await page.screenshot({ path: path.join(shotsDir, 'recommendation.png') });
      await page.locator('[data-owld-action=import-projects]').click();
      await page.getByText('已使用推荐 Bot Profile', { exact: true }).waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(shotsDir, 'result.png') });
      const openBot = page.locator('[data-owld-import-open-bot]');
      const botId = await openBot.getAttribute('data-owld-import-open-bot');
      await openBot.click();
      await until(() => page.evaluate(id => !!document.querySelector(`.bot-item[data-id="${id}"]`), botId), 'new BOT appears in the sidebar');
      const linkedWorktree = async window => window.evaluate(({ id, folder }) =>
        window.OpenBotUnifiedWorkspace?.getBotBoundProjects(id).projects.some(project =>
          project.roots.some(root => root.canonicalPath === folder)), { id: botId, folder: discoveredRepo });
      await until(() => linkedWorktree(page), 'new BOT is associated with the selected worktree');
      assert.deepEqual(pageErrors, []);
      await gracefulClose(app, runBase, { timeoutMs: 8000 });
      closed = true;
      const persisted = new Store(userData).load().bots.find(bot => bot.id === botId);
      assert.equal(persisted?.name, name);
      assert.equal(persisted?.persona, persona);
      assert.equal(persisted?.toolsEnabled, false);
      const reopened = await _electron.launch({ executablePath: require('electron'), args: [root, '--use-mock-keychain'], cwd: root, env, timeout: 30000 });
      try {
        const reopenedPage = await reopened.firstWindow({ timeout: 15000 });
        await until(() => linkedWorktree(reopenedPage), 'BOT and selected worktree association survive an application restart');
      } finally {
        await gracefulClose(reopened, runBase, { timeoutMs: 8000 });
      }
      console.log('PASS native project Profile import:', JSON.stringify({ count: 19, analysisRequests, botId, hidden: true, persisted: true, associationAfterRestart: true, shotsDir }));
      return;
    }

    // Confirm cold-start landed directly on active BOT chat without any forced Vault dialog
    assert.equal(await page.locator('#studio-vault-dialog[open]').count(), 0, 'Cold start must not force a Vault dialog');
    const uniqueRenderedBotIds = await page.evaluate(() => [...new Set([...document.querySelectorAll('#bot-list .bot-item')].map(el => el.dataset.id).filter(Boolean))]);
    const extraBots = uniqueRenderedBotIds.filter(id => !id.startsWith('bot_resident_') && id !== 'bot_primary_jarvis' && id !== 'bot_meeting_presenter_anxiaoxin');
    assert.equal(uniqueRenderedBotIds.length, 49, 'All 49 unique resident BOTs must be rendered; extra=' + JSON.stringify(extraBots));

    // Wait for startup background discovery (1500ms delay) to surface alpha-project and beta-offline-project automatically
    await until(async () => {
      const res = await page.evaluate(() => window.grokbot.localDiscovery('recentProjects', { scope: { spaceId: 'personal', scopeRevision: 0 }, limit: 8 }));
      return res?.ok && Array.isArray(res.projects)
        && res.projects.some(p => p.canonicalPath === discoveredRepo)
        && res.projects.some(p => p.canonicalPath === offlineRepo);
    }, 'Background discovery surfaced alpha-project and beta-offline-project automatically', 15000);

    // Ensure foreground discovery job remained idle & DiscoveryDialog never auto-opened
    assert.equal(await page.locator('.owld-dialog').count(), 0, 'DiscoveryDialog must stay closed during background discovery');

    // BUG-FOCUS-HEADER-2: focus on #btn-recent-projects survives __openbotApplyRemoteState / renderHeader()
    await page.locator('#btn-recent-projects').focus();
    const triggerFocusAfterSync = await page.evaluate(async () => {
      const st = await window.grokbot.loadState();
      window.__openbotApplyRemoteState(st);
      return { id: document.activeElement?.id || '', tag: document.activeElement?.tagName || '' };
    });
    assert.equal(triggerFocusAfterSync.id, 'btn-recent-projects', 'BUG-FOCUS-HEADER-2: #btn-recent-projects focus must survive renderHeader()');

    // BUG-FOCUS-HEADER-1: open #recent-projects-menu via keyboard, focus item, trigger __openbotApplyRemoteState, confirm menu stays open and focus stays on item
    await page.keyboard.press('Enter');
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('ArrowDown');
    const beforeSyncFocus = await page.evaluate(() => {
      const el = document.activeElement;
      const menu = document.querySelector('#recent-projects-menu');
      return {
        inMenu: !!(menu && el && menu.contains(el)),
        path: el?.dataset?.recentProjectPath || '',
        id: el?.id || ''
      };
    });
    assert.equal(beforeSyncFocus.inMenu, true, 'Keyboard navigation must focus an item inside #recent-projects-menu');
    const afterSyncFocus = await page.evaluate(async () => {
      const st = await window.grokbot.loadState();
      window.__openbotApplyRemoteState(st);
      const el = document.activeElement;
      const menu = document.querySelector('#recent-projects-menu');
      return {
        menuVisible: !!(menu && !menu.classList.contains('hidden')),
        inMenu: !!(menu && el && menu.contains(el)),
        path: el?.dataset?.recentProjectPath || '',
        id: el?.id || ''
      };
    });
    assert.equal(afterSyncFocus.menuVisible, true, 'BUG-FOCUS-HEADER-1: #recent-projects-menu must stay open across renderHeader()');
    assert.equal(afterSyncFocus.inMenu, true, 'BUG-FOCUS-HEADER-1: active item focus must stay inside #recent-projects-menu');
    assert.equal(afterSyncFocus.path, beforeSyncFocus.path);
    assert.equal(afterSyncFocus.id, beforeSyncFocus.id);
    await page.keyboard.press('Escape');
    await page.locator('#recent-projects-menu.hidden').waitFor({ state: 'attached', timeout: 5000 });

    // 2-Click Entry Test from cold-start chat:
    // Click 1: #btn-recent-projects
    await page.locator('#btn-recent-projects').click();
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    const targetItem = page.locator('#recent-projects-menu [data-recent-project-path="' + discoveredRepo + '"]');
    await targetItem.waitFor({ state: 'visible', timeout: 5000 });

    // Visual check at 1280px light mode with recent-projects menu open
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: path.join(shotsDir, 'recent-menu-light-1280.png'), animations: 'disabled' });

    // Click 2: click the project entry -> opens isolated Thread directly!
    await targetItem.click();
    await page.locator('.ouw-page:not([hidden])[data-ouw-page^="Thread:"]').waitFor({ state: 'visible', timeout: 10000 });
    const openedPageRef = await page.locator('.ouw-page:not([hidden])').getAttribute('data-ouw-page');
    assert.match(openedPageRef, /^Thread:/, '2nd click must land directly inside isolated project Thread');
    assert.equal(await page.locator('#studio-vault-dialog[open]').count(), 0, 'Entering project must not force a Vault');

    // Verify 980px, 1050px, 1280px in both light & dark modes (zero overflow, valid firstBotY, clean layout)
    for (const theme of ['light', 'dark']) {
      await app.evaluate(({ nativeTheme }, t) => { nativeTheme.themeSource = t; }, theme);
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [980, 1050, 1280]) {
        await page.setViewportSize({ width, height: width === 980 ? 720 : 800 });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        const metrics = await page.evaluate(() => {
          const sidebar = document.querySelector('#sidebar');
          const firstBot = document.querySelector('#bot-list .bot-item');
          const header = document.querySelector('#bot-header');
          const btnRecent = document.querySelector('#btn-recent-projects');
          const sRect = sidebar.getBoundingClientRect();
          const bRect = firstBot.getBoundingClientRect();
          const hRect = header.getBoundingClientRect();
          const rRect = btnRecent.getBoundingClientRect();
          return {
            docScrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            firstBotY: bRect.y - sRect.y,
            recentFitsHeader: rRect.left >= hRect.left - 1 && rRect.right <= hRect.right + 1 && rRect.width > 0
          };
        });
        assert.ok(metrics.docScrollWidth <= metrics.innerWidth, `${theme} ${width}px horizontal overflow: ${metrics.docScrollWidth} > ${metrics.innerWidth}`);
        assert.ok(metrics.firstBotY <= 60 && metrics.firstBotY >= 20, `${theme} ${width}px firstBotY=${metrics.firstBotY}`);
        assert.equal(metrics.recentFitsHeader, true, `${theme} ${width}px #btn-recent-projects must fit inside #bot-header`);
        await page.screenshot({ path: path.join(shotsDir, `layout-${theme}-${width}.png`), animations: 'disabled' });
      }
    }

    // Verify Feature 4 human-readable error copy + <details> in chat
    await page.locator('.ouw-close-button').click();
    await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 5000 });

    // Verify 2-click entry from 矩阵 (board) view hides #board-view without squishing .ouw-page
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('.view-tab[data-view="board"]').click();
    await page.locator('#board-view:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#btn-recent-projects').click();
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('#recent-projects-menu [data-recent-project-path="' + discoveredRepo + '"]').click();
    await page.locator('.ouw-page:not([hidden])[data-ouw-page^="Thread:"]').waitFor({ state: 'visible', timeout: 10000 });
    const boardOverlayCheck = await page.evaluate(() => {
      const board = document.querySelector('#board-view');
      const content = document.querySelector('.ouw-content');
      const pageHost = document.querySelector('.ouw-page-host');
      const ouw = document.querySelector('.ouw-page');
      const bRect = board.getBoundingClientRect();
      const cRect = content.getBoundingClientRect();
      const hRect = pageHost.getBoundingClientRect();
      const oRect = ouw.getBoundingClientRect();
      return {
        bodyHasDetailOpen: document.body.classList.contains('ouw-detail-open'),
        boardDisplay: getComputedStyle(board).display,
        boardHeight: bRect.height,
        contentHeight: cRect.height,
        pageHostHeight: hRect.height,
        ouwTop: oRect.top,
        ouwHeight: oRect.height
      };
    });
    assert.equal(boardOverlayCheck.bodyHasDetailOpen, true);
    assert.equal(boardOverlayCheck.boardDisplay, 'none', '#board-view must be hidden when body.ouw-detail-open is active');
    assert.equal(boardOverlayCheck.boardHeight, 0, '#board-view must not occupy height when project Thread is open');
    assert.ok(boardOverlayCheck.pageHostHeight >= 350, 'Project Thread .ouw-page-host must not be squished: ' + JSON.stringify(boardOverlayCheck));
    assert.ok(boardOverlayCheck.contentHeight >= 500, 'Project Thread .ouw-content must occupy full panel height: ' + JSON.stringify(boardOverlayCheck));
    await page.locator('.ouw-close-button').click();
    await page.locator('.view-tab[data-view="chat"]').click();
    await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(async () => {
      const st = await window.grokbot.loadState();
      st.bots[0].messages.push({
        id: 'err_stage0_busy_check',
        role: 'error',
        error: true,
        errorCode: 'BOT_BUSY',
        text: 'BOT_BUSY',
        ts: Date.now()
      });
      await window.grokbot.saveState(st);
      window.__openbotApplyRemoteState?.(st);
    });
    await page.locator('.msg.error .msg-smart-route-cause').last().waitFor({ state: 'visible', timeout: 5000 });
    const causeText = await page.locator('.msg.error .msg-smart-route-cause').last().innerText();
    const detailLoc = page.locator('.msg.error .msg-guidance-detail').last();
    assert.equal(await detailLoc.getAttribute('open'), null, 'Technical details disclosure starts collapsed');
    await detailLoc.locator('summary').click();
    const detailText = await detailLoc.innerText();
    assert.doesNotMatch(causeText, /\bBOT_BUSY\b/, 'Primary error banner must show human-readable copy, not raw error code');
    assert.match(causeText, /当前任务仍在进行中|A task is still running/);
    assert.match(detailText, /BOT_BUSY/, 'Technical details disclosure preserves exact errorCode');

    // BUG-LASTERROR-1: delete offlineRepo on disk, trigger DISCOVERY_PROJECT_OFFLINE, reopen menu, wait 350ms for refreshRecentProjectsCache(), verify error stays visible until dismissed
    await page.locator('#btn-recent-projects').click();
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    const offlineItem = page.locator('#recent-projects-menu [data-recent-project-path="' + offlineRepo + '"]');
    await offlineItem.waitFor({ state: 'visible', timeout: 5000 });
    fs.rmSync(offlineRepo, { recursive: true, force: true });
    await offlineItem.click();
    await page.locator('#recent-projects-menu.hidden').waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForTimeout(150);

    await page.locator('#btn-recent-projects').click();
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#recent-projects-menu .recent-projects-error').count(), 1, 'BUG-LASTERROR-1: .recent-projects-error must stay visible after reopen refresh settles');
    const menuErrText = await page.locator('#recent-projects-menu .recent-projects-error > div').first().innerText();
    assert.doesNotMatch(menuErrText, /\bDISCOVERY_PROJECT_OFFLINE\b/);
    const menuErrDetails = page.locator('#recent-projects-menu .recent-projects-error details');
    assert.equal(await menuErrDetails.count(), 1);
    await menuErrDetails.locator('summary').click();
    assert.match(await menuErrDetails.innerText(), /DISCOVERY_PROJECT_OFFLINE/);

    // Dismissing menu clears the inspected open error
    await page.keyboard.press('Escape');
    await page.locator('#recent-projects-menu.hidden').waitFor({ state: 'attached', timeout: 5000 });
    await page.locator('#btn-recent-projects').click();
    await page.locator('#recent-projects-menu:not(.hidden)').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#recent-projects-menu .recent-projects-error').count(), 0, 'Dismissing menu must clear inspected open error');
    await page.keyboard.press('Escape');
    await page.locator('#recent-projects-menu.hidden').waitFor({ state: 'attached', timeout: 5000 });

    // Verify 49 resident BOTs, >= 1,534 messages, and 4 Vaults bit-for-bit preserved
    const finalState = await page.evaluate(() => window.grokbot.loadState());
    assert.equal(finalState.bots.length, 49, 'Resident BOT count must remain 49');
    const savedMsgCount = finalState.bots.reduce((sum, b) => sum + (Array.isArray(b.messages) ? b.messages.length : 0), 0);
    assert.ok(savedMsgCount >= totalSeedMessages, `Seeded messages preserved (${savedMsgCount} >= ${totalSeedMessages})`);
    const postVaultSha = crypto.createHash('sha256').update(fs.readFileSync(vaultMetaPath)).digest('hex');
    assert.equal(postVaultSha, preVaultSha, 'Vault metadata file must remain bit-for-bit identical');
    assert.deepEqual(pageErrors, [], 'No uncaught renderer pageerrors allowed');

    await gracefulClose(app, runBase, { timeoutMs: 8000 }).catch(() => {});
    if (childProc && childProc.exitCode === null && childProc.signalCode === null) { try { childProc.kill('SIGKILL'); } catch (_) {} }
    closed = true;
    console.log('PASS stage0-entry-and-layout.e2e.js:', JSON.stringify({ bots: finalState.bots.length, savedMsgCount, openedPageRef, shotsDir }));
  } finally {
    if (!closed) {
      await gracefulClose(app, runBase, { timeoutMs: 5000 }).catch(() => {});
      if (childProc && childProc.exitCode === null && childProc.signalCode === null) { try { childProc.kill('SIGKILL'); } catch (_) {} }
    }
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => profileModel?.close());
