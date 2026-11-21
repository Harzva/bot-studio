'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1050, height: 760 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`
      <button id="launch">扫描本机</button>
      <div id="uw-sidebar"></div>
      <div id="uw-content"></div>
    `);
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.css') });
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-quiet-ui.css') });
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-unified-workspace.css') });
    await page.addScriptTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.js') });
    await page.addScriptTag({ path: path.join(__dirname, '../renderer/openbot-session-execution-view.js') });
    await page.addScriptTag({ path: path.join(__dirname, '../renderer/openbot-unified-workspace.js') });

    await page.evaluate(() => {
      window.fixture = {
        scope: { spaceId: 'personal', scopeRevision: 1 },
        stage: 'idle',
        scanQueue: [],
        cancelQueue: [],
        stateQueue: [],
        previewQueue: [],
        importQueue: [],
        wsStateQueue: [],
        wsBindRootQueue: [],
        wsProjectNavQueue: []
      };
      window.api = {
        async localDiscovery(action, input) {
          const f = window.fixture;
          if (action === 'state') {
            if (f.stateQueue.length) {
              const next = f.stateQueue.shift();
              if (next.reject) throw next.reject;
              return next.resolve;
            }
            return {
              ok: true,
              scope: input.scope,
              status: f.stage,
              roots: [{ path: '/fixture/project', name: 'project' }],
              agentOptions: [],
              selectedAgentIds: []
            };
          }
          if (action === 'scan') {
            const next = f.scanQueue.shift();
            if (next && typeof next.wait === 'function') await next.wait();
            if (next && next.reject) throw next.reject;
            f.stage = 'scanned';
            return (next && next.resolve) || {
              ok: true,
              scope: input.scope,
              status: 'scanned',
              roots: [{ path: '/fixture/project', name: 'project' }],
              inventory: { id: 'scan-ok', status: 'complete', projects: [] }
            };
          }
          if (action === 'previewProjects') {
            const next = f.previewQueue.shift();
            if (next && next.reject) throw next.reject;
            return (next && next.resolve) || {
              ok: true,
              scope: input.scope,
              scanId: 'scan-import-1',
              projects: []
            };
          }
          if (action === 'importProjects') {
            const next = f.importQueue.shift();
            if (next && next.reject) throw next.reject;
            return (next && next.resolve) || {
              ok: true,
              scope: input.scope,
              scanId: input.selection?.scanId,
              operationId: input.selection?.operationId,
              projects: []
            };
          }
          if (action === 'cancel') {
            const next = f.cancelQueue.shift();
            if (next && next.reject) throw next.reject;
            f.stage = 'cancelled';
            return (next && next.resolve) || {
              ok: true,
              scope: input.scope,
              status: 'cancelled',
              roots: [{ path: '/fixture/project', name: 'project' }]
            };
          }
          throw new Error('Unexpected localDiscovery action: ' + action);
        }
      };

      document.querySelector('#launch').onclick = () => {
        window.__dlg = window.OpenBotLocalDiscovery.open({
          scope: { ...window.fixture.scope },
          getCurrentScope: () => window.fixture.scope
        });
      };

      window.grokbot = {
        async unifiedWorkspaceState() {
          const next = window.fixture.wsStateQueue.shift();
          if (next && next.reject) throw next.reject;
          return (next && next.resolve) || {
            ok: true,
            spaceId: window.fixture.scope.spaceId,
            scopeRevision: window.fixture.scope.scopeRevision,
            projects: [{ id: 'proj_1', name: 'Demo' }],
            roots: [],
            bots: [],
            tasks: [],
            threads: [{ id: 'thread_1', title: 'Thread 1' }],
            preferences: { navigationView: 'projects' }
          };
        },
        async unifiedWorkspaceBindRoot() {
          const next = window.fixture.wsBindRootQueue.shift();
          if (next && next.reject) throw next.reject;
          return (next && next.resolve) || {
            ok: false,
            code: 'BOT_BUSY',
            message: 'BOT_BUSY: root bind busy'
          };
        },
        async unifiedWorkspaceProjectNavigation() {
          const next = window.fixture.wsProjectNavQueue.shift();
          if (next && next.reject) throw next.reject;
          return (next && next.resolve) || {
            ok: false,
            code: 'BOT_BUSY',
            message: 'BOT_BUSY: nav failed'
          };
        },
        async unifiedWorkspaceCommand(req) {
          if (req && req.action === 'savePreferences') {
            return { ok: true, spaceId: req.spaceId, scopeRevision: req.scopeRevision };
          }
          return { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: task active' };
        },
        async unifiedWorkspaceDetail(req) {
          const ref = req && req.ref ? req.ref : { type: 'Project', id: 'proj_1' };
          return {
            ok: true,
            spaceId: req.spaceId,
            scopeRevision: req.scopeRevision,
            entity: {
              type: ref.type,
              id: ref.id,
              name: ref.type === 'Thread' ? 'Thread 1' : 'Demo',
              ...(ref.type === 'Run' ? { status: 'completed', returnStatus: 'needs_repair' } : {}),
              ...(ref.type === 'Thread' ? { messageSourceRef: { sourceType: 'unified-thread' } } : {})
            },
            ...(ref.type === 'BotInstanceRef' ? { filesTruncated: true, filesTotal: 12 } : {}),
            relations: [],
            activities: [],
            runs: [],
            threads: [],
            roots: [],
            tasks: []
          };
        }
      };
    });

    // Case 1: DiscoveryDialog scan fail (BOT_BUSY) -> expand <details> -> retry succeed -> <details> count 0 -> 2nd error (ECONNREFUSED) collapsed (open === false)
    await page.evaluate(() => {
      window.fixture.scanQueue = [
        { reject: new Error("Error invoking remote method 'local-discovery:scan': Error: BOT_BUSY") },
        { resolve: {
          ok: true,
          scope: { ...window.fixture.scope },
          status: 'scanned',
          roots: [{ path: '/fixture/project', name: 'project' }],
          inventory: { id: 'scan-ok', status: 'complete', projects: [] }
        } },
        { reject: new Error('connect ECONNREFUSED 127.0.0.1:8080') }
      ];
    });
    await page.locator('#launch').click();
    await page.locator('[data-owld-action="scan"]').waitFor({ state: 'visible' });
    await page.locator('[data-owld-action="scan"]').click();

    await page.locator('.owld-status.is-error').waitFor({ state: 'visible' });
    const firstLabel = await page.locator('.owld-status-label').textContent();
    assert.match(firstLabel, /当前 Bot 仍有任务进行中/);
    assert.doesNotMatch(firstLabel, /\bBOT_BUSY\b|Error invoking remote method/);
    const details1 = page.locator('.owld-status-details details.owld-error-details');
    assert.equal(await details1.count(), 1);
    assert.equal(await details1.isVisible(), true);
    assert.equal(await details1.evaluate(n => n.open), false);
    await details1.locator('summary').click();
    assert.equal(await details1.evaluate(n => n.open), true);
    assert.match(await details1.locator('code').textContent(), /BOT_BUSY/);

    await page.locator('[data-owld-action="retry"]').click();
    await page.waitForFunction(() => {
      const label = document.querySelector('.owld-status-label');
      return label && /扫描完成/.test(label.textContent || '');
    });
    assert.equal(await page.evaluate(() => window.__dlg.actionError), '');
    assert.equal(await page.evaluate(() => window.__dlg.actionErrorDetail), '');
    assert.equal(await page.evaluate(() => window.__dlg.statusDetailsMount.children.length), 0);
    assert.equal(await page.locator('.owld-status-details details').count(), 0);
    assert.equal(await page.locator('.owld-status.is-error').count(), 0);

    await page.locator('[data-owld-action="scan"]').click();
    await page.locator('.owld-status.is-error').waitFor({ state: 'visible' });
    const secondLabel = await page.locator('.owld-status-label').textContent();
    assert.doesNotMatch(secondLabel, /\bECONNREFUSED\b/);
    const details2 = page.locator('.owld-status-details details.owld-error-details');
    assert.equal(await details2.count(), 1);
    assert.equal(await details2.isVisible(), true);
    assert.equal(await details2.evaluate(n => n.open), false, 'newly rendered 2nd error details must start collapsed');
    assert.match(await details2.locator('code').textContent(), /ECONNREFUSED/);

    // Case 2a: ensureScope() mismatch on retry clears previous BOT_BUSY / ECONNREFUSED actionErrorDetail
    await page.evaluate(() => { window.fixture.scope.scopeRevision += 1; });
    await page.locator('[data-owld-action="retry"]').click();
    await page.waitForFunction(() => /工作空间已切换/.test(document.querySelector('.owld-status-label')?.textContent || ''));
    assert.equal(await page.evaluate(() => window.__dlg.actionErrorDetail), '');
    assert.equal(await page.locator('.owld-status-details details').count(), 0);

    // Case 2b: loadState() ("Detect again") clears actionError & actionErrorDetail
    await page.evaluate(() => {
      window.fixture.scope.scopeRevision -= 1;
      window.fixture.stage = 'idle';
      window.fixture.scanQueue = [{ reject: new Error("Error invoking remote method 'local-discovery:scan': Error: BOT_BUSY") }];
    });
    await page.locator('[data-owld-action="retry"]').click();
    await page.locator('.owld-status-details details').waitFor({ state: 'visible' });
    const scanSettings = page.locator('[data-owld-scan-settings]');
    if (!(await scanSettings.evaluate(n => n.open))) {
      await scanSettings.locator(':scope > summary').click();
    }
    await page.locator('[data-owld-action="refresh-agents"]').click();
    await page.waitForFunction(() => window.__dlg && !window.__dlg.stateLoading && window.__dlg.actionError === '');
    assert.equal(await page.evaluate(() => window.__dlg.actionErrorDetail), '');
    assert.equal(await page.locator('.owld-status-details details').count(), 0);

    // Case 2c: cancel() rejection sets cancel detail, then cancel() success clears both actionError & actionErrorDetail
    await page.evaluate(async () => {
      window.fixture.stage = 'scanning';
      window.fixture.cancelQueue = [
        { reject: new Error('connect ECONNRESET 127.0.0.1:9000') },
        { resolve: { ok: true, scope: { ...window.fixture.scope }, status: 'cancelled', roots: [{ path: '/fixture/project', name: 'project' }] } }
      ];
      window.__dlg.state.status = 'scanning';
      window.__dlg.render();
    });
    await page.locator('[data-owld-action="stop"]').click();
    await page.locator('.owld-status-details details').waitFor({ state: 'visible' });
    assert.match(await page.evaluate(() => window.__dlg.actionErrorDetail), /ECONNRESET/);
    await page.locator('[data-owld-action="stop"]').click();
    await page.waitForFunction(() => window.__dlg && window.__dlg.state.status === 'cancelled' && window.__dlg.actionError === '');
    assert.equal(await page.evaluate(() => window.__dlg.actionErrorDetail), '');
    assert.equal(await page.locator('.owld-status-details details').count(), 0);

    // Case 2d: importProjects() failure (DISCOVERY_INVALID_IMPORT) -> scan() running shows "正在发起扫描…" -> scan() fail shows BOT_BUSY -> scan() succeed (same inventory.id) leaves 0 <details>
    await page.evaluate(() => {
      window.fixture.stage = 'scanned';
      window.fixture.stateQueue = [{
        resolve: {
          ok: true,
          scope: { ...window.fixture.scope },
          status: 'scanned',
          roots: [{ path: '/fixture/project', name: 'project' }],
          agentOptions: [],
          selectedAgentIds: [],
          inventory: {
            id: 'scan-same-id',
            status: 'complete',
            projects: [{ id: 'p1', name: 'Demo', roots: [{ path: '/fixture/project', status: 'new' }] }]
          }
        }
      }];
      window.fixture.previewQueue = [{
        resolve: {
          ok: true,
          scope: { ...window.fixture.scope },
          scanId: 'scan-same-id',
          projects: [{
            id: 'p1',
            name: 'Demo',
            existingProjects: [],
            roots: [{ path: '/fixture/project', status: 'new', existingProjects: [] }]
          }]
        }
      }];
      window.fixture.importQueue = [{
        reject: new Error("Error invoking remote method 'ld:import': Error: DISCOVERY_INVALID_IMPORT")
      }];
    });
    await page.locator('[data-owld-action="refresh-agents"]').click();
    await page.locator('input[data-owld-import-root]').waitFor({ state: 'visible' });
    await page.locator('input[data-owld-import-root]').check();
    await page.locator('[data-owld-action="import-projects"]').click();
    await page.locator('.owld-status.is-error details.owld-error-details').waitFor({ state: 'visible' });
    assert.match(await page.locator('.owld-status-label').textContent(), /所选工程导入配置无效/);
    assert.match(await page.locator('.owld-status-details details code').textContent(), /DISCOVERY_INVALID_IMPORT/);

    await page.evaluate(() => {
      let releaseScan;
      window.__releasePendingScan = () => releaseScan && releaseScan();
      window.fixture.scanQueue = [
        {
          wait: () => new Promise(resolve => { releaseScan = resolve; }),
          reject: new Error('BOT_BUSY: scan blocked')
        },
        {
          resolve: {
            ok: true,
            scope: { ...window.fixture.scope },
            status: 'scanned',
            roots: [{ path: '/fixture/project', name: 'project' }],
            inventory: {
              id: 'scan-same-id',
              status: 'complete',
              projects: [{ id: 'p1', name: 'Demo', roots: [{ path: '/fixture/project', status: 'new' }] }]
            }
          }
        }
      ];
    });
    await page.locator('[data-owld-action="scan"]').click();
    await page.waitForFunction(() => /正在发起扫描/.test(document.querySelector('.owld-status-label')?.textContent || ''));
    assert.equal(await page.locator('.owld-status-details details').count(), 0);
    await page.evaluate(() => window.__releasePendingScan());
    await page.locator('.owld-status.is-error details.owld-error-details').waitFor({ state: 'visible' });
    assert.match(await page.locator('.owld-status-label').textContent(), /当前 Bot 仍有任务进行中/);
    assert.match(await page.locator('.owld-status-details details code').textContent(), /BOT_BUSY/);

    await page.locator('[data-owld-action="retry"]').click();
    await page.waitForFunction(() => /扫描完成/.test(document.querySelector('.owld-status-label')?.textContent || ''));
    assert.equal(await page.evaluate(() => window.__dlg.projectImportError), '');
    assert.equal(await page.evaluate(() => window.__dlg.projectImportErrorDetail), '');
    assert.equal(await page.locator('.owld-status-details details').count(), 0);

    // Case 2e: projectImportReceipt suppresses .is-error even if state.status === 'failed'
    await page.evaluate(() => {
      window.__dlg.state.status = 'failed';
      window.__dlg.state.error = { code: 'BOT_BUSY', message: 'BOT_BUSY' };
      window.__dlg.projectImportReceipt = { projects: [{ id: 'p1', name: 'Demo', roots: [{ path: '/fixture/project' }] }] };
      window.__dlg.render();
    });
    assert.match(await page.locator('.owld-status-label').textContent(), /工程导入完成/);
    assert.equal(await page.locator('.owld-status.is-error').count(), 0);
    assert.equal(await page.locator('.owld-status-details details').count(), 0);
    await page.locator('[data-owld-action="close"]').click();

    // Case 3: Workspace navStatus & commandStatus <details> lifecycle
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [
        { reject: new Error("Error invoking remote method 'uw:state': Error: BOT_BUSY") },
        { resolve: {
          ok: true,
          spaceId: window.fixture.scope.spaceId,
          scopeRevision: window.fixture.scope.scopeRevision,
          projects: [{ id: 'proj_1', name: 'Demo' }],
          roots: [],
          bots: [],
          tasks: [],
          threads: [],
          preferences: { navigationView: 'projects' }
        } }
      ];
      window.__uw = window.OpenBotUnifiedWorkspace.init({
        bridge: window.grokbot,
        getScope: () => window.fixture.scope,
        getSidebarPreferences: () => ({ sidebarNavigationMode: 'views', sidebarViews: ['bots', 'projects', 'files'] }),
        sidebarMount: document.querySelector('#uw-sidebar'),
        contentMount: document.querySelector('#uw-content')
      });
    });

    await page.locator('.ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.match(await page.locator('.ouw-nav-status .ouw-status-text').textContent(), /当前 Bot 仍有任务进行中/);
    assert.match(await page.locator('.ouw-nav-status details code').textContent(), /BOT_BUSY/);

    await page.evaluate(() => window.__uw.refresh());
    await page.waitForFunction(() => {
      const s = document.querySelector('.ouw-nav-status');
      return s && s.hidden === true && s.querySelectorAll('details').length === 0;
    });

    // Open Project page, trigger a real command failure via bindRootForProject ({ ok: false, code: 'BOT_BUSY' }),
    // assert 1 <details>, then navigate to Thread:thread_1 & goBack() -> .ouw-command-status must be hidden with 0 <details>
    await page.evaluate(() => window.__uw.open({ type: 'Project', id: 'proj_1' }));
    await page.locator('.ouw-content-header').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      window.fixture.wsBindRootQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: bind root blocked' } }];
    });
    await page.locator('button:has-text("绑定新目录")').click();
    await page.locator('.ouw-command-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.ouw-command-status details').count(), 1);
    assert.match(await page.locator('.ouw-command-status details code').textContent(), /BOT_BUSY/);

    await page.evaluate(() => window.__uw.open({ type: 'Thread', id: 'thread_1' }));
    assert.equal(await page.locator('.ouw-command-status').evaluate(n => n.hidden), true);
    assert.equal(await page.locator('.ouw-command-status details').count(), 0);

    // Trigger real runCommand('repairReturn') failure on Run:run_1, then open Thread:thread_1 & goBack() -> must clear .ouw-command-status
    await page.evaluate(() => window.__uw.open({ type: 'Run', id: 'run_1' }));
    await page.locator('button:has-text("修复结果回传")').waitFor({ state: 'visible' });
    await page.locator('button:has-text("修复结果回传")').click();
    await page.locator('.ouw-command-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.ouw-command-status details').count(), 1);
    assert.match(await page.locator('.ouw-command-status details code').textContent(), /BOT_BUSY/);
    await page.evaluate(() => window.__uw.goBack());
    assert.equal(await page.locator('.ouw-command-status').evaluate(n => n.hidden), true);
    assert.equal(await page.locator('.ouw-command-status details').count(), 0);
    await page.evaluate(() => window.__uw.close());

    // Resolved { ok: false, code: 'BOT_BUSY' } from uw.refresh() renders 1 <details> in .ouw-nav-status (and 1 total in #uw-sidebar)
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: refresh failed from object' } }];
      return window.__uw.refresh();
    });
    await page.locator('.ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#uw-sidebar details').count(), 1);
    assert.match(await page.locator('.ouw-nav-status details code').textContent(), /BOT_BUSY/);

    // Recover sidebar list so project menu is visible, then trigger projectNavigationAction failure -> must render 1 <details> in #uw-sidebar (not 2)
    await page.evaluate(() => window.__uw.refresh());
    await page.locator('.ouw-project-more[data-ouw-project-menu-id="proj_1"]').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      window.fixture.wsProjectNavQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: project nav failed' } }];
    });
    await page.locator('.ouw-project-more[data-ouw-project-menu-id="proj_1"]').click();
    await page.locator('.ouw-project-menu [data-ouw-project-action="openProjectFiles"]').click();
    await page.locator('.ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#uw-sidebar details').count(), 1, 'sidebar must render only 1 <details>, not duplicate inline status');
    assert.equal(await page.locator('.ouw-nav-status details').count(), 1);
    assert.equal(await page.locator('.ouw-inline-status details').count(), 0);

    // Trigger navStatus error again, then switch view via setView('files') -> must clear navStatus & details
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [{ reject: new Error("Error invoking remote method 'uw:state': Error: ECONNREFUSED") }];
      return window.__uw.refresh();
    });
    await page.locator('.ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    await page.evaluate(() => window.__uw.setView('files'));
    assert.equal(await page.locator('.ouw-nav-status details').count(), 0);
    assert.equal(await page.locator('.ouw-nav-status').evaluate(n => n.hidden), true);

    // Case 4: Focused-mode navStatus lifecycle (both !snapshot and loaded snapshot, experiment and non-experiment)
    await page.evaluate(() => {
      window.__uw.destroy();
      const sidebar = document.createElement('div');
      sidebar.id = 'sidebar';
      sidebar.dataset.navigationMode = 'focused';
      sidebar.dataset.workspacePerspectiveExperiment = 'true';
      const content = document.createElement('div');
      content.id = 'uw-focused-content';
      document.body.append(sidebar, content);
      window.fixture.focusedPrefs = {
        sidebarNavigationMode: 'focused',
        workspacePerspectiveExperiment: true,
        sidebarViews: ['bots', 'projects', 'files']
      };
      window.fixture.wsStateQueue = [
        { resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: focused initial refresh failed' } }
      ];
      window.__uwFocused = window.OpenBotUnifiedWorkspace.init({
        bridge: window.grokbot,
        getScope: () => window.fixture.scope,
        getSidebarPreferences: () => window.fixture.focusedPrefs,
        sidebarMount: sidebar,
        contentMount: content
      });
    });

    // 4a: !snapshot initial refresh() failure in focused + experiment mode -> 1 visible <details> & .is-error (never 0, never 2)
    await page.locator('#sidebar .ouw-list-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar details').count(), 1);
    assert.equal(await page.locator('#sidebar .ouw-nav-status details').count(), 0);
    assert.match(await page.locator('#sidebar .ouw-list-status details code').textContent(), /BOT_BUSY/);

    // Recover via refresh() -> 0 <details>
    await page.evaluate(() => window.__uwFocused.refresh());
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0);
    assert.equal(await page.locator('#sidebar .ouw-list-status').count(), 0);

    // 4b: snapshot loaded, bindRoot failure (without renderSidebar()) in focused + experiment mode -> 1 visible <details> in .ouw-inline-status
    await page.evaluate(() => {
      window.__uwFocused.setView('files');
      window.fixture.wsBindRootQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: focused bind root' } }];
    });
    await page.locator('#sidebar button:has-text("绑定目录")').click();
    await page.locator('#sidebar .ouw-inline-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar details').count(), 1);
    assert.equal(await page.locator('#sidebar .ouw-nav-status details').count(), 0);
    assert.match(await page.locator('#sidebar .ouw-inline-status details code').textContent(), /BOT_BUSY/);

    // Recover via setView('projects') -> 0 <details>
    await page.evaluate(() => window.__uwFocused.setView('projects'));
    assert.equal(await page.locator('#sidebar details').count(), 0);

    // 4c: snapshot loaded, projectNavigationAction failure (with renderSidebar()) -> 1 visible <details> in .ouw-inline-status, cleared on handleScopeChange()
    await page.evaluate(() => {
      window.fixture.wsProjectNavQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: focused project nav' } }];
      window.__uwFocused.open({ type: 'BotInstanceRef', id: 'bot_1' });
    });
    await page.locator('#uw-focused-content button:has-text("在文件视角查看全部")').waitFor({ state: 'visible' });
    await page.locator('#uw-focused-content button:has-text("在文件视角查看全部")').click();
    await page.locator('#sidebar .ouw-inline-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar details').count(), 1);
    assert.equal(await page.locator('#sidebar .ouw-nav-status details').count(), 0);
    assert.equal(await page.locator('#uw-focused-content .ouw-command-status details').count(), 1);

    await page.evaluate(() => {
      window.fixture.scope = { spaceId: 'personal', scopeRevision: 2 };
      window.__uwFocused.handleScopeChange();
    });
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0 && document.querySelectorAll('#uw-focused-content details').length === 0);

    // 4d: refresh() failure after snapshot was loaded (sets snapshot = null) -> 1 visible <details> in .ouw-list-status.is-error, then refresh() recovers to 0
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: focused refresh lost snapshot' } }];
      return window.__uwFocused.refresh();
    });
    await page.locator('#sidebar .ouw-list-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar details').count(), 1);
    assert.equal(await page.locator('#sidebar .ouw-nav-status details').count(), 0);
    await page.evaluate(() => window.__uwFocused.refresh());
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0);

    // 4e: non-experiment focused mode (workspacePerspectiveExperiment: false where .ouw-sidebar-list is display:none!important) -> 1 visible <details> in .ouw-nav-status.is-error
    await page.evaluate(() => {
      const sidebar = document.querySelector('#sidebar');
      sidebar.dataset.workspacePerspectiveExperiment = 'false';
      window.fixture.focusedPrefs = {
        sidebarNavigationMode: 'focused',
        workspacePerspectiveExperiment: false,
        sidebarViews: ['bots', 'projects', 'files']
      };
      window.__uwFocused.syncSidebarPreferences();
      window.fixture.wsStateQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: non-experiment focused error' } }];
      return window.__uwFocused.refresh();
    });
    await page.locator('#sidebar .ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sidebar details').count(), 1);
    assert.equal(await page.locator('#sidebar .ouw-list-status details').count(), 0);
    assert.match(await page.locator('#sidebar .ouw-nav-status details code').textContent(), /BOT_BUSY/);
    await page.evaluate(() => window.__uwFocused.refresh());
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0);

    const measureSidebarErrorVisibility = () => page.evaluate(() => {
      const sidebar = document.querySelector('#sidebar');
      const isVisible = node => {
        if (!node || !node.isConnected) return false;
        for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
          if (cur.hidden) return false;
          const style = window.getComputedStyle(cur);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
        }
        return true;
      };
      const errorNodes = Array.from(sidebar.querySelectorAll('.ouw-nav-status.is-error, .ouw-inline-status.is-error, .ouw-list-status.is-error'));
      const detailNodes = Array.from(sidebar.querySelectorAll('details'));
      return {
        domErrorCount: errorNodes.length,
        visibleErrorCount: errorNodes.filter(isVisible).length,
        domDetailCount: detailNodes.length,
        visibleDetailCount: detailNodes.filter(isVisible).length,
        navVisible: isVisible(sidebar.querySelector('.ouw-nav-status.is-error')),
        inlineVisible: isVisible(sidebar.querySelector('.ouw-inline-status.is-error')),
        listVisible: isVisible(sidebar.querySelector('.ouw-list-status.is-error'))
      };
    });

    // 4f: loaded snapshot in focused + experiment mode across data-compact="true" <-> "false" / deleted
    await page.evaluate(async () => {
      const sidebar = document.querySelector('#sidebar');
      sidebar.dataset.workspacePerspectiveExperiment = 'true';
      delete sidebar.dataset.compact;
      window.fixture.focusedPrefs = {
        sidebarNavigationMode: 'focused',
        workspacePerspectiveExperiment: true,
        sidebarViews: ['bots', 'projects', 'files']
      };
      window.__uwFocused.syncSidebarPreferences();
      await window.__uwFocused.refresh();
      window.__uwFocused.setView('files');
      window.fixture.wsBindRootQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: compact dir A' } }];
    });
    await page.locator('#sidebar button:has-text("绑定目录")').click();
    await page.locator('#sidebar .ouw-inline-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    let vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: false, inlineVisible: true, listVisible: false });

    // Direction A: collapse after error -> moves to .ouw-nav-status.is-error
    await page.evaluate(() => { document.querySelector('#sidebar').dataset.compact = 'true'; });
    await page.locator('#sidebar .ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: true, inlineVisible: false, listVisible: false });

    // Re-expand -> moves back to .ouw-inline-status.is-error
    await page.evaluate(() => { document.querySelector('#sidebar').dataset.compact = 'false'; });
    await page.locator('#sidebar .ouw-inline-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: false, inlineVisible: true, listVisible: false });

    // Recover after transition -> 0 errors and 0 details
    await page.evaluate(() => window.__uwFocused.setView('projects'));
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 0, visibleErrorCount: 0, domDetailCount: 0, visibleDetailCount: 0, navVisible: false, inlineVisible: false, listVisible: false });

    // Direction B (loaded snapshot): error while data-compact="true" (from center pane while sidebar is compact) -> expand (delete data-compact) -> recover
    await page.evaluate(() => {
      window.__uwFocused.setView('files');
      document.querySelector('#sidebar').dataset.compact = 'true';
      window.fixture.wsProjectNavQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: compact dir B' } }];
      window.__uwFocused.open({ type: 'BotInstanceRef', id: 'bot_1' });
    });
    await page.locator('#uw-focused-content button:has-text("在文件视角查看全部")').waitFor({ state: 'visible' });
    await page.locator('#uw-focused-content button:has-text("在文件视角查看全部")').click();
    await page.locator('#sidebar .ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: true, inlineVisible: false, listVisible: false });

    await page.evaluate(() => { delete document.querySelector('#sidebar').dataset.compact; });
    await page.locator('#sidebar .ouw-inline-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: false, inlineVisible: true, listVisible: false });

    await page.evaluate(() => {
      window.fixture.scope = { spaceId: 'personal', scopeRevision: 3 };
      window.__uwFocused.handleScopeChange();
    });
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0 && document.querySelectorAll('#uw-focused-content details').length === 0);
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 0, visibleErrorCount: 0, domDetailCount: 0, visibleDetailCount: 0, navVisible: false, inlineVisible: false, listVisible: false });

    // 4g: !snapshot in focused + experiment mode across data-compact="true" <-> "false"
    // Direction A (!snapshot): error while expanded -> collapse data-compact="true" -> recover
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: !snapshot expanded' } }];
      return window.__uwFocused.refresh();
    });
    await page.locator('#sidebar .ouw-list-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: false, inlineVisible: false, listVisible: true });

    await page.evaluate(() => { document.querySelector('#sidebar').dataset.compact = 'true'; });
    await page.locator('#sidebar .ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: true, inlineVisible: false, listVisible: false });

    await page.evaluate(() => window.__uwFocused.refresh());
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0);
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 0, visibleErrorCount: 0, domDetailCount: 0, visibleDetailCount: 0, navVisible: false, inlineVisible: false, listVisible: false });

    // Direction B (!snapshot): error while data-compact="true" -> expand data-compact="false" -> recover
    await page.evaluate(() => {
      document.querySelector('#sidebar').dataset.compact = 'true';
      window.fixture.wsStateQueue = [{ resolve: { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: !snapshot compact' } }];
      return window.__uwFocused.refresh();
    });
    await page.locator('#sidebar .ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: true, inlineVisible: false, listVisible: false });

    await page.evaluate(() => { document.querySelector('#sidebar').dataset.compact = 'false'; });
    await page.locator('#sidebar .ouw-list-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 1, visibleErrorCount: 1, domDetailCount: 1, visibleDetailCount: 1, navVisible: false, inlineVisible: false, listVisible: true });

    await page.evaluate(() => window.__uwFocused.refresh());
    await page.waitForFunction(() => document.querySelectorAll('#sidebar details').length === 0);
    vis = await measureSidebarErrorVisibility();
    assert.deepEqual(vis, { domErrorCount: 0, visibleErrorCount: 0, domDetailCount: 0, visibleDetailCount: 0, navVisible: false, inlineVisible: false, listVisible: false });

    assert.deepEqual(errors, []);
    console.log('PASS: DiscoveryDialog & Workspace error <details> lifecycle E2E verified');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
