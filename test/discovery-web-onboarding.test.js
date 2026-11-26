'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const { DiscoveryOverviewServer, renderDiscoveryOverviewHtml, writeStaticOverviewReport } = require('../src/discovery-web-overview');
const { starterProfiles } = require('../src/discovery-starter-profiles');

const chrome = process.env.DISCOVERY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const botRef = { type: 'BotInstanceRef', id: 'ref-existing' };

function fixtureProject(id, name, priority) {
  const directory = '/fixture/' + id;
  return {
    id, name, type: 'software', status: 'new', canonicalPath: directory,
    existingProjects: [], roots: [{ path: directory, name, status: 'ready', existingProjects: [] }],
    recommendedStarterProfileId: 'engineering',
    recommendedBotProfile: { name: name + ' Bot', persona: '工程建议提示词', skills: ['校验输入'], revision: 'test-revision' },
    summary: { canonicalPath: directory, gitBranch: 'main', readmeExcerpt: 'PRIVATE README EXCERPT', manifests: ['package.json'], topEntries: ['src'] },
    reportDetails: { git: true, fileCount: null, fileEvidenceCount: 3, quality: { score: 72 }, sourceRecords: [{ runtime: 'codex', accountLabel: '示例 Codex 账号', sessionCount: 2 }] },
    priority: { score: priority, tier: 'high', reasons: ['观察到活跃会话'] },
    metrics: {
      sessionCount: 2, agentCount: 1, activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 2 }],
      lastActiveAt: 1_700_000_000_000, tokenTotal: 1200, tokenStatus: 'partial',
      humanInterventions: 2, humanInterventionsSource: 'session-floor',
      recentSessions: [{ runtime: 'codex', runtimeLabel: 'Codex', title: 'PRIVATE FIRST PROMPT', updatedAtMs: 1_700_000_000_000,
        tokens: 800, tokenStatus: 'measured', userTurns: 3, userTurnsStatus: 'measured' }]
    }
  };
}

function fixturePayload() {
  const one = fixtureProject('one', '工程一', 90);
  const two = fixtureProject('two', '工程二', 75);
  const bound = fixtureProject('bound', '已有工程', 70);
  const target = { id: 'registered', name: '已登记工程' };
  bound.status = 'existing';
  bound.existingProjects = [{ ...target, bots: [{ ref: botRef, name: '已有 BOT', role: 'owner' }] }];
  bound.roots[0].existingProjects = [target];
  bound.recommendedBot = { botRef, matchKind: 'binding', botName: '已有 BOT' };
  const scratch = fixtureProject('scratch', '临时目录', 9);
  return {
    scanId: 'scan-one', scopeRevision: 2, spaceId: 'personal', vaultName: '新资料库',
    generatedAt: '2026-11-26T08:00:00Z', coverage: { complete: false, entriesVisited: 10, filesRead: 3, limitsReached: ['maxEntries'],
      exceptions: [{ path: 'PRIVATE EXCEPTION PATH', code: 'EACCES' }] },
    projects: [one, two, bound, scratch], starterProfiles, bots: [{ ref: botRef, botId: 'bot-id', name: '已有 BOT', avatar: 'studio-kb' }],
    relations: [{ parentPath: one.canonicalPath, childPath: two.canonicalPath }]
  };
}

test('static report is private and omits live transport and session or README content', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-discovery-web-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = fixturePayload();
  payload.projects[0].recommendedBotProfile.evidence = ['PRIVATE FIRST PROMPT'];
  const html = renderDiscoveryOverviewHtml({ payload, staticSnapshot: true, apiBaseUrl: 'http://127.0.0.1:9123', token: 'ACCESS SECRET' });
  assert.doesNotMatch(html, /9123|ACCESS SECRET|PRIVATE FIRST PROMPT|PRIVATE README EXCERPT|PRIVATE EXCEPTION PATH/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  const file = writeStaticOverviewReport(dir, payload);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(file, 'utf8'), /示例 Codex 账号/);
});

