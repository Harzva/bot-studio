'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');

// Seed only the isolated profile's recorded pending observation, then use the
// production IPC subscribers, projection, task header and approval card.
module.exports = async function verifyDeepApproval({page, win, owned, bridge, scope, root,
  rootHeader, sessionRow, leaf, botId, executor, snap, check}) {
  const taskId = leaf.entity.id;
  const runId = 'run_' + crypto.randomUUID();
  const approvalId = 'review-' + crypto.randomUUID();
  const repository = openUnifiedWorkspaceStore({
    file: path.join(owned.profile, 'unified-workspace', 'workspace.db'),
    authorize: query => query.spaceId === scope.spaceId
  });
  const write = () => ({spaceId:scope.spaceId, actorRef:executor, operationId:crypto.randomUUID()});
  try {
    repository.putEntity({...write(),entity:{type:'Run', id:runId, threadId:leaf.thread.id,
      executorBotRef:executor, taskRef:{type:'WorkTask',id:taskId}, adapterId:'local-fixture',hostId:'local',status:'running'}});
    repository.appendActivity({...write(),event:{action:'native_approval_requested',objectRef:{type:'Run',id:runId},
      runRef:{type:'Run',id:runId},taskRef:{type:'WorkTask',id:taskId},
      evidence:{kind:'native-approval',phase:'pending',approvalId,title:'确认审计报告'}}});
    await win.evaluate((window,payload)=>window.webContents.send('unified-workspace:changed',payload),scope);
    const pending = rootHeader.locator('[data-ouw-delegation-pending]');
    const projection = () => bridge('unifiedWorkspaceDelegation',{taskId:root.id});
    assert.deepEqual((await projection()).pending.map(row=>[row.id,row.runId,row.approvalId]),[[taskId,runId,approvalId]]);
    await pending.waitFor();
    assert.match(await pending.innerText(),/1 项待我确认/);
    const sendCard = task => win.evaluate((window,req)=>window.webContents.send('tool:approval',req),
      {id:approvalId,runId,taskId:task,botId,title:'确认审计报告',summary:'请核对审计报告。'});
    // A card for a different task cannot consume this deep link even when its
    // Run and approval IDs match the observation.
    await sendCard(root.id);
    await pending.click();
    await page.waitForFunction(id=>document.activeElement?.dataset.ouwSessionApprovalId===id,approvalId);
    assert.equal(await page.evaluate(()=>document.activeElement.closest('[data-ouw-page-ref]').dataset.ouwPageRef),'Run:'+runId);
    assert.match(await page.locator(':focus').innerText(),new RegExp(approvalId));
    check('deep pending approval falls back to its exact Run record when the available card belongs to another task');
    await sessionRow.click();
    await rootHeader.waitFor();
    await sendCard(taskId);
    await pending.click();
    const focusedCard = page.locator('#messages .tool-approval-card.pending[data-approval-id="'+approvalId+'"]');
    await focusedCard.waitFor();
    await page.waitForFunction(id=>document.activeElement?.dataset.approvalId===id,approvalId);
    assert.equal(await focusedCard.getAttribute('data-approval-id'),approvalId);
    assert.equal(await focusedCard.getAttribute('data-approval-bot'),botId);
    assert(await focusedCard.locator('[data-approval-allow]').isEnabled());
    assert(await focusedCard.locator('[data-approval-deny]').isEnabled());
    assert.equal((await projection()).pending[0].approvalId,approvalId);
    assert.equal(await page.locator('#messages > .chat-hint:visible').count(), 0);
    const futureMode = focusedCard.locator('details.tool-approval-mode');
    const modeToggle = futureMode.locator('summary');
    const upgrade = futureMode.locator('[data-approval-upgrade-auto]');
    assert.equal(await upgrade.isVisible(), false);
    await modeToggle.click();
    assert.equal(await upgrade.isVisible(), true);
    assert.match(await futureMode.locator('p').innerText(), /审计 Bot|Auto/);
    await modeToggle.click();
    assert.equal(await upgrade.isVisible(), false);
    assert.equal((await projection()).pending[0].approvalId, approvalId);
    await focusedCard.focus();
    check('an open approval replaces chat onboarding and keeps future policy separate from single-use controls');
    await snap('deep-approval');
    check('one click from the root focuses the exact grandchild approval card across Bots, leaving its decision pending');
  } finally { repository.close(); }
};
