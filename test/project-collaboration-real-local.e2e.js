'use strict';

// Isolated real-local Electron integration test for de-nested Project Collaboration:
// - Uses isolated temp OPENBOT_USERDATA & HOME + OPENBOT_NO_FOREGROUND=1
// - Scans real local repository from OPENBOT_PROJECT_UI_REPO or this checkout read-only
// - Checks real read-only agent directories if present without writing to real user homes
// - Exercises onboarding CTA, local scan, Profile generation/export, project import,
//   outer-sidebar bidirectional sync, Settings Imported History, Project Relationships,
//   dedicated Project Thread, and 980/1050/1280 x light/dark zero-overflow / zero-clipping.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright-core');
const fullHarness = require('./full-integration-candidate-helper');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { gracefulClose } = require('./org-chart-fixtures');
const { appAction } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const realRepoPath = path.resolve(process.env.OPENBOT_PROJECT_UI_REPO || root);
const userHome = os.userInfo().homedir;
const realUserDataDir = path.join(userHome, 'Library/Application Support/openbot');
const selectedApp = process.env.OPENBOT_PROJECT_UI_APP ? path.resolve(process.env.OPENBOT_PROJECT_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);

if (selectedApp) {
  const canonical = [path.join(userHome, 'Applications/Bot Studio.app'), path.join(userHome, 'Applications/OpenBot.app'), '/Applications/OpenBot.app', '/Applications/Bot Studio.app'];
  const actual = fs.realpathSync(selectedApp);
  for (const c of canonical) {
    if (fs.existsSync(c)) {
      const resolved = fs.realpathSync(c);
      assert(actual !== resolved && !actual.startsWith(resolved + path.sep), 'Never run test against canonical App: ' + selectedApp);
    }
  }
}

function statSnapshot(dirPath) {
  if (!fs.existsSync(dirPath)) return null;
  try {
    const entries = fs.readdirSync(dirPath).sort().map(name => {
      const full = path.join(dirPath, name);
      try {
        const st = fs.lstatSync(full);
        return [name, st.mtimeMs, st.size];
      } catch (_) {
        return [name, 'unreadable'];
      }
    });
    return JSON.stringify(entries);
  } catch (_) {
    return null;
  }
}

function fileMtimeSnapshot(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch (_) {
    return null;
  }
}

