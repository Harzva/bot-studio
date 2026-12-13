'use strict';
// Actual Electron/DOM/IPC boundaries. Only the private model network is a fixture.
// Reuse the owner's isolated profile and normal-exit archive harness.
const assert = require('node:assert/strict');
const h = require('./project-watch-native.e2e');
const { appAction } = require('./ui-helpers');
const focus = key => h.page.locator(`[data-pw-focus="${key}"]`);
async function selectEngineering(projectId) {
  // A settled needs_user watch restores read-only metadata; the presentation
  // bridge may still require the visible user opt-in after normal restart.
  const refresh = h.page.locator('#project-collaboration-engineering [data-opc-focus="refresh"]');
  if (!await refresh.isVisible()) await h.page.locator('#project-collaboration-entry').click();
  const enable = h.page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]');
  if (await enable.isVisible()) await enable.click();
  await refresh.waitFor({ state: 'visible' });
  if (await h.page.locator(`.opc-engineering[data-opc-selected-project-id="${projectId}"]`).count() === 0) {
    const sidebarProject = h.page.locator(`[data-ouw-collab-project="${projectId}"]`);
    if (await sidebarProject.isVisible()) await sidebarProject.click();
    else {
      const overviewBtn = h.page.locator('[data-ouw-collab-overview="true"]');
      if (await overviewBtn.isVisible()) await overviewBtn.click();
      const overviewLink = h.page.locator(`[data-opc-focus="overview-${projectId}"]`);
      await overviewLink.waitFor({ state: 'visible' });
      await overviewLink.click();
    }
  }
  await h.page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id &&
    document.querySelector('.pw-root')?.dataset.pwProjectId === id, projectId);
}
async function openForm(projectId) {
  await selectEngineering(projectId);
  await focus('open-watch-form').waitFor({ state: 'visible' }); await focus('open-watch-form').click();
  await focus('supervisorBotId').selectOption(h.leadId);
}
async function advanced() {
  const summary = h.page.locator('.pw-advanced > summary');
  if (!await focus('intervalMinutes').isVisible()) await summary.click();
}
async function authorize(projectId, { mode, objective, tasks = [], cap } = {}) {
  await openForm(projectId);
  if (mode === 'advance') await focus('mode-advance').check();
  await focus('objective').fill(objective);
  if (mode === 'advance') {
    for (const task of tasks) await focus('task-' + task.id).check();
    for (const id of [h.devId, h.qaId]) await focus('member-' + id).check();
    if (cap !== undefined) await focus('modelRequests').fill(String(cap));
  }
  await advanced();
  await focus('intervalMinutes').fill('1'); await focus('stalledMinutes').fill('1');
  await focus('restartAllowed').check();
  assert.equal(await focus('start-project-watch').isDisabled(), false);
  await focus('start-project-watch').click();
  return h.waitForPage(async () => (await h.watchState(projectId)).watch, 'UI-created watch for ' + mode, 30000);
}
async function originalTasks(projectId) {
  const state = await h.runBridge('unifiedWorkspaceState', await h.currentScope());
  return state.tasks.filter(task => task.primaryProjectId === projectId && !task.parentWorkTaskId && !task.parentTaskId);
}
async function stopVisible(projectId) {
  await selectEngineering(projectId); await focus('stop-watch').click();
  return h.waitForPage(async () => { const w = (await h.watchState(projectId)).watch; return w?.status === 'stopped' && w; }, 'UI stop persists', 20000);
}
async function assertHeaderContained(label) {
  const geometry = await h.page.locator('#project-collaboration-engineering .opc-header').evaluate(header => {
    const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const title = header.querySelector('.opc-title-block'), toolbar = header.querySelector('.opc-toolbar-controls');
    const titleBox = box(title), toolbarBox = box(toolbar);
    const controls = Array.from(header.querySelectorAll('.opc-title-block, .opc-title-block h1, .opc-title-block p, .opc-toolbar-controls, .opc-toolbar-controls label, .opc-toolbar-controls select, .opc-toolbar-controls button')).filter(node => node.getClientRects().length && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0).map(node => ({ key: node.dataset.opcFocus || node.className || node.tagName, tag: node.tagName, ...box(node) }));
    const layout = header.parentElement.querySelector('.opc-engineering-layout');
    const main = header.parentElement.querySelector('.opc-project-main');
    const overlapWidth = Math.max(0, Math.min(titleBox.right, toolbarBox.right) - Math.max(titleBox.left, toolbarBox.left));
    const overlapHeight = Math.max(0, Math.min(titleBox.bottom, toolbarBox.bottom) - Math.max(titleBox.top, toolbarBox.top));
    return { title: titleBox, toolbar: toolbarBox, header: box(header), layout: layout && box(layout), main: main && box(main), controls, overlapArea: overlapWidth * overlapHeight, titleScrollWidth: title.scrollWidth, titleClientWidth: title.clientWidth };
  });
  assert(geometry.title.width > 0 && geometry.toolbar.width > 0, label + ': title and toolbar are visible');
  assert(geometry.overlapArea <= 1, label + ': title and toolbar do not intersect');
  assert(geometry.titleScrollWidth <= geometry.titleClientWidth + 1, label + ': title content does not overflow horizontally');
  assert(geometry.controls.some(control => control.tag === 'SELECT') && geometry.controls.some(control => control.tag === 'BUTTON'), label + ': actual toolbar controls were measured');
  for (const control of geometry.controls) {
    assert(control.left >= geometry.header.left - 1 && control.right <= geometry.header.right + 1 && control.top >= geometry.header.top - 1 && control.bottom <= geometry.header.bottom + 1, label + ': header must fully contain ' + control.key + ' ' + JSON.stringify({ header: geometry.header, control }));
  }
  assert(geometry.layout && geometry.main, label + ': downstream engineering layout and project main are visible');
  assert(geometry.header.bottom <= geometry.layout.top + 1, label + ': header cannot overlap engineering layout');
  assert(geometry.header.bottom <= geometry.main.top + 1, label + ': header cannot overlap project main');
  return { label, ...geometry };
}
async function runBoundaryAcceptance() {
  h.report.boundaryScenario = 'C02-production-timer/C03-active-stop/C06-budget-and-restart/W26';
  await h.startModelFixture(); await h.launchApp('boundary-initial'); await h.seedHostFacts();
  await h.chooseOwnedSpace(h.seeded.space.id); await h.enableFromEngineering();

  // C02: one-minute controls are the production minimum; no private wake or clock edit.
  const observed = await authorize(h.seeded.beta.id, { mode: 'observe', objective: '持续关注小程序优化的可信进展；没有变化时保持安静，需要我决定时提醒。' });
  assert.equal(observed.intervalMs, 60000); assert.equal(observed.stalledAfterMs, 60000);
  await h.waitForPage(async () => (await h.watchState(h.seeded.beta.id)).watch.lastObservedAt != null, 'first production timer observation', 15000);
  const first = (await h.watchState(h.seeded.beta.id)).watch;
  assert.equal(h.modelEntries.length, 0); assert.equal(Object.keys(first.actions).length, 0);
  await h.screenshot('boundary-observe-first-production-check-zh-light-980');
  await h.page.waitForTimeout(30000);
  const quiet = (await h.watchState(h.seeded.beta.id)).watch;
  assert.equal(h.modelEntries.length, 0); assert.equal(quiet.lastObservedAt, first.lastObservedAt);
  h.check('C02-production-timer-first-observation-and-pre-threshold-quiet-no-model', { watchId: observed.id, firstObservedAt: first.lastObservedAt, nextCheckAt: first.nextCheckAt, sampledAfterMs: 30000, calls: 0, actions: 0 });
  await h.waitForPage(async () => { const w = (await h.watchState(h.seeded.beta.id)).watch; return w.status === 'needs_user' && w; }, 'one-minute online stagnation assessment', 90000, 1000);
  assert.deepEqual(h.modelEntries.map(e => e.kind), ['assessment']);
  const decision = (await h.watchState(h.seeded.beta.id)).watch;
  await h.screenshot('boundary-observe-stalled-needs-user-zh-light-980');
  await h.page.waitForTimeout(60000);
  const unchanged = (await h.watchState(h.seeded.beta.id)).watch;
  assert.equal(h.modelEntries.length, 1); assert.equal(unchanged.decision.conditionId, decision.decision.conditionId);
  assert.equal(Object.keys(unchanged.actions).length, 0);
  const observedStopped = await stopVisible(h.seeded.beta.id);
  h.check('C02-stagnation-assessed-once-next-full-minute-is-quiet-and-user-stops-in-UI', { watchId: observed.id, assessmentCount: 1, sameCondition: decision.decision.conditionId, extraMinuteRequests: 0, finalStatus: observedStopped.status });

  // C03: stop while a real request is outstanding, then let its original response arrive.
  h.setModelDelay(30000);
  const advancing = await authorize(h.seeded.alpha.id, { mode: 'advance', objective: '只推进已选原任务；停止后不得再创建成员或汇总调用。', tasks: [h.seeded.leadTask] });
  await h.waitForPage(() => h.modelEntries.length === 2 && h.modelEntries[1].kind === 'plan', 'real planning HTTP request begins', 30000);
  assert.equal(h.modelEntries[1].completed, false);
  const stopped = await stopVisible(h.seeded.alpha.id);
  assert(stopped.generation > advancing.generation);
  await h.screenshot('boundary-stop-outstanding-planning-zh-light-980');
  await h.waitForPage(() => h.modelEntries[1].completed, 'original delayed fixture response arrives after stop', 45000, 500);
  h.setModelDelay(0); await h.page.waitForTimeout(2500);
  const late = (await h.watchState(h.seeded.alpha.id)).watch;
  assert.equal(late.status, 'stopped'); assert.equal(late.generation, stopped.generation); assert.equal(h.modelEntries.length, 2);
  const stoppedRoot = (await originalTasks(h.seeded.alpha.id)).find(task => task.id === h.seeded.leadTask.id);
  const workspace = await h.runBridge('unifiedWorkspaceState', await h.currentScope());
  const runIds = stoppedRoot.asyncTeam.runIds;
  assert.equal(runIds.length, 1);
  assert.equal(workspace.tasks.filter(task => task.asyncParent?.rootId === stoppedRoot.id || task.parentWorkTaskId === stoppedRoot.id).length, 0);
  assert.equal(late.budget.toolCalls, 0);
  h.check('C03-UI-stop-fences-outstanding-real-request-and-late-response-without-descendants', { watchId: advancing.id, generation: late.generation, status: late.status, callsBeforeAndAfterLateResponse: 2, runIds, providerKinds: h.modelEntries.slice(1).map(entry => entry.kind), actions: late.actions });

  // Separate approved roots retain the seeded alpha/beta archive contract.
  const scope = await h.currentScope();
  const gamma = (await h.workspaceCommand(scope, 'createProject', { name: '边界验收工程 · Budget boundary project', description: 'Owned synthetic C06 boundary project.' })).entity;
  for (const [botId, ref] of Object.entries(h.seeded.refs)) await h.workspaceCommand(scope, 'relate', { subjectRef: ref, predicate: botId === h.leadId ? 'bot_owns_project' : 'bot_participates_project', objectRef: { type: 'Project', id: gamma.id } });
  const gammaTasks = [];
  for (const label of ['A: bounded draft analysis', 'B: dependent review analysis']) gammaTasks.push((await h.workspaceCommand(scope, 'createTask', { primaryProjectId: gamma.id, ownerBotRef: h.seeded.refs[h.leadId], goal: label, acceptanceCriteria: 'Explicit human review of original evidence.' })).entity);
  await selectEngineering(h.seeded.alpha.id); await h.page.locator('[data-opc-focus="refresh"]').click();
  await h.waitForPage(async () => h.page.locator(`[data-ouw-collab-project="${gamma.id}"]`).count(), 'new real project is selectable', 15000);
  const bounded = await authorize(gamma.id, { mode: 'advance', objective: 'Validate a strict request cap without bypassing original human acceptance. ' + 'Keep each approved step and its original evidence verifiable. '.repeat(12), tasks: gammaTasks, cap: 1 });
  assert.deepEqual(bounded.budget.rootLimits, { modelRequests: 1, toolCalls: 64 });
  await h.waitForPage(async () => { const w = (await h.watchState(gamma.id)).watch; return w.status === 'needs_user' && w.budget.modelRequests === 1 && w; }, 'real model budget stops descendants', 45000, 250);
  const limited = (await h.watchState(gamma.id)).watch;
  assert.equal(h.modelEntries.length, 3); assert.equal(h.modelEntries[2].kind, 'plan');
  const roots = await originalTasks(gamma.id); assert.equal(roots.find(task => task.id === gammaTasks[1].id).asyncTeam == null, true);
  assert.equal(Object.keys(limited.actions).length, 1); assert.equal(limited.budget.modelRequests, 1);
  await h.screenshot('boundary-budget-one-needs-user-zh-light-980');
  h.check('C06-UI-model-cap-one-is-enforced-and-dependent-root-never-starts', { projectId: gamma.id, watchId: bounded.id, taskIds: gammaTasks.map(t => t.id), budget: limited.budget, actions: limited.actions, totalProviderRequests: 3 });

  // Save English through the real Settings control; language applies on restart.
  await appAction(h.page, '#btn-settings'); await h.page.locator('#set-tab-general').click();
  await h.page.locator('#set-language').selectOption('en');
  await h.waitForPage(async () => (await h.runBridge('getAppearance')).language === 'en', 'English setting persists', 10000);
  await h.page.locator('#set-close').click();
  await h.closeAndArchive('boundary-normal-close-before-english-reopen');
  await h.launchApp('boundary-english-normal-reopen'); await h.chooseOwnedSpace(h.seeded.space.id);
  await selectEngineering(gamma.id);
  await h.waitForPage(async () => (await h.watchState(gamma.id)).watch.status === 'needs_user', 'budget boundary survives restart', 15000);
  const restored = (await h.watchState(gamma.id)).watch;
  assert.equal(restored.id, bounded.id); assert.equal(restored.budget.modelRequests, 1); assert.equal(Object.keys(restored.actions).length, 1);
  assert.equal((await h.watchState(h.seeded.alpha.id)).watch.status, 'stopped'); assert.equal((await h.watchState(h.seeded.beta.id)).watch.status, 'stopped');
  assert.equal(h.modelEntries.length, 3);
  assert.equal(await h.page.evaluate(() => window.grokbot.uiLanguage), 'en');
  const headerMetrics = [];
  await h.setNativeWindowSize(1440, 900); await h.setTheme('light');
  headerMetrics.push(await assertHeaderContained('English light 1440'));
  await h.screenshot('boundary-long-objective-budget-english-light-1440');
  await h.setTheme('dark'); headerMetrics.push(await assertHeaderContained('English dark 1440'));
  await h.screenshot('boundary-long-objective-budget-english-dark-1440');
  await h.setNativeWindowSize(980, 720); headerMetrics.push(await assertHeaderContained('English dark 980'));
  await h.screenshot('boundary-long-objective-budget-english-dark-980');
  await focus('stop-watch').focus(); await h.page.keyboard.press('Tab');
  const keyboard = await h.page.evaluate(() => ({ tag: document.activeElement.tagName, key: document.activeElement.dataset.pwFocus || document.activeElement.dataset.opcFocus || document.activeElement.id, text: document.activeElement.textContent?.slice(0, 120) }));
  assert.notEqual(keyboard.tag, 'BODY'); await h.screenshot('boundary-english-keyboard-tab-focus-dark-980');
  await h.setTheme('light'); headerMetrics.push(await assertHeaderContained('English light 980'));
  await h.screenshot('boundary-long-objective-budget-english-light-980');
  h.check('W26-English-980-1440-light-dark-header-contains-real-controls-and-clears-main', headerMetrics);
  await focus('toggle-watch-details').click();
  const objective = h.page.locator('.pw-detail-objective'); await objective.waitFor({ state: 'visible' });
  assert.equal((await objective.innerText()).trim(), restored.objective);
  const objectiveGeometry = await objective.evaluate(node => ({ characterCount: node.textContent.length, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, whiteSpace: getComputedStyle(node).whiteSpace, overflow: getComputedStyle(node).overflow, textOverflow: getComputedStyle(node).textOverflow }));
  assert.equal(objectiveGeometry.characterCount, 818);
  assert(objectiveGeometry.scrollHeight <= objectiveGeometry.clientHeight + 1, 'Watch details must render all objective lines without clipping');
  await objective.scrollIntoViewIfNeeded(); await h.screenshot('boundary-expanded-full-818-objective-english-light-980');
  h.check('W26-expanded-watch-details-renders-complete-818-character-objective', objectiveGeometry);
  h.check('W26-English-settings-restart-real-1440-980-theme-and-Tab-with-long-objective', { language: 'en', widths: [1440, 980], keyboard, objectiveLength: restored.objective.length });
  const rowsAfter = await originalTasks(gamma.id); assert.equal(rowsAfter.find(t => t.id === gammaTasks[1].id).asyncTeam == null, true);
  h.check('C06-normal-restart-preserves-request-cap-one-without-replay', { watchId: restored.id, status: restored.status, modelRequests: restored.budget.modelRequests, providerRequests: h.modelEntries.length, dependentTaskUnstarted: true });
  await stopVisible(gamma.id);
  await focus('open-new-watch-form').waitFor({ state: 'visible' });
  assert.equal(await focus('open-new-watch-form').count(), 1);
  await focus('open-new-watch-form').click(); await focus('start-project-watch').waitFor({ state: 'visible' });
  assert.equal(await focus('open-new-watch-form').count(), 0, 'the stopped-watch restart entry must disappear while its new-watch form is open');
  assert.equal(await h.page.locator('.pw-form').count(), 1);
  await h.screenshot('boundary-stopped-new-form-single-entry-english-light-980');
  h.check('W26-stopped-watch-new-form-does-not-repeat-its-opening-entry', { formCount: 1, duplicateOpeningEntryCount: 0 });
  await focus('cancel-watch-form').click(); assert.equal(await focus('open-new-watch-form').count(), 1);
}
void h.runHarness(runBoundaryAcceptance, { expectedRequests: 3 });
