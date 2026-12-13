#!/usr/bin/env node
'use strict';

// Real Electron/preload/service with owned synthetic data. Viewing or navigating
// the organization must never create a model/tool request.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { seed, write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const officePage = require('./office-page-harness');

const root = path.resolve(__dirname, '..'), sourceStart = fingerprint(root);
const harnessFiles = ['test/org-chart.e2e.js', 'test/org-chart-fixtures.js', 'test/office-page-harness.js'];
const harnessHashes = () => Object.fromEntries(harnessFiles.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
const harnessStart = harnessHashes();
const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
if (selectedApp && (!selectedApp.endsWith('.app') || selectedApp === path.join(os.homedir(), 'Applications', 'OpenBot.app'))) throw new Error('Use a distinct owned candidate App, never canonical/default data');
if (selectedApp && fs.existsSync(path.join(os.homedir(), 'Applications', 'OpenBot.app')) && fs.realpathSync(selectedApp) === fs.realpathSync(path.join(os.homedir(), 'Applications', 'OpenBot.app'))) throw new Error('Candidate path resolves to the canonical App');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-chart-evidence-')));
const officeIdentity = officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-chart-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
const checks = [], screenshots = [], identities = [], teardown = [], errors = [], requests = [];
let app, page, server, failure, spaces;
// The chart component supplies stable role/identity attributes; no graph role
// identifier string format or array order is assumed by these tests.
const UI = {
  chart: '#org-chart-view', stage: '#org-chart-stage', node: '.org-chart-node', edge: '[data-edge-id]',
  chartMode: '#org-workspaces-view-chart', chatMode: '#org-workspaces-view-chat',
  enter: '#org-chart-enter', collapse: '[data-collapse-space-id]'
};

function record(name) { checks.push({ name, ok: true }); console.log('PASS ' + name); }
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error.message }; }
  }, { method, value });
}
async function capture(name) { await sleep(160); await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png'); }
async function launch(label) {
  officePage.admit(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
  let env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { HOME: userHome, OPENBOT_USERDATA: home, PATH: '/usr/bin:/bin' });
  if(officePage.isOffice(selectedApp))env=officePage.environment({owned,home,userHome});
  const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const identity = await app.evaluate(({ app }) => ({ path: app.getAppPath(), home: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged, pid: process.pid }));
  assert.equal(identity.path, selectedApp ? path.join(selectedApp, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.home, home); assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) {
    assert.equal(identity.version, require('../package.json').version);
    const info = await invoke('info'); assert.equal(info.runtime.build.sourceSha256, sourceStart.sourceSha256);
    identity.sourceSha256 = info.runtime.build.sourceSha256;
  }
  identities.push({ label, ...identity }); await sleep(300);
}
async function close() {
  if (!app) return;
  const closing = app; app = null; page = null;
  try { teardown.push(officePage.isOffice(selectedApp)?await officePage.close(closing,output,home):await gracefulClose(closing, output)); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}
async function openGraph() {
  await more(page, '#btn-org-chart');
  await page.locator('#org-workspaces-dialog').waitFor({ state: 'visible' });
  await page.locator(UI.chart).waitFor({ state: 'visible' });
  await until(async () => (await page.locator(UI.node + '[data-kind="ceo"]').count()) === 1, 'explicit CEO node');
}
async function clickNode(kind, botId, spaceId) {
  const nodes = page.locator(UI.node);
  const index = await nodes.evaluateAll((elements, selected) => elements.findIndex(el => el.dataset.kind === selected.kind && el.dataset.botId === selected.botId && (!selected.spaceId || el.dataset.spaceId === selected.spaceId)), { kind, botId, spaceId });
  assert(index >= 0, 'node must exist: ' + JSON.stringify({ kind, botId, spaceId }));
  await nodes.nth(index).click();
}
async function assertProjection(state) {
  const expected = await page.evaluate(value => window.OpenBotOrgChartModel.build(value), state);
  await until(async () => await page.locator(UI.chart + ' ' + UI.node).count() === expected.nodes.length &&
    await page.locator(UI.chart + ' ' + UI.edge).count() === expected.edges.length, 'rendered graph and static connectors settle');
  const actual = await page.locator(UI.chart).evaluate((host, selectors) => ({
    nodes: Array.from(host.querySelectorAll(selectors.node)).map(el => ({ id: el.dataset.nodeId, botId: el.dataset.botId, kind: el.dataset.kind, spaceId: el.dataset.spaceId || '' })),
    edges: Array.from(host.querySelectorAll(selectors.edge)).map(el => el.dataset.edgeId)
  }), UI);
  assert.equal(actual.nodes.length, expected.nodes.length);
  assert.equal(new Set(actual.nodes.map(node => node.id)).size, actual.nodes.length);
  for (const node of expected.nodes) assert(actual.nodes.some(item => item.id === node.id && item.botId === node.botId && item.kind === node.kind && item.spaceId === node.spaceId), 'rendered node must retain role and identity');
  assert.equal(actual.edges.length, expected.edges.length);
  for (const edge of expected.edges) assert(actual.edges.includes(edge.id), 'actual static connector must match relationship');
  return { expected, actual };
}
async function waitChat(spaceId, botId, mode) {
  await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
  await until(async () => await page.locator('#org-workspaces-bot').inputValue() === botId && await page.locator('#org-workspaces-mode-' + mode).getAttribute('aria-pressed') === 'true', 'scope selected');
  assert.equal(await page.locator('.org-workspaces-space-item[aria-current="true"]').getAttribute('data-space-id'), spaceId);
}
async function chooseGraph() { await page.locator(UI.chartMode).click(); await page.locator(UI.chart).waitFor({ state: 'visible' }); }

(async () => {
  if (fs.existsSync(path.join(output, 'verification.json'))) throw new Error('Use a fresh evidence directory; previous verification must remain intact');
  fs.mkdirSync(output, { recursive: true, mode: 0o700 });
  try {
    server = http.createServer((req, res) => { requests.push({ method: req.method, path: req.url }); req.resume(); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"Viewing the graph must not call the model"}}'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    fs.mkdirSync(userHome, { recursive: true, mode: 0o700 });
    const bots = seed(home, 'http://127.0.0.1:' + server.address().port + '/v1');
    await launch('initial');
    // The unified workspace now initializes its private store during startup.
    // Verify the user-visible invariant instead of requiring the directory to
    // remain absent: startup/viewing must not invent projects or identities.
    const startupOrganization = await invoke('orgWorkspaceState');
    assert.equal(startupOrganization.primaryBotId, 'brain');
    assert.equal(startupOrganization.spaces.length, 0);
    assert.deepEqual(startupOrganization.bots.map(bot => bot.id).sort(), bots.map(bot => bot.id).sort());
    assert.equal(requests.length, 0); record('ordinary launch keeps only the supplied Bots and creates no project or model request');
    await openGraph();
    let state = await invoke('orgWorkspaceState'); assert.equal(state.primaryBotId, 'brain'); assert.equal(state.spaces.length, 0); assert.equal(state.bots.length, bots.length);
    assert.deepEqual(state, startupOrganization, 'viewing the graph must not change organization state');
    assert(!/OWNED_PRIVATE_/.test(JSON.stringify(state))); assert(state.bots.every(bot => bot.model === 'owned-graph-model'));
    let projection = await assertProjection(state); assert.equal(projection.actual.nodes.filter(node => node.kind === 'ceo').length, 1); assert.equal(projection.actual.nodes.filter(node => node.kind === 'leader').length, 0); assert.equal(projection.actual.edges.length, 0);
    await capture('01-empty-light'); record('empty graph uses explicit CEO without fictional groups or private metadata');
    const originalBotFile = fs.readFileSync(path.join(home, 'bots.json'));
    for (const spec of [
      { name: '工程空间', leaderBotId: 'devlead', memberBotIds: ['devlead', 'verify', 'build', 'longbot', 'remote'] },
      { name: '设计空间', leaderBotId: 'designlead', memberBotIds: ['designlead', 'verify', 'visual'] },
      { name: '主脑协作', leaderBotId: 'brain', memberBotIds: ['brain', 'longbot'] }
    ]) { const result = await invoke('orgWorkspaceCreate', spec); assert(!result.rejected, JSON.stringify(result)); }
    state = await invoke('orgWorkspaceState'); spaces = Object.fromEntries(state.spaces.map(space => [space.name, space.id])); assert.equal(state.spaces.length, 3);
    await until(async () => await page.locator(UI.node + '[data-kind="leader"]').count() === 3, 'three space leaders');
    projection = await assertProjection(state);
    for (const space of state.spaces) assert(!projection.actual.nodes.some(node => node.spaceId === space.id && node.botId === space.leaderBotId && node.kind === 'member'));
    assert.equal(projection.actual.nodes.filter(node => node.botId === 'verify').length, 2); assert.equal(projection.actual.nodes.filter(node => node.botId === 'brain').length, 2);
    assert.deepEqual(fs.readFileSync(path.join(home, 'bots.json')), originalBotFile); record('three real spaces preserve shared identities and never duplicate leaders as employees');
    const avatarSizes = await page.locator(UI.chart).evaluate(host => Object.fromEntries(['ceo', 'leader', 'member'].map(kind => [kind, host.querySelector('[data-kind="' + kind + '"] .org-chart-avatar')?.getBoundingClientRect().width || 0])));
    assert(avatarSizes.ceo > avatarSizes.leader && avatarSizes.leader > avatarSizes.member && avatarSizes.member >= 24); record('CEO leader and member avatars express a clear size hierarchy');
    await capture('02-organization-light');
    await page.emulateMedia({ colorScheme: 'dark' }); await capture('03-organization-dark');
    await page.emulateMedia({ colorScheme: 'light' });

    // Selecting a role can expose details; navigation itself uses the explicit
    // chart action so relation selection cannot silently send a message.
    await clickNode('member', 'verify', spaces['工程空间']); await page.locator(UI.enter).click(); await waitChat(spaces['工程空间'], 'verify', 'private');
    await page.locator('#org-workspaces-composer-input').fill('工程空间尚未发送的草稿');
    await chooseGraph(); await page.locator(UI.chatMode).click(); await waitChat(spaces['工程空间'], 'verify', 'private');
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), '工程空间尚未发送的草稿'); record('graph and chat switching preserves the selected scope and unsent draft');
    await chooseGraph(); await clickNode('member', 'verify', spaces['设计空间']); await page.locator(UI.enter).click(); await waitChat(spaces['设计空间'], 'verify', 'private');
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), '');
    await page.locator('#org-workspaces-composer-input').fill('设计空间的独立草稿');
    await chooseGraph(); await clickNode('member', 'verify', spaces['工程空间']); await page.locator(UI.enter).click(); await waitChat(spaces['工程空间'], 'verify', 'private');
    assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), '工程空间尚未发送的草稿'); record('shared Bot navigation keeps the two workspace conversations and drafts separate');
    await chooseGraph(); await clickNode('leader', 'designlead', spaces['设计空间']); await page.locator(UI.enter).click(); await waitChat(spaces['设计空间'], 'designlead', 'group'); record('leader role opens its own workspace group conversation');

    await chooseGraph();
    const beforeCollapse = JSON.stringify((await invoke('orgWorkspaceState')).spaces);
    const collapse = page.locator(UI.collapse);
    const collapseIndex = await collapse.evaluateAll((elements, spaceId) => elements.findIndex(el => el.dataset.collapseSpaceId === spaceId), spaces['工程空间']); assert(collapseIndex >= 0);
    await collapse.nth(collapseIndex).click(); assert.equal(await collapse.nth(collapseIndex).getAttribute('aria-expanded'), 'false');
    assert.equal(JSON.stringify((await invoke('orgWorkspaceState')).spaces), beforeCollapse); await capture('04-space-collapsed');
    await collapse.nth(collapseIndex).click(); assert.equal(await collapse.nth(collapseIndex).getAttribute('aria-expanded'), 'true'); record('collapsing a space only changes the view and preserves real membership');
    await clickNode('member', 'verify', spaces['设计空间']);
    await invoke('orgWorkspaceMemory', { spaceId: spaces['设计空间'], botId: 'verify', command: { type: 'remember', record: { id: 'owned_chart_refresh', kind: 'bot-space', text: 'OWNED_REFRESH_PRIVATE' } } });
    await sleep(350); await page.locator(UI.enter).click(); await waitChat(spaces['设计空间'], 'verify', 'private'); assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(), '设计空间的独立草稿'); record('real service refresh does not lose graph selection or the conversation draft');

    await chooseGraph(); await (await app.browserWindow(page)).evaluate(win => win.setSize(900, 740)); await capture('05-organization-compact');
    const viewport = await page.locator('#org-workspaces-dialog .org-workspaces-window').boundingBox(); const size = page.viewportSize(); assert(viewport && viewport.width > 500 && viewport.height > 400); if (size) assert(viewport.x >= 0 && viewport.y >= 0 && viewport.x + viewport.width <= size.width + 1 && viewport.y + viewport.height <= size.height + 1);
    await page.emulateMedia({ colorScheme: 'dark' }); await capture('06-organization-compact-dark');
    await page.emulateMedia({ colorScheme: 'light' }); await (await app.browserWindow(page)).evaluate(win => win.setSize(700, 760)); await capture('07-organization-narrow'); record('light dark and compact layouts keep the organization in a browsable viewport');

    await (await app.browserWindow(page)).evaluate(win => win.setSize(1420, 960));
    const extras = bots.filter(bot => bot.id.startsWith('extra')).map(bot => bot.id);
    const large = await invoke('orgWorkspaceCreate', { name: '跨团队研究与长期质量验证工作空间', leaderBotId: 'devlead', memberBotIds: ['devlead', ...extras] }); assert(!large.rejected, JSON.stringify(large));
    state = await invoke('orgWorkspaceState'); await until(async () => await page.locator(UI.node + '[data-kind="leader"]').count() === 4, 'large fourth space'); await assertProjection(state); await capture('08-many-members-long-name'); write(path.join(output, 'organization.json'), state); record('long names and many members remain real graph nodes without identity or data loss');
    const focusable = page.locator(UI.node).first(); await focusable.focus(); await page.keyboard.press('Enter'); assert.equal(await focusable.getAttribute('aria-pressed'), 'true'); record('graph nodes are keyboard-operable buttons with explicit selected state');
    await clickNode('member', 'remote', spaces['工程空间']); assert.equal(await page.locator(UI.enter).isDisabled(), true); assert(await page.locator('#org-chart-node-detail').innerText()); record('unsupported workspace Bot stays read-only without an API fallback');
    await clickNode('unassigned', 'free'); await page.locator(UI.enter).click(); await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' });
    await until(async () => await page.locator('#btn-avatar').getAttribute('aria-label') === '更换 独立研究员 的形象', 'unassigned Bot ordinary chat callback');
    await page.locator('#chat-input').fill('普通Bot尚未发送的草稿'); await openGraph(); await page.keyboard.press('Escape'); await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#chat-input').inputValue(), '普通Bot尚未发送的草稿'); record('opening and closing the graph preserves the ordinary Bot chat draft');
    await page.locator('#chat-input').fill(''); await openGraph(); await clickNode('ceo', 'brain'); await page.locator(UI.enter).click(); await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' });
    await until(async () => await page.locator('#btn-avatar').getAttribute('aria-label') === '更换 HarvisBrain 的形象', 'CEO ordinary chat callback'); record('CEO and unassigned role actions select the correct ordinary Bot');
    await openGraph();
    assert.equal(requests.length, 0); const doc = JSON.parse(fs.readFileSync(path.join(home, 'org-workspaces', 'conversations.json'), 'utf8')); assert.equal(doc.runs.length, 0); record('graph viewing navigation and refresh never call models or create execution runs');
    await page.keyboard.press('Escape'); await page.locator('#org-workspaces-dialog').waitFor({ state: 'hidden' }); record('Escape returns to ordinary Bot UI without closing the app');
    await close(); await launch('reopened'); state = await invoke('orgWorkspaceState'); assert.equal(state.spaces.length, 4); assert.equal(state.primaryBotId, 'brain'); await openGraph(); await assertProjection(state); assert.equal(requests.length, 0); record('restart restores actual organization without replaying work');
    assert.equal(errors.length, 0, JSON.stringify(errors)); record('no unexpected renderer errors');
    await close(); assert.equal(fingerprint(root).sourceSha256, sourceStart.sourceSha256, 'runtime source must remain frozen during this acceptance run'); assert.deepEqual(harnessHashes(), harnessStart, 'test harness must stay frozen during this acceptance run'); record('tested source and harness stay frozen and every owned App exits normally');
  } catch (error) { failure = error; console.error(error.stack); }
  finally {
    try { await close(); } catch (error) { failure ||= error; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    let ownedProfileRemoved = false;
    if (!failure && teardown.length && teardown.every(item => item.graceful && item.exitCode === 0 && item.signalCode === null)) {
      try {
        if(officePage.isOffice(selectedApp))officePage.assertArchives(teardown,home);
        assert(owned.startsWith(path.join(os.tmpdir(), 'openbot-org-chart-owned-')));
        assert(fs.lstatSync(owned).isDirectory() && !fs.lstatSync(owned).isSymbolicLink());
        fs.rmSync(owned, { recursive: true, force: false }); ownedProfileRemoved = true;
      } catch (error) { failure ||= error; }
    }
    write(path.join(output, 'verification.json'), { ok: !failure, sourceRoot: root, sourceSha256: sourceStart.sourceSha256, sourceFrozen: fingerprint(root).sourceSha256 === sourceStart.sourceSha256,
      harnessFilesSha256: harnessStart, harnessFrozen: JSON.stringify(harnessHashes()) === JSON.stringify(harnessStart), syntheticFixture: true, home, checks, screenshots, identities, teardown, rendererErrors: errors, modelRequestCount: requests.length, requests,
      ownedProfileRemoved, error: failure?.stack || null, installed: false, packaged: Boolean(selectedApp), candidateApp: selectedApp || null, candidateIdentity: officeIdentity || null });
    console.log('Evidence: ' + output); if (failure) process.exitCode = 1;
  }
})();
