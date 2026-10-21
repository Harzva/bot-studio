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
  assert(ownerThread.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === writerRun.id));
  assert(ownerThread.messages.some(message => message.resultAvailable === true && message.resultRef?.runId === reviewerRun.id));

  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'projects');
  await page.locator('.ouw-project-title').filter({ hasText: projectDetail.entity.name }).click();
  await waitTitle(projectDetail.entity.name);
  const projectText = await page.locator('.ouw-page-body').innerText();
  for (const item of [parentTask.entity.goal, writerTask.entity.goal, reviewerTask.entity.goal]) assert(projectText.includes(item));
  for (const thread of [ownerThread.entity, writerThread, reviewerThread]) assert(projectText.includes(thread.title));
  await capture('real-chain-project');
  checks.push({ id: 'REALUI-project-chain', evidence: { projectId: ids.projectId, taskIds: [ids.taskId, ids.writerTaskId, ids.reviewerTaskId], threadIds: [ids.ownerThreadId, writerThread.id, reviewerThread.id], runIds: [ownerRun.id, writerRun.id, reviewerRun.id] } });

  await page.locator('.ouw-related-row').filter({ hasText: parentTask.entity.goal }).click();
  await waitTitle(parentTask.entity.goal);
  const taskDetail = await page.evaluate(async ({ taskId, scope }) => window.grokbot.unifiedWorkspaceDetail({ ...scope, ref: { type: 'WorkTask', id: taskId } }), { taskId: ids.taskId, scope });
  assert.equal(taskDetail.entity.ownerBotRef.id, ownerThread.entity.botRef.id);
  assert(taskDetail.relations.some(relation => relation.predicate === 'task_delegates_task'));
  const taskText = await page.locator('.ouw-page-body').innerText();
  assert.match(taskText, /delegat/i);
  await capture('real-chain-parent-task');
  checks.push({ id: 'REALUI-task-ownership', evidence: { taskId: ids.taskId, ownerBotRef: taskDetail.entity.ownerBotRef, delegatedTaskRelations: taskDetail.relations.filter(relation => relation.predicate === 'task_delegates_task').map(relation => relation.objectRef.id) } });

  await page.locator('.ouw-project-title').filter({ hasText: projectDetail.entity.name }).click();
  await waitTitle(projectDetail.entity.name);
  await page.locator('.ouw-related-row').filter({ hasText: ownerThread.entity.title }).click();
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
