'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');
const { DiscoveryOverviewServer, reportPreview, renderDiscoveryOverviewHtml, writeStaticOverviewReport } = require('../src/discovery-web-overview');
const { starterProfiles } = require('../src/discovery-starter-profiles');
const { validateProfile } = require('../src/meta-profile');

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
  const railBtn = id => page.locator('#projects-list .agent-rail-item[data-project-id="' + id + '"]');
  const railCheckbox = id => page.locator('#projects-list input[data-rail-checkbox-for="' + id + '"]');
  const card = id => page.locator('#project-stage .project-card[data-project-id="' + id + '"]');
  const select = id => card(id).locator('select[aria-label$=" 选择目标 Bot"]');
  const checkbox = id => card(id).locator('input[aria-label^="选择导入 "]');

  assert.equal(await confirm.isDisabled(), true);
  assert.equal(requests.length, 0);
  assert.equal(await railBtn('').count(), 0);
  assert.equal(await page.locator('#projects-list .agent-rail-item').count(), 4);
  assert.equal(await select('one').inputValue(), ':starter:engineering');
  assert.match(await page.locator('#scan-context').innerText(), /新资料库/);
  assert.equal(await page.locator('#scan-context strong').innerText(), '部分覆盖');
  const scanDetails = page.locator('#scan-details');
  assert.equal(await scanDetails.evaluate(el => el.open), false);
  await scanDetails.locator('summary').click();
  assert.match(await scanDetails.locator('ul').innerText(), /记录于|检查|读取|扫描上限/);
  await scanDetails.locator('summary').click();
  assert.match(await card('one').innerText(), /工程开发.*扫描会话/s);
  assert.match(await page.locator('#project-stage').innerText(), /来源 Agent × Session 矩阵（1 个活跃 Agent）/);
  assert.equal(await page.locator('#project-stage img').first().evaluate(img => img.naturalWidth > 0), true);
  await page.locator('#project-stage details > summary').focus();
  await page.keyboard.press('Enter');
  assert.match(await page.locator('#project-stage').innerText(), /72 \/ 100.*示例 Codex 账号.*800.*用户输入 · 3 次.*角色提示词/s);
  assert.doesNotMatch(await page.locator('#project-stage').innerText(), /PRIVATE/);

  await railBtn('two').click();
  assert.equal(await select('two').inputValue(), ':starter:engineering');
  await railBtn('bound').click();
  assert.equal(await select('bound').inputValue(), botRef.id);

  await page.locator('#project-graph > summary').click();
  await page.locator('#graph-layout .graph-lane').first().waitFor();
  assert.match(await page.locator('#graph-layout').innerText(), /Codex.*已绑定 · 已有 BOT|Codex.*已有工程/s);

  for (const id of ['one', 'two', 'bound']) await railCheckbox(id).check();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 1 个 BOT（1 个共享，0 个专属）.*1 个工程关联已有 BOT/);
  await railBtn('scratch').click();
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
  for (const id of ['one', 'two', 'bound']) await railCheckbox(id).check();
  await railBtn('scratch').click();
  await checkbox('scratch').check();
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

  await page.locator('#projects-list .agent-rail-item[data-project-id="scratch"]').click();
  assert.equal(await page.locator('#project-stage [data-project-id="scratch"] select[aria-label$=" 选择目标 Bot"]').inputValue(), ':project-only');

  await page.locator('#btn-view-bots').click();
  assert.equal(await page.locator('#view-projects').isVisible(), false);
  assert.match(await page.locator('#bot-directory-summary').innerText(), /目标资料库已有 2 个 BOT.*0 个建议新增共享角色.*0 个计划新建.*0 个计划复用/);
  const existingRail = page.locator('#bot-directory .agent-rail-item[data-bot-key="ref-existing"]');
  await existingRail.click();
  assert.match(await page.locator('#bot-stage').innerText(), /已绑定工程（2）.*已登记工程.*负责.*未在本轮扫描的工程.*参与/s);
  assert.equal(await existingRail.locator('img').first().evaluate(img => img.complete && img.naturalWidth > 0), true);
  const starterRail = page.locator('#bot-directory .agent-rail-item[data-bot-key="ref-starter"]');
  await starterRail.click();
  await page.locator('#bot-stage').getByRole('button', { name: '选择全部 2 个可导入推荐工程' }).click();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 0 个 BOT.*2 个工程关联已有 BOT/);
  await page.locator('#bot-stage').getByRole('checkbox', { name: '选择 工程二 给 工程协作伙伴' }).uncheck();
  assert.match(await page.locator('#import-plan').innerText(), /计划新建 0 个 BOT.*1 个工程关联已有 BOT/);
  assert.equal(await page.locator('#btn-confirm-import').isEnabled(), true);
  assert.match(await page.locator('#bot-directory-summary').innerText(), /目标资料库已有 2 个 BOT.*0 个建议新增共享角色.*0 个计划新建.*1 个计划复用/);
  await page.locator('#bot-filter').selectOption('planned');
  assert.equal(await page.locator('#bot-directory .agent-rail-item').count(), 1);
  assert.match(await page.locator('#bot-stage').innerText(), /推荐工程（2）.*工程一.*工程二.*本次选中的工程（1）/s);
  await page.locator('#bot-stage').getByRole('button', { name: '工程二' }).click();
  assert.equal(await page.locator('#view-projects').isVisible(), true);
  assert.equal(await page.locator('#project-stage .project-card[data-project-id="two"]').isVisible(), true);
  assert.equal(await page.locator('#project-stage details').evaluate(details => details.open), true);
  assert.equal(await page.locator('#projects-list input[data-rail-checkbox-for="one"]').isChecked(), true);
});