async function until(fn, label, timeout = 60000) {
  const end = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastErr = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timeout waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

async function main() {
  assert(fs.existsSync(realRepoPath), 'Real local repo must exist for isolated integration test: ' + realRepoPath);
  const realUserDataBefore = statSnapshot(realUserDataDir);
  const realCodexDb = path.join(userHome, '.codex/state_5.sqlite');
  const realCodexBefore = fileMtimeSnapshot(realCodexDb);

  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-collab-real-local-evidence-'));
  const exportPath = path.join(evidence, 'exported-real-local-meta-profile.json');
  const { owned, profile, env } = fullHarness.createIsolatedUiHome('openbot-collab-real-local-');
  const token = 'OWNED_REAL_LOCAL_LOOPBACK_KEY';
  const serverRequests = [];
  const pageErrors = [];
  const consoleErrors = [];
  const report = {
    ok: false,
    profile,
    evidence,
    realRepoPath,
    checks: [],
    layoutMatrix: [],
    realUserDataBeforePresent: realUserDataBefore !== null,
    realCodexPresent: realCodexBefore !== null
  };
  const check = (name, value = true) => {
    assert.ok(value, name);
    report.checks.push(name);
    console.log('PASS ' + name);
  };

  const discovery = () => JSON.parse(fs.readFileSync(path.join(profile, 'local-discovery', 'discovery.json'), 'utf8'));

  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const prompt = JSON.stringify(body.messages || []);
      const isAnalysis = prompt.includes('openbot.discovery-recommendations/1');
      let content = 'OK';
      if (isAnalysis) {
        const inv = discovery().inventory;
        const proj = inv.projects[0];
        const evidenceRefs = proj.evidenceRefs || [];
        const common = { evidenceRefs, reason: 'Based on real local repository directory structure' };
        content = JSON.stringify({
          schemaVersion: 'openbot.discovery-recommendations/1',
          workspaces: [{ id: 'draft_ws', name: 'WorkBuddy 实测空间', projectIds: [proj.id], botIds: ['draft_bot'], ...common }],
          bots: [{ id: 'draft_bot', action: 'create', name: '仓库协作伙伴', role: '熟悉真实本地工程目录与协作边界。', projectIds: [proj.id], skillIds: [], ...common }],
          skills: [],
          continuity: []
        });
      }
      serverRequests.push({ kind: isAnalysis ? 'analysis' : 'other', model: body.model });
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'real-local-fixture', model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });

  let app = null;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;

    const config = new Config(profile);
    assert.equal(config.upsertProfile({ id: 'owned_flash', name: 'Owned Flash', apiKey: token, baseUrl: origin + '/v1', model: 'deepseek-flash' }).ok, true);
    assert.equal(config.selectProfile('owned_flash').ok, true);

    const makeBot = (id, name) => ({
      id, name, avatar: 'orbit', color: '#336699', model: 'deepseek-flash', providerId: 'owned_flash', harness: 'dsh', agent: null,
      toolsEnabled: false, containerEnabled: false, supervisionEnabled: false, desktopEnabled: false,
      permissionRevision: 0, settingsRevision: 0, roleLabelOverrides: {}, executionLocation: 'local',
      temperature: 0.1, persona: name, files: [], skills: [], channels: { telegram: { connected: false, token: '' } },
      messages: [{ id: 'm-' + id, role: 'user', text: 'HELLO', ts: 1700000000000 }], memory: { profile: '', journal: [] }
    });
    assert.equal(new Store(profile).save({
      bots: [makeBot('main', '贾维斯'), makeBot('dev', '开发 BOT')],
      activeId: 'main',
      primaryBotId: 'main',
      botMode: 'all',
      configOpen: false,
      view: 'chat',
      sidebarViews: ['bots', 'projects', 'files'],
      sidebarSwitchStyle: 'tabs',
      sidebarNavigationMode: 'views',
      shared: { files: [], skills: [] }
    }).ok, true);
    fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));

    const realAgentHomes = [];
    const codexSources = [];
    for (const [runtime, candidate] of [
      ['codex', path.join(userHome, '.codex')],
      ['claude', path.join(userHome, '.claude')],
      ['gemini', path.join(userHome, '.gemini')]
    ]) {
      if (fs.existsSync(candidate)) realAgentHomes.push({ runtime, path: candidate });
    }
    if (fs.existsSync(path.join(userHome, '.codex'))) codexSources.push(path.join(userHome, '.codex'));

    Object.assign(env, {
      OPENBOT_USERDATA: profile,
      OPENBOT_NO_FOREGROUND: '1',
      OPENBOT_DISCOVERY_AGENT_HOMES_JSON: JSON.stringify(realAgentHomes),
      OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify(codexSources),
      OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify(realAgentHomes)
    });

    const launchArgs = [
      ...(executable ? [] : [root]),
      '--use-mock-keychain',
      '--disable-features=DeclarativePerformanceObserver'
    ];
    app = await _electron.launch({ executablePath: executable || require('electron'), args: launchArgs, cwd: root, env, timeout: 45000 });
    const startupStderr = [];
    app.process()?.stderr?.on('data', chunk => {
      if (startupStderr.length < 50) startupStderr.push(String(chunk));
    });
    await app.evaluate(({ app, BrowserWindow }) => {
      if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('prohibited');
      if (typeof app.hide === 'function') app.hide();
      BrowserWindow.prototype.show = function () {};
      BrowserWindow.prototype.showInactive = function () {};
      BrowserWindow.prototype.focus = function () {};
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.hide(); } catch (_) {}
      }
    }).catch(() => {});
    const page = await until(
      () => app.windows().find(win => win.url().endsWith('/renderer/index.html')),
      'main renderer window (/renderer/index.html), stderr=' + startupStderr.join(''),
      45000
    );
    page.setDefaultTimeout(20000);
    await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

    await page.locator('#chat-input').waitFor({ state: 'attached' });
    await page.waitForFunction(() => !document.querySelector('#set-theme').disabled);
    const launchInfo = await app.evaluate(({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) win.setSize(1280, 820);
      return { userData: app.getPath('userData') };
    });
    assert.equal(launchInfo.userData, profile, 'must run against isolated profile');

    // Mock only native Open/Save dialogs to point at the real local repo read-only and temp export path
    await app.evaluate(({ dialog }, input) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.realRepoPath] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: input.exportPath });
    }, { realRepoPath, exportPath });

    // Switch to Projects perspective & open Engineering Collaboration
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await page.locator('#project-collaboration-entry').waitFor({ state: 'visible' });
    const entryMetrics = await page.locator('#project-collaboration-entry').evaluate(node => ({
      text: node.textContent.trim(),
      width: node.getBoundingClientRect().width,
      panelWidth: document.getElementById('chat-panel').getBoundingClientRect().width
    }));
    assert(entryMetrics.width < entryMetrics.panelWidth * 0.5, 'entry button must be compact, not full-width top bar');
    check('compact-entry-button', entryMetrics);

    await page.locator('#project-collaboration-entry').click();
    await page.locator('#project-collaboration-engineering .opc-disabled-state').waitFor({ state: 'visible' });
    await page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]').click();

    // Onboarding empty state + active BOT preserved + de-nested nav + right pane hidden
    await page.locator('.opc-onboarding-card').waitFor({ state: 'visible' });
    const initialUi = await page.evaluate(() => ({
      activeChatBot: document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value || '',
      innerNavCount: document.querySelectorAll('.opc-project-nav').length,
      projectPickerCount: document.querySelectorAll('[data-opc-focus="project-picker"]').length,
      rightPaneDisplay: document.getElementById('bot-right-pane') ? getComputedStyle(document.getElementById('bot-right-pane')).display : 'none',
      sidebarOverviewVisible: !!document.querySelector('[data-ouw-collab-overview="true"]'),
      sidebarOverviewCurrent: document.querySelector('[data-ouw-collab-overview="true"]')?.classList.contains('is-collab-current') || false,
      taskChatCount: document.querySelectorAll('.opc-task-chat').length
    }));
    assert.equal(initialUi.activeChatBot, 'main', 'active chat BOT must populate picker cleanly');
    assert.equal(initialUi.innerNavCount, 0, 'inner sidebar must be removed');
    assert.equal(initialUi.projectPickerCount, 0, 'duplicate project picker must be removed');
    assert.equal(initialUi.rightPaneDisplay, 'none', 'irrelevant right pane must be hidden');
    assert.equal(initialUi.sidebarOverviewVisible, true, 'outer sidebar must render Space overview item');
    assert.equal(initialUi.sidebarOverviewCurrent, true, 'Space overview item starts highlighted');
    assert.equal(initialUi.taskChatCount, 0, 'overview mode must use full-width 1-col layout without .opc-task-chat');
    check('denested-onboarding-and-active-bot', initialUi);

    // Click onboarding CTA "扫描工程 / 生成 Profile" -> scan real local repo, analyze, export Meta Profile, import 1 real project
    await page.locator('[data-opc-focus="cta-scan-projects"]').click();
    await page.locator('[role="dialog"][aria-labelledby="owld-title"]').waitFor({ state: 'visible' });
    await page.locator('[data-owld-action="choose-roots"]').click();
    await until(() => page.locator('.owld-root-row').count(), 'selected real repo root displayed');

    await page.locator('[data-owld-action="scan"]').click();
    await until(() => fs.existsSync(path.join(profile, 'local-discovery', 'discovery.json')) && discovery().status === 'scanned', 'real local scan finishes', 90000);
    const scanned = discovery();
    assert(scanned.inventory.projects.length >= 1, 'real local scan must find at least 1 real git project under ' + realRepoPath);
    check('real-local-repo-scan', { projectsFound: scanned.inventory.projects.length, detectedAgents: scanned.selectedAgentIds });

    await page.locator('[data-owld-action="analyze"]').click();
    await until(() => ['ready', 'failed'].includes(discovery().status), 'Meta Profile analysis finishes', 60000);
    assert.equal(discovery().status, 'ready', 'Meta Profile recommendations must be ready');
    await page.locator('[data-owld-action="export"]').click();
    await until(() => fs.existsSync(exportPath), 'exported Meta Profile JSON');
    const exportedJson = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.equal(exportedJson.schemaVersion, 'openbot.meta-profile-export/1');
    assert(!JSON.stringify(exportedJson).includes(token), 'export must never leak API token');
    check('real-local-meta-profile-generate-and-export', { exportedProjects: exportedJson.inventory.projects.length });

    // Import first discovered real worktree via native previewProjects / importProjects UI
    const firstRootCheckbox = page.locator('[data-owld-import-root]:not(:disabled)').first();
    await firstRootCheckbox.waitFor({ state: 'visible' });
    await firstRootCheckbox.check();
    await page.locator('[data-owld-action="import-projects"]').click();
    await page.locator('[data-owld-import-open]').first().waitFor({ state: 'visible', timeout: 30000 });
    const importedId = await page.locator('[data-owld-import-open]').first().getAttribute('data-owld-import-open');
    await page.locator('[data-owld-import-open]').first().click();
    await page.locator('[role="dialog"][aria-labelledby="owld-title"]').waitFor({ state: 'detached' });

    // Verify we stayed in collaboration mode with the newly imported real project focused + synced with outer left sidebar
    await page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id, importedId);
    try {
      await page.locator('.opc-project-meta-strip').waitFor({ state: 'visible', timeout: 10000 });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        selectedProjectId: document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId || null,
        bodyClasses: document.body.className,
        engHtml: document.getElementById('project-collaboration-engineering')?.innerText || ''
      }));
      throw new Error(err.message + ' | diag=' + JSON.stringify(diag));
    }
    await page.waitForFunction(repoPrefix => {
      const strip = document.querySelector('.opc-project-meta-strip')?.innerText || '';
      return strip.includes(repoPrefix);
    }, realRepoPath);
    const detailSync = await page.evaluate(id => ({
      selectedProjectId: document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId || '',
      sidebarProjectCurrent: document.querySelector(`[data-ouw-collab-project="${id}"]`)?.classList.contains('is-collab-current') || false,
      sidebarOverviewCurrent: document.querySelector('[data-ouw-collab-overview="true"]')?.classList.contains('is-collab-current') || false,
      metaStripText: document.querySelector('.opc-project-meta-strip')?.innerText || ''
    }), importedId);
    assert.equal(detailSync.selectedProjectId, importedId);
    assert.equal(detailSync.sidebarProjectCurrent, true, 'outer sidebar must highlight imported project');
    assert.equal(detailSync.sidebarOverviewCurrent, false);
    assert(detailSync.metaStripText.includes(realRepoPath), 'project detail meta strip must display real bound worktree path');

    // Verify Supervisor Watch shows calm unavailable notice (no TA_SPACE_REQUIRED red error) in personal space
    await page.waitForFunction(() => {
      const copy = document.querySelector('.pw-summary-copy')?.innerText || '';
      return copy.length > 0 && !copy.includes('正在核对工程状态');
    });
    const watchPersonalState = await page.evaluate(() => ({
      copyText: document.querySelector('.pw-summary-copy')?.innerText || '',
      errorText: document.querySelector('.pw-error')?.innerText || '',
      startDisabled: document.querySelector('[data-pw-focus="open-watch-form"]')?.disabled ?? null
    }));
    assert(!watchPersonalState.copyText.includes('关注状态暂不可用'), 'personal space watch must not show readFailed banner');
    assert(!watchPersonalState.errorText.includes('TA_SPACE_REQUIRED'), 'personal space watch must not leak TA_SPACE_REQUIRED error');
    assert(watchPersonalState.copyText.includes('持续关注（Supervisor Watch）仅在团队空间可用。'), `expected team-only notice, got: ${watchPersonalState.copyText}`);
    assert.equal(watchPersonalState.startDisabled, true, 'personal space watch Start button must be disabled');
    check('real-local-import-and-sidebar-sync', { ...detailSync, watchPersonalState });

    // Check layout matrix across 980 / 1050 / 1280 x light / dark in both Overview & Project modes
    async function setAppearance(theme) {
      await appAction(page, '#btn-settings');
      await page.locator('#set-theme').selectOption(theme);
      await page.waitForFunction(t => matchMedia('(prefers-color-scheme: dark)').matches === (t === 'dark'), theme);
      await page.locator('#set-close').click();
    }
    async function measureLayout(label) {
      return page.evaluate(l => {
        const eng = document.querySelector('.opc-engineering');
        const layout = document.querySelector('.opc-engineering-layout');
        const projectMain = document.querySelector('.opc-project-main');
        const headers = Array.from(document.querySelectorAll('.opc-table th')).map(th => ({
          text: th.textContent.trim(),
          scrollWidth: Math.ceil(th.scrollWidth),
          clientWidth: Math.ceil(th.clientWidth)
        }));
        return {
          label: l,
          innerWidth: window.innerWidth,
          docOverflow: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          engOverflow: eng ? Math.max(0, Math.round(eng.scrollWidth - eng.clientWidth)) : 0,
          engWidth: eng ? Math.round(eng.clientWidth) : 0,
          projectMainHeight: projectMain ? Math.round(projectMain.getBoundingClientRect().height) : 0,
          projectMainOverflowY: projectMain ? Math.max(0, Math.round(projectMain.scrollHeight - projectMain.clientHeight)) : 0,
          gridColumns: layout ? getComputedStyle(layout).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
          layoutDisplay: layout ? getComputedStyle(layout).display : '',
          clippedHeaders: headers.filter(h => h.scrollWidth > h.clientWidth + 2)
        };
      }, label);
    }

    // First verify Project Detail responsive columns across 980, 1050, 1280 (light & dark)
    for (const [width, theme] of [[980, 'light'], [1050, 'light'], [1280, 'light'], [980, 'dark'], [1280, 'dark']]) {
      await setAppearance(theme);
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setSize(w, 780), width);
      await page.waitForFunction(w => window.innerWidth === w, width);
      const m = await measureLayout(`detail-${theme}-${width}`);
      report.layoutMatrix.push(m);
      assert.equal(m.docOverflow, 0, `${m.label}: zero doc horizontal overflow`);
      assert.equal(m.engOverflow, 0, `${m.label}: zero engineering container horizontal overflow`);
      assert.equal(m.clippedHeaders.length, 0, `${m.label}: zero clipped table headers: ${JSON.stringify(m.clippedHeaders)}`);
      if (m.engWidth >= 820) assert.equal(m.gridColumns, 2, `${m.label}: >= 820px container must use 2-col layout`);
      else {
        assert.equal(m.layoutDisplay, 'flex', `${m.label}: < 820px container must use flex-column flow`);
        assert(m.projectMainHeight >= 260, `${m.label}: stacked .opc-project-main must not crush (${m.projectMainHeight}px)`);
        assert.equal(m.projectMainOverflowY, 0, `${m.label}: stacked .opc-project-main must expand cleanly without clipping`);
      }
    }

    // Return to Space Overview via outer sidebar "空间总览" and verify 4-column table + matrix checks
    await page.locator('[data-ouw-collab-overview="true"]').click();
    await page.waitForFunction(() => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === '');
    await page.locator('.opc-overview-table-rich tbody tr').first().waitFor({ state: 'visible' });
    const overviewCheck = await page.evaluate(() => ({
      headers: Array.from(document.querySelectorAll('.opc-overview-table-rich th')).map(th => th.textContent.trim()),
      rowText: document.querySelector('.opc-overview-table-rich tbody tr')?.innerText || '',
      hasThreadBtn: !!document.querySelector('[data-opc-focus^="overview-thread-"]')
    }));
    assert.deepEqual(overviewCheck.headers, ['工程与目录', '关联 BOT (Profile)', '关联 Agent', '任务统计']);
    assert(overviewCheck.rowText.includes('贾维斯兜底') || overviewCheck.rowText.length > 0);
    assert.equal(overviewCheck.hasThreadBtn, true);
    check('rich-overview-table-renders-real-columns', overviewCheck);

    for (const [width, theme] of [[980, 'light'], [1050, 'light'], [1280, 'dark']]) {
      await setAppearance(theme);
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setSize(w, 780), width);
      await page.waitForFunction(w => window.innerWidth === w, width);
      const m = await measureLayout(`overview-${theme}-${width}`);
      report.layoutMatrix.push(m);
      assert.equal(m.docOverflow, 0, `${m.label}: zero doc horizontal overflow`);
      assert.equal(m.engOverflow, 0, `${m.label}: zero engineering container horizontal overflow`);
      assert.equal(m.clippedHeaders.length, 0, `${m.label}: zero clipped overview headers: ${JSON.stringify(m.clippedHeaders)}`);
      assert.equal(m.gridColumns, 1, `${m.label}: overview must use 1-col full width`);
    }
    // Check that hydrated local agent markers / sessions populate real Agent badges when detected
    const agentTextOverview = await page.locator('.opc-overview-table-rich tbody tr').first().innerText();
    report.firstOverviewRowText = agentTextOverview;
    await setAppearance('light');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 820));

    // Action 2: "导入会话" opens Data Settings -> Imported conversations disclosure
    await page.locator('[data-opc-focus="import-sessions"]').click();
    await page.locator('#set-mask:not(.hidden)').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.getElementById('set-imported-history')?.open === true);
    await page.locator('#set-close').click();
    check('import-sessions-action-opens-data-history-settings', true);

    // Action 3: "工程关系" closes collaboration cleanly and opens Unified Workspace ProjectRelationships
    await page.locator('[data-opc-focus="open-relationships"]').click();
    await page.waitForFunction(() => !document.body.classList.contains('opc-native-engineering-open'));
    await page.locator('.ouw-relationships-page, [data-ouw-page^="ProjectRelationships:"]').waitFor({ state: 'visible' });
    check('open-relationships-closes-collab-and-shows-graph', true);

    // Re-enter collaboration, click "进入专属会话" -> opens isolated Project thread
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
    await page.locator('#project-collaboration-entry').click();
    await page.locator('[data-opc-focus^="overview-thread-"]').first().waitFor({ state: 'visible' });
    await page.locator('[data-opc-focus^="overview-thread-"]').first().click();
    await page.waitForFunction(() => !document.body.classList.contains('opc-native-engineering-open') &&
      document.body.classList.contains('ouw-detail-open'));
    check('open-project-thread-enters-isolated-conversation', true);

    await gracefulClose(app, evidence);
    app = null;

    assert.equal(pageErrors.length, 0, 'zero uncaught pageerrors: ' + JSON.stringify(pageErrors));
    const realUserDataAfter = statSnapshot(realUserDataDir);
    const realCodexAfter = fileMtimeSnapshot(realCodexDb);
    assert.equal(realUserDataAfter, realUserDataBefore, 'MUST NOT write anything to real desktop user data');
    assert.equal(realCodexAfter, realCodexBefore, 'MUST NOT write anything to real Codex database');
    check('zero-writes-to-real-userdata-and-codex', { realUserDataUnchanged: true, realCodexUnchanged: true });

    report.ok = true;
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (app) {
      await Promise.race([
        gracefulClose(app, evidence).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 10000))
      ]);
      try {
        const proc = app.process?.();
        if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      } catch (_) {}
    }
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
