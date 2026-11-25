'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const renderer = path.join(repo, 'renderer');
const evidence = process.env.OPENBOT_GOAL_UI_EVIDENCE || '/Volumes/SanDisk/OpenBot/goal-supervision-20261125/evidence';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const action = (page, name) => page.locator(`[data-sh-action="${name}"]`);
const field = (page, name) => page.locator(`[data-sh-goal-field="${name}"]`);

async function openFixture(page) {
  await page.setContent(`<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8">
    <body><main><div id="health"></div><span id="goal-live" role="status"></span></main></body></html>`);
  for (const filename of ['openbot-macos.css', 'openbot-quiet-ui.css', 'openbot-session-health.css']) {
    await page.addStyleTag({ path: path.join(renderer, filename) });
  }
  await page.addStyleTag({ content: `body{display:block;min-width:0;margin:0;padding:24px;box-sizing:border-box;
    background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
    #goal-live{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}` });
  await page.addScriptTag({ path: path.join(renderer, 'openbot-session-health.js') });
  await page.evaluate(async () => {
    const ctx = { spaceId: 'personal', scopeRevision: 4, projectId: 'project_goal', threadId: 'thread_original', botId: 'worker_local', bots: [
      { id: 'worker_local', name: '编码伙伴', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'worker_dsh', name: '本机 DSH 编码', harness: 'dsh' },
      { id: 'worker_unapproved', name: '未授权本机编码', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'worker_dsh_unapproved', name: '未授权的 DSH', harness: 'dsh' },
      { id: 'worker_cli', name: '仅 CLI', agent: { id: 'codex', transport: 'cli' } },
      { id: 'worker_remote', name: '远程编码', executionLocation: 'remote', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'worker_space', name: '团队编码', workspaceInstanceId: 'instance', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'supervisor', name: '项目监督官', harness: 'dsh' },
    ] };
    const calls = [];
    let stage = 'empty';
    let legacy = false;
    let autoRepair = false;
    let reviewDiscussion = false;
    let workerBotId = 'worker_local';
    const goalWorkers = [{ id: 'worker_local', name: '编码伙伴', kind: 'codex' },
      { id: 'worker_dsh', name: '本机 DSH 编码', kind: 'dsh' }];
    const supervisors = [{ id: 'supervisor', name: '项目监督官' }];
    const failedEvidence = { status: 'failed', path: 'docs/delivery.md', sha256: 'a'.repeat(64) };
    const continues = { reviewerId: 'supervisor', status: 'continue', reason: '交付文档缺少约定的验收文字。' };
    const passedEvidence = { status: 'passed', path: 'docs/delivery.md', sha256: 'b'.repeat(64) };
    const recommends = { reviewerId: 'supervisor', status: 'complete', reason: '第二轮证据完整，待你采纳。' };
    const initialChanges = { filesChanged: 1, insertions: 0, deletions: 0, untracked: 1 };
    const repairChanges = { filesChanged: 1, insertions: 5, deletions: 2, untracked: 0 };
    function goalDelivery(projectId = ctx.projectId) {
      const waiting = stage === 'waiting';
      const unknown = stage === 'unknown';
      const awaiting = stage === 'awaiting';
      const autoRepairUsed = autoRepair && stage !== 'auto-ready';
      const round = waiting || stage === 'auto-ready' ? 1 : 2;
      const runId = autoRepairUsed ? 'run_repair' : 'run_goal';
      const rounds = autoRepair ? [
        { round: 1, trigger: 'initial', ...(autoRepairUsed ? {
          evidence: failedEvidence, review: continues, changes: initialChanges,
          critique: reviewDiscussion ? { note: '首轮证据缺少约定文字，建议复查文件。' } : null,
        } : {}) },
        ...(autoRepairUsed ? [{ round: 2, trigger: 'auto', ...(awaiting ? {
          evidence: passedEvidence, review: recommends, changes: repairChanges,
          critique: reviewDiscussion ? { note: '修复后的证据已包含验收文字。' } : null,
        } : {}) }] : []),
      ] : [];
      return {
        lease: { id: 'lease_goal', taskId: 'task_goal', runId, projectId, revision: round === 1 ? 19 : 20, controlEpoch: 3,
          status: unknown ? 'quarantined' : awaiting ? 'settled' : 'active', branch: 'openbot/goal-delivery',
          worktreeDisplayPath: '工作树/交付文档', ...(unknown ? { outcomeUnknownReason: '执行器连接已中断' } : {}) },
        run: { id: runId },
        task: { goal: '更新交付文档' },
        goalSupervision: {
          status: unknown ? 'unknown' : awaiting ? 'awaiting_review' : waiting ? 'needs_user' : 'running',
          outcome: unknown ? 'unknown' : waiting ? 'failed' : null,
          workerBotId, workerKind: workerBotId === 'worker_dsh' ? 'dsh' : 'codex',
          supervisorBotId: 'supervisor', round, maxRounds: 2, autoRepair, autoRepairUsed, reviewDiscussion, rounds,
          canContinue: waiting, canStop: !unknown && !awaiting, canAccept: awaiting,
          evidence: waiting ? failedEvidence : awaiting ? passedEvidence : null,
          review: waiting ? continues : awaiting ? recommends : null,
        },
      };
    }
    const bridge = {
      sessionHealthGet: async () => ({ ok: true, hasThread: false }),
      worktreeL1Status: async () => ({ ok: true, goalSupervisors: supervisors, goalWorkers,
        deliveries: [
          ...(stage === 'empty' ? [] : [goalDelivery(), { ...goalDelivery('unrelated_project'), task: { goal: '不应展示的其他项目任务' } }]),
          ...(legacy ? [{ lease: { id: 'lease_legacy', projectId: ctx.projectId, revision: 5, controlEpoch: 0,
            status: 'settled', branch: 'openbot/l1', worktreeDisplayPath: '工作树/旧任务' }, task: { goal: '旧版 L1 任务' },
            verifierReceipt: { ok: true, checksCount: 1 } }] : []),
        ] }),
      async worktreeL1Dispatch(input) {
        calls.push({ method: 'dispatch', input });
        if (input.goalSupervision) {
          workerBotId = input.workerBotId;
          autoRepair = input.goalSupervision.autoRepair === true;
          reviewDiscussion = input.goalSupervision.reviewDiscussion === true;
          stage = autoRepair ? 'auto-ready' : 'waiting';
        } else {
          legacy = true;
        }
        return { ok: true };
      },
      async worktreeL1Continue(input) {
        calls.push({ method: 'continue', input });
        stage = 'running';
        return { ok: true };
      },
      async worktreeL1Stop(input) {
        calls.push({ method: 'stop', input });
        stage = 'unknown';
        return { ok: true };
      },
      async worktreeL1Accept(input) {
        calls.push({ method: 'accept', input });
        return { ok: true };
      },
    };
    window.goalFixtureCalls = calls;
    const controller = window.OpenBotSessionHealth.init({ bridge, getContext: () => ctx,
      mount: document.querySelector('#health'), goalStatusRegion: document.querySelector('#goal-live') });
    window.setGoalFixtureStage = next => { stage = next; return controller.refresh(); };
    await controller.refresh();
  });
}