test('Agent view groups projects by Agent, renders logos without double-counting, filters/sorts, and jumps to project view', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const [one, two, bound, scratch] = payload.projects;
  one.metrics = {
    ...one.metrics,
    sessionCount: 15,
    agentCount: 2,
    activeAgents: [
      { runtime: 'codex', label: 'Codex', sessions: 10, mainSessions: 8, tokens: 900000, tokenStatus: 'measured' },
      { runtime: 'claude', label: 'Claude Code', sessions: 5, mainSessions: 5, tokens: 300000, tokenStatus: 'measured' }
    ],
    markerAgents: ['codex', 'claude', 'gemini'],
    tokenTotal: 1200000,
    tokenStatus: 'measured'
  };
  two.metrics = {
    ...two.metrics,
    sessionCount: 6,
    agentCount: 2,
    activeAgents: [
      { runtime: 'workbuddy', label: 'WorkBuddy', sessions: 4, mainSessions: 4, tokens: 50000, tokenStatus: 'partial' },
      { runtime: 'agy', label: 'Antigravity', sessions: 2, mainSessions: 2, tokenStatus: 'unavailable' }
    ],
    markerAgents: ['workbuddy', 'agy'],
    tokenTotal: 50000,
    tokenStatus: 'partial'
  };
  scratch.metrics = {
    ...scratch.metrics,
    sessionCount: 0,
    agentCount: 0,
    activeAgents: [],
    markerAgents: ['gemini'],
    tokenTotal: 0,
    tokenStatus: 'unavailable'
  };
  payload.deviceName = 'MacStudio-Test';
  payload.dataSourceLabel = '本机实扫算法（无参考覆盖）';
  payload.templateReportFile = '工程发现-scan-one.html';
  payload.agentCoverage = [
    { runtime: 'codex', name: 'Codex', status: 'verified', sessions: 12, mainSessions: 10, tokens: 901200, tokenStatus: 'measured', accounts: [{ label: 'Codex · main-acct', sessions: 12 }] },
    { runtime: 'claude', name: 'Claude Code', status: 'verified', sessions: 5, mainSessions: 5, tokens: 300000, tokenStatus: 'measured', accounts: [] },
    { runtime: 'workbuddy', name: 'WorkBuddy', status: 'partial', sessions: 4, mainSessions: 4, tokens: 50000, tokenStatus: 'partial', accounts: [] },
    { runtime: 'agy', name: 'Antigravity', status: 'verified', sessions: 2, mainSessions: 2, tokens: null, tokenStatus: 'unavailable', accounts: [] }
  ];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-discovery-agent-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reportFile = writeStaticOverviewReport(dir, payload);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 398, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(require('node:url').pathToFileURL(reportFile).href);

  assert.equal(await page.locator('#link-template-report').getAttribute('href'), './工程发现-scan-one.html');
  const origin = await page.locator('#scan-context span').allInnerTexts();
  assert.ok(origin.includes('设备 · MacStudio-Test'));
  assert.ok(origin.includes('数据来源 · 本机实扫算法（无参考覆盖）'));

  await page.locator('#btn-view-agents').click();
  assert.equal(await page.locator('#view-agents').isVisible(), true);
  assert.equal(await page.locator('#view-projects').isVisible(), false);
  assert.equal(await page.locator('#view-bots').isVisible(), false);
  assert.match(await page.locator('#agent-directory-summary').innerText(), /4 个有会话记录的 Agent.*1 个仅工程标记或已发现来源.*共关联 4 个工程/);

  const imgs = page.locator('#agent-directory .agent-rail img');
  const imgCount = await imgs.count();
  assert.ok(imgCount >= 4, 'expected embedded Agent logos in Agent rail');
  for (let i = 0; i < imgCount; i++) {
    assert.equal(await imgs.nth(i).evaluate(img => img.complete && img.naturalWidth > 0), true, `image ${i} should render`);
  }

  // Filter markers only -> Gemini CLI (1 slot in rail + center stage)
  await page.locator('#agent-filter').selectOption('markers');
  assert.equal(await page.locator('#agent-directory .agent-rail-item').count(), 1);
  assert.match(await page.locator('#agent-stage').innerText(), /Gemini CLI.*仅检测到目录标记的工程/s);

  // Filter sessions only & sort by tokens
  await page.locator('#agent-filter').selectOption('sessions');
  await page.locator('#agent-sort').selectOption('tokens');
  assert.equal(await page.locator('#agent-directory .agent-rail-item').count(), 4);
  const firstKey = await page.locator('#agent-directory .agent-rail-item').first().getAttribute('data-agent-key');
  assert.equal(firstKey, 'codex');
  // Click Antigravity in left rail and verify it keeps unavailable tokens instead of double counting WorkBuddy's tokens
  await page.locator('#agent-directory .agent-rail-item[data-agent-key="agy"]').click();
  assert.match(await page.locator('#agent-stage').innerText(), /Antigravity.*2 条.*Token \/ MCP·插件.*暂无统计/s);

  // Click Claude Code in left rail and jump via "在工程视角筛选此 Agent"
  await page.locator('#agent-directory .agent-rail-item[data-agent-key="claude"]').click();
  await page.locator('#agent-stage [data-filter-agent="claude"]').click();
  assert.equal(await page.locator('#view-projects').isVisible(), true);
  assert.equal(await page.locator('#agent-project-filter').inputValue(), 'claude');
  assert.equal(await page.locator('#projects-list .agent-rail-item').count(), 1);
  assert.equal(await page.locator('#projects-list .agent-rail-item').first().getAttribute('data-project-id'), 'one');
  assert.equal(await page.locator('#project-stage .project-card[data-project-id="one"]').isVisible(), true);

  // Switch back to Agent 视角, pick WorkBuddy in rail, and jump directly to project two from matrix cell
  await page.locator('#btn-view-agents').click();
  await page.locator('#agent-directory .agent-rail-item[data-agent-key="workbuddy"]').click();
  await page.locator('#agent-stage').getByRole('button', { name: '工程二' }).click();
  assert.equal(await page.locator('#view-projects').isVisible(), true);
  assert.equal(await page.locator('#project-stage .project-card[data-project-id="two"]').isVisible(), true);
  assert.equal(await page.locator('#project-stage details').evaluate(d => d.open), true);
  assert.equal(await page.locator('#agent-project-filter').inputValue(), '');

  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('Skill & Workflow view renders Agent matrix, catalog filtering, Agent card capabilities and BOT role links', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const [one, two, bound] = payload.projects;
  one.metrics = {
    ...one.metrics,
    sessionCount: 8,
    agentCount: 1,
    activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 8, mainSessions: 8, tokens: 1000, tokenStatus: 'measured' }],
    tokenTotal: 1000,
    tokenStatus: 'measured'
  };
  one.reportDetails = {
    ...one.reportDetails,
    projectCapabilities: {
      skills: [{ name: 'repo-skill', kind: 'skill', description: 'Local project skill' }],
      workflows: [{ name: 'ci', kind: 'workflow', description: 'GitHub CI' }]
    }
  };
  two.metrics = {
    ...two.metrics,
    sessionCount: 3,
    agentCount: 1,
    activeAgents: [{ runtime: 'workbuddy', label: 'WorkBuddy', sessions: 3, mainSessions: 3, tokens: 200, tokenStatus: 'measured' }],
    tokenTotal: 200,
    tokenStatus: 'measured'
  };
  bound.metrics = { ...bound.metrics, sessionCount: 2, agentCount: 1, activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 2 }] };
  payload.agentCapabilities = {
    summary: {
      agentCount: 3, agentsWithSkills: 3, agentsWithWorkflows: 2,
      uniqueSkillCount: 3, sharedSkillCount: 1, workflowCount: 2,
      ruleAndSubagentCount: 1, mcpAndPluginCount: 1,
      projectSkillCount: 1, projectWorkflowCount: 1, partial: false
    },
    agents: [
      {
        runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: ['harzva'],
        counts: { skills: 2, workflows: 1, rules: 1, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [
          { name: 'youtube-publisher', kind: 'skill', description: 'Publish YouTube videos', sharedLink: true, origin: 'user', accounts: ['harzva'] },
          { name: 'codex-review', kind: 'skill', description: 'Code review workflow', sharedLink: false, origin: 'user', accounts: ['harzva'] }
        ],
        workflows: [{ name: 'nightly-watch', kind: 'automation', schedule: 'RRULE:FREQ=DAILY', description: '定时：DAILY' }],
        rules: [{ name: 'AGENTS.md', kind: 'rule' }], subagents: [], mcpServers: [], plugins: []
      },
      {
        runtime: 'workbuddy', name: 'WorkBuddy', isSharedPool: false, accounts: [],
        counts: { skills: 1, workflows: 0, rules: 0, subagents: 0, mcpServers: 1, plugins: 0 },
        skills: [{ name: 'youtube-publisher', kind: 'skill', description: 'Publish YouTube videos', sharedLink: true, origin: 'user', accounts: [] }],
        workflows: [], rules: [], subagents: [],
        mcpServers: [{ name: 'gemini-api', kind: 'mcp', description: '' }], plugins: []
      },
      {
        runtime: 'hermes', name: 'Hermes', isSharedPool: false, accounts: [],
        counts: { skills: 1, workflows: 0, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [{ name: 'hermes-research', kind: 'skill', description: 'Research assistant', sharedLink: false, origin: 'user', accounts: [] }],
        workflows: [], rules: [], subagents: [], mcpServers: [], plugins: []
      }
    ],
    catalog: [
      {
        name: 'youtube-publisher', kind: 'skill', kindLabel: 'Skill', description: 'Publish YouTube videos',
        agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'workbuddy', name: 'WorkBuddy' }],
        agentNames: ['Codex', 'WorkBuddy'], projects: [], shared: true, scope: 'shared', suggestedRoles: ['content']
      },
      {
        name: 'nightly-watch', kind: 'automation', kindLabel: '自动化任务', description: '定时：DAILY', schedule: 'RRULE:FREQ=DAILY',
        agents: [{ runtime: 'codex', name: 'Codex' }], agentNames: ['Codex'], projects: [], shared: false, scope: 'agent-only', suggestedRoles: ['release']
      },
      {
        name: 'gemini-api', kind: 'mcp', kindLabel: 'MCP 服务', description: '',
        agents: [{ runtime: 'workbuddy', name: 'WorkBuddy' }], agentNames: ['WorkBuddy'], projects: [], shared: false, scope: 'agent-only', suggestedRoles: ['engineering']
      },
      {
        name: 'hermes-research', kind: 'skill', kindLabel: 'Skill', description: 'Research assistant',
        agents: [{ runtime: 'hermes', name: 'Hermes' }], agentNames: ['Hermes'], projects: [], shared: false, scope: 'agent-only', suggestedRoles: ['research']
      }
    ]
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-discovery-skill-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reportFile = writeStaticOverviewReport(dir, payload);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 398, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(require('node:url').pathToFileURL(reportFile).href);

  // KPI cards include Agent, Skill, Workflow stats
  assert.match(await page.locator('#kpi-row').innerText(), /3 个去重|发现 Skill.*3（1 共享）.*2 Workflow · 1 MCP\/插件/s);

  // Project details show projectCapabilities
  await page.locator('#project-stage details > summary').click();
  assert.match(await page.locator('#project-stage').innerText(), /工程内置 Skill 与 Workflow.*Skill · repo-skill.*Workflow · ci/s);

  // Switch to Skill 与 Workflow tab
  await page.locator('#btn-view-skills').click();
  assert.equal(await page.locator('#view-skills').isVisible(), true);
  assert.match(await page.locator('#skill-directory-summary').innerText(), /3 个已配置 Agent（3 个含 Skill）.*3 个去重 Skill（1 个跨 Agent 共享）/);
  assert.equal(await page.locator('#skill-directory .agent-rail-item[data-skill-key=":overview"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#agent-capability-matrix tbody tr').count(), 3);
  assert.equal(await page.locator('#skill-catalog .cap-card').count(), 4);

  // Focus an individual Skill in left rail -> switches stage to focused detail & Agent/BOT matrix, then return to overview
  await page.locator('#skill-directory .agent-rail-item[data-skill-key="skill:youtube-publisher"]').click();
  assert.equal(await page.locator('#skill-directory .agent-rail-item[data-skill-key="skill:youtube-publisher"]').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#skill-stage').innerText(), /youtube-publisher.*所属 Agent 矩阵（2）.*Codex.*WorkBuddy.*推荐适配 BOT 角色/s);
  await page.locator('#skill-stage [data-skill-back="overview"]').click();
  assert.equal(await page.locator('#agent-capability-matrix tbody tr').count(), 3);

  // Search filters catalog
  await page.locator('#skill-search').fill('youtube');
  assert.equal(await page.locator('#skill-catalog .cap-card').count(), 1);
  assert.match(await page.locator('#skill-catalog').innerText(), /youtube-publisher.*跨 Agent 共享.*适用于 内容与运营 BOT/s);
  await page.locator('#skill-search').fill('');

  // Scope filter shared
  await page.locator('#skill-scope-filter').selectOption('shared');
  assert.equal(await page.locator('#skill-catalog .cap-card').count(), 1);
  await page.locator('#skill-scope-filter').selectOption('all');

  // Click Codex in capability matrix -> switches to Agent 视角, selects Codex in rail and shows matrix
  await page.locator('#agent-capability-matrix tbody tr').first().locator('button').click();
  assert.equal(await page.locator('#view-agents').isVisible(), true);
  assert.equal(await page.locator('#agent-directory .agent-rail-item[data-agent-key="codex"]').getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#agent-stage').innerText(), /工程 × Session 矩阵.*Skill & Workflow 能力矩阵.*youtube-publisher.*nightly-watch/s);

  // Switch to BOT 视角 and verify linked Agent capability hint appears in #bot-stage
  await page.locator('#btn-view-bots').click();
  await page.locator('#bot-directory .agent-rail-item[data-bot-key="ref-existing"]').click();
  assert.match(await page.locator('#bot-stage').innerText(), /关联 Agent 可用能力.*Codex（2 Skill \/ 1 Workflow）/s);

  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('server exposes /report/template and /report/overview with token validation, download header, and reportPreview passthrough', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-report-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tplFile = path.join(dir, '工程发现-scan_test_1.html');
  const ovFile = path.join(dir, 'discovery-overview-scan_test_1.html');
  fs.writeFileSync(tplFile, '<!doctype html><title>Template Report</title>');
  fs.writeFileSync(ovFile, '<!doctype html><title>Overview Report</title>');

  const payload = fixturePayload();
  payload.templateReportFile = '工程发现-scan_test_1.html';
  payload.agentAnalytics = { codex: { runtime: 'codex', name: 'Codex', totalSessions: 10, matchedSessions: 8, unmatchedSessions: 2, unmatchedDirCount: 1, unmatchedTopDirs: [{ label: 'side-proj', count: 2, exists: true }], composition: { main: 6, confirmedMain: 5, delegated: 2, automated: 1, unknown: 1, importedT3: 0 }, resumeReady: 5, readOnlyCount: 3 } };
  payload.machineSummary = { totalReadableSessions: 10, matchedSessions: 8, unmatchedSessions: 2, unmatchedDirCount: 1, multiAgentProjectCount: 1 };

  const projected = reportPreview(payload);
  assert.deepEqual(projected.agentAnalytics, payload.agentAnalytics);
  assert.deepEqual(projected.machineSummary, payload.machineSummary);

  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    resolveReport: kind => (kind === 'template' ? tplFile : kind === 'overview' ? ovFile : null)
  });
  t.after(() => server.close());

  const ovUrl = new URL(await server.overviewUrl());
  const token = ovUrl.searchParams.get('token');
  const base = ovUrl.origin;

  // Live overview HTML includes #link-template-report & #link-export-report
  const liveHtml = await (await fetch(ovUrl)).text();
  assert.match(liveHtml, new RegExp(`id="link-template-report"[^>]*target="_blank"[^>]*rel="noopener"[^>]*href="${base}/report/template\\?token=${token}"`));
  assert.match(liveHtml, new RegExp(`id="link-export-report"[^>]*href="${base}/report/template\\?token=${token}&amp;download=1"`));

  // Valid token returns 200 + security headers
  const tplResp = await fetch(`${base}/report/template?token=${encodeURIComponent(token)}`);
  assert.equal(tplResp.status, 200);
  assert.equal(tplResp.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(tplResp.headers.get('x-frame-options'), 'DENY');
  assert.equal(tplResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(tplResp.headers.get('content-disposition'), null);
  assert.match(await tplResp.text(), /Template Report/);

  // ?download=1 attaches Content-Disposition
  const dlResp = await fetch(`${base}/report/template?token=${encodeURIComponent(token)}&download=1`);
  assert.equal(dlResp.status, 200);
  assert.equal(dlResp.headers.get('content-disposition'), 'attachment; filename="discovery-report.html"');

  const ovDlResp = await fetch(`${base}/report/overview?token=${encodeURIComponent(token)}&download=1`);
  assert.equal(ovDlResp.status, 200);
  assert.equal(ovDlResp.headers.get('content-disposition'), 'attachment; filename="discovery-overview.html"');
  assert.match(await ovDlResp.text(), /Overview Report/);

  // Invalid token returns 403 JSON
  const badResp = await fetch(`${base}/report/template?token=wrong-token`);
  assert.equal(badResp.status, 403);
  const badJson = await badResp.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'FORBIDDEN');

  // Missing file returns 404 JSON
  fs.unlinkSync(tplFile);
  const missingResp = await fetch(`${base}/report/template?token=${encodeURIComponent(token)}`);
  assert.equal(missingResp.status, 404);
});

test('Agent view renders whole-machine session composition, unmatched dirs, multi-agent cross badge, skill summary, and 0 overflow on desktop & mobile', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const [one, two] = payload.projects;
  one.summary = { ...one.summary, gitBranch: 'bot/task_628514ea2ba1cfd4c5f2c53af0fddde56f5813aa/92db78f' };
  one.metrics = {
    ...one.metrics,
    sessionCount: 14,
    agentCount: 2,
    activeAgents: [
      { runtime: 'codex', label: 'Codex', sessions: 10, mainSessions: 7, tokens: 5000, tokenStatus: 'measured' },
      { runtime: 'claude', label: 'Claude Code', sessions: 4, mainSessions: 4, tokens: 2000, tokenStatus: 'measured' }
    ],
    tokenTotal: 7000,
    tokenStatus: 'measured'
  };
  two.metrics = {
    ...two.metrics,
    sessionCount: 5,
    agentCount: 1,
    activeAgents: [{ runtime: 'codex', label: 'Codex', sessions: 5, mainSessions: 3, tokens: 1000, tokenStatus: 'measured' }],
    tokenTotal: 1000,
    tokenStatus: 'measured'
  };
  payload.templateReportFile = '工程发现-scan-one.html';
  payload.agentCapabilities = {
    summary: { agentCount: 2, agentsWithSkills: 1, agentsWithWorkflows: 1, uniqueSkillCount: 2, sharedSkillCount: 1, workflowCount: 1, ruleAndSubagentCount: 0, mcpAndPluginCount: 0, partial: false },
    agents: [
      {
        runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: ['poom'],
        counts: { skills: 2, workflows: 1, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [
          { name: 'shared-skill', kind: 'skill', description: 'Shared', sharedLink: true, origin: 'user', accounts: [] },
          { name: 'solo-skill', kind: 'skill', description: 'Solo', sharedLink: false, origin: 'user', accounts: [] }
        ],
        workflows: [{ name: 'daily-run', kind: 'automation', schedule: 'DAILY', description: 'Daily' }],
        rules: [], subagents: [], mcpServers: [], plugins: []
      }
    ],
    catalog: [
      { name: 'shared-skill', kind: 'skill', kindLabel: 'Skill', description: 'Shared', agents: [{ runtime: 'codex', name: 'Codex' }], agentNames: ['Codex'], projects: [], shared: true, scope: 'shared', suggestedRoles: ['engineering'] },
      { name: 'solo-skill', kind: 'skill', kindLabel: 'Skill', description: 'Solo', agents: [{ runtime: 'codex', name: 'Codex' }], agentNames: ['Codex'], projects: [], shared: false, scope: 'agent-only', suggestedRoles: ['quality'] }
    ]
  };
  payload.agentAnalytics = {
    codex: {
      runtime: 'codex', name: 'Codex', totalSessions: 25, matchedSessions: 15, unmatchedSessions: 10, unmatchedDirCount: 2,
      unmatchedTopDirs: [{ label: 'work/legacy-a', count: 7, exists: true }, { label: 'sandbox-b', count: 3, exists: false }],
      composition: { main: 15, confirmedMain: 12, delegated: 6, automated: 3, unknown: 1, importedT3: 2 },
      resumeReady: 10, readOnlyCount: 5, recent30d: 12, latestMs: 1_700_000_000_000,
      tokenTotal: 6000, tokenStatus: 'measured', userInputs: 30, userStatus: 'measured'
    }
  };
  payload.machineSummary = { totalReadableSessions: 29, matchedSessions: 19, unmatchedSessions: 10, unmatchedDirCount: 2, multiAgentProjectCount: 1 };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-analytics-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tplFile = path.join(dir, '工程发现-scan-one.html');
  fs.writeFileSync(tplFile, '<!doctype html><title>T</title>');

  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    resolveReport: () => tplFile
  });
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(await server.overviewUrl());

  // Verify live topbar links
  assert.equal(await page.locator('#link-template-report').count(), 1);
  assert.equal(await page.locator('#link-export-report').count(), 1);

  // Switch to Agent 视角 and check deep analytics
  await page.locator('#btn-view-agents').click();
  const stageText = await page.locator('#agent-stage').innerText();
  assert.match(stageText, /会话构成与整机健康分析/);
  assert.match(stageText, /主会话（人工确认）.*15 条（确认 12）/s);
  assert.match(stageText, /子代理 \/ 委派.*6 条/s);
  assert.match(stageText, /自动化 \/ Exec.*3 条 · T3 副本 2/s);
  assert.match(stageText, /Resume 可接管率.*10 条可续接 \/ 5 条只读（67%）/s);
  assert.match(stageText, /整机未归属会话 · 另有 10 条历史会话位于未选中的 2 个工作目录/);
  assert.match(stageText, /work\/legacy-a · 7 会话/);
  assert.match(stageText, /多 Agent 交叉 \+1/);
  assert.match(stageText, /检测到 1 个多 Agent 交叉开发工程（如 工程一），建议在 BOT 视角统一交接给共享 BOT 管理上下文。/);
  assert.match(stageText, /共 3 项能力 · 1 项跨 Agent 共享 · 2 项为该 Agent 独有/);

  // Switch to Session 视角 and check whole-machine Master–Detail matrix
  await page.locator('#btn-view-sessions').click();
  assert.equal(await page.locator('#view-sessions').isVisible(), true);
  assert.match(await page.locator('#session-directory-summary').innerText(), /整机可读 29 条 Session.*已归属工程 19 条.*可 Resume 主会话 10 条.*未归属 10 条（2 目录）/);
  assert.equal(await page.locator('#session-directory .agent-rail-item[data-session-key=":all"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#session-directory .agent-rail-item[data-session-key="agent:codex"]').count(), 1);

  await page.locator('#session-directory .agent-rail-item[data-session-key=":unmatched"]').click();
  assert.match(await page.locator('#session-stage').innerText(), /未归属散落会话.*10 条.*work\/legacy-a/s);

  await page.locator('#session-directory .agent-rail-item[data-session-key="agent:codex"]').click();
  const codexSessText = await page.locator('#session-stage').innerText();
  assert.match(codexSessText, /Codex · Session 分析.*67%.*工程一.*work\/legacy-a/s);
  assert.doesNotMatch(codexSessText, /PRIVATE/);
  await page.locator('#session-stage').getByRole('button', { name: '工程一' }).first().click();
  assert.equal(await page.locator('#view-projects').isVisible(), true);
  assert.equal(await page.locator('#project-stage .project-card[data-project-id="one"]').isVisible(), true);

  // Desktop 1440x960 0 overflow across all 5 tabs
  for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
    await page.locator(btn).click();
    const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(ov, true, `desktop overflow on ${btn}`);
  }

  // Mobile 398x850 0 overflow across all 5 tabs
  await page.setViewportSize({ width: 398, height: 850 });
  for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
    await page.locator(btn).click();
    const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(ov, true, `mobile overflow on ${btn}`);
  }
  assert.deepEqual(errors, []);
});