test('loopback overview rejects foreign POST origins and carries referrer policy', async t => {
  let calls = 0;
  const server = new DiscoveryOverviewServer({
    getPreview: fixturePayload,
    onImport: () => { calls++; return { projects: [] }; }
  });
  t.after(() => server.close());
  const url = new URL(await server.overviewUrl());
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  url.pathname = '/api/import';
  const response = await fetch(url, {
    method: 'POST',
    headers: { Origin: 'https://invalid.example', 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(response.status, 403);
  assert.equal(calls, 0);
});

test('browser previews ownership and shared roles, then retries the exact confirmed import', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const requests = [];
  const server = new DiscoveryOverviewServer({
    getPreview: fixturePayload,
    onImport: body => {
      requests.push(body);
      if (requests.length === 1) throw new Error('fixture disconnected');
      const profiles = new Set();
      return {
        projects: body.projects.map(item => {
          const starter = item.starterProfileId;
          const created = !!item.createBot || !!starter && !profiles.has(starter);
          if (starter) profiles.add(starter);
          return {
            id: 'saved-' + item.projectId,
            scanProjectId: item.projectId,
            name: item.projectId,
            botRef: item.botRef || (starter || item.createBot ? { type: 'BotInstanceRef', id: starter || item.projectId } : null),
            botCreated: created,
            botName: starter ? '工程开发 BOT' : '已有 BOT',
            handoff: item.projectId === 'one' ? { projectId: 'saved-one', delivered: false } : null,
          };
        })
      };
    }
  });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 398, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(await server.overviewUrl());
  const confirm = page.locator('#btn-confirm-import');
  const card = id => page.locator('.project-card[data-project-id="' + id + '"]');
  const select = id => card(id).locator('select[aria-label$=" 选择目标 Bot"]');
  const checkbox = id => card(id).locator('input[aria-label^="选择导入 "]');

  assert.equal(await confirm.isDisabled(), true);
  assert.equal(requests.length, 0);
  assert.equal(await select('one').inputValue(), ':starter:engineering');
  assert.equal(await select('two').inputValue(), ':starter:engineering');
  assert.equal(await select('bound').inputValue(), botRef.id);
  assert.match(await page.locator('#discovery-note').innerText(), /新资料库.*部分覆盖/);
  assert.match(await card('one').innerText(), /工程开发.*扫描会话/s);
  assert.equal(await card('one').locator('img').first().evaluate(img => img.naturalWidth > 0), true);
  await card('one').locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.match(await card('one').innerText(), /72 \/ 100.*示例 Codex 账号.*800.*用户输入 · 3 次.*角色提示词/s);
  assert.doesNotMatch(await card('one').innerText(), /PRIVATE/);

  await page.locator('#project-graph > summary').click();
  await page.locator('#graph-layout .graph-lane').first().waitFor();
  assert.match(await page.locator('#graph-layout').innerText(), /Codex.*工程一.*工程二.*共享角色/s);

  for (const id of ['one', 'two', 'bound']) await checkbox(id).check();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 1 个 BOT（1 个共享，0 个专属）.*1 个工程关联已有 BOT/);
  await checkbox('scratch').check();
  await select('scratch').selectOption(':create-bot');
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 2 个 BOT（1 个共享，1 个专属）/);
  await confirm.click();
  await page.locator('#status-banner.is-error').waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].projects[0].starterProfileId, 'engineering');
  assert.equal(requests[0].projects[1].starterProfileId, 'engineering');
  assert.deepEqual(requests[0].projects[2].botRef, botRef);
  assert.equal(requests[0].projects[2].existingProjectId, 'registered');
  assert.equal(requests[0].projects[3].profileRevision, 'test-revision');
  assert.equal(requests[0].projects[3].useRecommendedProfile, true);

  await page.reload();
  for (const id of ['one', 'two', 'bound', 'scratch']) await checkbox(id).check();
  await select('scratch').selectOption(':create-bot');
  await confirm.click();
  await page.locator('#status-banner.is-success').waitFor();
  assert.deepEqual(requests[0], requests[1]);
  assert.match(await page.locator('#status-banner').innerText(), /已确认导入 4 个工程 · 实际新建 2 个 BOT/);
  assert.match(await page.locator('#status-banner').innerText(), /交接材料可查看/);
  assert.doesNotMatch(await page.locator('#status-banner').innerText(), /交接材料已送达/);
  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});


