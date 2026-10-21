'use strict';

// Read-only presentation checks for an already completed real-executor chain.
// This helper never submits a prompt or invokes a model; it only navigates the
// same isolated profile and writes an unsent draft for return-path validation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function verifyUnifiedWorkspaceRealUi({ page, evidence, ids, marker } = {}) {
  assert(page && typeof page.locator === 'function', 'an open Playwright page is required');
  assert(evidence && path.isAbsolute(evidence), 'an absolute evidence directory is required');
  for (const key of ['projectId', 'taskId', 'ownerThreadId', 'writerTaskId', 'reviewerTaskId', 'rootId']) {
    assert(ids && typeof ids[key] === 'string' && ids[key], 'missing real-chain identity: ' + key);
  }
  assert(typeof marker === 'string' && marker, 'the real task marker is required');
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const checks = [], screenshots = [];
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const bridge = async (method, input = {}) => page.evaluate(async ({ method, input }) => window.grokbot[method](input), { method, input: { ...scope, ...input } });
  const detail = async ref => bridge('unifiedWorkspaceDetail', { ref });
  const capture = async name => {
    const target = path.join(evidence, name + '.png');
    await page.screenshot({ path: target, animations: 'disabled' });
    screenshots.push(target);
  };
  const waitForPagePredicate = async (predicate, arg, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      // page.evaluate awaits async predicates; waitForFunction in this
      // Playwright bundle only sees the Promise object as truthy.
      if (await page.evaluate(predicate, arg)) return true;
      if (Date.now() < deadline) await page.waitForTimeout(50);
    }
    throw new Error('Timed out waiting for asynchronous page predicate after ' + timeout + ' ms');
  };
  const waitTitle = async title => page.waitForFunction(expected => document.querySelector('[data-ouw-title]')?.textContent === expected, title);
  const state = await bridge('unifiedWorkspaceState');
  assert.equal(state.ok, true);
  const projectDetail = await detail({ type: 'Project', id: ids.projectId });
  const parentTask = await detail({ type: 'WorkTask', id: ids.taskId });
  const writerTask = await detail({ type: 'WorkTask', id: ids.writerTaskId });
  const reviewerTask = await detail({ type: 'WorkTask', id: ids.reviewerTaskId });
  const ownerThread = await detail({ type: 'Thread', id: ids.ownerThreadId });
  assert.equal(projectDetail.entity.id, ids.projectId);
  assert.equal(parentTask.entity.ownerBotRef.id, ownerThread.entity.botRef.id, 'the original owner thread must remain with the parent task owner');
  assert.equal(writerTask.entity.parentWorkTaskId, ids.taskId);
  assert.equal(reviewerTask.entity.parentWorkTaskId, ids.taskId);
  const writerThread = writerTask.threads.find(thread => thread.id === writerTask.entity.parentThreadId) || writerTask.threads[0];
  const reviewerThread = reviewerTask.threads.find(thread => thread.id === reviewerTask.entity.parentThreadId) || reviewerTask.threads[0];
  assert(writerThread && reviewerThread, 'delegated task threads should be returned by their actual task details');
  assert.notEqual(writerThread.botRef.id, ownerThread.entity.botRef.id);
  assert.notEqual(reviewerThread.botRef.id, ownerThread.entity.botRef.id);
  const ownerRun = ownerThread.runs.find(run => run.taskRef?.id === ids.taskId);
  const writerRun = writerTask.runs.find(run => run.taskRef?.id === ids.writerTaskId);
  const reviewerRun = reviewerTask.runs.find(run => run.taskRef?.id === ids.reviewerTaskId);
  assert(ownerRun && writerRun && reviewerRun, 'the parent, writer, and reviewer Runs must be linked to their real tasks');
  assert.equal(ownerRun.executorBotRef.id, ownerThread.entity.botRef.id);
  assert.equal(writerRun.executorBotRef.id, writerTask.entity.ownerBotRef.id);
  assert.equal(reviewerRun.executorBotRef.id, reviewerTask.entity.ownerBotRef.id);
  const expectedProjectRuns = [ownerRun, writerRun, reviewerRun];
  const expectedProjectRunIds = expectedProjectRuns.map(run => String(run.id)).sort();
  const actualProjectRuns = Array.isArray(projectDetail.runs) ? projectDetail.runs : [];
  const projectRunsById = new Map(actualProjectRuns.map(run => [String(run.id), run]));
  for (const run of expectedProjectRuns) {
    const projectRun = projectRunsById.get(String(run.id));
    assert(projectRun, 'the actual project detail must include Run ' + run.id);
    assert.equal(projectRun.projectRef?.type, 'Project', 'project Run evidence must retain its actual project reference');
    assert.equal(String(projectRun.projectRef?.id || ''), ids.projectId, 'Run ' + run.id + ' must belong to the requested real Project');
  }
  const actualAdapterIds = Array.from(new Set(expectedProjectRuns.map(run => String(run.adapterId || '')))).sort();
  assert(actualAdapterIds.includes('codex') && actualAdapterIds.includes('kimi'),
    'the real Project chain must include its actual Codex and Kimi executor Run records: ' + actualAdapterIds.join(', '));
  assert(ownerThread.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === writerRun.id));
  assert(ownerThread.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === reviewerRun.id));

  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'projects');
  const projectPageSelector = '.ouw-page[data-ouw-page="Project:' + ids.projectId + '"]';
  const projectCardSelector = '.ouw-project-group[data-ouw-project-id="' + ids.projectId + '"]';
  await page.locator(projectCardSelector + ' .ouw-project-title').click();
  await waitTitle(projectDetail.entity.name);
  const cardEvidenceSelector = projectCardSelector + ' .ouw-project-evidence.ouw-project-evidence-compact[data-ouw-project-evidence="' + ids.projectId + '"]';
  const detailEvidenceSelector = projectPageSelector + ' .ouw-detail-section:has(.ouw-project-runs)';
  const projectPage = page.locator(projectPageSelector);
  await projectPage.waitFor({ state: 'visible' });
  const projectText = await projectPage.locator('.ouw-page-body').innerText();
  for (const item of [parentTask.entity.goal, writerTask.entity.goal, reviewerTask.entity.goal]) assert(projectText.includes(item));
  for (const thread of [ownerThread.entity, writerThread, reviewerThread]) assert(projectText.includes(thread.title));
  const detailEvidence = page.locator(detailEvidenceSelector);
  const cardEvidence = page.locator(cardEvidenceSelector);
  await detailEvidence.scrollIntoViewIfNeeded();
  await waitForPagePredicate(({ runIds, projectId }) => {
    const escapedProjectId = CSS.escape(projectId);
    const detail = document.querySelector('.ouw-page[data-ouw-page="Project:' + escapedProjectId + '"] .ouw-detail-section:has(.ouw-project-runs)');
    const card = document.querySelector('.ouw-project-group[data-ouw-project-id="' + escapedProjectId + '"] .ouw-project-evidence.ouw-project-evidence-compact[data-ouw-project-evidence="' + escapedProjectId + '"]');
    if (!detail || !card) return false;
    const chipsBySurface = [detail, card].map(container => Array.from(container.querySelectorAll('.ouw-project-run-chip')));
    const idsFor = chips => chips.map(chip => runIds.find(id => (chip.getAttribute('aria-label') || '').includes(id)) || '');
    return chipsBySurface.every(chips => chips.length === runIds.length &&
      idsFor(chips).sort().join('|') === runIds.slice().sort().join('|') &&
      chips.every(chip => {
        const image = chip.querySelector('img.ouw-project-run-logo');
        return image && image.complete && image.naturalWidth > 0;
      }));
  }, { runIds: expectedProjectRunIds, projectId: ids.projectId }, 20000);
  const logoSelector = detailEvidenceSelector + ' .ouw-project-run-chip img.ouw-project-run-logo, ' + cardEvidenceSelector + ' .ouw-project-run-chip img.ouw-project-run-logo';
  const decodedLogoSources = await page.locator(logoSelector).evaluateAll(images => Promise.all(images.map(async image => {
    await image.decode();
    if (!image.complete || image.naturalWidth <= 0) throw new Error('Project executor logo has no decoded pixels: ' + image.currentSrc);
    return image.currentSrc;
  })));
  const decodedLogoSourceSet = new Set(decodedLogoSources);
  const renderRunLogos = async (container, surface) => (await container.locator('.ouw-project-run-chip').evaluateAll((chips, decodedSources) => chips.map(chip => {
    const image = chip.querySelector('img.ouw-project-run-logo');
    const label = chip.getAttribute('aria-label') || '';
    const parts = label.split(' · ');
    const adapterId = chip.querySelector('.ouw-project-run-adapter')?.textContent.trim() || parts[1] || '';
    const runId = parts.find(part => /^run[_-]/i.test(part)) || '';
    return {
      adapterId,
      runId,
      label,
      src: image?.getAttribute('src') || '',
      currentSrc: image?.currentSrc || '',
      complete: image?.complete === true,
      naturalWidth: image?.naturalWidth || 0,
      decoded: image ? decodedSources.includes(image.currentSrc) : false
    };
  }), Array.from(decodedLogoSourceSet))).map(item => ({ ...item, surface }));
  const renderedRunLogos = [
    ...await renderRunLogos(detailEvidence, 'detail'),
    ...await renderRunLogos(cardEvidence, 'card')
  ];
  const expectedById = new Map(expectedProjectRuns.map(run => [String(run.id), run]));
  for (const surface of ['card', 'detail']) {
    const visibleRuns = renderedRunLogos.filter(item => item.surface === surface && expectedById.has(item.runId));
    assert.deepEqual(visibleRuns.map(item => item.runId).sort(), expectedProjectRunIds,
      'the project ' + surface + ' evidence must show the actual Runs');
    for (const item of visibleRuns) {
      const expected = expectedById.get(item.runId);
      const adapterId = String(expected.adapterId || '');
      assert.equal(item.adapterId, adapterId, 'the chip label must preserve the Run adapter id for ' + item.runId);
      assert(['codex', 'kimi'].includes(adapterId), 'the real chain should expose only its actual Codex/Kimi executor logos here');
      assert.equal(item.src, 'assets/agent-logos/' + adapterId + '.svg', 'Run chip should use the local logo for ' + adapterId);
      assert(item.currentSrc.endsWith('/assets/agent-logos/' + adapterId + '.svg'), 'Run chip should decode its local ' + adapterId + ' image');
      assert.equal(item.complete, true);
      assert(item.naturalWidth > 0, 'local ' + adapterId + ' logo should have decoded pixels');
      assert.equal(item.decoded, true, 'the local ' + adapterId + ' logo should resolve HTMLImageElement.decode()');
    }
  }
  await capture('real-chain-project');
  checks.push({ id: 'REALUI-project-chain', evidence: { projectId: ids.projectId, taskIds: [ids.taskId, ids.writerTaskId, ids.reviewerTaskId], threadIds: [ids.ownerThreadId, writerThread.id, reviewerThread.id], runIds: expectedProjectRunIds, projectRunRefs: expectedProjectRuns.map(run => ({ runId: run.id, projectRef: projectRunsById.get(String(run.id)).projectRef, adapterId: run.adapterId })), renderedLogos: renderedRunLogos } });

  await page.locator(projectPageSelector + ' .ouw-related-row:not(.ouw-related-thread)').filter({ hasText: parentTask.entity.goal }).click();
  await waitTitle(parentTask.entity.goal);
  const parentTaskPageSelector = '.ouw-page[data-ouw-page="WorkTask:' + ids.taskId + '"]';
  await page.locator(parentTaskPageSelector).waitFor({ state: 'visible' });
  const taskDetail = await page.evaluate(async ({ taskId, scope }) => window.grokbot.unifiedWorkspaceDetail({ ...scope, ref: { type: 'WorkTask', id: taskId } }), { taskId: ids.taskId, scope });
  assert.equal(taskDetail.entity.ownerBotRef.id, ownerThread.entity.botRef.id);
  assert(taskDetail.relations.some(relation => relation.predicate === 'task_delegates_task'));
  const taskText = await page.locator(parentTaskPageSelector + ' .ouw-page-body').innerText();
  assert.match(taskText, /delegat/i);
  await capture('real-chain-parent-task');
  checks.push({ id: 'REALUI-task-ownership', evidence: { taskId: ids.taskId, ownerBotRef: taskDetail.entity.ownerBotRef, delegatedTaskRelations: taskDetail.relations.filter(relation => relation.predicate === 'task_delegates_task').map(relation => relation.objectRef.id) } });

  await page.locator(projectCardSelector + ' .ouw-project-title').click();
  await waitTitle(projectDetail.entity.name);
  await page.locator(projectPageSelector + ' .ouw-related-row.ouw-related-thread').filter({ hasText: ownerThread.entity.title }).click();
  await waitTitle(ownerThread.entity.title);
  const returnDraft = 'UI return to original owner thread · ' + marker;
  await page.locator('.ouw-composer-input').fill(returnDraft);
  await page.locator('.ouw-composer-input').evaluate(node => { node.setSelectionRange(7, 21); node.scrollTop = 0; });
  await waitForPagePredicate(async ({ threadId, text, scope }) => {
    const result = await window.grokbot.unifiedWorkspaceDetail({ ...scope, ref: { type: 'Thread', id: threadId } });
    return result.ok && result.draft?.text === text;
  }, { threadId: ids.ownerThreadId, text: returnDraft, scope });
  const ownerDraftState = await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop }));
  await capture('real-chain-owner-thread');

  await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'files');
  const root = state.roots.find(item => item.id === ids.rootId);
  assert(root, 'the real task root should be in the actual workspace snapshot');
  await page.locator('.ouw-root-select').filter({ hasText: root.name }).click();
  await page.locator('.ouw-search-select').first().selectOption('content');
  await page.locator('.ouw-search-input').fill(marker);
  await page.waitForFunction(text => {
    const results = document.querySelector('.ouw-search-results');
    return results && results.dataset.scopeRevision === '1' && results.dataset.searching === 'false' &&
      Array.from(results.querySelectorAll('.ouw-search-result')).some(node => node.textContent.includes(text) && /README\.md/.test(node.textContent));
  }, marker, { timeout: 30000 });
  const readmeHit = await page.locator('.ouw-search-result').filter({ hasText: 'README.md' }).first().innerText();
  assert(readmeHit.includes(marker));
  await page.locator('.ouw-search-result').filter({ hasText: 'README.md' }).first().click();
  await page.waitForFunction(text => document.querySelector('.ouw-file-content')?.textContent.includes(text), marker, { timeout: 15000 });
  await waitTitle('README.md');
  assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), ownerDraftState);
  await capture('real-chain-readme-preview');
  await page.locator('.ouw-back-button').click();
  await waitTitle(ownerThread.entity.title);
  assert.deepEqual(await page.locator('.ouw-composer-input').evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })), ownerDraftState);
  const returnedOwner = await detail({ type: 'Thread', id: ids.ownerThreadId });
  assert(returnedOwner.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === writerRun.id));
  assert(returnedOwner.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === reviewerRun.id));
  await capture('real-chain-owner-return');
  checks.push({ id: 'REALUI-file-search-return', evidence: { rootId: ids.rootId, query: marker, result: 'README.md', ownerThreadId: ids.ownerThreadId, ownerBotId: ownerThread.entity.botRef.id, returnedRunIds: [writerRun.id, reviewerRun.id], draft: ownerDraftState } });

  return { checks, screenshots, identity: { projectId: ids.projectId, taskId: ids.taskId, ownerThreadId: ids.ownerThreadId, rootId: ids.rootId } };
};