test('reportPreview and static overview redact secrets/paths while preserving controlPlane and capability topology', () => {
  const payload = fixturePayload();
  payload.bots = [
    {
      ref: botRef,
      botId: 'bot-id',
      name: '已有 BOT',
      avatar: 'studio-kb',
      attachedLocalSkills: [
        {
          slug: 'pinned-skill',
          syncPolicy: 'pinned',
          baseContentHash: 'aaaa1111bbbb2222',
          pinnedContentHash: 'aaaa1111bbbb2222',
          pinnedBody: 'PRIVATE PINNED BODY sk-ant-secret12345678',
          physicalPath: '/Users/secret/private/SKILL.md',
        }
      ],
    }
  ];
  payload.agentCapabilities = {
    summary: {
      agentCount: 2, agentsWithSkills: 2, agentsWithWorkflows: 0, uniqueSkillCount: 1, sharedSkillCount: 1,
      workflowCount: 0, ruleAndSubagentCount: 0, mcpAndPluginCount: 0,
      driftCount: 1, sharedLiveCount: 0, replicatedSyncedCount: 0, merkleRoot: 'merkle-123', partial: false
    },
    agents: [
      {
        runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: [],
        counts: { skills: 1, workflows: 0, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [
          {
            name: 'drifted-skill', kind: 'skill', description: 'Safe desc', sharedLink: false, origin: 'user',
            physicalPath: '/Users/secret/.codex/skills/drifted-skill/SKILL.md',
            raw: 'RAW SECRET CONTENT',
            identity: { slug: 'drifted-skill', runtime: 'codex', physicalIdHash: 'phys1', inodeKey: '1:2' },
            content: { canonicalHash: 'cccc3333dddd4444', frontmatterHash: 'f1', bodyHash: 'b1' },
            stat: { mtimeMs: 1_700_000_000_000, size: 120, dev: 1, ino: 2 }
          }
        ],
        workflows: [], rules: [], subagents: [], mcpServers: [], plugins: []
      }
    ],
    catalog: [
      {
        name: 'drifted-skill', kind: 'skill', kindLabel: 'Skill', description: 'Safe desc',
        agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'claude', name: 'Claude Code' }],
        agentNames: ['Codex', 'Claude Code'], projects: [], shared: true, scope: 'shared',
        syncTopology: 'drifted', canonicalHash: 'cccc3333dddd4444', latestMtimeMs: 1_700_000_000_000,
        variants: [
          { runtime: 'codex', name: 'drifted-skill', accounts: ['poom'], origin: 'user', sharedLink: false, physicalIdHash: 'phys1', inodeKey: '1:2', canonicalHash: 'cccc3333dddd4444', mtimeMs: 1_700_000_000_000, physicalPath: '/Users/secret/.codex/SKILL.md' },
          { runtime: 'claude', name: 'drifted-skill', accounts: [], origin: 'user', sharedLink: false, physicalIdHash: 'phys2', inodeKey: '1:3', canonicalHash: 'eeee5555ffff6666', mtimeMs: 1_699_000_000_000, raw: 'CLAUDE RAW' }
        ],
        diffSummary: {
          changed: true, frontmatterChanged: false, bodyChanged: true, addedLines: 1, removedLines: 1,
          previewLines: ['+ token: sk-ant-secret12345678', '- path: /Users/secret/.claude/SKILL.md']
        }
      }
    ],
    byProject: {}
  };
  payload.controlPlane = {
    epoch: 1, revision: 2, watcherMode: 'native-watch', merkleRoot: 'merkle-123',
    driftCount: 1, sharedLiveCount: 0, replicatedSyncedCount: 0,
    botSyncSummary: { totalBots: 1, totalBindings: 1, upstreamAhead: 1 },
    botSyncByBot: {
      'bot-id': {
        botId: 'bot-id',
        bindings: [{
          slug: 'pinned-skill', policy: 'pinned', state: 'UPSTREAM_AHEAD',
          baseContentHash: 'aaaa1111bbbb2222', desiredHash: 'aaaa1111bbbb2222', observedHash: 'cccc3333dddd4444',
          summary: '上游有新版本 /Users/secret/x',
          changedSections: { changed: true, addedLines: 1, removedLines: 0, previewLines: ['+ api_key=sk-proj-secret1234567890'] }
        }]
      }
    }
  };

  const preview = reportPreview(payload, { staticSnapshot: true });
  assert.equal(preview.controlPlane.revision, 2);
  assert.equal(preview.controlPlane.driftCount, 1);
  assert.equal(preview.agentCapabilities.summary.merkleRoot, 'merkle-123');
  assert.equal(preview.agentCapabilities.catalog[0].syncTopology, 'drifted');
  const serialized = JSON.stringify(preview);
  assert.doesNotMatch(serialized, /PRIVATE PINNED BODY|RAW SECRET CONTENT|CLAUDE RAW|\/Users\/secret|sk-ant-secret|sk-proj-secret/);
  const html = renderDiscoveryOverviewHtml({ payload, staticSnapshot: true });
  assert.doesNotMatch(html, /PRIVATE PINNED BODY|RAW SECRET CONTENT|CLAUDE RAW|\/Users\/secret|sk-ant-secret|sk-proj-secret/);
});

