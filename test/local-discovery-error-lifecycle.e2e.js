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
        wsStateQueue: []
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
            projects: [],
            roots: [],
            bots: [],
            tasks: [],
            threads: [],
            preferences: { navigationView: 'projects' }
          };
        },
        async unifiedWorkspaceCommand(req) {
          if (req && req.action === 'savePreferences') {
            return { ok: true, spaceId: req.spaceId, scopeRevision: req.scopeRevision };
          }
          return { ok: false, code: 'BOT_BUSY', message: 'BOT_BUSY: task active' };
        },
        async unifiedWorkspaceDetail(req) {
          return {
            ok: true,
            spaceId: req.spaceId,
            scopeRevision: req.scopeRevision,
            entity: { type: 'Project', id: 'proj_1', name: 'Demo' },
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

    // Open Project page, trigger a real command failure into .ouw-command-status, then close() -> must clear details & hide status
    await page.evaluate(() => window.__uw.open({ type: 'Project', id: 'proj_1' }));
    await page.locator('.ouw-content-header').waitFor({ state: 'visible' });
    await page.evaluate(() => window.__uw.open({ type: 'RootBinding', id: 'root_missing' }));
    await page.locator('.ouw-page-actions button, .ouw-content-header').first().waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const cmdStatus = document.querySelector('.ouw-command-status');
      cmdStatus.hidden = false;
      const details = document.createElement('details');
      details.className = 'ouw-error-details';
      details.open = true;
      cmdStatus.appendChild(details);
      window.__uw.close();
    });
    assert.equal(await page.locator('.ouw-command-status details').count(), 0);
    assert.equal(await page.locator('.ouw-command-status').evaluate(n => n.hidden), true);

    // Trigger navStatus error again, then switch view via setView('files') -> must clear navStatus & details
    await page.evaluate(() => {
      window.fixture.wsStateQueue = [{ reject: new Error("Error invoking remote method 'uw:state': Error: ECONNREFUSED") }];
      return window.__uw.refresh();
    });
    await page.locator('.ouw-nav-status.is-error details.ouw-error-details').waitFor({ state: 'visible' });
    await page.evaluate(() => window.__uw.setView('files'));
    assert.equal(await page.locator('.ouw-nav-status details').count(), 0);
    assert.equal(await page.locator('.ouw-nav-status').evaluate(n => n.hidden), true);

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
