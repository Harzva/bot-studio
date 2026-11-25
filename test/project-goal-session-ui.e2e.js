'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const renderer = path.join(repo, 'renderer');
const evidence = '/Volumes/SanDisk/OpenBot/goal-supervision-20261125/evidence';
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
      { id: 'worker_cli', name: '仅 CLI', agent: { id: 'codex', transport: 'cli' } },
      { id: 'worker_remote', name: '远程编码', executionLocation: 'remote', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'worker_space', name: '团队编码', workspaceInstanceId: 'instance', agent: { id: 'codex', transport: 'appserver' } },
      { id: 'supervisor', name: '项目监督官', harness: 'dsh' },
    ] };
    const calls = [];
    let stage = 'empty';
    let legacy = false;
    const supervisors = [{ id: 'supervisor', name: '项目监督官' }];
    function goalDelivery(projectId = ctx.projectId) {
      const waiting = stage === 'waiting';
      const unknown = stage === 'unknown';
      return {
        lease: { id: 'lease_goal', runId: 'run_goal', projectId, revision: waiting ? 19 : 20, controlEpoch: 3,
          status: unknown ? 'quarantined' : 'active', branch: 'openbot/goal-delivery',
          worktreeDisplayPath: '工作树/交付文档', ...(unknown ? { outcomeUnknownReason: '执行器连接已中断' } : {}) },
        run: { id: 'run_goal' },
        task: { goal: '更新交付文档' },
        goalSupervision: {
          status: unknown ? 'unknown' : waiting ? 'needs_user' : 'running',
          outcome: unknown ? 'unknown' : waiting ? 'failed' : null,
          supervisorBotId: 'supervisor', round: waiting ? 1 : 2, maxRounds: 2,
          canContinue: waiting, canStop: !unknown, canAccept: false,
          evidence: waiting ? { status: 'failed', path: 'docs/delivery.md', sha256: 'a'.repeat(64) } : null,
          review: waiting ? { reviewerId: 'supervisor', status: 'continue', reason: '交付文档缺少约定的验收文字。' } : null,
        },
      };
    }
    const bridge = {
      sessionHealthGet: async () => ({ ok: true, hasThread: false }),
      worktreeL1Status: async () => ({ ok: true, goalSupervisors: supervisors,
        deliveries: [
          ...(stage === 'empty' ? [] : [goalDelivery(), { ...goalDelivery('unrelated_project'), task: { goal: '不应展示的其他项目任务' } }]),
          ...(legacy ? [{ lease: { id: 'lease_legacy', projectId: ctx.projectId, revision: 5, controlEpoch: 0,
            status: 'settled', branch: 'openbot/l1', worktreeDisplayPath: '工作树/旧任务' }, task: { goal: '旧版 L1 任务' },
            verifierReceipt: { ok: true, checksCount: 1 } }] : []),
        ] }),
      async worktreeL1Dispatch(input) {
        calls.push({ method: 'dispatch', input });
        if (input.goalSupervision) stage = 'waiting'; else legacy = true;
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
    };
    window.goalFixtureCalls = calls;
    await window.OpenBotSessionHealth.init({ bridge, getContext: () => ctx,
      mount: document.querySelector('#health'), goalStatusRegion: document.querySelector('#goal-live') }).refresh();
  });
}

async function captureBothThemes(page, name, reveal = null) {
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
    ['', 'worker_local']);
  assert.deepEqual(await field(page, 'supervisorBotId').locator('option').evaluateAll(options => options.map(option => option.value)),
    ['', 'supervisor']);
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
  assert.equal(await action(page, 'worktree-accept').isDisabled(), true);
  const callRecords = () => page.evaluate(() => window.goalFixtureCalls);
  assert.deepEqual((await callRecords())[0], { method: 'dispatch', input: {
    spaceId: 'personal', scopeRevision: 4, projectId: 'project_goal', workerBotId: 'worker_local',
    goalSupervision: { supervisorBotId: 'supervisor', check: { file: 'docs/delivery.md', contains: '交付内容已核对' } },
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
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