test('DiscoveryOverviewServer exposes token-protected control-plane status, diff, SSE events, and propose endpoints', async t => {
  const payload = fixturePayload();
  payload.controlPlane = { epoch: 2, revision: 5, watcherMode: 'degraded-polling', merkleRoot: 'mk-5', driftCount: 1 };
  const listeners = new Set();
  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    getControlPlaneStatus: () => ({ ...payload.controlPlane, watchedDirsCount: 3, degradedDirsCount: 1 }),
    getControlPlaneDiff: since => ({ epoch: 2, currentRevision: 5, sinceRevision: since, truncated: false, deltas: [{ epoch: 2, revision: 5, changed: true, changedAssets: [{ key: 'skill:alpha', change: 'modified' }] }] }),
    subscribeControlPlane: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  });
  t.after(() => server.close());

  const url = new URL(await server.overviewUrl());
  const token = url.searchParams.get('token');
  const base = `${url.origin}`;

  // Wrong token -> 403
  const badStatus = await fetch(`${base}/api/control-plane/status?token=invalid`);
  assert.equal(badStatus.status, 403);

  // Status & Diff
  const statusResp = await fetch(`${base}/api/control-plane/status?token=${encodeURIComponent(token)}`);
  assert.equal(statusResp.status, 200);
  const statusJson = await statusResp.json();
  assert.equal(statusJson.revision, 5);
  assert.equal(statusJson.watcherMode, 'degraded-polling');

  const diffResp = await fetch(`${base}/api/control-plane/diff?since=3&token=${encodeURIComponent(token)}`);
  assert.equal(diffResp.status, 200);
  const diffJson = await diffResp.json();
  assert.equal(diffJson.sinceRevision, 3);
  assert.equal(diffJson.deltas[0].changedAssets[0].key, 'skill:alpha');

  // Propose origin / token guards + valid proposal
  const badOrigin = await fetch(`${base}/api/control-plane/propose?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ actions: [{ type: 'align-agent-copy', slug: 'alpha', sourceRuntime: 'codex', targetRuntime: 'claude' }] })
  });
  assert.equal(badOrigin.status, 403);

  const propResp = await fetch(`${base}/api/control-plane/propose?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ actions: [{ type: 'align-agent-copy', slug: 'alpha', sourceRuntime: 'codex', targetRuntime: 'claude' }] })
  });
  assert.equal(propResp.status, 200);
  const propJson = await propResp.json();
  assert.equal(propJson.ok, true);
  assert.match(propJson.plan.planHash, /^[0-9a-f]{64}$/);
  assert.equal(propJson.plan.requiresApproval, true);
  assert.equal(propJson.plan.riskLevel, 'high');

  // SSE stream receives initial status and pushed delta, then closes cleanly
  const abort = new AbortController();
  const sseResp = await fetch(`${base}/api/control-plane/events?token=${encodeURIComponent(token)}`, { signal: abort.signal });
  assert.equal(sseResp.status, 200);
  assert.match(sseResp.headers.get('content-type'), /text\/event-stream/);
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const firstChunk = await reader.read();
  buf += decoder.decode(firstChunk.value || new Uint8Array(), { stream: true });
  assert.match(buf, /event: control-plane-status/);
  for (const fn of listeners) {
    fn({ epoch: 2, revision: 6, changed: true, driftCount: 0, watcherMode: 'degraded-polling', physicalPath: '/Users/secret/leak' });
  }
  while (!buf.includes('event: control-plane-delta')) {
    const nxt = await reader.read();
    if (nxt.done) break;
    buf += decoder.decode(nxt.value || new Uint8Array(), { stream: true });
  }
  assert.match(buf, /event: control-plane-delta/);
  assert.match(buf, /"revision":6/);
  assert.doesNotMatch(buf, /\/Users\/secret/);
  abort.abort();
});

