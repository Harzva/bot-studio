'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const jsPath = path.join(root, 'renderer/openbot-project-watch.js');
const cssPath = path.join(root, 'renderer/openbot-project-watch.css');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = path.resolve(process.env.OPENBOT_PROJECT_WATCH_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-watch-ui-')));
fs.mkdirSync(evidence, { recursive: true });
const reportPath = path.join(evidence, 'project-watch-ui.json');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const report = { ok: false, evidenceType: 'isolated-chromium-fixture', sourceHashes: {
  js: sha256(jsPath), css: sha256(cssPath), collaborationCss: sha256(path.join(root, 'renderer/openbot-project-collaboration.css')),
  appearanceCss: sha256(path.join(root, 'renderer/openbot-macos.css')), darkThemeCss: sha256(path.join(root, 'renderer/openbot-dark-theme.css')),
  test: sha256(__filename)
}, checks: [], screenshots: [], errors: [], startedAt: new Date().toISOString() };
const check = (name, evidenceValue) => report.checks.push({ name, evidence: evidenceValue });
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

async function main() {
  assert(fs.existsSync(chromePath), 'configured Google Chrome executable is required for isolated UI test');
  const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 880 }, colorScheme: 'light', locale: 'zh-CN' });
    page.on('pageerror', error => report.errors.push({ type: 'pageerror', message: error.message }));
    await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Project watch UI fixture</title></head><body><main id="mount"></main></body></html>');
    await page.addStyleTag({ content: fs.readFileSync(cssPath, 'utf8') });
    await page.addStyleTag({ content: `
      *{box-sizing:border-box}html,body{margin:0;min-height:100%;font:14px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;color:#222226;background:#fff}
      #mount{--bg:#fff;--bg-side:#f5f5f7;--bg-panel:#fafafa;--bg-hover:#e9e9ed;--bg-active:#e0e6ee;--border:#d3d3d9;--border-soft:#e0e0e5;--text:#222226;--text-2:#51515a;--text-3:#686871;--accent:#0866d5;--accent-soft:#e7effb;--accent-ink:#fff;--danger:#bd332c;--ok:#237344;--mac-control:#fff;--mac-action:#0866d5;--radius-ctl:7px;max-width:760px;margin:40px auto;padding:20px 28px;background:#fff;box-shadow:0 12px 42px rgba(25,35,50,.12);border-radius:12px}
      button,input,select,textarea{font-family:inherit}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline-offset:2px}
    ` });
    await page.addScriptTag({ path: jsPath });
    await page.evaluate(() => {
      const task = (id, goal, owner) => ({ id, goal, status: 'ready', revision: 4, ownerBotRef: { type: 'BotInstanceRef', id: owner } });
      const bots = [
        { botId: 'lead', name: 'Supervisor Bot', botRef: { type: 'BotInstanceRef', id: 'ref-lead' }, available: true, supervisorEligible: true },
        { botId: 'dev', name: '开发 Bot', botRef: { type: 'BotInstanceRef', id: 'ref-dev' }, available: true, supervisorEligible: false },
        { botId: 'qa', name: '测试 Bot', botRef: { type: 'BotInstanceRef', id: 'ref-qa' }, available: true, supervisorEligible: false }
      ];
      const tasks = [task('task-one', '整理首屏交付', 'ref-lead'), task('task-two', '核对关键流程', 'ref-dev')];
      const fixture = { watch: null, calls: [], listeners: new Set(), failCreateOnce: false, failStateOnce: false, delayNextRead: false, delayedReadResolve: null, nextRevision: 1, spaceId: 'space-one', scopeRevision: 31 };
      const clone = value => value == null ? value : structuredClone(value);
      const emit = event => [...fixture.listeners].forEach(listener => listener(event));
      const stateValue = projectId => ({ watch: fixture.watch && fixture.watch.projectId === projectId ? clone(fixture.watch) : null, watches: fixture.watch ? [clone(fixture.watch)] : [], bots: clone(bots), tasks: clone(tasks), rootBudget: { modelRequests: 32, toolCalls: 64 } });
      const bridge = {
        async projectWatchState(input) {
          fixture.calls.push({ type: 'state', input: clone(input) });
          if (fixture.failStateOnce) { fixture.failStateOnce = false; return { ok: false, code: 'SIMULATED_OFFLINE', message: 'Read temporarily unavailable.' }; }
          if (fixture.delayNextRead) {
            fixture.delayNextRead = false;
            const value = stateValue(input.projectId);
            return new Promise(resolve => { fixture.delayedReadResolve = () => resolve({ ok: true, value }); });
          }
          return { ok: true, value: stateValue(input.projectId) };
        },
        async projectWatchCommand(input) {
          fixture.calls.push({ type: 'command', input: clone(input) });
          if (input.action === 'create' && fixture.failCreateOnce) {
            fixture.failCreateOnce = false;
            return { ok: false, code: 'SIMULATED_OFFLINE', message: 'Temporary host error.' };
          }
          const revision = fixture.nextRevision++;
          if (input.action === 'create') fixture.watch = { id: 'opaque-watch-secret', watchId: 'opaque-watch-secret', projectId: input.projectId, supervisorBotId: input.supervisorBotId, objective: input.objective, criteria: input.criteria, mode: input.mode, steps: input.taskIds.map(taskId => ({ taskId })), allowedBotIds: input.memberBotIds, rootBudget: input.rootBudget, budget: { modelRequests: 0, toolCalls: 0, rootLimits: input.rootBudget || { modelRequests: 0, toolCalls: 0 } }, expiresAt: input.expiresAt, restartAllowed: input.restartAllowed, status: 'active', phase: input.mode === 'advance' ? 'advancing' : 'observing', revision, actions: {} };
          else if (fixture.watch) {
            fixture.watch = { ...fixture.watch, status: input.action === 'pause' ? 'paused' : input.action === 'stop' ? 'stopped' : 'active', phase: input.action === 'pause' ? 'paused' : input.action === 'stop' ? 'stopped' : 'observing', revision };
          }
          return { ok: true, value: clone(fixture.watch) };
        },
        onProjectWatchChanged(listener) { fixture.listeners.add(listener); return () => fixture.listeners.delete(listener); },
        onProjectWatchOpen() { return () => {}; }
      };
      window.__watchFixture = fixture;
      window.__watchBridge = bridge;
      window.__watchMount = document.getElementById('mount');
      window.__watch = window.OpenBotProjectWatch.create({ bridge, getScope: () => ({ spaceId: fixture.spaceId, scopeRevision: fixture.scopeRevision }), onOpenProjectWatch: () => {} });
      window.__watch.mount(window.__watchMount, { projectId: 'project-one', projectName: '官网改版', bots, tasks });
      window.__watchEmit = emit;
    });

    await page.locator('.pw-summary-copy strong').waitFor();
    await page.evaluate(() => { window.__watchFixture.failStateOnce = true; window.__watch.refresh(); });
    await page.locator('[data-pw-focus="retry-watch-state"]').waitFor();
    assert.equal(await page.locator('[data-pw-focus="open-watch-form"]').isDisabled(), true, 'an unreadable state must not be treated as an empty watch list');
    await page.locator('[data-pw-focus="retry-watch-state"]').click();
    await page.locator('[data-pw-focus="open-watch-form"]').waitFor();
    check('state-read-failure-does-not-pretend-watch-is-off', { startDisabled: true, retryVisible: true });
    await page.evaluate(() => window.__watch.mount(window.__watchMount, {
      projectId: 'project-one', projectName: '官网改版',
      bots: [{ id: 'ref-lead', nativeBotId: 'lead', name: 'Supervisor Bot' }],
      tasks: [{ id: 'task-one', goal: '整理首屏交付', status: 'notStarted' }]
    }));
    await page.locator('[data-pw-focus="open-watch-form"]').click();
    await page.locator('[data-pw-focus="supervisorBotId"]').waitFor();
    assert.equal(await page.locator('[data-pw-focus="supervisorBotId"] option').count(), 2, 'host supervisor eligibility must survive collaboration-pane remount');
    assert.equal(await page.locator('[data-pw-focus="mode-advance"]').isDisabled(), false, 'host executable task options must survive collaboration-pane remount');
    const observeSubmit = page.locator('[data-pw-focus="start-project-watch"]');
    const observeObjective = page.locator('[data-pw-focus="objective"]');
    assert.equal(await observeSubmit.isDisabled(), true, 'observe mode starts disabled until a Supervisor and objective are present');
    await page.evaluate(() => { window.__observeObjectiveNode = document.querySelector('[data-pw-focus="objective"]'); });
    await observeObjective.fill('持续核对首屏交付与关键流程');
    assert.equal(await observeSubmit.isDisabled(), false, 'typing a valid observe objective enables its submit action immediately');
    assert.equal(await observeObjective.evaluate(node => document.activeElement === node), true, 'updating submit availability must preserve input focus');
    assert.equal(await page.evaluate(() => document.querySelector('[data-pw-focus="objective"]') === window.__observeObjectiveNode), true, 'input updates must not replace the active field during IME composition');
    check('observe-submit-enables-in-place-after-objective-input', {
      enabledImmediately: !(await observeSubmit.isDisabled()),
      focused: await observeObjective.evaluate(node => document.activeElement === node),
      sameInputNode: await page.evaluate(() => document.querySelector('[data-pw-focus="objective"]') === window.__observeObjectiveNode)
    });
    check('host-options-survive-project-pane-remount', { supervisorOptions: await page.locator('[data-pw-focus="supervisorBotId"] option').allTextContents(), advanceEnabled: true });
    await page.locator('[data-pw-focus="mode-advance"]').check();
    await page.locator('[data-pw-focus="task-task-one"]').check();
    await page.locator('[data-pw-focus="task-task-two"]').check();
    await page.locator('[data-pw-focus="member-qa"]').check();
    await page.locator('[data-pw-focus="step-up-task-two"]').click();
    assert.deepEqual(await page.locator('.pw-step-title').allTextContents(), ['核对关键流程', '整理首屏交付']);
    await page.locator('[data-pw-focus="modelRequests"]').fill('5');
    await page.locator('[data-pw-focus="toolCalls"]').fill('9');
    await page.locator('.pw-advanced summary').click();
    assert((await page.locator('.pw-advanced').innerText()).includes('仅在 Bot Studio 运行时持续检查'));
    check('runtime-and-restart-boundary-is-stated', await page.locator('.pw-advanced').innerText());
    const formShot = path.join(evidence, 'project-watch-advance-form.png');
    await page.screenshot({ path: formShot, fullPage: true, animations: 'disabled' });
    report.screenshots.push(formShot);

    const beforeCreate = Date.now();
    await page.locator('[data-pw-focus="start-project-watch"]').click();
    await page.getByText('正在按计划推进', { exact: false }).waitFor();
    const create = await page.evaluate(() => window.__watchFixture.calls.find(call => call.type === 'command' && call.input.action === 'create').input);
    assert.equal(create.spaceId, 'space-one');
    assert.equal(create.scopeRevision, 31);
    assert.equal(create.projectId, 'project-one');
    assert.equal(create.supervisorBotId, 'lead');
    assert.equal(create.mode, 'advance');
    assert.deepEqual(create.taskIds, ['task-two', 'task-one']);
    assert.deepEqual(create.memberBotIds, ['qa']);
    assert.deepEqual(create.rootBudget, { modelRequests: 5, toolCalls: 9 });
    assert.equal(create.intervalMs, 30 * 60 * 1000);
    assert(create.expiresAt >= beforeCreate + 6.99 * 86400000 && create.expiresAt <= Date.now() + 7.01 * 86400000, 'default watch duration should be seven days');
    for (const field of ['grantRef', 'grantRevision', 'permissionRevision', 'ownerHostId', 'approvedPlanRevision', 'allowedBotIds']) assert.equal(Object.hasOwn(create, field), false, `${field} is host-owned and must not be submitted by the UI`);
    check('advance-create-submits-scoped-minimal-authorization', { projectId: create.projectId, supervisorBotId: create.supervisorBotId, taskIds: create.taskIds, memberBotIds: create.memberBotIds, intervalMs: create.intervalMs, rootBudget: create.rootBudget });

    assert.equal(await page.locator('.pw-root').getAttribute('data-pw-watch-id'), 'opaque-watch-secret');
    assert.equal((await page.locator('.pw-root').innerText()).includes('opaque-watch-secret'), false, 'watch identifier must not be visible');
    assert.equal(await page.locator('[data-pw-focus="pause-watch"]').count(), 1);
    await page.locator('[data-pw-focus="pause-watch"]').click();
    await page.locator('[data-pw-focus="resume-watch"]').waitFor();
    const pause = await page.evaluate(() => window.__watchFixture.calls.find(call => call.type === 'command' && call.input.action === 'pause').input);
    assert.equal(pause.expectedRevision, 1);
    await page.locator('[data-pw-focus="resume-watch"]').click();
    await page.locator('[data-pw-focus="pause-watch"]').waitFor();
    const resume = await page.evaluate(() => window.__watchFixture.calls.find(call => call.type === 'command' && call.input.action === 'resume').input);
    assert.equal(resume.expectedRevision, 2);
    await page.locator('[data-pw-focus="stop-watch"]').click();
    await page.locator('[data-pw-focus="open-new-watch-form"]').waitFor();
    check('pause-resume-stop-remain-directly-accessible', { pauseRevision: pause.expectedRevision, resumeRevision: resume.expectedRevision, stopped: await page.locator('.pw-summary-copy strong').textContent() });

    await page.locator('[data-pw-focus="open-new-watch-form"]').click();
    await page.locator('[data-pw-focus="open-new-watch-form"]').waitFor({ state: 'detached' });
    await page.locator('[data-pw-focus="mode-observe"]').check();
    await page.locator('[data-pw-focus="objective"]').fill('失败后保留的目标');
    await page.locator('[data-pw-focus="cancel-watch-form"]').click();
    await page.locator('[data-pw-focus="objective"]').waitFor({ state: 'detached' });
    await page.locator('[data-pw-focus="open-new-watch-form"]').click();
    assert.equal(await page.locator('[data-pw-focus="objective"]').inputValue(), '失败后保留的目标', 'closing and reopening the single form must preserve its draft');
    assert.equal(await page.locator('[data-pw-focus="mode-observe"]').isChecked(), true);
    await page.locator('[data-pw-focus="open-new-watch-form"]').waitFor({ state: 'detached' });
    check('terminal-watch-form-has-single-entry-and-restores-draft', {
      duplicateStartActionWhileFormOpen: false,
      objectiveRestoredAfterCancel: await page.locator('[data-pw-focus="objective"]').inputValue(),
      modeRestoredAfterCancel: await page.locator('[data-pw-focus="mode-observe"]').isChecked()
    });
    await page.evaluate(() => { window.__watchFixture.failCreateOnce = true; });
    await page.locator('[data-pw-focus="start-project-watch"]').click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('[data-pw-focus="objective"]').inputValue(), '失败后保留的目标');
    assert.equal(await page.locator('[data-pw-focus="mode-observe"]').isChecked(), true);
    assert.equal(await page.locator('[data-pw-focus="open-new-watch-form"]').count(), 0, 'the duplicate restart action stays absent after a failed create');
    check('failed-create-preserves-input', { objective: await page.locator('[data-pw-focus="objective"]').inputValue(), alert: await page.getByRole('alert').textContent() });
    const retryShot = path.join(evidence, 'project-watch-error-preserves-input.png');
    await page.screenshot({ path: retryShot, fullPage: true, animations: 'disabled' });
    report.screenshots.push(retryShot);

    await page.locator('[data-pw-focus="start-project-watch"]').click();
    await page.getByText('正在关注并提醒', { exact: false }).waitFor();
    await page.evaluate(() => {
      window.__watchFixture.watch = { ...window.__watchFixture.watch, status: 'needs_user', phase: 'needs_user', revision: 9, decision: { message: '需要人工复核验收结果。' } };
      window.__watchEmit({ spaceId: 'space-one', projectId: 'project-one', watchId: 'opaque-watch-secret', revision: 9 });
    });
    await page.getByText('需要人工复核验收结果。', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-pw-focus="stop-watch"]').count(), 1);
    assert.equal(await page.locator('[data-pw-focus="resolve-watch"]').count(), 1);
    check('changed-event-refreshes-decision-and-keeps-stop', { decision: await page.locator('.pw-decision').textContent(), stopVisible: true });
    const statusShot = path.join(evidence, 'project-watch-needs-user-status.png');
    await page.screenshot({ path: statusShot, fullPage: true, animations: 'disabled' });
    report.screenshots.push(statusShot);

    await page.evaluate(() => {
      window.__watchFixture.delayNextRead = true;
      window.__watchRefreshPromise = window.__watch.refresh();
    });
    await page.evaluate(() => {
      window.__watchFixture.spaceId = 'space-two';
      window.__watchFixture.scopeRevision = 32;
      window.__watch.mount(window.__watchMount, { projectId: 'project-two', projectName: '其他工程', bots: [], tasks: [] });
    });
    await page.locator('.pw-summary-copy strong').waitFor();
    await page.evaluate(() => window.__watchFixture.delayedReadResolve());
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.pw-decision').count(), 0, 'a late reply for the previous project must not cross into the new scope');
    assert.equal(await page.locator('.pw-root').getAttribute('data-pw-space-id'), 'space-two');
    assert.equal(await page.locator('.pw-root').getAttribute('data-pw-project-id'), 'project-two');
    check('late-state-reply-cannot-cross-project-scope', { currentSpaceId: 'space-two', currentProjectId: 'project-two', staleDecisionDisplayed: false });

    await page.evaluate(() => {
      document.documentElement.lang = 'en';
      document.body.innerHTML = `
        <div id="application-fixture">
          <aside id="sidebar-fixture"></aside>
          <div class="work-body">
            <section id="chat-panel">
              <button id="entry-fixture" type="button">Back to projects</button>
              <div id="project-collaboration-engineering">
                <main class="opc-engineering" id="engineering-fixture">
                  <header class="opc-header">
                    <div class="opc-title-block">
                      <h1>Project collaboration</h1>
                      <p>Projects, task owners, and original conversations come from the current host workspace.</p>
                    </div>
                    <div class="opc-toolbar-controls">
                      <label>Project<select class="opc-control"><option>官网改版 — Public navigation accessibility, release-readiness, and localization review</option></select></label>
                      <label>Current chat BOT<select class="opc-control"><option>Supervisor Bot</option></select></label>
                      <button type="button" class="opc-button">Refresh</button>
                      <button type="button" class="opc-link-button">Turn off collaboration</button>
                    </div>
                  </header>
                  <section class="opc-disabled-state" id="disabled-fixture">
                    <h2>Project collaboration</h2>
                    <p>Read authorized projects, tasks, and original conversations in the current space. Enabling does not dispatch work.</p>
                    <button class="opc-button opc-primary" type="button">Enable project collaboration</button>
                  </section>
                </main>
              </div>
            </section>
          </div>
        </div>`;
    });
    await page.addStyleTag({ content: fs.readFileSync(path.join(root, 'renderer/openbot-macos.css'), 'utf8') });
    await page.addStyleTag({ content: fs.readFileSync(path.join(root, 'renderer/openbot-dark-theme.css'), 'utf8') });
    await page.addStyleTag({ content: fs.readFileSync(path.join(root, 'renderer/openbot-project-collaboration.css'), 'utf8') });
    await page.addStyleTag({ content: '#application-fixture{display:flex;width:100vw;height:100vh}#sidebar-fixture{flex:0 0 220px}.work-body{flex:1;display:flex;min-height:0}#chat-panel{flex:1;display:flex;flex-direction:column;min-width:0}' });
    const headerEvidence = [];
    const nativeMountEvidence = [];
    for (const width of [980, 1440]) {
      await page.setViewportSize({ width, height: 720 });
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        const geometry = await page.locator('#engineering-fixture').evaluate(node => {
          const mount = node.parentElement;
          const mountRect = mount.getBoundingClientRect();
          const rootRect = node.getBoundingClientRect();
          const disabled = node.querySelector('.opc-disabled-state');
          const disabledRect = disabled.getBoundingClientRect();
          const enable = disabled.querySelector('button');
          const enableRect = enable.getBoundingClientRect();
          const title = node.querySelector('.opc-title-block').getBoundingClientRect();
          const titleCopy = node.querySelector('.opc-title-block p');
          const titleRange = document.createRange();
          titleRange.selectNodeContents(titleCopy);
          const titleLines = Array.from(titleRange.getClientRects());
          const controls = node.querySelector('.opc-toolbar-controls');
          const toolbar = controls.getBoundingClientRect();
          const projectControl = controls.querySelector('label .opc-control');
          const projectControlRect = projectControl.getBoundingClientRect();
          const header = node.querySelector('.opc-header');
          const headerRect = header.getBoundingClientRect();
          const bodyRect = disabled.getBoundingClientRect();
          const toolbarChildren = Array.from(controls.children).map(child => {
            const rect = child.getBoundingClientRect();
            return { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
          });
          return {
            mount: { width: Math.round(mountRect.width), display: getComputedStyle(mount).display, flexDirection: getComputedStyle(mount).flexDirection },
            root: { width: Math.round(rootRect.width), flexGrow: getComputedStyle(node).flexGrow },
            disabled: { display: getComputedStyle(disabled).display, width: Math.round(disabledRect.width), height: Math.round(disabledRect.height), buttonWidth: Math.round(enableRect.width), buttonHeight: Math.round(enableRect.height) },
            containerWidth: Math.round(node.getBoundingClientRect().width),
            containerType: getComputedStyle(node).containerType,
            headerDirection: getComputedStyle(header).flexDirection,
            header: { top: Math.round(headerRect.top), bottom: Math.round(headerRect.bottom), height: Math.round(headerRect.height), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth,
              childrenWithin: Array.from(header.children).every(child => { const rect = child.getBoundingClientRect(); return rect.left >= headerRect.left - 1 && rect.right <= headerRect.right + 1 && rect.top >= headerRect.top - 1 && rect.bottom <= headerRect.bottom + 1; }) },
            body: { top: Math.round(bodyRect.top), bottom: Math.round(bodyRect.bottom) },
            title: { left: Math.round(title.left), right: Math.round(title.right), top: Math.round(title.top), bottom: Math.round(title.bottom) },
            titleLineRects: titleLines.map(rect => ({ left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom) })),
            projectControl: { left: Math.round(projectControlRect.left), right: Math.round(projectControlRect.right), width: Math.round(projectControlRect.width) },
            titleTextOverlapsToolbar: titleLines.some(rect => rect.left < toolbar.right && rect.right > toolbar.left && rect.top < toolbar.bottom && rect.bottom > toolbar.top),
            projectControlOverlapsTitle: projectControlRect.left < title.right && projectControlRect.right > title.left && projectControlRect.top < title.bottom && projectControlRect.bottom > title.top,
            toolbar: { left: Math.round(toolbar.left), right: Math.round(toolbar.right), top: Math.round(toolbar.top), bottom: Math.round(toolbar.bottom), clientWidth: controls.clientWidth, scrollWidth: controls.scrollWidth },
            childrenWithinToolbar: Array.from(controls.children).every(child => {
              const rect = child.getBoundingClientRect();
              return rect.left >= toolbar.left - 1 && rect.right <= toolbar.right + 1;
            })
          };
        });
        headerEvidence.push({ width, theme, geometry });
        report.headerEvidence = headerEvidence;
        assert.equal(geometry.mount.display, 'flex', 'the component uses the native collaboration mount');
        assert.equal(geometry.mount.flexDirection, 'row', 'the native mount keeps its default row direction');
        assert(geometry.mount.width > 0 && geometry.root.width > 0, 'inline-size containment must not collapse the sole root flex item');
        assert.equal(geometry.root.flexGrow, '1', 'the engineering root fills the native mount');
        assert(geometry.disabled.width > 0 && geometry.disabled.height > 0 && geometry.disabled.buttonWidth > 0 && geometry.disabled.buttonHeight > 0, 'the disabled entry and enable action remain visible in the native flex mount');
        nativeMountEvidence.push({ width, theme, mount: geometry.mount, root: geometry.root, disabled: geometry.disabled });
        assert.equal(geometry.containerType, 'inline-size');
        assert.equal(geometry.header.childrenWithin, true, 'the header must contain its complete title and toolbar rows');
        assert(geometry.header.scrollWidth <= geometry.header.clientWidth + 1, 'header content must not create horizontal overflow');
        assert(geometry.body.top >= geometry.header.bottom - 1, 'the engineering body must begin after the full header height');
        assert.equal(geometry.childrenWithinToolbar, true, 'toolbar controls must stay within the available container width');
        assert(geometry.toolbar.scrollWidth <= geometry.toolbar.clientWidth + 1, 'toolbar must not overflow horizontally');
        assert(geometry.projectControl.width > 0, 'the project selector must remain usable after any responsive adjustment');
        assert.equal(geometry.titleTextOverlapsToolbar, false, 'long project content must never overlap the title copy');
        assert.equal(geometry.projectControlOverlapsTitle, false, 'the project selector itself must not intrude into the title block');
        if (width <= 980) {
          assert.equal(geometry.headerDirection, 'column', 'the narrow engineering container stacks title and controls');
          assert(geometry.title.bottom <= geometry.toolbar.top, 'title and toolbar must not overlap at 980');
        } else {
          assert(geometry.title.bottom <= geometry.toolbar.top || geometry.toolbar.bottom <= geometry.title.top || geometry.title.right <= geometry.toolbar.left || geometry.toolbar.right <= geometry.title.left,
            'long project content must wrap when its actual content no longer fits on the same row');
        }
        const screenshot = path.join(evidence, `engineering-header-${theme}-${width}.png`);
        await page.screenshot({ path: screenshot, animations: 'disabled' });
        report.screenshots.push(screenshot);
      }
    }
    check('engineering-header-wraps-by-container-width-without-collisions', headerEvidence);
    check('engineering-root-fills-native-row-mount-and-disabled-entry-stays-visible', nativeMountEvidence);

    assert.equal(report.errors.length, 0, 'browser fixture reported a page error');
    report.ok = true;
    report.finishedAt = new Date().toISOString();
    report.outputPath = reportPath;
    writeReport();
    process.stdout.write(JSON.stringify({ ok: true, checks: report.checks, screenshots: report.screenshots, reportPath }, null, 2) + '\n');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  report.errors.push({ type: error.name, message: error.message, stack: error.stack });
  report.finishedAt = new Date().toISOString();
  report.outputPath = reportPath;
  writeReport();
  process.stderr.write(error.stack + '\n');
  process.exitCode = 1;
});