test('BOT view opens full existing and suggested project rosters and counts a saved shared role as reuse', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const [one, two, bound, scratch] = payload.projects;
  const starterRef = { type: 'BotInstanceRef', id: 'ref-starter' };
  payload.bots.push({ ref: starterRef, botId: 'starter-saved', starterProfileId: 'engineering', name: '工程协作伙伴', avatar: 'studio-t1' });
  payload.botBindings = [{
    botRef,
    projects: [
      { id: 'registered', name: '已登记工程', role: 'owner', scanProjectIds: [bound.id] },
      { id: 'another', name: '未在本轮扫描的工程', role: 'participant', scanProjectIds: [] },
    ],
  }];
  payload.starterRoleGroups = [{ profileId: 'engineering', projectIds: [one.id, two.id], existingBotRef: starterRef, evidence: ['共用开发工作方式'] }];
  one.starterRecommendations = [{ profileId: 'engineering', evidence: ['目录有工程入口'] }];
  two.starterRecommendations = [{ profileId: 'engineering', evidence: ['会话涉及工程维护'] }];
  bound.starterRecommendations = [];
  scratch.starterRecommendations = [];
  scratch.recommendedStarterProfileId = '';
  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => assert.fail('Reviewing both views should not send an import request.')
  });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await server.overviewUrl());

  const newProject = page.locator('[data-project-id="one"]');
  assert.equal(await page.locator('[data-project-id="scratch"] select[aria-label$=" 选择目标 Bot"]').inputValue(), ':project-only');

  await page.locator('#btn-view-bots').click();
  assert.equal(await page.locator('#view-projects').isVisible(), false);
  assert.match(await page.locator('#bot-directory-summary').innerText(), /2 个已有 BOT.*0 个建议新增共享角色.*0 个计划新建.*0 个计划复用/);
  const existing = page.locator('[data-bot-key="ref-existing"]');
  await existing.locator('summary').click();
  assert.match(await existing.innerText(), /2 已绑定工程.*已登记工程.*负责.*未在本轮扫描的工程.*参与/s);
  assert.equal(await existing.locator('summary img').first().evaluate(img => img.naturalWidth > 0), true);
  const starter = page.locator('[data-bot-key="ref-starter"]');
  await starter.locator('summary').click();
  await starter.getByRole('button', { name: '选择全部 2 个可导入推荐工程' }).click();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 0 个 BOT.*2 个工程关联已有 BOT/);
  await starter.getByRole('checkbox', { name: '选择 工程二 给 工程协作伙伴' }).uncheck();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 0 个 BOT.*1 个工程关联已有 BOT/);
  assert.equal(await page.locator('#btn-confirm-import').isEnabled(), true);
  assert.match(await page.locator('#bot-directory-summary').innerText(), /2 个已有 BOT.*0 个建议新增共享角色.*0 个计划新建.*1 个计划复用/);
  await page.locator('#bot-filter').selectOption('planned');
  assert.equal(await page.locator('#bot-directory > details').count(), 1);
  assert.match(await starter.innerText(), /2 推荐工程.*1 本次选中的工程.*工程一.*工程二/s);
  await starter.getByRole('button', { name: '工程二' }).click();
  assert.equal(await page.locator('#view-projects').isVisible(), true);
  assert.equal(await page.locator('[data-project-id="two"] details').evaluate(details => details.open), true);
  assert.equal(await newProject.locator('input[aria-label^="选择导入 "]').isChecked(), true);
});