test('5-view console renders control-plane sync pill, drifted Skill matrix, proposal plan, BOT sync contracts, SSE refresh, and 0 overflow', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  const listeners = new Set();
  payload.bots = [
    {
      ref: botRef,
      botId: 'bot-id',
      name: '已有 BOT',
      avatar: 'studio-kb',
    }
  ];
  payload.agentCapabilities = {
    summary: {
      agentCount: 2, agentsWithSkills: 2, agentsWithWorkflows: 0, uniqueSkillCount: 3, sharedSkillCount: 2,
      workflowCount: 0, ruleAndSubagentCount: 0, mcpAndPluginCount: 0,
      driftCount: 1, sharedLiveCount: 1, replicatedSyncedCount: 1, merkleRoot: 'mk-ui-3', partial: false
    },
    agents: [
      {
        runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: ['poom'],
        counts: { skills: 3, workflows: 0, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [
          { name: 'drifted-skill', kind: 'skill', description: 'Drifted skill', sharedLink: false, origin: 'user' },
          { name: 'live-shared-skill', kind: 'skill', description: 'Shared live skill', sharedLink: true, origin: 'user' },
          { name: 'synced-copy-skill', kind: 'skill', description: 'Replicated synced skill', sharedLink: false, origin: 'user' },
        ],
        workflows: [], rules: [], subagents: [], mcpServers: [], plugins: []
      },
      {
        runtime: 'claude', name: 'Claude Code', isSharedPool: false, accounts: [],
        counts: { skills: 3, workflows: 0, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
        skills: [
          { name: 'drifted-skill', kind: 'skill', description: 'Drifted skill', sharedLink: false, origin: 'user' },
          { name: 'live-shared-skill', kind: 'skill', description: 'Shared live skill', sharedLink: true, origin: 'user' },
          { name: 'synced-copy-skill', kind: 'skill', description: 'Replicated synced skill', sharedLink: false, origin: 'user' },
        ],
        workflows: [], rules: [], subagents: [], mcpServers: [], plugins: []
      }
    ],
    catalog: [
      {
        name: 'drifted-skill', kind: 'skill', kindLabel: 'Skill', description: 'Drifted skill',
        agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'claude', name: 'Claude Code' }],
        agentNames: ['Codex', 'Claude Code'], projects: [], shared: true, scope: 'shared',
        syncTopology: 'drifted', canonicalHash: 'aaaa1111bbbb2222cccc3333dddd4444', latestMtimeMs: 1_700_000_000_000,
        variants: [
          { runtime: 'codex', name: 'drifted-skill', accounts: ['poom'], origin: 'user', sharedLink: false, physicalIdHash: 'p1', inodeKey: '1:1', canonicalHash: 'aaaa1111bbbb2222cccc3333dddd4444', mtimeMs: 1_700_000_000_000 },
          { runtime: 'claude', name: 'drifted-skill', accounts: [], origin: 'user', sharedLink: false, physicalIdHash: 'p2', inodeKey: '1:2', canonicalHash: 'ffff9999eeee8888dddd7777cccc6666', mtimeMs: 1_699_000_000_000 }
        ],
        diffSummary: { changed: true, frontmatterChanged: false, bodyChanged: true, addedLines: 1, removedLines: 1, previewLines: ['- old instruction line', '+ new instruction line'] }
      },
      {
        name: 'live-shared-skill', kind: 'skill', kindLabel: 'Skill', description: 'Shared live skill',
        agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'claude', name: 'Claude Code' }],
        agentNames: ['Codex', 'Claude Code'], projects: [], shared: true, scope: 'shared',
        syncTopology: 'shared-live', canonicalHash: '11112222333344445555666677778888', latestMtimeMs: 1_700_000_000_000,
        variants: [
          { runtime: 'codex', name: 'live-shared-skill', accounts: [], origin: 'user', sharedLink: true, physicalIdHash: 'p3', inodeKey: '1:3', canonicalHash: '11112222333344445555666677778888', mtimeMs: 1_700_000_000_000 },
          { runtime: 'claude', name: 'live-shared-skill', accounts: [], origin: 'user', sharedLink: true, physicalIdHash: 'p3', inodeKey: '1:3', canonicalHash: '11112222333344445555666677778888', mtimeMs: 1_700_000_000_000 }
        ],
        diffSummary: null
      },
      {
        name: 'synced-copy-skill', kind: 'skill', kindLabel: 'Skill', description: 'Replicated synced skill',
        agents: [{ runtime: 'codex', name: 'Codex' }, { runtime: 'claude', name: 'Claude Code' }],
        agentNames: ['Codex', 'Claude Code'], projects: [], shared: true, scope: 'shared',
        syncTopology: 'replicated-synced', canonicalHash: '99998888777766665555444433332222', latestMtimeMs: 1_700_000_000_000,
        variants: [
          { runtime: 'codex', name: 'synced-copy-skill', accounts: [], origin: 'user', sharedLink: false, physicalIdHash: 'p4', inodeKey: '1:4', canonicalHash: '99998888777766665555444433332222', mtimeMs: 1_700_000_000_000 },
          { runtime: 'claude', name: 'synced-copy-skill', accounts: [], origin: 'user', sharedLink: false, physicalIdHash: 'p5', inodeKey: '1:5', canonicalHash: '99998888777766665555444433332222', mtimeMs: 1_700_000_000_000 }
        ],
        diffSummary: null
      }
    ],
    byProject: {}
  };
  payload.controlPlane = {
    epoch: 1, revision: 3, watcherMode: 'native-watch', merkleRoot: 'mk-ui-3',
    driftCount: 1, sharedLiveCount: 1, replicatedSyncedCount: 1,
    botSyncSummary: { totalBots: 1, totalBindings: 3, upstreamAhead: 1, blocked: 1, upstreamNote: 1 },
    botSyncByBot: {
      'bot-id': {
        botId: 'bot-id',
        bindings: [
          {
            slug: 'drifted-skill', policy: 'pinned', state: 'UPSTREAM_AHEAD',
            baseContentHash: '0000111122223333', desiredHash: '0000111122223333', observedHash: 'aaaa1111bbbb2222',
            summary: '上游技能已有新版本，当前仍安全锁定于固定快照。',
            changedSections: { changed: true, addedLines: 1, removedLines: 1, previewLines: ['- old pinned', '+ new upstream'] }
          },
          {
            slug: 'unsafe-skill', policy: 'live-ref', state: 'BLOCKED_UNSAFE_UPSTREAM',
            unsafeReasons: ['api_token_sk'],
            summary: '上游技能包含敏感凭据，已阻止自动同步。'
          },
          {
            slug: 'custom-skill', policy: 'forked-override', state: 'UPSTREAM_NOTE',
            baseContentHash: '7777', desiredHash: '8888', observedHash: '9999',
            summary: '当前使用 BOT 本地覆写版本；上游来源有新变更可供参考。'
          }
        ]
      }
    }
  };

  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    subscribeControlPlane: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  });
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(await server.overviewUrl());

  // Topbar sync pill
  const syncPillText = await page.locator('#sync-status-pill').innerText();
  assert.match(syncPillText, /实时监听 · rev 3 · 漂移 1 项/);

  // Skill view: topology badges, drifted filter, cross-agent matrix, propose button
  await page.locator('#btn-view-skills').click();
  assert.match(await page.locator('#skill-directory-summary').innerText(), /1 项存在版本漂移/);
  const catalogText = await page.locator('#skill-catalog').innerText();
  assert.match(catalogText, /版本漂移/);
  assert.match(catalogText, /实时共享/);
  assert.match(catalogText, /副本一致/);

  await page.locator('#skill-scope-filter').selectOption('drifted');
  assert.equal(await page.locator('#skill-catalog .cap-card').count(), 1);
  await page.locator('#skill-directory .agent-rail-item[data-skill-key="skill:drifted-skill"]').click();

  const topoText = await page.locator('#skill-topology-matrix').innerText();
  assert.match(topoText, /跨 Agent 物理真源与版本对比矩阵（2）/);
  assert.match(topoText, /aaaa1111/);
  assert.match(topoText, /ffff9999/);
  assert.match(topoText, /\+ new instruction line/);

  await page.locator('#btn-propose-skill-sync').click();
  await page.locator('#skill-propose-result .profile').waitFor({ state: 'visible' });
  const propResultText = await page.locator('#skill-propose-result').innerText();
  assert.match(propResultText, /需在 Studio 审批执行，绝不静默写本机配置/);
  assert.match(propResultText, /[0-9a-f]{64}/);

  // BOT view: BOT Skill 同步契约与状态矩阵
  await page.locator('#btn-view-bots').click();
  const botSyncText = await page.locator('#bot-skill-sync-matrix').innerText();
  assert.match(botSyncText, /BOT Skill 同步契约与状态矩阵（3）/);
  assert.match(botSyncText, /pinned 快照锁定/);
  assert.match(botSyncText, /待升级 UPSTREAM_AHEAD/);
  assert.match(botSyncText, /live-ref 实时跟随/);
  assert.match(botSyncText, /安全拦截 BLOCKED_UNSAFE_UPSTREAM/);
  assert.match(botSyncText, /forked-override 本地覆写/);
  assert.match(botSyncText, /上游参考 UPSTREAM_NOTE/);

  // Live SSE delta pushes revision 4 and triggers refreshPreview
  payload.controlPlane.revision = 4;
  payload.controlPlane.driftCount = 0;
  for (const fn of listeners) {
    fn({ epoch: 1, revision: 4, changed: true, driftCount: 0, watcherMode: 'native-watch' });
  }
  await page.waitForFunction(() => {
    const el = document.getElementById('sync-status-pill');
    return el && /rev 4/.test(el.textContent || '');
  });

  // Desktop 1440x960 and Mobile 398x850 zero overflow across all 5 views
  for (const vp of [{ width: 1440, height: 960 }, { width: 398, height: 850 }]) {
    await page.setViewportSize(vp);
    for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
      await page.locator(btn).click();
      const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(ov, true, `${vp.width}x${vp.height} overflow on ${btn}`);
    }
  }
  assert.deepEqual(errors, []);
});

