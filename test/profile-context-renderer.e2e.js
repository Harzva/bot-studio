'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

const renderer = path.resolve(__dirname, '../renderer');
const chrome = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence = process.env.OPENBOT_UI_EVIDENCE;

async function run() {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 980, height: 750 }, colorScheme: 'dark' });
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => route.abort());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<main style="display:grid;grid-template-columns:210px minmax(0,1fr) 240px;height:100vh"><aside id="navigation"></aside><section id="content"></section><aside id="bot-right-pane"><section id="bot-associations-panel" data-mode="sessions"></section></aside></main><button id="import">Import result</button><button id="vault">Vault</button>');
    for (const name of ['openbot-macos.css', 'openbot-quiet-ui.css', 'openbot-dark-theme.css', 'openbot-unified-workspace.css', 'openbot-thread-workbench.css', 'openbot-session-execution.css']) {
      await page.addStyleTag({ path: path.join(renderer, name) });
    }
    await page.addStyleTag({ content: 'body { margin:0; font:14px system-ui,sans-serif; color:var(--text); background:var(--bg); }' });
    for (const name of ['openbot-brand.js', 'openbot-icons.js', 'openbot-session-execution-view.js', 'openbot-local-discovery.js', 'openbot-unified-workspace.js']) {
      await page.addScriptTag({ path: path.join(renderer, name) });
    }
    await page.evaluate(async () => {
      window.OpenBotI18n = { t: (_zh, en) => en };
      const owner = { type: 'BotInstanceRef', id: 'instance-owner', botId: 'role-owner', name: 'Release owner' };
      const project = { type: 'Project', id: 'project-a', name: 'Release repo' };
      const other = { ...project, id: 'project-b', name: 'Other repo' };
      const root = (id, name, status = 'online') => ({ type: 'RootBinding', id, name, status, canonicalPath: `/fixture/${name}`, hostId: 'local' });
      const first = root('root-a', 'release-main');
      const second = root('root-b', 'release-fix');
      const offline = root('root-offline', 'release-offline', 'offline');
      const task = { type: 'WorkTask', id: 'original-task', goal: 'Prepare release', primaryProjectId: project.id, ownerBotRef: owner, status: 'ready' };
      const thread = (id, title, rootId) => ({ type: 'Thread', id, title, kind: 'task', primaryProjectId: project.id, rootId, botRef: owner, messageSourceRef: { sourceType: 'unified-thread', nativeId: id, storeId: 'personal' } });
      const original = { ...thread('original-thread', 'Original task', first.id), primaryTaskId: task.id };
      const child = thread('child-thread', 'Review work', second.id);
      const resume = { ...thread('source-codex', 'Original implementation', first.id), nativeContinuation: { sourceId: 'codex-source-fixture', mode: 'resume' } };
      const excerpt = { ...thread('source-kimi', 'Observed review', second.id), historyHandoff: { sourceRuntime: 'kimi', status: 'ready' } };
      const unlinked = { ...excerpt, id: 'source-unlinked', title: 'Discovered but unlinked' };
      const confirmed = { type: 'Run', id: 'run-a', threadId: original.id, projectRef: project, rootId: first.id, hostId: 'local', adapterId: 'codex', status: 'running', activeHere: true, dispatchStatus: 'confirmed', createdRevision: 3 };
      const unverified = { ...confirmed, id: 'run-old', activeHere: false, createdRevision: 1 };
      const preparing = { ...confirmed, id: 'run-preparing', dispatchStatus: 'unknown', createdRevision: 2 };
      const returned = { ...confirmed, id: 'run-child', threadId: child.id, rootId: second.id, status: 'done', activeHere: false, returnStatus: 'returned', returnThreadId: original.id };
      const projectLink = { predicate: 'bot_owns_project', subjectRef: owner, objectRef: project, objectLabel: project.name };
      const sessionLink = item => ({ predicate: 'bot_participates_thread', subjectRef: owner, objectRef: item, evidence: { kind: 'profile-project-association', projectId: project.id, rootId: item.rootId } });
      const choice = (id, projectId, rootId, label) => ({ id, projectId, rootId, label, sourceRuntime: 'kimi' });
      const choices = [choice('excerpt-a', project.id, first.id, 'Main notes'), choice(excerpt.id, project.id, second.id, 'Fix notes'), choice('other-project', other.id, second.id, 'Unrelated notes')];
      const allRoots = [first, second, offline];
      const threads = [original, child, resume, excerpt];
      const runs = [confirmed, unverified, preparing];
      const navigation = { projectRoots: { [project.id]: [first.id, second.id] }, botProjects: { [owner.id]: [project.id] } };
      const reply = (request, body) => ({ ok: true, spaceId: request.spaceId, scopeRevision: request.scopeRevision, ...body });
      window.fixture = { scope: { spaceId: 'personal', scopeRevision: 9 }, writes: [], held: false };
      window.holdNextBotDetail = () => {
        let release;
        window.fixture.pending = new Promise(resolve => { release = resolve; });
        window.fixture.release = release;
      };
      const bridge = window.grokbot = {
        unifiedWorkspaceState: async request => reply(request, { revision: 1, bots: [owner], projects: [project, other], roots: allRoots, tasks: [task], threads, navigation, pendingOperations: [] }),
        unifiedWorkspaceDetail: async request => {
          const { ref } = request;
          if (ref.type === 'BotInstanceRef') {
            const wait = window.fixture.pending;
            if (wait) { window.fixture.held = true; window.fixture.pending = null; await wait; }
            return reply(request, { entity: owner, threads, runs, relations: [projectLink, sessionLink(resume), sessionLink(excerpt)],
              profileRootLinks: [{ projectId: project.id, rootId: first.id, hostId: 'local', label: first.name }], profileHistoryChoices: choices });
          }
          if (ref.type === 'Project') return reply(request, { entity: project, threads: [resume, excerpt, unlinked], roots: allRoots, profileAttachableThreadIds: [resume.id, excerpt.id], relations: [] });
          if (ref.type === 'WorkTask') return reply(request, { entity: task, threads: [original], relations: [], runs: [] });
          return reply(request, { entity: threads.find(item => item.id === ref.id), messages: [], relations: [], runs: ref.id === original.id ? runs : ref.id === child.id ? [returned] : [] });
        },
        unifiedWorkspaceThreadExecutors: async request => reply(request, { choices: [{ id: 'agent:codex', label: 'Codex', available: true }] }),
        unifiedWorkspaceCommand: async request => {
          window.fixture.writes.push(request);
          if (request.action === 'saveDraft') return reply(request, {});
          if (!['attachProfileProject', 'delegateTask'].includes(request.action)) throw new Error(`Unexpected command ${request.action}`);
          return reply(request, { entity: task, thread: child });
        },
        onUnifiedWorkspaceChanged: () => () => {}
      };
      window.controller = window.OpenBotUnifiedWorkspace.create({ bridge,
        getScope: () => window.fixture.scope, sidebarMount: document.querySelector('#navigation'), contentMount: document.querySelector('#content'),
        associationsMount: document.querySelector('#bot-associations-panel'), getLegacyState: () => ({ activeBotId: owner.botId, bots: [{ ...owner, id: owner.botId }] }),
        getSidebarPreferences: () => ({ sidebarNavigationMode: 'focused', sidebarViews: ['bots', 'projects', 'files'], workspacePerspectiveExperiment: false }) });
      document.querySelector('#import').addEventListener('click', event => {
        const button = event.currentTarget;
        window.controller.openProfileAssociations([owner.botId], { returnFocus: document.querySelector('#vault') }).then(opened => {
          if (opened) button.hidden = true;
        });
      });
      window.controller.start();
      await window.controller.refresh();
    });

    const writes = () => page.evaluate(() => window.fixture.writes.filter(request => request.action !== 'saveDraft'));
    const open = (type, id) => page.evaluate(([entityType, entityId]) => window.controller.open({ type: entityType, id: entityId }), [type, id]);
    const modal = page.getByRole('dialog', { name: 'Link an existing project and sessions' });
    const openPreview = async () => {
      await page.evaluate(() => { document.querySelector('#import').hidden = false; });
      await page.getByRole('button', { name: 'Import result' }).click();
      await modal.getByRole('combobox', { name: 'Project' }).selectOption('project-a');
      await modal.getByRole('group', { name: 'Worktrees (optional)' }).waitFor();
    };
    await openPreview();
    assert.equal(await modal.getByRole('checkbox', { name: /release-offline/ }).count(), 0);
    assert.equal(await modal.getByRole('checkbox', { name: 'Discovered but unlinked' }).count(), 0);
    const resume = modal.getByRole('checkbox', { name: 'Original implementation' });
    assert.equal(await resume.isChecked(), false);
    assert.match(await resume.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent), /Codex.*Resume original session.*release-main/);
    assert.deepEqual(await writes(), []);
    await page.keyboard.press('Escape');
    await page.locator('.ouw-profile-association-dialog').waitFor({ state: 'detached' });
    assert.equal(await page.locator('#vault').evaluate(node => document.activeElement === node), true);
    assert.deepEqual(await writes(), []);

    await openPreview();
    await page.evaluate(() => {
      window.fixture.scope = { spaceId: 'team', scopeRevision: 10 };
      window.controller.handleScopeChange();
    });
    await page.locator('.ouw-profile-association-dialog').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.controller.openProfileAssociations(['role-owner'])), false);
    assert.deepEqual(await writes(), []);
    await page.evaluate(async () => {
      window.fixture.scope = { spaceId: 'personal', scopeRevision: 11 };
      window.controller.handleScopeChange();
      await window.controller.refresh();
    });

    await openPreview();
    await modal.getByRole('checkbox', { name: /release-main/ }).check();
    await modal.getByRole('checkbox', { name: 'Observed review' }).check();
    await page.setViewportSize({ width: 360, height: 650 });
    assert.equal(await modal.evaluate(node => node.scrollWidth === node.clientWidth), true);
    if (evidence) await modal.screenshot({ path: path.join(evidence, 'profile-worktrees-dark-360.png'), animations: 'disabled' });
    await modal.getByRole('button', { name: 'Save links' }).click();
    await page.locator('.ouw-profile-association-dialog').waitFor({ state: 'detached' });
    assert.deepEqual((await writes()).map(({ action, botRef, rootIds, threadIds }) => ({ action, botRef, rootIds, threadIds })), [
      { action: 'attachProfileProject', botRef: { type: 'BotInstanceRef', id: 'instance-owner' }, rootIds: ['root-a'], threadIds: ['source-kimi'] }
    ]);

    await page.setViewportSize({ width: 1150, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => window.controller.syncBotAssociations(true));
    await open('Thread', 'original-thread');
    const active = page.locator('[data-ouw-active-project-runs="project-a"]');
    assert.equal(await active.count(), 1, await page.locator('#bot-associations-panel').innerText());
    assert.match(await active.locator('[data-bot-related-run="run-a"]').innerText(), /Codex.*This device.*release-main.*Running/);
    assert.match(await active.locator('[data-bot-related-run="run-old"]').innerText(), /Run unverified/);
    assert.match(await active.locator('[data-bot-related-run="run-preparing"]').innerText(), /Preparing/);
    assert.match(await page.locator('#bot-associations-panel [data-bot-related-project]').innerText(), /Responsible.*release-main/s);
    assert.match(await page.locator('#bot-associations-panel [data-bot-related-thread="source-codex"]').innerText(), /Linked in Profile.*Resume original session/s);
    assert.match(await page.locator('[data-ouw-thread-context-run="run-a"]').innerText(), /Codex.*release-main.*Running/);

    await page.getByRole('button', { name: 'Open task collaboration' }).click();
    await page.getByRole('button', { name: 'Delegate…' }).click();
    await page.getByLabel('Delegate to').selectOption('direct');
    const worktree = page.locator('[data-ouw-delegate-root]');
    const history = page.getByLabel('Linked history excerpt (optional)');
    await page.evaluate(() => window.holdNextBotDetail());
    await worktree.selectOption('root-a');
    await page.waitForFunction(() => window.fixture.held);
    await worktree.selectOption('root-b');
    await history.getByRole('option', { name: 'Kimi · Fix notes' }).waitFor({ state: 'attached' });
    await page.evaluate(() => window.fixture.release());
    assert.deepEqual(await history.getByRole('option').allTextContents(), ['No history excerpt', 'Kimi · Fix notes']);
    assert.equal(await history.inputValue(), '');
    await history.selectOption('source-kimi');
    await page.locator('[data-ouw-delegate-executor]').selectOption('agent:codex');
    await page.getByLabel('Delegation goal').fill('Verify release notes');
    if (evidence) await page.locator('[data-ouw-delegate-form]').screenshot({ path: path.join(evidence, 'profile-delegate-light.png'), animations: 'disabled' });
    assert.equal((await writes()).length, 1);
    await page.getByRole('button', { name: 'Create subtask session' }).click();
    await page.waitForFunction(() => window.controller.getState().currentRef?.id === 'child-thread');
    const sent = await writes();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].action, 'delegateTask');
    assert.equal(sent[1].historyThreadId, 'source-kimi');
    assert.equal(sent[1].executionChoice, 'agent:codex');
    assert.equal(sent[1].rootId, 'root-b');
    assert.equal(sent[1].taskId, 'original-task');
    await page.getByRole('button', { name: 'Open returned result' }).click();
    await page.waitForFunction(() => window.controller.getState().currentRef?.id === 'original-thread');
    assert.equal((await writes()).length, 2);
    assert.deepEqual(errors, []);
    console.log('Profile worktree preview, explicit save, focus return, reported Run statuses, exact-root handoff, and returned-result navigation passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
