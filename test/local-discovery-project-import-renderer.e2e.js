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
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-dark-theme.css') });
    await page.addStyleTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.css') });
    await page.addScriptTag({ path: path.join(__dirname, '../renderer/openbot-local-discovery.js') });
    await page.evaluate(() => {
      const first = '/fixture/project/main';
      const sibling = '/fixture/project/side';
      const changed = '/fixture/project/missing';
      const existing = { id: 'registered-project', name: '已有工程', rootId: 'registered-root' };
      const owner = { ref: { type: 'BotInstanceRef', id: 'owner-bot' }, name: '原负责人', role: 'owner' };
      const participant = { ref: { type: 'BotInstanceRef', id: 'participant-bot' }, name: '工程 BOT', role: 'participant' };
      const inventory = { id: 'existing-scan', status: 'complete', projects: [{ id: 'candidate-repo' }] };
      const roots = [
        { path: first, name: '主工作树', status: 'ready', existingProjects: [existing] },
        { path: sibling, name: '第二工作树', status: 'ready', existingProjects: [] },
        { path: changed, name: '移动的目录', status: 'changed', existingProjects: [] },
      ];
      const recommendedBotProfile = { name: '示例工程 BOT', executorId: 'auto', role: 'software', persona: '审阅工作树和现有会话，再按用户指示协助开发。' };
      const discovered = { id: 'grokbot-role', name: '工程交付伙伴', source: 'grokbot', sourceLabel: 'Grok Bot Desktop',
        matchKind: 'path', projectIds: ['candidate-repo', 'new-repo'], configAvailable: true, reason: '本机工作目录与工程一致',
        matchedRoots: [{ projectId: 'candidate-repo', rootPath: first }, { projectId: 'new-repo', rootPath: '/fixture/new-repo' }] };
      window.fixture = { calls: [], scope: { spaceId: 'personal', scopeRevision: 2 },
        stage: 'idle', wrongBotOnce: true, stalePreview: false, multipleLinked: false, opened: [] };
      window.api = { async localDiscovery(action, input) {
        const f = window.fixture;
        f.calls.push({ action, input });
        const state = () => ({ ok: true, roots: [{ path: '/fixture/project', name: '扫描目录' }],
          agentOptions: [
            { id: 'codex', label: 'Codex', available: false, status: 'missing' },
            { id: 'gemini', label: 'Gemini', available: false, status: 'missing' },
            { id: 'aider', label: 'Aider', available: false, status: 'unreadable' },
          ], selectedAgentIds: [], status: f.stage, inventory: ['scanned', 'applied', 'analyzing', 'ready'].includes(f.stage) ? inventory : null,
          ...(f.stage === 'ready' ? { profileId: 'analysis-preview', proposal: { workspaces: [], bots: [] } } : {}),
          ...(f.stage === 'applied' ? { applyStarted: true, application: { status: 'complete' } } : {}), scope: input.scope });
        if (action === 'state') {
          if (f.stage === 'scanning') f.stage = 'scanned';
          return state();
        }
        if (action === 'scan') { f.stage = 'scanning'; return state(); }
        if (action === 'discoverHistory') { f.stage = 'scanned'; return state(); }
        if (action === 'analyze') { f.stage = 'ready'; return state(); }
        if (action === 'previewProjects') return {
          ok: true, scanId: f.stalePreview ? 'stale' : inventory.id, scope: input.scope,
            projects: [{ id: 'candidate-repo', name: '示例工程', type: 'software', agentMarkers: ['AGENTS.md'],
            roots, ...(f.showProfile ? { recommendedBotProfile } : {}),
            ...(f.grokProfile ? { recommendedDiscoveredBot: discovered } : {}),
            existingProjects: [{ ...existing, bots: f.multipleLinked ? [owner, participant] : [owner] }], status: 'existing' },
            ...(f.findHistory ? [{ id: 'new-repo', name: '从历史发现的工程', type: 'software', status: 'new',
              roots: [{ name: '项目目录', path: '/fixture/new-repo', status: 'ready' },
                ...(f.grokProfile ? [{ name: '其他工作树', path: '/fixture/other-worktree', status: 'ready' }] : [])],
              ...(f.grokProfile ? { recommendedDiscoveredBot: discovered } : {}),
              recommendedBotProfile: f.stage === 'ready' ? { ...recommendedBotProfile, name: '工程验证 BOT',
                persona: '按工程依赖运行对应测试。', source: 'analysis', reason: '发现测试和依赖清单', evidence: ['package.json'],
                skills: ['工程验证'], revision: 'analysis-revision-1' } : recommendedBotProfile }] : [])],
          bots: [owner, participant],
          ...(f.grokProfile ? { discoveredBots: [discovered, { id: 'grokbot-roster', name: '仅名单角色', projectIds: ['new-repo'],
            source: 'grokbot', sourceLabel: 'Grok Bot', configAvailable: false }] } : {}),
          relations: [{ parentPath: first, childPath: sibling }],
        };
        if (action === 'importProjects') {
          const selection = input.selection;
          return { ok: true, scope: input.scope, scanId: selection.scanId, operationId: selection.operationId,
            projects: selection.projects.map(row => {
              let bot = row.botRef?.id === participant.ref.id ? participant : row.botRef ? owner : null;
              if (bot && f.wrongBotOnce) { f.wrongBotOnce = false; bot = owner; }
              const link = row.discoveredBotId
                ? { botRef: { type: 'BotInstanceRef', id: 'imported-grok-ref' }, botId: 'imported-grok',
                    botName: discovered.name, botCreated: true, discoveredBotId: f.wrongGrok ? 'wrong-profile' : row.discoveredBotId }
                : row.createBot
                ? { botRef: { type: 'BotInstanceRef', id: 'new-bot-ref' }, botId: 'new-bot', botName: '示例工程 BOT', botCreated: true }
                : bot ? { botRef: bot.ref, botId: 'existing-' + bot.ref.id, botName: bot.name, botCreated: false } : { botRef: null };
              return { id: row.existingProjectId === null ? 'new-project' : existing.id, name: '示例工程', scanProjectId: row.projectId,
                roots: row.rootPaths.map(rootPath => ({ id: 'bound-worktree', path: rootPath })), ...link,
                ...(row.useRecommendedProfile ? { botProfileApplied: !f.keepPriorProfile } : {}) };
            }) };
        }
        throw new Error('Unexpected action: ' + action);
      } };
      document.querySelector('#launch').onclick = () => window.OpenBotLocalDiscovery.open({
        discoverHistory: window.fixture.findHistory === true,
        scope: { ...window.fixture.scope }, getCurrentScope: () => window.fixture.scope,
        onProjectImported: id => window.fixture.opened.push(['open', id]),
        onBotImported: id => window.fixture.opened.push(['bot', id]),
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
    const existingAssignment = form.locator('[data-owld-bot-assignment="candidate-repo"]');
    assert.match(await existingAssignment.innerText(), /负责 原负责人.*本次未选/s);
    await submit.click();
    assert.equal((await operations()).length, 0);
    assert.equal(await root.evaluate(node => node === document.activeElement), true);

    await root.press('Space');
    assert.equal(await root.isChecked(), true);
    assert.equal(await sibling.isChecked(), false);
    assert.equal(await root.evaluate(node => node === document.activeElement), true);
    assert.match(await form.locator('[role=status]').textContent(), /已选 1 份工作树，涉及 1 个工程/);
    const bot = form.locator('[data-owld-import-bot]');
    assert.equal(await bot.inputValue(), 'owner-bot', 'only the confirmed BOT for the destination is selected automatically');
    await bot.selectOption('participant-bot');
    assert.match(await existingAssignment.innerText(), /拟关联 工程 BOT/);
    assert.equal((await operations()).length, 0);
    await submit.click();
    await page.getByRole('status').getByText('导入回执与勾选的工程不一致。').waitFor();
    assert.equal(await page.locator('[data-owld-import-receipt]').count(), 0, 'wrong BOT association cannot look like successful import');
    await submit.click();
    await page.locator('[data-owld-import-open="registered-project"]').waitFor();
    assert.match(await page.locator('.owld-root-row').first().textContent(), /已关联 BOT · 工程 BOT/);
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
    assert.equal(await bot.inputValue(), ':create-bot', 'an unbound destination defaults to creating a BOT');
    await submit.click();
    await page.locator('[data-owld-import-open="new-project"]').waitFor();
    assert.match(await page.locator('.owld-root-row').first().textContent(), /已新建 BOT · 示例工程 BOT/);
    const [, , separate] = await operations();
    assert.deepEqual(separate.input.selection.projects, [{
      projectId: 'candidate-repo', rootPaths: ['/fixture/project/side'], existingProjectId: null, createBot: true,
    }]);
    await page.locator('[data-owld-import-open-bot="new-bot"]').click();
    assert.deepEqual(await page.evaluate(() => window.fixture.opened), [['history', 'registered-project'], ['bot', 'new-bot']]);
    await page.evaluate(() => { window.fixture.stage = 'applied'; window.fixture.multipleLinked = true; });
    await page.locator('#launch').click();
    await root.check();
    assert.match(await page.locator('.owld-status').textContent(), /组织空间方案已应用/);
    assert.equal(await bot.inputValue(), '', 'a destination with several participating BOTs requires a choice');
    await submit.click();
    assert.equal((await operations()).length, 3);
    await bot.selectOption(':project-only');
    await submit.click();
    await page.getByText('本次仅导入工程', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-owld-import-open-bot]').count(), 0);
    const [, , , plain] = await operations();
    assert.deepEqual(plain.input.selection.projects, [{ projectId: 'candidate-repo', rootPaths: ['/fixture/project/main'] }]);
    await page.locator('[data-owld-import-open="registered-project"]').click();
    await page.locator('#launch').click();
    await root.check();
    await page.evaluate(() => { window.fixture.scope.scopeRevision++; });
    await bot.selectOption('participant-bot');
    await submit.click();
    await page.getByText('工作空间已切换，请关闭并重新打开扫描面板。').waitFor();
    assert.equal((await operations()).length, 4);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#launch').evaluate(node => node === document.activeElement), true);
    await page.evaluate(() => { Object.assign(window.fixture, { stage: 'idle', findHistory: true, showProfile: true }); });
    await page.locator('#launch').click();
    await page.locator('[data-owld-importable-count="1"]').waitFor();
    assert.match(await page.locator('[data-owld-importable-count="1"]').innerText(), /发现 1 个可导入工程/);
    assert.equal(await page.locator('[data-owld-action=import-projects]').count(), 1);
    const newBotChoice = form.locator('[data-owld-import-bot="new-repo"]');
    assert.equal(await newBotChoice.inputValue(), ':project-only', 'discovery does not opt the user into BOT creation');
    const newAssignment = form.locator('[data-owld-bot-assignment="new-repo"]');
    assert.match(await newAssignment.innerText(), /新建 示例工程 BOT.*仅导入工程/s);
    await newBotChoice.selectOption(':recommended-bot');
    const profile = form.locator('[data-owld-recommended-profile="new-repo"]');
    assert.equal(await profile.evaluate(node => node.open), true);
    assert.match(await profile.innerText(), /推荐 Bot Profile.*软件工程助手/);
    assert.match(await profile.innerText(), /Auto 智能路由[\s\S]*审阅工作树/);
    assert.equal((await operations()).length, 4);
    await page.getByRole('button', { name: '按工程生成 Bot Profile' }).click();
    await page.getByText('工程分析推荐', { exact: false }).waitFor();
    assert.equal(await newBotChoice.inputValue(), ':project-only', 'a new profile requires fresh consent');
    assert.equal(await form.locator('[data-owld-import-root="/fixture/new-repo"]').isChecked(), true);
    await newBotChoice.selectOption(':recommended-bot');
    assert.match(await profile.innerText(), /工程验证 BOT[\s\S]*发现测试和依赖清单[\s\S]*package.json[\s\S]*工程验证/);
    assert.match(await newAssignment.innerText(), /拟新建 工程验证 BOT/);
    if (process.env.OPENBOT_DISCOVERY_PROFILE_EVIDENCE) {
      await newAssignment.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.OPENBOT_DISCOVERY_PROFILE_EVIDENCE, 'assignments-light.png') });
    }
    if (process.env.OPENBOT_DISCOVERY_PROFILE_EVIDENCE) {
      for (const [theme, width] of [['light', 1440], ['dark', 980]]) {
        await page.setViewportSize({ width, height: 820 });
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await profile.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(process.env.OPENBOT_DISCOVERY_PROFILE_EVIDENCE, `import-${theme}-${width}.png`) });
      }
    }
    await submit.click();
    await page.getByText('已使用推荐 Bot Profile', { exact: true }).waitFor();
    const recommended = (await operations()).at(-1).input.selection.projects;
    assert.deepEqual(recommended, [{ projectId: 'new-repo', rootPaths: ['/fixture/new-repo'], createBot: true, useRecommendedProfile: true, profileRevision: 'analysis-revision-1' }]);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { Object.assign(window.fixture, { stage: 'idle', keepPriorProfile: true }); });
    await page.locator('#launch').click();
    await newBotChoice.selectOption(':recommended-bot');
    await submit.click();
    await page.getByText('已关联此工程之前创建的 BOT，沿用它目前的设置。', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.fixture.calls.filter(row => row.action === 'analyze').length)), 1);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { Object.assign(window.fixture, { stage: 'idle', grokProfile: true, wrongGrok: true }); });
    await page.locator('#launch').click();
    assert.equal(await newBotChoice.inputValue(), ':discovered:grokbot-role');
    assert.match(await newBotChoice.locator('option:checked').innerText(), /导入并复用.*工程交付伙伴.*Grok Bot Desktop/);
    assert.equal(await newBotChoice.locator('option[value=":discovered:grokbot-roster"]').count(), 0);
    assert.match(await newAssignment.innerText(), /工程交付伙伴.*Grok Bot Desktop.*导入并复用.*工程交付伙伴/s);
    const grokRoot = form.locator('[data-owld-import-root="/fixture/new-repo"]');
    await grokRoot.uncheck();
    assert.equal(await newBotChoice.locator('option[value=":discovered:grokbot-role"]').count(), 0);
    await grokRoot.check();
    await form.locator('[data-owld-import-root="/fixture/other-worktree"]').uncheck();
    assert.equal(await newBotChoice.inputValue(), ':discovered:grokbot-role');
    await root.check();
    const existingChoice = form.locator('[data-owld-import-bot="candidate-repo"]');
    assert.equal(await existingChoice.inputValue(), 'owner-bot');
    await root.uncheck();
    if (process.env.OPENBOT_GROKBOT_UI_EVIDENCE) {
      await newBotChoice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.OPENBOT_GROKBOT_UI_EVIDENCE, 'grokbot-native.png') });
    }
    await submit.click();
    await page.getByRole('status').getByText('导入回执与勾选的工程不一致。').waitFor();
    assert.equal(await page.locator('[data-owld-import-receipt]').count(), 0);
    await page.evaluate(() => { window.fixture.wrongGrok = false; });
    await submit.click();
    await page.getByText('已导入并复用 · 工程交付伙伴', { exact: true }).waitFor();
    const retried = (await operations()).slice(-2);
    assert.deepEqual(retried[1], retried[0]);
    assert.deepEqual(retried[0].input.selection.projects, [{ projectId: 'new-repo', rootPaths: ['/fixture/new-repo'], discoveredBotId: 'grokbot-role' }]);
    assert.deepEqual(errors, []);
    console.log('Project import renderer passed history discovery, recommended BOT and GrokBot profile reuse, exact worktree selection, truthful receipts, retry, and navigation.');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
