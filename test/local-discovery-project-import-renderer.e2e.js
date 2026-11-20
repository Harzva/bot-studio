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
    const page = await browser.newPage({ viewport: { width: 980, height: 720 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<button id="launch">扫描本机</button>');
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.css') });
    await page.addScriptTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.js') });
    await page.evaluate(() => {
      const first = '/fixture/project/main';
      const sibling = '/fixture/project/side';
      const changed = '/fixture/project/missing';
      const existing = { id: 'registered-project', name: '已有工程', rootId: 'registered-root' };
      const inventory = { id: 'existing-scan', status: 'complete', projects: [{ id: 'candidate-repo' }] };
      const roots = [
        { path: first, name: '主工作树', status: 'ready', existingProjects: [existing] },
        { path: sibling, name: '第二工作树', status: 'ready', existingProjects: [] },
        { path: changed, name: '移动的目录', status: 'changed', existingProjects: [] },
      ];
      window.fixture = { calls: [], scope: { spaceId: 'personal', scopeRevision: 2 },
        stage: 'idle', retryOnce: true, stalePreview: false, opened: [] };
      window.api = { async localDiscovery(action, input) {
        const f = window.fixture;
        f.calls.push({ action, input });
        const state = () => ({ ok: true, roots: [{ path: '/fixture/project', name: '扫描目录' }],
          agentOptions: [
            { id: 'codex', label: 'Codex', available: false, status: 'missing' },
            { id: 'gemini', label: 'Gemini', available: false, status: 'missing' },
            { id: 'aider', label: 'Aider', available: false, status: 'unreadable' },
          ], selectedAgentIds: [], status: f.stage, inventory: f.stage === 'scanned' ? inventory : null, scope: input.scope });
        if (action === 'state') {
          if (f.stage === 'scanning') f.stage = 'scanned';
          return state();
        }
        if (action === 'scan') { f.stage = 'scanning'; return state(); }
        if (action === 'previewProjects') return {
          ok: true, scanId: f.stalePreview ? 'stale' : inventory.id, scope: input.scope,
            projects: [{ id: 'candidate-repo', name: '示例工程', type: 'software', agentMarkers: ['AGENTS.md'],
            roots, existingProjects: [{ ...existing, bots: [{ name: '原负责人', role: 'owner' }] }], status: 'existing' }],
          bots: [{ ref: { type: 'BotInstanceRef', id: 'participant-bot' }, name: '工程 BOT' }],
          relations: [{ parentPath: first, childPath: sibling }],
        };
        if (action === 'importProjects') {
          if (f.retryOnce) {
            f.retryOnce = false;
            return { ok: false, message: '暂未收到应用回执。' };
          }
          const selection = input.selection;
          return { ok: true, scope: input.scope, scanId: selection.scanId, operationId: selection.operationId,
            projects: selection.projects.map(row => ({ id: row.existingProjectId === null ? 'new-project' : existing.id,
              name: '示例工程', scanProjectId: row.projectId, roots: row.rootPaths.map(rootPath => ({ id: 'bound-worktree', path: rootPath })),
            })) };
        }
        throw new Error('Unexpected action: ' + action);
      } };
      document.querySelector('#launch').onclick = () => window.OpenBotLocalDiscovery.open({
        scope: { ...window.fixture.scope }, getCurrentScope: () => window.fixture.scope,
        onProjectImported: id => window.fixture.opened.push(['open', id]),
        onOpenAgentHistory: id => window.fixture.opened.push(['history', id]),
      });
    });

    await page.locator('#launch').click();
    await page.locator('[data-owld-action=scan]').click();
    const form = page.locator('#owld-project-import');
    const root = page.locator('[data-owld-import-root="/fixture/project/main"]');
    const sibling = page.locator('[data-owld-import-root="/fixture/project/side"]');
    const submit = page.locator('[data-owld-action=import-projects]');
    const operations = () => page.evaluate(() => window.fixture.calls.filter(row => row.action === 'importProjects'));

    await form.waitFor();
    const settings = page.locator('[data-owld-scan-settings]');
    assert.equal(await page.evaluate(() => {
      const formNode = document.querySelector('#owld-project-import');
      const settingsNode = document.querySelector('[data-owld-scan-settings]');
      return !!formNode && !!settingsNode && !!(formNode.compareDocumentPosition(settingsNode) & Node.DOCUMENT_POSITION_FOLLOWING);
    }), true, 'worktree selection is shown before scan settings');
    assert.equal(await settings.evaluate(node => node.open), false, 'scan settings collapse after results arrive');
    assert.equal(await page.locator('[data-owld-scan-diagnostics]').evaluate(node => node.open), false, 'scan diagnostics are collapsed by default');
    assert.match(await form.locator('[role=status]').textContent(), /尚未选择工作树/);
    assert.equal(await page.locator('[data-owld-agent]').count(), 3, 'agent detection selectors remain available');
    await settings.locator(':scope > summary').click();
    const unavailable = page.locator('[data-owld-unavailable-agents]');
    assert.equal(await unavailable.evaluate(node => node.open), false, 'missing agents are collapsed');
    assert.match(await unavailable.textContent(), /未检测到 \(2\)/);
    assert.equal(await page.locator('[data-owld-agent=aider]').isVisible(), true, 'unreadable sources stay visible for diagnosis');
    await unavailable.locator('summary').click();
    assert.equal(await page.locator('[data-owld-agent=codex]').isVisible(), true, 'missing source rows remain available inside their disclosure');
    await unavailable.locator('summary').click();
    assert.equal(await form.locator('input:checked').count(), 0);
    assert.equal(await page.locator('[data-owld-import-root="/fixture/project/missing"]').isDisabled(), true);
    assert.match(await form.textContent(), /父目录 · \/fixture\/project\/main/);
    assert.match(await form.textContent(), /负责 原负责人/);
    await submit.click();
    assert.equal((await operations()).length, 0);
    assert.equal(await root.evaluate(node => node === document.activeElement), true);

    await root.press('Space');
    assert.equal(await root.isChecked(), true);
    assert.equal(await sibling.isChecked(), false);
    assert.equal(await root.evaluate(node => node === document.activeElement), true);
    assert.match(await form.locator('[role=status]').textContent(), /已选 1 份工作树，涉及 1 个工程/);
    await form.locator('[data-owld-import-bot]').selectOption('participant-bot');
    assert.equal((await operations()).length, 0);
    await submit.click();
    await page.getByRole('status').getByText('暂未收到应用回执。').waitFor();
    await submit.click();
    await page.locator('[data-owld-import-open="registered-project"]').waitFor();
    const submitted = await operations();
    assert.equal(submitted.length, 2);
    assert.deepEqual(submitted[0], submitted[1], 'a retry submits the same explicit selection and operation ID');
    assert.deepEqual(submitted[0].input.selection.projects, [{
      projectId: 'candidate-repo',
      rootPaths: ['/fixture/project/main'],
      botRef: { type: 'BotInstanceRef', id: 'participant-bot' },
    }]);
    await page.locator('[data-owld-import-history="registered-project"]').click();
    assert.deepEqual(await page.evaluate(() => window.fixture.opened), [['history', 'registered-project']]);
    await page.locator('.owld-dialog').waitFor({ state: 'detached' });

    await page.evaluate(() => { window.fixture.stalePreview = true; });
    await page.locator('#launch').click();
    await page.getByText('工程列表已变化，请重新扫描。').waitFor();
    assert.equal(await form.count(), 0);
    await page.evaluate(() => { window.fixture.stalePreview = false; });
    await page.locator('[data-owld-action=preview-projects]').click();
    await sibling.check();
    const target = form.locator('[data-owld-import-target]');
    assert.equal(await target.getAttribute('required'), '');
    await submit.click();
    assert.equal((await operations()).length, 2);
    await target.selectOption('new');
    await submit.click();
    await page.locator('[data-owld-import-open="new-project"]').waitFor();
    const [, , separate] = await operations();
    assert.deepEqual(separate.input.selection.projects, [{
      projectId: 'candidate-repo', rootPaths: ['/fixture/project/side'], existingProjectId: null,
    }]);
    await page.locator('[data-owld-import-open="new-project"]').click();
    assert.deepEqual(await page.evaluate(() => window.fixture.opened), [['history', 'registered-project'], ['open', 'new-project']]);
    await page.locator('#launch').click();
    await root.check();
    await page.evaluate(() => { window.fixture.scope.scopeRevision++; });
    await submit.click();
    await page.getByText('工作空间已切换，请关闭并重新打开扫描面板。').waitFor();
    assert.equal((await operations()).length, 3);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#launch').evaluate(node => node === document.activeElement), true);
    assert.equal((await page.evaluate(() => window.fixture.calls.map(row => row.action))).includes('analyze'), false);
    assert.deepEqual(errors, []);
    console.log('Project import renderer passed hierarchy, disclosures, selection count, explicit consent, exact root, BOT selection, safe retry, stale preview, destination, and workspace navigation.');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