test('blank vault surfaces discovered external BOT sources in KPI row and BOT view without leaking private paths or secrets', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  payload.bots = [];
  payload.discoveredBotSources = {
    generatedAt: 1_795_900_000_000,
    counts: { sources: 7, detected: 2, available: 1, imported: 0, unsupported: 1, notDetected: 5, candidates: 3 },
    sources: [
      {
        id: 'openbot',
        name: 'Bot Studio',
        status: 'available',
        candidateCount: 3,
        importedCount: 0,
        detectedRootsCount: 3,
        root: '/Users/secret/Library/Application Support/OpenBot',
        files: ['/Users/secret/Library/Application Support/OpenBot/bots.json'],
        vaults: [
          { id: 'main', name: 'Bot Studio 主资料库', count: 2 },
          { id: 'ops', name: '资料库 · 工程运维', count: 1 }
        ],
        candidates: [
          {
            id: 'ob-1', name: 'botstudio', sourceId: 'openbot', sourceName: 'Bot Studio',
            vaultName: 'Bot Studio 主资料库', avatar: 'pal-watermelon', executorId: 'codex',
            model: 'gpt-5.4', skillCount: 3, description: '负责工程发现与总控台开发', imported: false,
            apiKey: 'sk-ant-secret-must-strip', root: '/Users/secret/openbot/main'
          },
          {
            id: 'ob-2', name: 'paper-helper', sourceId: 'openbot', sourceName: 'Bot Studio',
            vaultName: 'Bot Studio 主资料库', avatar: 'studio-kb', executorId: 'claude',
            model: 'claude-sonnet', skillCount: 2, description: '文献与知识库整理 /Users/secret/private/notes', imported: true
          },
          {
            id: 'ob-3', name: 'ops-watcher', sourceId: 'openbot', sourceName: 'Bot Studio',
            vaultName: '资料库 · 工程运维', avatar: 'pal-peach', executorId: 'codex',
            model: 'gpt-5-mini', skillCount: 1, description: 'CI 与部署巡检', imported: false
          }
        ]
      },
      {
        id: 'grokbot',
        name: 'GrokBot',
        status: 'unsupported',
        appVersion: '1.3.0',
        signedIn: true,
        candidateCount: 0,
        importedCount: 0,
        detectedRootsCount: 2,
        root: '/Users/secret/Library/Application Support/Grok Bot',
        note: '已检测到本机 GrokBot 桌面端（v1.3.0 · 已登录），当前未导出明文 BOT 清单',
        vaults: [],
        candidates: []
      },
      {
        id: 'teambot',
        name: 'TeamBot',
        status: 'not_detected',
        candidateCount: 0,
        importedCount: 0,
        detectedRootsCount: 0,
        vaults: [],
        candidates: []
      }
    ]
  };

  // Verify reportPreview and static HTML strip raw roots/files/apiKey/paths
  const preview = reportPreview(payload, { staticSnapshot: true });
  const serialized = JSON.stringify(preview.discoveredBotSources);
  assert.doesNotMatch(serialized, /\/Users\/secret|sk-ant-secret/);
  assert.equal(preview.discoveredBotSources.sources[0].candidates.length, 3);
  assert.equal(preview.discoveredBotSources.sources[0].root, undefined);
  assert.equal(preview.discoveredBotSources.sources[0].files, undefined);
  assert.equal(preview.discoveredBotSources.sources[0].candidates[0].apiKey, undefined);

  const staticHtml = renderDiscoveryOverviewHtml({ payload, staticSnapshot: true });
  assert.doesNotMatch(staticHtml, /\/Users\/secret|sk-ant-secret/);

  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
  });
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(await server.overviewUrl());

  // The source summary includes one already imported Bot. Only two are selectable.
  const kpi = page.locator('#kpi-row .kpi').filter({hasText:'本机 BOT'});
  assert.equal(await kpi.locator('.kpi-value').innerText(), '2 个来源');
  assert.equal(await kpi.locator('.kpi-sub').innerText(), '3 个 BOT · 2 个可导入');

  // 2. BOT view summary, filter, and external source rail slots
  await page.locator('#btn-view-bots').click();
  assert.match(await page.locator('#bot-directory-summary').innerText(), /2 个本机来源，2 个 BOT 可导入/);
  await page.locator('#bot-filter').selectOption('discovered');
  assert.equal(await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:openbot"]').count(), 1);
  assert.equal(await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:grokbot"]').count(), 1);
  assert.equal(await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:teambot"]').count(), 0);

  // 3. Bot Studio source detail: KPIs, Vault filter, candidate search, zero broken images
  await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:openbot"]').click();
  const stageText = await page.locator('#bot-stage').innerText();
  assert.match(stageText, /Bot Studio/);
  assert.match(stageText, /发现 BOT 数.*3 个/s);
  assert.match(stageText, /已导入当前资料库.*1 个/s);
  assert.match(stageText, /已部分导入/);
  assert.equal(await page.locator('#bot-source-candidates [data-ext-bot-key]').count(), 2);
  assert.equal(await page.getByRole('checkbox', {name:'选择导入外部 BOT paper-helper'}).count(), 0);
  if (process.env.OPENBOT_DISCOVERY_UI_EVIDENCE) {
    const evidence = process.env.OPENBOT_DISCOVERY_UI_EVIDENCE;
    fs.mkdirSync(evidence, {recursive:true});
    for (const width of [1440, 980, 420]) {
      await page.setViewportSize({width,height:960});
      await page.screenshot({path:path.join(evidence, 'source-summary-' + width + '.png')});
      await page.locator('#bot-stage').scrollIntoViewIfNeeded();
      await page.screenshot({path:path.join(evidence, 'source-detail-' + width + '.png')});
      const lastRow = page.locator('#bot-source-candidates .agent-cap-cell').last();
      await lastRow.scrollIntoViewIfNeeded();
      assert(await lastRow.evaluate(row => {
        const r = row.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 &&
          r.top >= -1 && r.bottom <= innerHeight + 1 && row.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), 'last BOT row is visible, unclipped and reachable at width ' + width);
      await page.screenshot({path:path.join(evidence, 'source-last-row-' + width + '.png')});
      await page.evaluate(() => window.scrollTo(0,0));
    }
    await page.setViewportSize({width:1440,height:960});
  }
  const allExternal = page.locator('#bot-source-candidates').getByRole('button', {name:'全选当前列表'});
  await allExternal.click();
  assert.equal(await page.locator('#bot-source-candidates [data-ext-bot-key]:checked').count(), 2);
  assert.match(await page.locator('#btn-import-ext-bots').innerText(), /导入已选外部 BOT \(2\)/);
  for (const checkbox of await page.locator('#bot-source-candidates [data-ext-bot-key]').all()) await checkbox.uncheck();
  assert(await page.locator('#btn-import-ext-bots').isDisabled());
  assert.match(stageText, /资料库分布矩阵（2）/);
  assert.match(stageText, /本机已发现 BOT 名册（3 \/ 3）/);

  await page.locator('#bot-source-vaults').getByRole('button', { name: /资料库 · 工程运维/ }).click();
  assert.match(await page.locator('#bot-source-candidates').innerText(), /本机已发现 BOT 名册（1 \/ 3）/);
  assert.match(await page.locator('#bot-source-candidates').innerText(), /ops-watcher/);
  await page.locator('#bot-source-vaults').getByRole('button', { name: '全部资料库' }).click();
  assert.match(await page.locator('#bot-source-candidates').innerText(), /本机已发现 BOT 名册（3 \/ 3）/);

  await page.locator('#bot-source-search').fill('paper');
  assert(await allExternal.isDisabled());
  assert.equal(await page.locator('#bot-source-candidates [data-ext-bot-key]').count(), 0);
  assert.match(await page.locator('#bot-source-candidates').innerText(), /本机已发现 BOT 名册（1 \/ 3）/);
  assert.doesNotMatch(await page.locator('#bot-source-candidates').innerText(), /\/Users\/secret/);
  await page.locator('#bot-source-search').fill('');

  const brokenImgs = await page.evaluate(() => Array.from(document.querySelectorAll('img')).filter(img => !img.complete || img.naturalWidth === 0).length);
  assert.equal(brokenImgs, 0);

  // 4. GrokBot source detail: honest unsupported note with v1.3.0 & 已登录
  await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:grokbot"]').click();
  const grokText = await page.locator('#bot-stage').innerText();
  assert.match(grokText, /GrokBot/);
  assert.match(grokText, /v1\.3\.0/);
  assert.match(grokText, /已登录/);
  assert.match(grokText, /当前未导出明文 BOT 清单/);

  // 5. Desktop 1440x960 and Mobile 398x850 zero overflow across all 5 views
  await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:openbot"]').click();
  for (const vp of [{ width: 1440, height: 960 }, { width: 398, height: 850 }]) {
    await page.setViewportSize(vp);
    for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
      await page.locator(btn).click();
      const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(ov, true, `${vp.width}x${vp.height} overflow on ${btn}`);
    }
  }
  assert.deepEqual(errors, []);
});

test('DiscoveryOverviewServer protects and serves /api/import-bots, /api/select-agents, /api/export-meta-profile, and /api/synthesize-asset', async t => {
  const payload = fixturePayload();
  payload.agentAnalytics = {
    codex: {
      runtime: 'codex', name: 'Codex', totalSessions: 12, matchedSessions: 8, unmatchedSessions: 4, unmatchedDirCount: 1,
      unmatchedTopDirs: [{ label: 'work/demo', count: 4, exists: true }],
      composition: { main: 7, confirmedMain: 6, delegated: 3, automated: 2, unknown: 0, importedT3: 0 },
      resumeReady: 6, readOnlyCount: 2, recent30d: 8, latestMs: 1_700_000_000_000,
      tokenTotal: 5000, tokenStatus: 'measured', userInputs: 18, userStatus: 'measured'
    }
  };
  let agentScopeCalls = [];
  const serverNoImport = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    onSelectAgents: body => { agentScopeCalls.push(body); return { selectedAgentIds: body.selectedAgentIds }; },
  });
  t.after(() => serverNoImport.close());

  const url = new URL(await serverNoImport.overviewUrl());
  const token = url.searchParams.get('token');
  const base = url.origin;

  // 1) Wrong token -> 403 on all 4 endpoints
  for (const ep of ['/api/import-bots', '/api/select-agents', '/api/export-meta-profile', '/api/synthesize-asset']) {
    const r = await fetch(`${base}${ep}?token=bad`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: '{}'
    });
    assert.equal(r.status, 403, `expected 403 on ${ep} with bad token`);
  }

  // 2) Foreign origin -> 403 & non-JSON -> 415
  const foreign = await fetch(`${base}/api/synthesize-asset?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: '{}'
  });
  assert.equal(foreign.status, 403);
  const nonJson = await fetch(`${base}/api/export-meta-profile?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: base },
    body: '{}'
  });
  assert.equal(nonJson.status, 415);

  // 3) /api/import-bots without handler returns 501 JSON
  const noImp = await fetch(`${base}/api/import-bots?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ bots: [{ sourceId: 'openbot', candidateId: 'ob-1' }] })
  });
  assert.equal(noImp.status, 501);
  assert.equal((await noImp.json()).code, 'BOT_IMPORT_UNAVAILABLE');

  // 4) /api/select-agents invokes onSelectAgents
  const selAg = await fetch(`${base}/api/select-agents?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ selectedAgentIds: ['codex'] })
  });
  assert.equal(selAg.status, 200);
  assert.deepEqual(agentScopeCalls[0].selectedAgentIds, ['codex']);

  // 5) /api/export-meta-profile fallback builds valid openbot.meta-profile/1 & rejects empty selection with 400
  const emptyExport = await fetch(`${base}/api/export-meta-profile?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ selectedProjectIds: [], selectedAgentRuntimes: [], selectedExternalBots: [] })
  });
  assert.equal(emptyExport.status, 400);
  assert.equal((await emptyExport.json()).code, 'EMPTY_SELECTION');

  const validExport = await fetch(`${base}/api/export-meta-profile?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ vaultName: 'Studio 精选', selectedProjectIds: ['one'], selectedAgentRuntimes: ['codex'] })
  });
  assert.equal(validExport.status, 200);
  const expJson = await validExport.json();
  assert.equal(expJson.ok, true);
  assert.equal(expJson.metaProfile.schema, 'openbot.meta-profile/1');
  assert.equal(validateProfile(expJson.metaProfile).ok, true);

  // 6) /api/synthesize-asset fallback works for skill, workflow, and bot
  for (const targetType of ['skill', 'workflow', 'bot']) {
    const sr = await fetch(`${base}/api/synthesize-asset?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ targetType, scopeKind: 'agent', runtime: 'codex' })
    });
    assert.equal(sr.status, 200);
    const sj = await sr.json();
    assert.equal(sj.ok, true);
    assert.equal(sj.asset.kind, targetType);
    assert.equal(sj.asset.safety.safe, true);
    assert.match(sj.asset.canonicalHash, /^[0-9a-f]{64}$/);
  }
});

test('E2E selective import of external BOTs, partial agent scope, Meta Profile export, and synthesis workbench with 0 overflow', {
  skip: !fs.existsSync(chrome) && 'Set DISCOVERY_TEST_CHROME to a Chromium executable.',
  timeout: 30_000,
}, async t => {
  const payload = fixturePayload();
  payload.agentAnalytics = {
    codex: {
      runtime: 'codex', name: 'Codex', totalSessions: 14, matchedSessions: 10, unmatchedSessions: 4, unmatchedDirCount: 1,
      unmatchedTopDirs: [{ label: 'work/demo', count: 4, exists: true }],
      composition: { main: 9, confirmedMain: 8, delegated: 3, automated: 2, unknown: 0, importedT3: 0 },
      resumeReady: 8, readOnlyCount: 2, recent30d: 10, latestMs: 1_700_000_000_000,
      tokenTotal: 6000, tokenStatus: 'measured', userInputs: 22, userStatus: 'measured'
    },
    claude: {
      runtime: 'claude', name: 'Claude Code', totalSessions: 4, matchedSessions: 4, unmatchedSessions: 0, unmatchedDirCount: 0,
      unmatchedTopDirs: [],
      composition: { main: 4, confirmedMain: 4, delegated: 0, automated: 0, unknown: 0, importedT3: 0 },
      resumeReady: 4, readOnlyCount: 0, recent30d: 4, latestMs: 1_700_000_000_000,
      tokenTotal: 2000, tokenStatus: 'measured', userInputs: 8, userStatus: 'measured'
    }
  };
  payload.projects[0].metrics = {
    ...payload.projects[0].metrics,
    sessionCount: 14,
    agentCount: 2,
    activeAgents: [
      { runtime: 'codex', label: 'Codex', sessions: 10, mainSessions: 7 },
      { runtime: 'claude', label: 'Claude Code', sessions: 4, mainSessions: 4 }
    ]
  };
  payload.discoveredBotSources = {
    generatedAt: 1_795_900_000_000,
    counts: { sources: 2, detected: 1, available: 1, imported: 0, unsupported: 0, notDetected: 1, candidates: 2 },
    sources: [
      {
        id: 'openbot',
        name: 'Bot Studio',
        status: 'available',
        candidateCount: 2,
        importedCount: 0,
        detectedRootsCount: 1,
        vaults: [{ id: 'main', name: 'Bot Studio 主资料库', count: 2 }],
        candidates: [
          { id: 'ob-1', name: 'botstudio', sourceId: 'openbot', sourceName: 'Bot Studio', vaultName: 'Bot Studio 主资料库', avatar: 'pal-watermelon', executorId: 'codex', model: 'gpt-5.4', skillCount: 3, description: '核心助手', imported: false },
          { id: 'ob-2', name: 'reviewer', sourceId: 'openbot', sourceName: 'Bot Studio', vaultName: 'Bot Studio 主资料库', avatar: 'studio-kb', executorId: 'claude', model: 'sonnet', skillCount: 1, description: '复核助手', imported: false }
        ]
      }
    ]
  };

  const importedBotCalls = [];
  const selectAgentCalls = [];
  const exportCalls = [];
  const { buildSelectiveMetaProfile } = require('../src/session-asset-synthesizer');

  const server = new DiscoveryOverviewServer({
    getPreview: () => payload,
    onImport: () => ({ projects: [] }),
    onImportBots: body => {
      importedBotCalls.push(body);
      const imported = [];
      for (const b of body.bots || []) {
        if (b.sourceId === 'openbot') {
          const cand = payload.discoveredBotSources.sources[0].candidates.find(c => c.id === b.candidateId);
          if (cand) cand.imported = true;
          payload.discoveredBotSources.sources[0].importedCount++;
          imported.push({ botId: 'imp-' + b.candidateId, name: cand?.name || b.candidateId });
        } else if (b.sourceId === 'synthesized' && b.draft) {
          payload.bots.push({ ref: { type: 'BotInstanceRef', id: 'synth-1' }, botId: 'synth-1', name: b.draft.name, avatar: 'pal-watermelon' });
          imported.push({ botId: 'synth-1', name: b.draft.name });
        }
      }
      return { operationId: 'op-1', imported, skipped: [] };
    },
    onSelectAgents: body => {
      selectAgentCalls.push(body);
      return { selectedAgentIds: body.selectedAgentIds };
    },
    onExportMetaProfile: body => {
      exportCalls.push(body);
      const built = buildSelectiveMetaProfile({ ...body, payload });
      return {
        ...built,
        ...(body.createVault && body.vaultName ? { vaultCreated: { ok: true, vaultId: 'v-new', vaultName: body.vaultName } } : {})
      };
    }
  });
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(await server.overviewUrl());

  // 1. BOT view: select one external OpenBot candidate & import via #btn-import-ext-bots
  await page.locator('#btn-view-bots').click();
  await page.locator('#bot-directory .agent-rail-item[data-bot-key="source:openbot"]').click();
  await page.locator('input[data-ext-bot-key="openbot:ob-1"]').check();
  assert.match(await page.locator('#btn-import-ext-bots').innerText(), /导入已选外部 BOT \(1\)/);
  await page.locator('#btn-import-ext-bots').click();
  await page.waitForFunction(() => /已成功导入 1 个本机外部 BOT/.test(document.getElementById('status-banner')?.textContent || ''));
  assert.equal(importedBotCalls.length, 1);
  assert.equal(importedBotCalls[0].bots[0].candidateId, 'ob-1');

  // 2. Topbar Meta Profile export with optional Vault name
  await page.locator('#export-vault-name').fill('new-vault-2026');
  await page.locator('#btn-export-meta-profile').click();
  await page.waitForFunction(() => /new-vault-2026/.test(document.getElementById('status-banner')?.textContent || ''));
  assert.equal(exportCalls.length, 1);
  assert.equal(exportCalls[0].createVault, true);
  assert.equal(exportCalls[0].vaultName, 'new-vault-2026');

  // 3. Agent view: uncheck claude scope, apply scope, and test #synthesis-workbench (skill -> workflow -> bot)
  await page.locator('#btn-view-agents').click();
  await page.locator('input[data-agent-scope-cb="claude"]').uncheck();
  await page.locator('#btn-apply-agent-scope').click();
  await page.waitForFunction(() => /更新发现范围/.test(document.getElementById('status-banner')?.textContent || ''));
  assert.equal(selectAgentCalls.length, 1);
  assert.equal(selectAgentCalls[0].selectedAgentIds.includes('claude'), false);
  assert.equal(selectAgentCalls[0].selectedAgentIds.includes('codex'), true);

  await page.locator('#btn-synthesize-agent').click();
  await page.locator('#synthesis-workbench .synth-preview').waitFor({ state: 'visible' });
  const skillWbText = await page.locator('#synthesis-workbench').innerText();
  assert.match(skillWbText, /密钥扫描已通过/);
  assert.match(skillWbText, /工程一/);
  await page.locator('#synthesis-workbench').getByRole('button', { name: '生成受控同步提案 (Diff)' }).click();
  await page.waitForFunction(() => /需在 Studio 审批执行/.test(document.getElementById('synthesis-workbench')?.textContent || ''));

  await page.locator('#synthesis-workbench button[data-synth-type="workflow"]').click();
  await page.waitForFunction(() => /workflow/i.test(document.querySelector('#synthesis-workbench .synth-preview')?.textContent || ''));

  await page.locator('#synthesis-workbench button[data-synth-type="bot"]').click();
  await page.waitForFunction(() => /openbot\.meta-profile\/1/.test(document.querySelector('#synthesis-workbench .synth-preview')?.textContent || ''));
  await page.locator('#synthesis-workbench').getByRole('button', { name: '直接导入此 BOT 到当前资料库' }).click();
  await page.waitForFunction(() => /导入当前资料库/.test(document.getElementById('status-banner')?.textContent || ''));
  assert.equal(importedBotCalls.some(c => (c.bots || []).some(b => b.sourceId === 'synthesized')), true);

  // 4. Session view & Project view synthesis triggers + mobile 398x850 zero overflow with workbench open
  await page.locator('#btn-view-sessions').click();
  await page.locator('#btn-synthesize-session').click();
  await page.locator('#synthesis-workbench .synth-preview').waitFor({ state: 'visible' });

  await page.locator('#btn-view-projects').click();
  await page.locator('#btn-synthesize-project').click();
  await page.locator('#synthesis-workbench .synth-preview').waitFor({ state: 'visible' });

  for (const vp of [{ width: 1440, height: 960 }, { width: 398, height: 850 }]) {
    await page.setViewportSize(vp);
    for (const btn of ['#btn-view-projects', '#btn-view-agents', '#btn-view-skills', '#btn-view-sessions', '#btn-view-bots']) {
      await page.locator(btn).click();
      const ov = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(ov, true, `${vp.width}x${vp.height} overflow on ${btn}`);
    }
  }
  assert.deepEqual(errors, []);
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
  const railBtn = id => page.locator('#projects-list .agent-rail-item[data-project-id="' + id + '"]');
  const card = id => page.locator('#project-stage .project-card[data-project-id="' + id + '"]');
  const select = id => card(id).locator('select[aria-label$=" 选择目标 Bot"]');
  assert.equal(await select('one').inputValue(), ':discovered:grok-role');
  await railBtn('two').click();
  assert.equal(await select('two').inputValue(), ':discovered:grok-role');
  await railBtn('bound').click();
  assert.equal(await select('bound').inputValue(), 'ref-existing');
  await railBtn('scratch').click();
  assert.equal(await select('scratch').inputValue(), ':starter:engineering');
  await railBtn('one').click();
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
  const stage = page.locator('#bot-stage');
  await roster.click();
  assert.match(await stage.innerText(), /档案参考[\s\S]*Grok Bot/);
  assert.equal(await stage.getByRole('checkbox').count(), 0);
  await page.locator('[data-bot-key="ref-existing"]').click();
  assert.match(await stage.innerText(), /来自 BOT 市场/);
  await row.click();
  assert.equal(await row.locator('img').first().evaluate(img => img.naturalWidth > 0), true);
  assert.match(await stage.innerText(), /\/fixture\/one/);
  await stage.getByRole('checkbox', { name: '选择 工程一 给 工程交付 BOT' }).check();
  await stage.getByRole('checkbox', { name: '选择 工程二 给 工程交付 BOT' }).check();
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
