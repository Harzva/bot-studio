'use strict';

// Production Team Planner settings renderer with a controlled contribution bridge.
// No Electron window, signed plugin worker, account, real Bot or live task is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '');
assert(evidence && path.isAbsolute(evidence), 'OPENBOT_UI_EVIDENCE must be an absolute evidence directory');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const screenshots = [];
const checks = [];
const errors = [];
const externalRequests = [];
const record = (name, condition, detail) => {
  assert.ok(condition, name + (detail ? ': ' + JSON.stringify(detail) : ''));
  checks.push({ name, detail: detail || null });
  console.log('PASS ' + name);
};
const screenshot = async (page, name) => {
  const file = path.join(evidence, name + '.png');
  await page.locator('.desktop-team-planner').screenshot({ path: file, animations: 'disabled' });
  screenshots.push(path.basename(file));
};
const copy = value => JSON.parse(JSON.stringify(value));

async function setup(browser, serverBase, language, viewport, colorScheme, seedMissions) {
  const page = await browser.newPage({ viewport, colorScheme, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    if (/^https?:/i.test(request.url()) && !request.url().startsWith(serverBase + '/')) externalRequests.push(request.url());
  });
  await page.route(/^https?:/, route => route.request().url().startsWith(serverBase + '/')
    ? route.continue() : (externalRequests.push(route.request().url()), route.abort()));
  await page.goto(serverBase + '/harness');
  await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><base href="${serverBase}/renderer/"><style>
    :root{color-scheme:light dark;--bg:#fff;--bg-panel:#fafafa;--bg-hover:#ececf0;--border-soft:#dedee4;--text:#222226;--text-2:#51515a;--text-3:#686871;--settings-muted:#686871;--settings-line:#dedee4;--settings-control:#fff;--settings-surface:#fff;--settings-selected:#ececf0;--mac-control:#fff;--mac-inset:#f1f1f4;--accent:#0866d5;--danger:#bd332c;--ok:#237344}
    @media(prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#1e1e20;--bg-panel:#252527;--bg-hover:#353538;--border-soft:#3b3b40;--text:#f1f1f3;--text-2:#c4c4cc;--text-3:#aaaab4;--settings-muted:#aaaab4;--settings-line:#3b3b40;--settings-control:#353538;--settings-surface:#252527;--settings-selected:#353538;--mac-control:#353538;--mac-inset:#2c2c30;--accent:#8dbaff;--danger:#ff9d94;--ok:#87d6aa}}
    :root[data-theme=dark]{--bg:#1e1e20;--bg-panel:#252527;--bg-hover:#353538;--border-soft:#3b3b40;--text:#f1f1f3;--text-2:#c4c4cc;--text-3:#aaaab4;--settings-muted:#aaaab4;--settings-line:#3b3b40;--settings-control:#353538;--settings-surface:#252527;--settings-selected:#353538;--mac-control:#353538;--mac-inset:#2c2c30;--accent:#8dbaff;--danger:#ff9d94;--ok:#87d6aa}
    body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.shell{width:min(980px,100%);margin:0 auto;padding:26px 30px}.apps-card{min-width:0;padding:0 22px 22px}h1{font-size:18px}.btn{font:inherit;color:var(--text);background:transparent;cursor:pointer}.btn.primary{background:#0866d5;color:#fff}
    .ob-avatar{display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;font-size:9px;font-weight:700;color:#fff}.ob-agent-brand-logo{display:inline-grid;place-items:center;width:20px;height:20px}.ob-agent-brand-logo img{max-width:100%;max-height:100%;object-fit:contain}
  </style></head><body><main class="shell"><h1>Bot Studio · Settings</h1><section id="set-panel-apps"><article class="apps-card" id="desktop-plugin-manager-section"><div id="desktop-plugins-root"></div></article></section></main></body></html>`);
  await page.addStyleTag({ content: fs.readFileSync(path.join(repo, 'renderer/openbot-buttons.css'), 'utf8') });
  await page.addStyleTag({ content: fs.readFileSync(path.join(repo, 'renderer/openbot-agent-brand.css'), 'utf8') });
  await page.addStyleTag({ content: fs.readFileSync(path.join(repo, 'renderer/openbot-desktop-plugins.css'), 'utf8') });
  await page.evaluate(({ language, seedMissions }) => {
    const plugin = { id: 'team-planner', name: 'Team Planner', installed: true, version: '0.2.0', availableVersion: '0.2.0',
      previousVersion: null, enabled: true, enabledIntent: true, safeMode: false, capabilities: ['team-planner.read', 'team-planner.dispatch', 'team-planner.stop'],
      busy: false, changing: false, state: 'enabled', updateAvailable: false, error: null, bytes: 0, totalBytes: 0 };
    const methods = ['prepare', 'validate-assignments', 'directory', 'inspect', 'start', 'stop'];
    const contributions = methods.map(method => ({ pluginId: 'team-planner', id: 'team-planner.' + method,
      title: method, description: 'Signed Team Planner action', kind: 'actions', input: { type: 'object' }, capabilities: [] }));
    const bots = [
      { id: 'bot-lead', name: '策划助手', avatar: 'orbit', color: '#2878f2', agent: { id: 'codex', name: 'Codex' }, createdAt: 1 },
      { id: 'bot-worker-a', name: '资料整理', avatar: 'sprout', color: '#4b8856', providerId: 'openai', createdAt: 2 },
      { id: 'bot-worker-b', name: '质量复核', avatar: 'pebble', color: '#ae7539', agent: { id: 'openclaw', name: 'OpenClaw' }, createdAt: 3 }
    ];
    const members = [
      { id: 'bot-lead', name: '策划助手', canPlan: true, canExecute: true, configuredModel: 'gpt-5.1', harness: 'api:openai' },
      { id: 'bot-worker-a', name: '资料整理', canPlan: false, canExecute: true, configuredModel: 'gpt-5.1-mini', harness: 'api:openai', reason: '规划需要本机 API 文字 Bot' },
      { id: 'bot-worker-b', name: '质量复核', canPlan: true, canExecute: true, configuredModel: 'gpt-5.1', harness: 'agent:openclaw' }
    ];
    const fixture = window.__fixture = { plugin, contributions, requests: [], members, missions: seedMissions || [],
      failNext: false, deferStart: false, pendingStartResolve: null, lastStarted: null };
    window.state = { activeId: 'bot-lead', bots };
    window.OpenBotI18n = { ready: Promise.resolve(), t: (zh, en, params) => {
      let value = language === 'en' ? en : zh;
      Object.keys(params || {}).forEach(key => { value = value.replaceAll('{' + key + '}', String(params[key])); });
      return value;
    } };
    window.OpenBotAvatars = {
      neutralMarkup: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="#748094"/><circle cx="16" cy="8" r="3" fill="#748094"/></svg>',
      markup: (avatar, color) => '<span class="ob-avatar" style="background:' + color + '" aria-hidden="true">' + String(avatar || 'B').slice(0, 1).toUpperCase() + '</span>'
    };
    window.OpenBotN8nWorkflows = { close() {} };
    const summary = mission => ({ id: mission.id, status: mission.status, objective: mission.objective, reason: mission.reason || '',
      stage: mission.stage, round: mission.round, maxRounds: mission.maxRounds, updatedAt: mission.updatedAt || Date.now() });
    window.grokbot = {
      isDesktop: true, uiLanguage: language,
      desktopPluginAction: async () => ({ ok: true, hostApi: '1.2.0', revision: 1, refreshError: '', plugins: [fixture.plugin] }),
      desktopPluginContribution: async request => {
        const input = request && request.input || {};
        fixture.requests.push({ action: request.action, input: JSON.parse(JSON.stringify(input)) });
        if (request.action === 'list') return { ok: true, contributions: fixture.contributions, bots: fixture.members.map(({ id, name }) => ({ id, name })) };
        if (request.action === 'abort-view') return { ok: true };
        if (request.action !== 'invoke') return { ok: true };
        if (fixture.failNext) { fixture.failNext = false; return { ok: false, code: 'APPROVAL_DENIED', message: '授权已取消，未读取成员。' }; }
        const method = input.contributionId.replace('team-planner.', '');
        if (method === 'directory') {
          const memberOffset = input.input.memberOffset || 0, missionOffset = input.input.missionOffset || 0;
          return { ok: true, result: { lead: input.botId, limits: { maxMembers: 8, maxRounds: 5, defaultRounds: 2 },
            members: fixture.members.slice(memberOffset, memberOffset + 24), missions: fixture.missions.slice(missionOffset, missionOffset + 8).map(summary),
            nextMemberOffset: null, nextMissionOffset: null } };
        }
        if (method === 'start') {
          const spec = input.input.spec;
          const mission = { id: 'mission_fixture_1', status: 'active', objective: spec.objective, reason: '', stage: 'planning',
            round: 1, maxRounds: spec.maxRounds, updatedAt: Date.now(), criteria: spec.criteria,
            planners: spec.plannerBotIds.map(id => { const member = fixture.members.find(bot => bot.id === id); return { id, name: member.name, configuredModel: member.configuredModel, harness: member.harness }; }),
            workers: spec.workerBotIds.map(id => { const member = fixture.members.find(bot => bot.id === id); return { id, name: member.name, configuredModel: member.configuredModel, harness: member.harness }; }) };
          fixture.lastStarted = { botId: input.botId, operationId: input.input.operationId, spec: JSON.parse(JSON.stringify(spec)) };
          fixture.missions = [mission, ...fixture.missions.filter(item => item.id !== mission.id)];
          const response = { ok: true, result: summary(mission) };
          if (fixture.deferStart) {
            fixture.deferStart = false;
            return new Promise(resolve => { fixture.pendingStartResolve = () => resolve(response); });
          }
          return response;
        }
        if (method === 'inspect') {
          const mission = fixture.missions.find(item => item.id === input.input.missionId);
          if (!mission) return { ok: false, message: '任务不存在' };
          return { ok: true, result: { ...summary(mission), criteria: mission.criteria || ['提供可复查的执行结果。'],
            planners: mission.planners || [{ id: 'bot-lead', name: '策划助手', configuredModel: 'gpt-5.1', harness: 'api:openai' }],
            workers: mission.workers || [{ id: 'bot-worker-a', name: '资料整理', configuredModel: 'gpt-5.1-mini', harness: 'api:openai' }],
            tasks: [{ id: mission.id + '_1_plan_1', botId: 'bot-lead', botName: '策划助手', kind: 'plan', round: 1,
              status: 'done', configuredModel: 'gpt-5.1', model: 'gpt-5.1', harness: 'api:openai', transport: 'api', usage: { totalTokens: 143 } },
            { id: mission.id + '_1_execute_1', botId: 'bot-worker-a', botName: '资料整理', kind: 'execute', round: 1,
              status: 'running', configuredModel: 'gpt-5.1-mini', harness: 'api:openai', transport: 'api' }], nextOffset: null } };
        }
        if (method === 'stop') {
          const mission = fixture.missions.find(item => item.id === input.input.missionId);
          if (!mission) return { ok: false, message: '任务不存在' };
          mission.status = 'paused'; mission.reason = '用户在界面停止'; mission.updatedAt = Date.now();
          return { ok: true, result: summary(mission) };
        }
        return { ok: false, message: '未知操作' };
      },
      openScreenEngineAction: async () => ({ ok: true, status: { installed: false, version: null, availableVersion: null, latestVersion: null, previousVersion: null, busy: false, modelReady: false, updateReviewed: false, updateReason: '' } }),
      openScreenVideoAction: async request => request.action === 'listBots' ? { ok: true, bots: [] } : request.action === 'listJobs' ? { ok: true, jobs: [] } : { ok: true, recordings: [] },
      optionalPacksStatus: async () => ({ ok: true, packs: [] }),
      onDesktopPluginChanged: () => () => {}, onOptionalPacksChanged: () => () => {}
    };
  }, { language, seedMissions: seedMissions || [] });
  await page.addScriptTag({ url: serverBase + '/renderer/openbot-agent-brand.js' });
  await page.addScriptTag({ url: serverBase + '/renderer/openbot-team-planner.js' });
  await page.addScriptTag({ url: serverBase + '/renderer/openbot-desktop-plugins.js' });
  await page.locator('#desktop-plugin-tab-installed').waitFor();
  await page.locator('#desktop-plugin-tab-installed').click();
  const row = page.locator('.desktop-plugin-row[data-plugin-id="team-planner"]');
  await row.waitFor();
  await row.locator('.desktop-plugin-contribution>summary').click();
  await row.locator('.desktop-team-planner').waitFor();
  return { page, row };
}

(async () => {
  const browserPath = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const staticServer = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/harness') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      return;
    }
    const prefix = '/renderer/';
    if (!pathname.startsWith(prefix)) { response.writeHead(404).end(); return; }
    const target = path.resolve(repo, 'renderer', pathname.slice(prefix.length));
    const rendererRoot = path.resolve(repo, 'renderer') + path.sep;
    if (!target.startsWith(rendererRoot) || !fs.existsSync(target) || !fs.statSync(target).isFile()) { response.writeHead(404).end(); return; }
    const type = /\.svg$/i.test(target) ? 'image/svg+xml' : /\.css$/i.test(target) ? 'text/css' : /\.js$/i.test(target) ? 'text/javascript' : 'application/octet-stream';
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    fs.createReadStream(target).pipe(response);
  });
  await new Promise((resolve, reject) => { staticServer.once('error', reject); staticServer.listen(0, '127.0.0.1', resolve); });
  const address = staticServer.address();
  const serverBase = 'http://127.0.0.1:' + address.port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const { page, row } = await setup(browser, serverBase, 'zh-CN', { width: 1440, height: 940 }, 'light');
    await row.getByRole('button', { name: '读取成员与任务' }).waitFor();
    const noAutomaticRead = await page.evaluate(() => window.__fixture.requests.filter(item => item.action === 'invoke').length === 0);
    record('Opening the signed plugin workbench does not automatically read or dispatch', noAutomaticRead);

    await page.evaluate(() => { window.__fixture.failNext = true; });
    await row.getByRole('button', { name: '读取成员与任务' }).click();
    await row.getByRole('alert').filter({ hasText: '授权已取消' }).waitFor();
    record('A rejected host approval becomes a visible recoverable error', await row.getByRole('alert').innerText().then(text => text.includes('授权已取消')));
    await row.getByRole('button', { name: '重试读取成员与任务' }).click();
    await row.locator('.desktop-team-planner-member-groups').waitFor();
    record('Manual directory refresh renders distinct primary planner, optional planner and worker choices', await row.locator('.desktop-team-planner-member-group').count() === 3);
    const identityRows = await row.locator('.desktop-team-planner-member').evaluateAll(items => items.map(item => ({
      text: item.innerText, avatar: !!item.querySelector('.ob-agent-bot-avatar .ob-avatar'), provider: !!item.querySelector('.ob-agent-brand-logo'),
      x: item.getBoundingClientRect().x, y: item.getBoundingClientRect().y
    })));
    record('Bot avatar, name and provider logo share each member row where a real executor identity exists', identityRows.some(item => item.avatar && item.provider && item.text.includes('策划助手')) && identityRows.every(item => item.text.length > 0), identityRows);

    const desktopForm = await row.locator('.desktop-team-planner').evaluate(element => {
      const fields = [...element.querySelectorAll('.desktop-team-planner-field')].map(field => {
        const input = field.querySelector('textarea');
        const note = field.querySelector('.desktop-team-planner-field-note');
        return {
          labelLeft: field.querySelector('span').getBoundingClientRect().left,
          inputLeft: input.getBoundingClientRect().left,
          noteLeft: note.getBoundingClientRect().left,
          inputRight: input.getBoundingClientRect().right
        };
      });
      return { width: element.clientWidth, scrollWidth: element.scrollWidth, fields };
    });
    record('Desktop objective and criteria fields keep their help text aligned beneath the matching inputs',
      desktopForm.width > 0 && desktopForm.scrollWidth === desktopForm.width && desktopForm.fields.length === 2 &&
      desktopForm.fields.every(field => Math.abs(field.noteLeft - field.inputLeft) < 1) &&
      Math.abs(desktopForm.fields[0].inputLeft - desktopForm.fields[1].inputLeft) < 1,
      desktopForm);

    await row.locator('input[data-team-planner-role="worker"][value="bot-worker-a"]').check();
    await row.locator('input[data-team-planner-role="worker"][value="bot-worker-b"]').check();
    await row.locator('textarea[data-team-planner-field="objective"]').fill('梳理版本风险并给出可复查的结论');
    await row.locator('textarea[data-team-planner-field="criteria"]').fill('列出风险和证据\n给出可复查的结果');
    await row.locator('select[data-team-planner-field="rounds"]').selectOption('3');
    await screenshot(page, 'team-planner-configured-desktop-light');

    const hoverButton = row.getByRole('button', { name: '派发团队任务' });
    await hoverButton.hover();
    const hoverStyle = await hoverButton.evaluate(button => ({ border: getComputedStyle(button).borderTopWidth, background: getComputedStyle(button).backgroundColor }));
    record('Primary action stays borderless on hover', hoverStyle.border === '0px', hoverStyle);
    const objective = row.locator('textarea[data-team-planner-field="objective"]');
    await objective.focus();
    const focusStyle = await objective.evaluate(element => ({ outline: getComputedStyle(element).outlineStyle, width: getComputedStyle(element).outlineWidth }));
    record('Objective field keeps a visible keyboard focus indicator', focusStyle.outline !== 'none' && parseFloat(focusStyle.width) >= 2, focusStyle);

    await page.evaluate(() => { window.__fixture.deferStart = true; });
    await page.evaluate(() => {
      const button = document.querySelector('[data-team-planner-operation="start"]');
      button.click();
      button.click();
    });
    await row.getByText('派发请求已发送', { exact: false }).waitFor();
    const whilePending = await page.evaluate(() => ({
      startInvocations: window.__fixture.requests.filter(item => item.action === 'invoke' && item.input.contributionId === 'team-planner.start').length,
      operationId: window.__fixture.lastStarted && window.__fixture.lastStarted.operationId,
      disabled: document.querySelector('[data-team-planner-operation="start"]')?.disabled
    }));
    record('Double-click dispatch is gated to one stable operation while approval is pending', whilePending.startInvocations === 1 && !!whilePending.operationId && whilePending.disabled, whilePending);
    await page.evaluate(() => window.__fixture.pendingStartResolve());
    await row.getByText('团队任务已记入持久账本', { exact: false }).waitFor();
    const started = await page.evaluate(() => window.__fixture.lastStarted);
    record('Dispatch sends the selected primary planner first, selected workers and exact acceptance criteria', started.botId === 'bot-lead' && started.spec.plannerBotIds[0] === 'bot-lead' && started.spec.workerBotIds.length === 2 && started.spec.maxRounds === 3 && started.spec.criteria.length === 2, started);
    await screenshot(page, 'team-planner-dispatched-desktop-light');

    await row.getByRole('button', { name: '刷新成员与任务' }).click();
    await row.getByText('梳理版本风险并给出可复查的结论').waitFor();
    await row.getByRole('button', { name: /查看任务回执：梳理版本风险/ }).click();
    await row.getByText('分阶段回执').waitFor();
    record('Explicit inspection renders durable mission status, Bot identities, models and stage receipts', await row.locator('.desktop-team-planner-receipt').count() === 2 && (await row.innerText()).includes('143 tokens') && (await row.innerText()).includes('质量复核'));
    await screenshot(page, 'team-planner-receipts-desktop-light');

    const missionRow = row.locator('.desktop-team-planner-mission').filter({ hasText: '梳理版本风险' });
    await missionRow.locator('[data-team-planner-operation="stop"]').click();
    await row.getByText('停止请求已处理', { exact: false }).waitFor();
    record('Active mission exposes a visible stop control and updates to the broker receipt', (await missionRow.innerText()).includes('已停止'));
    await row.locator('.desktop-plugin-advanced-json>summary').click();
    record('Existing generic JSON contribution workflow remains available under Advanced JSON actions', await row.locator('textarea[data-contribution-field="params"]').count() === 1);
    await row.locator('.desktop-plugin-advanced-json>summary').click();

    await page.setViewportSize({ width: 375, height: 820 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(80);
    const narrow = await row.locator('.desktop-team-planner').evaluate(element => ({
      width: element.clientWidth, scrollWidth: element.scrollWidth, viewport: innerWidth,
      memberRows: [...element.querySelectorAll('.desktop-team-planner-member')].slice(0, 4).map(item => {
        const rect = item.getBoundingClientRect(); return { x: rect.x, right: rect.right, width: rect.width };
      }),
      headingColor: getComputedStyle(element.querySelector('.desktop-team-planner-heading')).color,
      bg: getComputedStyle(document.body).backgroundColor
    }));
    record('Narrow dark layout fits the Team Planner workbench without horizontal overflow', narrow.width > 0 && narrow.scrollWidth <= narrow.width && narrow.width <= narrow.viewport, narrow);
    await screenshot(page, 'team-planner-narrow-dark');
    await page.close();

    const english = await setup(browser, serverBase, 'en', { width: 768, height: 900 }, 'light');
    await english.row.getByRole('button', { name: 'Read members and missions' }).click();
    await english.row.locator('.desktop-team-planner-member-groups').waitFor();
    const englishCopy = await english.row.innerText();
    record('English workbench labels render in the real contribution panel', englishCopy.includes('Primary planner') && englishCopy.includes('Acceptance criteria') && englishCopy.includes('Dispatch team mission'));
    await screenshot(english.page, 'team-planner-medium-english-light');
    await english.page.close();

    record('Renderer fixture made no external network requests', externalRequests.length === 0, externalRequests);
    record('Renderer fixture emitted no runtime or console errors', errors.length === 0, errors);
    const report = { ok: true, scope: 'production Team Planner contribution renderer; controlled synthetic bridge; no Electron host or live task', checks, screenshots, errors, externalRequests };
    fs.writeFileSync(path.join(evidence, 'team-planner-ui-report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => staticServer.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