test('GrokBot discovery shows source, preserves bound roles, and submits one reusable Profile across projects', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const [one, two, bound, scratch] = payload.projects;
  const profile = { id: 'grok-role', name: '工程交付 BOT', avatar: 'studio-kb', source: 'grokbot', sourceLabel: 'Grok Bot Desktop',
    reason: '本机工作目录与工程一致', configAvailable: true, projectIds: [one.id, two.id, bound.id, scratch.id],
    matchedRoots: payload.projects.map(project => ({ projectId: project.id, rootPath: project.canonicalPath })) };
  one.roots.push({ path: '/fixture/one-sibling', name: '另一工作树', status: 'ready', existingProjects: [] });
  const rosterOnly = { id: 'grok-roster', name: '调研名单成员', source: 'grokbot', sourceLabel: 'Grok Bot',
    configAvailable: false, projectIds: [one.id, two.id] };
  payload.discoveredBots = [{ ...profile, matchedRoots: [...profile.matchedRoots, { projectId: one.id, rootPath: 'PRIVATE UNAPPROVED ROOT' }],
    profile: { persona: 'PRIVATE PROFILE TEXT', apiKey: 'PRIVATE LEGACY KEY' } }, rosterOnly,
    { id: 'grok-optional', name: '质量核对 BOT', source: 'grokbot', configAvailable: true, projectIds: [] },
    { id: 'grok-imported', name: '已导入 Grok BOT', source: 'grokbot', configAvailable: true, projectIds: [],
      alreadyImportedBotId: 'already-imported' }];
  payload.bots.push({ ref: { type: 'BotInstanceRef', id: 'ref-grok-imported' }, botId: 'already-imported', name: '已导入 Grok BOT' });
  for (const project of [one, two, bound]) project.recommendedDiscoveredBot = { ...profile, matchKind: 'path' };
  scratch.recommendedDiscoveredBot = { ...profile, matchKind: 'name' };
  payload.bots[0] = { ...payload.bots[0], source: 'market', sourceLabel: '来自 BOT 市场' };
  assert.doesNotMatch(renderDiscoveryOverviewHtml({ payload, staticSnapshot: true }), /PRIVATE PROFILE TEXT|PRIVATE LEGACY KEY|PRIVATE UNAPPROVED ROOT/);
  const requests = [];
  const server = new DiscoveryOverviewServer({ getPreview: () => payload, onImport: body => {
    requests.push(body);
    return { projects: body.projects.map((item, index) => ({
      id: 'saved-' + item.projectId, name: item.projectId, scanProjectId: item.projectId,
      botRef: { type: 'BotInstanceRef', id: 'same-imported-bot' }, botName: profile.name, botCreated: index === 0,
      discoveredBotId: item.discoveredBotId
    })) };
  } });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1050, height: 840 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(await server.overviewUrl());
  const card = id => page.locator('[data-project-id="' + id + '"]');
  const select = id => card(id).locator('select[aria-label$=" 选择目标 Bot"]');
  assert.equal(await select('one').inputValue(), ':discovered:grok-role');
  assert.equal(await select('two').inputValue(), ':discovered:grok-role');
  assert.equal(await select('bound').inputValue(), 'ref-existing');
  assert.equal(await select('scratch').inputValue(), ':starter:engineering');
  assert.equal(await select('one').locator('option[value=":discovered:grok-roster"]').count(), 0);
  assert.equal(await select('one').locator('option[value=":discovered:grok-optional"]').count(), 1);
  const matchedRoot = card('one').locator('[data-focus-key="one:root:0"]');
  await matchedRoot.uncheck();
  assert.equal(await select('one').locator('option[value=":discovered:grok-role"]').count(), 0);
  assert.equal(await select('one').inputValue(), ':starter:engineering');
  await matchedRoot.check();
  await card('one').locator('[data-focus-key="one:root:1"]').uncheck();
  assert.equal(await select('one').inputValue(), ':discovered:grok-role');
  await page.locator('#project-graph > summary').click();
  await page.locator('#graph-layout .graph-lane').first().waitFor();
  assert.match(await page.locator('#graph-layout').innerText(), /导入并复用.*工程交付 BOT.*Grok Bot Desktop/);
  await page.locator('#btn-view-bots').click();
  assert.match(await page.locator('#bot-directory-summary').innerText(), /2 份可导入配置 · 1 条本机 BOT 名录/);
  assert.equal(await page.locator('[data-bot-key="ref-grok-imported"]').count(), 1);
  assert.equal(await page.locator('[data-bot-key=":discovered:grok-imported"]').count(), 0);
  const row = page.locator('[data-bot-key=":discovered:grok-role"]');
  const roster = page.locator('[data-bot-key=":discovered:grok-roster"]');
  await row.locator('summary').click();
  await roster.locator('summary').click();
  assert.match(await roster.innerText(), /档案参考.*Grok Bot/);
  assert.equal(await roster.getByRole('checkbox').count(), 0);
  assert.equal(await row.locator('summary img').first().evaluate(img => img.naturalWidth > 0), true);
  assert.match(await row.innerText(), /\/fixture\/one/);
  assert.match(await page.locator('[data-bot-key="ref-existing"] summary').innerText(), /来自 BOT 市场/);
  await row.getByRole('checkbox', { name: '选择 工程一 给 工程交付 BOT' }).check();
  await row.getByRole('checkbox', { name: '选择 工程二 给 工程交付 BOT' }).check();
  assert.equal(requests.length, 0);
  assert.match(await page.locator('#import-plan').innerText(), /已选 2 个工程.*导入并复用 1 个 BOT Profile/);
  if (process.env.OPENBOT_GROKBOT_UI_EVIDENCE) {
    await page.screenshot({ path: path.join(process.env.OPENBOT_GROKBOT_UI_EVIDENCE, 'grokbot-roster.png'), fullPage: true });
    await page.locator('#btn-theme').click();
    await page.screenshot({ path: path.join(process.env.OPENBOT_GROKBOT_UI_EVIDENCE, 'grokbot-roster-dark.png'), fullPage: true });
  }
  await page.locator('#btn-confirm-import').click();
  await page.locator('#status-banner.is-success').waitFor();
  assert.deepEqual(requests[0].projects, [one, two].map(project => ({
    projectId: project.id, rootPaths: [project.canonicalPath], discoveredBotId: profile.id
  })));
  assert.match(await page.locator('#status-banner').innerText(), /已确认导入 2 个工程 · 实际新建 1 个 BOT.*已导入并复用/s);
  assert.deepEqual(errors, []);
});