async function captureBothThemes(page, name, reveal = null) {
  if (process.env.OPENBOT_CAPTURE_GOAL_UI !== '1') return;
  fs.mkdirSync(evidence, { mode: 0o700, recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(value => {
      document.documentElement.dataset.theme = value;
      document.querySelector('#health').scrollTop = 0;
    }, theme);
    if (reveal) await reveal.scrollIntoViewIfNeeded();
    const screenshot = path.join(evidence, `goal-${name}-${theme}.png`);
    await page.locator('#health').screenshot({ path: screenshot, animations: 'disabled' });
    process.stdout.write(`Screenshot ${screenshot}\n`);
  }
}

test('Goal UI opts in, addresses the exact active run, preserves unknown outcomes and keeps ordinary L1 working', { timeout: 20000 }, async t => {
  const browser = await chromium.launch({ headless: true,
    ...(fs.existsSync(chrome) ? { executablePath: chrome } : {}), args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1120 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route(/^https?:/u, route => { externalRequests.push(route.request().url()); return route.abort(); });
  await openFixture(page);

  await action(page, 'toggle-dispatch').click();
  assert.equal(await field(page, 'toggle').isChecked(), false);
  assert.equal(await field(page, 'workerBotId').count(), 0);
  await field(page, 'task').fill('更新交付文档');
  await field(page, 'toggle').click();
  assert.deepEqual(await field(page, 'workerBotId').locator('option').evaluateAll(options => options.map(option => option.value)),
    ['', 'worker_local', 'worker_dsh']);
  assert.deepEqual(await field(page, 'supervisorBotId').locator('option').evaluateAll(options => options.map(option => option.value)),
    ['', 'supervisor']);
  const autoToggle = page.getByRole('checkbox', { name: '允许自动修复一次' });
  const discussionToggle = page.getByRole('checkbox', { name: '启用复核讨论' });
  assert.equal(await autoToggle.isChecked(), false);
  assert.equal(await discussionToggle.isChecked(), false);
  const repairHintId = await autoToggle.getAttribute('aria-describedby');
  assert.match(await page.locator('#' + repairHintId).textContent(), /宿主证据检查失败且监督 Bot 明确建议继续[\s\S]*额度 1 次，采纳仍需你确认/u);
  const discussionHintId = await discussionToggle.getAttribute('aria-describedby');
  assert.match(await page.locator('#' + discussionHintId).textContent(), /另发一次不使用工具的评议请求[\s\S]*讨论只提供建议/u);
  await field(page, 'workerBotId').selectOption('worker_local');
  await field(page, 'supervisorBotId').selectOption('supervisor');
  await field(page, 'file').fill('docs/delivery.md');
  await field(page, 'contains').fill('交付内容已核对');
  const formSizes = await page.locator('[data-sh-goal-field]').evaluateAll(nodes => nodes.map(node => parseFloat(getComputedStyle(node).fontSize)));
  assert(formSizes.every(size => size >= 11));
  await captureBothThemes(page, 'opt-in');
  await captureBothThemes(page, 'opt-in-submit', action(page, 'worktree-dispatch'));
  await action(page, 'worktree-dispatch').click();

  await action(page, 'goal-continue').waitFor({ state: 'visible' });
  const goalCard = page.locator('[data-lease-id="lease_goal"].ob-sh-card');
  assert.equal(await page.getByText('不应展示的其他项目任务').count(), 0);
  assert.match(await goalCard.innerText(), /项目监督官[\s\S]*1 \/ 2[\s\S]*未通过 · docs\/delivery\.md/u);
  assert.match(await goalCard.innerText(), /自动修复额度\s+未启用/u);
  assert.match(await goalCard.innerText(), /复核讨论\s+未启用/u);
  assert.equal(await action(page, 'worktree-accept').isDisabled(), true);
  const callRecords = () => page.evaluate(() => window.goalFixtureCalls);
  assert.deepEqual((await callRecords())[0], { method: 'dispatch', input: {
    spaceId: 'personal', scopeRevision: 4, projectId: 'project_goal', workerBotId: 'worker_local',
    goalSupervision: { supervisorBotId: 'supervisor', check: { file: 'docs/delivery.md', contains: '交付内容已核对' },
      autoRepair: false, reviewDiscussion: false },
    goal: '更新交付文档', prompt: '更新交付文档', requestedAutonomyLevel: 'L1',
  } });
  assert((await goalCard.locator('.ob-sh-meta-label, .ob-sh-meta-value, button').evaluateAll(nodes =>
    nodes.map(node => parseFloat(getComputedStyle(node).fontSize)))).every(size => size >= 11));
  assert.doesNotMatch(await goalCard.innerText(), /\p{Extended_Pictographic}/u);
  await captureBothThemes(page, 'pending-round');
  await action(page, 'goal-continue').click();
  await goalCard.getByText('正在执行', { exact: true }).waitFor();
  await action(page, 'goal-stop').click();
  await goalCard.getByText('结果待核查', { exact: true }).waitFor();
  const [, continueCall, stopCall] = await callRecords();
  const common = { spaceId: 'personal', scopeRevision: 4, projectId: 'project_goal', leaseId: 'lease_goal',
    runId: 'run_goal', expectedControlEpoch: 3 };
  const { operationId: continueOp, ...continueInput } = continueCall.input;
  const { operationId: stopOp, ...stopInput } = stopCall.input;
  assert.equal(typeof continueOp, 'string');
  assert.equal(typeof stopOp, 'string');
  assert.notEqual(continueOp, stopOp);
  assert.equal(continueCall.method, 'continue');
  assert.equal(stopCall.method, 'stop');
  assert.deepEqual(continueInput, { ...common, expectedRevision: 19, humanConfirmed: true });
  assert.deepEqual(stopInput, { ...common, expectedRevision: 20 });
  assert.equal(await action(page, 'goal-stop').count(), 0);
  assert.equal(await action(page, 'goal-continue').count(), 0);
  assert.equal(await action(page, 'worktree-accept').isDisabled(), true);
  assert.match(await page.locator('#goal-live').textContent(), /结果待核查/u);
  assert.match(await goalCard.innerText(), /未自动重试/u);

  await action(page, 'toggle-dispatch').click();
  assert.equal(await field(page, 'toggle').isChecked(), false);
  await field(page, 'task').fill('旧版 L1 任务');
  await action(page, 'worktree-dispatch').click();
  const legacy = page.locator('[data-lease-id="lease_legacy"].ob-sh-card');
  await legacy.waitFor({ state: 'visible' });
  assert.equal(await action(legacy, 'worktree-accept').isEnabled(), true);
  const calls = await callRecords();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3], { method: 'dispatch', input: { spaceId: 'personal', scopeRevision: 4,
    projectId: 'project_goal', threadId: 'thread_original', workerBotId: 'worker_local',
    goal: '旧版 L1 任务', prompt: '旧版 L1 任务', requestedAutonomyLevel: 'L1' } });

  await action(page, 'toggle-dispatch').click();
  await field(page, 'task').fill('验证 DSH 的自动修复');
  await field(page, 'toggle').check();
  assert.equal(await autoToggle.isChecked(), false);
  assert.equal(await discussionToggle.isChecked(), false);
  const dshHint = page.getByText(/所选 DSH Bot 可能将你批准的 UTF-8 证据文件内容/u);
  assert.equal(await dshHint.isVisible(), false);
  await field(page, 'workerBotId').selectOption({ label: '本机 DSH 编码 · DSH' });
  assert.equal(await dshHint.isVisible(), true);
  assert.match(await dshHint.textContent(), /内容发送给执行模型。它的读取与写入工具仅可访问该文件/u);
  assert.match(await field(page, 'workerBotId').getAttribute('aria-describedby'), /\bob-sh-goal-dsh-hint\b/u);
  await field(page, 'supervisorBotId').selectOption('supervisor');
  await field(page, 'file').fill('docs/delivery.md');
  await field(page, 'contains').fill('交付内容已核对');
  await discussionToggle.check();
  assert.equal(await autoToggle.isChecked(), false);
  await autoToggle.focus();
  await page.keyboard.press('Space');
  assert.equal(await autoToggle.isChecked(), true);
  assert.equal(await discussionToggle.isChecked(), true);
  await captureBothThemes(page, 'auto-repair-opt-in', autoToggle);
  await action(page, 'worktree-dispatch').click();
  await goalCard.getByText('已用 0 / 1 次', { exact: true }).waitFor();
  assert.match(await goalCard.innerText(), /复核讨论\s+已启用/u);
  assert.deepEqual((await callRecords())[4], { method: 'dispatch', input: {
    spaceId: 'personal', scopeRevision: 4, projectId: 'project_goal', workerBotId: 'worker_dsh',
    goalSupervision: { supervisorBotId: 'supervisor', check: { file: 'docs/delivery.md', contains: '交付内容已核对' },
      autoRepair: true, reviewDiscussion: true },
    goal: '验证 DSH 的自动修复', prompt: '验证 DSH 的自动修复', requestedAutonomyLevel: 'L1',
  } });
  assert.equal(await action(goalCard, 'worktree-accept').isDisabled(), true);
  await page.evaluate(() => window.setGoalFixtureStage('repairing'));
  await goalCard.getByText('已用 1 / 1 次', { exact: true }).waitFor();
  assert.match(await page.locator('#goal-live').textContent(), /已使用自动修复额度/u);
  assert.equal(await goalCard.getByRole('heading', { name: '第 2 轮 · 自动修复' }).count(), 1);
  assert.equal(await action(goalCard, 'goal-continue').count(), 0);
  assert.equal(await action(goalCard, 'worktree-accept').isDisabled(), true);
  await page.evaluate(() => window.setGoalFixtureStage('awaiting'));
  await goalCard.getByText('待人工采纳', { exact: true }).waitFor();
  const rounds = goalCard.getByRole('list', { name: '各轮执行记录' });
  assert.match(await rounds.innerText(), /第 1 轮 · 首次执行[\s\S]*未通过 · docs\/delivery\.md[\s\S]*第 2 轮 · 自动修复[\s\S]*通过 · docs\/delivery\.md/u);
  const [initialRound, repairRound] = await rounds.getByRole('listitem').all();
  assert.match(await initialRound.innerText(), /宿主改动统计 · 1 个文件 \(\+0 \/ −0\) · 其中 1 个未跟踪[\s\S]*评议意见 · 首轮证据缺少约定文字[\s\S]*监督复核 · 项目监督官 · 建议再执行一轮/u);
  assert.match(await repairRound.innerText(), /宿主改动统计 · 1 个文件 \(\+5 \/ −2\)[\s\S]*评议意见 · 修复后的证据已包含验收文字[\s\S]*监督复核 · 项目监督官 · 建议采纳/u);
  assert.equal(await goalCard.getByText(/第二轮证据完整，待你采纳。/u).count(), 1);
  const adoption = action(goalCard, 'worktree-accept');
  assert.equal(await adoption.isEnabled(), true);
  assert.equal((await callRecords()).length, 5);
  await captureBothThemes(page, 'auto-repair-rounds', rounds);
  await captureBothThemes(page, 'auto-repair-adopt', adoption);
  await adoption.click();
  assert.deepEqual((await callRecords())[5], { method: 'accept', input: {
    spaceId: 'personal', projectId: 'project_goal', taskId: 'task_goal', leaseId: 'lease_goal', action: 'continue_local',
    humanConfirmed: true, requestedAutonomyLevel: 'L1', expectedRevision: 20, expectedControlEpoch: 3,
  } });

  await page.evaluate(() => window.setGoalFixtureStage('empty'));
  await action(page, 'toggle-dispatch').click();
  await field(page, 'task').fill('只启用复核讨论');
  await field(page, 'toggle').check();
  await field(page, 'workerBotId').selectOption('worker_local');
  await field(page, 'supervisorBotId').selectOption('supervisor');
  await field(page, 'file').fill('docs/delivery.md');
  await field(page, 'contains').fill('交付内容已核对');
  await discussionToggle.check();
  assert.equal(await autoToggle.isChecked(), false);
  await action(page, 'worktree-dispatch').click();
  await action(goalCard, 'goal-continue').waitFor({ state: 'visible' });
  const discussionOnly = (await callRecords())[6].input.goalSupervision;
  assert.equal(discussionOnly.reviewDiscussion, true);
  assert.equal(discussionOnly.autoRepair, false);
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
