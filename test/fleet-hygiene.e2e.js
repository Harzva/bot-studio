#!/usr/bin/env node
'use strict';
// Real Electron: OPENBOT_E2E_APP selects the exact packaged executable;
// without it this checks source. Owned localhost provider and isolated userData.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../scripts/build-manifest');

const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hygiene-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hygiene-user-'));
const manifestFile = process.env.OPENBOT_E2E_MANIFEST || path.resolve(root, '../references/grokbot-fleet-config-77eeb4c/fleet.manifest.json');
const expectedVersion = require('../package.json').version;
const executable = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const fixtureKey = 'owned-hygiene-fixture-key-only';
const model = 'fixture-fleet-hygiene';
const mainId = 'hygiene_primary', plannerId = 'hygiene_planner', otherId = 'hygiene_media';
const proposal = { botId: plannerId, name: 'HarvisBrain', title: 'Planning', section: 'engineer（工程）',
  persona: 'Plans and delegates tasks with AgentHub. Does not install apps, manage machines, or own bot naming.' };
const results = [], requests = [], reports = [], providerErrors = [], runtimeErrors = [];
let app, page, origin, failure = null, actualBuild, host, phase = 'idle', requestStep = 0;
let manifestSha256, restartEvidence, approvalEvidence, exportedMetadata;
fs.mkdirSync(output, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => JSON.parse(JSON.stringify(value));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const botById = (state, id) => state.bots.find(bot => bot.id === id);
const sortedIds = items => items.map(item => item.id).sort();
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await sleep(70); }
  throw new Error('Timeout: ' + label);
}
function record(name, ok, detail = {}) {
  assert(ok, name); results.push({ name, ok: true, ...detail }); console.log('PASS | ' + name);
}
const toolCall = (name, args) => ({ id: 'hygiene_' + phase + '_' + requestStep, type: 'function',
  function: { name, arguments: JSON.stringify(args) } });
function reply(res, calls, text, stream) {
  const message = { role: 'assistant', content: text || null, ...(calls ? { tool_calls: calls } : {}) };
  if (stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const delta = { ...message, ...(calls ? { tool_calls: calls.map((call, index) => ({ index, ...call })) } : {}) };
    res.write('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model, choices: [{ message, finish_reason: calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
  }
}
const server = http.createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + fixtureKey);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    assert(['denied', 'allowed'].includes(phase), 'no automatic model request outside an explicit chat');
    requestStep++;
    const lastTool = body.messages.filter(message => message.role === 'tool').at(-1);
    const result = lastTool && JSON.parse(lastTool.content);
    requests.push({ phase, step: requestStep, model: body.model, stream: body.stream === true,
      toolNames: (body.tools || []).map(tool => tool.function.name), lastTool: result || null });
    assert((body.tools || []).some(tool => tool.function.name === 'fleet_hygiene'), 'real main Bot exposes hygiene tool');
    if (requestStep === 1) return reply(res, [toolCall('fleet_hygiene', {
      referenceFile: 'fleet.manifest.json', ...(phase === 'allowed' ? { referenceBotId: mainId } : {})
    })], null, body.stream);
    if (requestStep === 2) {
      assert.equal(result.ok, true); assert.equal(result.data.readOnly, true);
      reports.push({ phase, report: result.data });
      return reply(res, [toolCall('bots_update', proposal)], null, body.stream);
    }
    assert.equal(requestStep, 3, 'no retries or undeclared routines');
    assert.equal(result.ok, phase === 'allowed', 'effect result follows the actual UI decision');
    return reply(res, null, phase === 'denied' ? 'HYGIENE_DENIED: 用户拒绝修改，检查完成。' :
      'HYGIENE_ALLOWED: 已按单次授权更新现有Bot，未新建；周一例行仅声明。', body.stream);
  } catch (error) {
    providerErrors.push({ message: error.message, stack: error.stack }); console.error('FIXTURE_PROVIDER_ERROR ' + error.stack);
    res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: error.message } }));
  }
});

async function inspectBuild() {
  const actual = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path');
    const file = path.join(app.getAppPath(), 'build-info.json');
    const build = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    return { version: app.getVersion(), packageVersion: load(app.getAppPath() + '/package.json').version,
      packaged: app.isPackaged, appPath: app.getAppPath(), userData: app.getPath('userData'), executablePath: process.execPath,
      buildInfoVersion: build && build.version || null, sourceSha256: build && build.sourceSha256 || null };
  });
  assert.equal(actual.version, expectedVersion, 'actual App runtime version must match the project package');
  assert.equal(actual.packageVersion, expectedVersion, 'actual App package version must match the project package');
  assert.equal(actual.userData, dir, 'acceptance must use only the isolated userData');
  const currentSource = fingerprint().sourceSha256;
  if (executable) {
    assert.equal(actual.packaged, true, 'OPENBOT_E2E_APP acceptance requires a packaged App');
    assert.equal(fs.realpathSync(actual.executablePath), fs.realpathSync(executable), 'the actual process must use the selected App executable');
    assert.equal(actual.buildInfoVersion, expectedVersion, 'packaged build-info version must match its package');
    assert.equal(actual.sourceSha256, currentSource, 'packaged build-info fingerprint must match the current runtime source');
  } else {
    assert.equal(actual.packaged, false, 'source acceptance must run an unpackaged Electron process');
    assert.equal(path.resolve(actual.appPath), root);
    actual.sourceSha256 = currentSource;
  }
  return { ...actual, candidateSource: !actual.packaged,
    versionMeaning: actual.packaged ? 'Actual packaged App ' + actual.packageVersion + '; runtime source fingerprint verified' :
      'Candidate source package ' + actual.packageVersion + '; unpackaged Electron acceptance only' };
}
function makeBot(id, name, title, section, persona) {
  return { id, name, title, section, persona, model, temperature: 0, toolsEnabled: id === mainId,
    color: '#7aa2f7', messages: [{ id: id + '_retained_chat', role: 'user', text: 'Retained local conversation for ' + id, ts: 1 }],
    files: [], skills: [], memory: { profile: 'PRIVATE_MEMORY_' + id, journal: [{ ts: 1, text: 'retained journal' }] },
    channels: {}, createdAt: 1 };
}
async function observePage() {
  await page.evaluate(() => {
    window.__hygieneEvents = []; window.__hygieneApprovals = []; window.__hygieneErrors = [];
    window.grokbot.onToolEvent(event => window.__hygieneEvents.push(event));
    window.grokbot.onToolApproval(request => window.__hygieneApprovals.push(request));
    window.grokbot.onError(error => window.__hygieneErrors.push(error));
  });
  page.on('pageerror', error => runtimeErrors.push(error.message));
}
async function chat(nextPhase, instruction) {
  phase = nextPhase; requestStep = 0;
  await page.locator('.bot-item[data-id="' + mainId + '"]').click();
  await page.locator('#chat-input').fill(instruction); await page.locator('#btn-send').click();
  await page.locator('.tool-approval.pending [data-approval-allow]').waitFor();
}
async function complete(marker) {
  await until(() => page.evaluate(async ({ mainId, marker }) => {
    const state = await window.grokbot.loadState();
    return state.bots.find(bot => bot.id === mainId).messages.some(message => message.kind === 'tool-run' && message.text.includes(marker));
  }, { mainId, marker }), marker + ' persisted final response');
  await until(() => page.evaluate(async () => (await window.grokbot.auditList()).runs.every(run => run.status === 'done')), 'run audit completed');
  await sleep(450); // Flush the renderer's documented 300ms snapshot debounce.
}

(async () => {
  const manifestText = fs.readFileSync(manifestFile, 'utf8'), manifest = JSON.parse(manifestText);
  assert.equal(manifest.version, '1.1.0'); assert.equal(manifest.naming_standard, 'v4');
  manifestSha256 = sha256(manifestText);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  const bots = [makeBot(mainId, 'BotHub', 'Naming', 'engineer（工程）', 'Reviews bot naming. Does not install apps.'),
    makeBot(plannerId, 'HarvisBot', '超级大脑', 'Unassigned', 'Plans with AgentHub; does not install apps.'),
    makeBot(otherId, 'MediaStudio', 'Media', 'wemdia', 'Creates media; does not own app installation.')];
  const seed = { version: 3, primaryBotId: mainId, activeId: mainId, bots, showProgress: true, showToolDetails: false,
    configOpen: false, view: 'chat', shared: { files: [], skills: [] } };
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify(seed), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: fixtureKey, baseUrl: origin + '/v1', model }), { mode: 0o600 });
  const spaceFile = path.join(dir, 'spaces', mainId, 'files', 'fleet.manifest.json');
  fs.mkdirSync(path.dirname(spaceFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(spaceFile, manifestText, { mode: 0o600 });
  const env = { ...process.env, OPENBOT_USERDATA: dir, OPENBOT_AGENT_ENGINE: 'pi' };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key)) delete env[key];
  const launch = () => _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item');
  await observePage(); actualBuild = await inspectBuild();
  host = (await page.evaluate(() => window.grokbot.info())).executionHost;
  // normalizeBot adds existing avatar/channel/agent defaults in the renderer.
  // Select through the UI and wait for its debounced save before taking the
  // mutation baseline, so later saves are not mistaken for tool side effects.
  await page.locator('.bot-item[data-id="' + mainId + '"]').click();
  await until(() => page.evaluate(async () => (await window.grokbot.loadState()).bots.every(bot =>
    Object.hasOwn(bot, 'harness') && Object.hasOwn(bot, 'providerId') && !!bot.channels.telegram)), 'normal startup migration snapshot saved');
  const initial = await page.evaluate(() => window.grokbot.loadState());
  assert(host.available && host.id); assert.equal(initial.primaryBotId, mainId);
  for (const bot of bots) {
    const migrated = botById(initial, bot.id);
    assert.deepEqual([migrated.title, migrated.section, migrated.persona, migrated.messages, migrated.memory],
      [bot.title, bot.section, bot.persona, bot.messages, bot.memory]);
  }
  record('实际Electron构建与独立本机身份，旧数据metadata和会话正常加载', requests.length === 0,
    { packaged: actualBuild.packaged, candidateSource: actualBuild.candidateSource, hostId: host.id, sourceSha256: actualBuild.sourceSha256 });

  await chat('denied', '检查本Bot空间 fleet.manifest.json，提出HarvisBot改为HarvisBrain、标题Planning和工程分区；修改必须等我授权。');
  assert.equal(reports.length, 1);
  const auditReport = reports[0].report;
  assert.equal(auditReport.standard.repository, 'Harzva/grokbot-fleet-config');
  assert.equal(auditReport.standard.version, 'v4');
  assert.equal(auditReport.summary.totalBots, 3);
  assert(auditReport.issues.some(issue => issue.botId === plannerId && issue.code === 'invalid_title'));
  assert(auditReport.issues.some(issue => issue.botId === otherId && issue.code === 'section_typo'));
  assert(auditReport.issues.some(issue => issue.code === 'reference_drift'));
  const pending = await page.evaluate(() => window.__hygieneApprovals);
  assert.equal(pending.length, 1); assert.equal(pending[0].name, 'bots_update');
  assert.match(await page.locator('.tool-approval.pending').innerText(), /HarvisBrain/);
  assert.match(await page.locator('.tool-approval.pending').innerText(), /Planning/);
  const beforeDecision = await page.evaluate(() => window.grokbot.loadState());
  assert.deepEqual(beforeDecision.bots.map(bot => [bot.id, bot.name, bot.title, bot.section]),
    initial.bots.map(bot => [bot.id, bot.name, bot.title, bot.section]));
  record('真实主Bot聊天读取空间manifest并报告标题、分区和参照差异，审查本身只读', auditReport.readOnly === true,
    { referenceOwnerDefault: mainId, manifestSha256, issueCodes: auditReport.issues.map(issue => issue.code) });

  await page.locator('.tool-approval.pending [data-approval-deny]').click(); await complete('HYGIENE_DENIED');
  const denied = await page.evaluate(() => window.grokbot.loadState());
  assert.deepEqual(denied.bots.map(bot => [bot.id, bot.name, bot.title, bot.section, bot.persona]),
    initial.bots.map(bot => [bot.id, bot.name, bot.title, bot.section, bot.persona]));
  assert.deepEqual(botById(denied, plannerId), botById(initial, plannerId));
  record('真实授权卡拒绝后零改名、零新建，目标Bot身份与原会话保持', denied.bots.length === 3 && requests.length === 3);

  await chat('allowed', '现在我同意把现有HarvisBot改名HarvisBrain、标题Planning、工程分区，并收紧职责；请等允许一次，不要新建Bot。');
  const secondPending = await page.evaluate(() => window.__hygieneApprovals);
  assert.equal(secondPending.length, 2); assert.equal(secondPending[1].name, 'bots_update');
  assert.notEqual(secondPending[1].id, secondPending[0].id);
  await page.locator('.tool-approval.pending [data-approval-allow]').click(); await complete('HYGIENE_ALLOWED');
  const allowed = await page.evaluate(() => window.grokbot.loadState()), planner = botById(allowed, plannerId);
  assert.deepEqual([planner.name, planner.title, planner.section, planner.persona],
    [proposal.name, proposal.title, proposal.section, proposal.persona]);
  assert.deepEqual(planner.messages, botById(initial, plannerId).messages); assert.deepEqual(planner.memory, botById(initial, plannerId).memory);
  assert.deepEqual(botById(allowed, otherId), botById(initial, otherId));
  for (const key of ['id', 'name', 'title', 'section', 'persona', 'model', 'memory']) assert.deepEqual(botById(allowed, mainId)[key], botById(initial, mainId)[key]);
  assert.deepEqual(sortedIds(allowed.bots), sortedIds(initial.bots));
  record('再次聊天单次授权更新同ID为HarvisBrain/Planning/工程分区，主Bot、其他Bot和会话保持',
    allowed.primaryBotId === mainId && requests.length === 6, { targetId: plannerId, newName: planner.name, newTitle: planner.title });

  const audit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
  fs.writeFileSync(path.join(output, 'fleet-hygiene-audit.json'), JSON.stringify(audit, null, 2) + '\n');
  // The policy also emits approval lifecycle events without a decision.
  // Count only the main process's actual recorded human decisions.
  const approvals = audit.events.filter(event => event.type === 'approval' && event.name === 'bots_update' &&
    ['allowed', 'denied'].includes(event.decision));
  assert.equal(approvals.length, 2); assert.deepEqual(approvals.map(event => event.decision).sort(), ['allowed', 'denied']);
  for (const event of approvals) {
    const run = audit.runs.find(run => run.id === event.runId);
    assert(run && run.status === 'done'); assert.equal(event.botId, mainId); assert.equal(event.hostId, host.id);
    assert.equal(event.actionTaskId, run.actionTaskId); assert(event.approvalId);
    assert(audit.events.some(result => result.runId === event.runId && result.type === 'result' && result.name === 'bots_update' && result.approvalId === event.approvalId));
  }
  assert.equal(audit.runs.length, 2); assert(audit.runs.every(run => run.engine === 'pi'));
  assert(!audit.events.some(event => event.name === 'bots_create'));
  approvalEvidence = approvals.map(({ approvalId, decision, runId, actionTaskId, hostId }) => ({ approvalId, decision, runId, actionTaskId, hostId }));
  record('授权、拒绝、工具结果与主机/任务/运行关系进入原生审计', true, { approvals: approvalEvidence });

  // Actual desktop IPC exports metadata through the production migration
  // boundary. Import into an empty, owned local Store verifies the receiving
  // side without adding Bots to the running App or invoking a native dialog.
  const exported = await page.evaluate(() => window.grokbot.exportFleet({ mode: 'full' })); assert.equal(exported.ok, true);
  const bundle = JSON.parse(fs.readFileSync(exported.path, 'utf8'));
  exportedMetadata = bundle.bots.map(({ id, name, title, section }) => ({ id, name, title, section }));
  const { importBundle } = require('../src/fleet'), { Store } = require('../src/store');
  const imported = importBundle(bundle, { bots: [] }, { strategy: 'merge' }); assert.equal(imported.ok, true);
  const receiver = new Store(path.join(dir, 'owned-migration-receiver')); assert(receiver.save(imported.state).ok);
  const received = new Store(receiver.dir).load();
  for (const bot of allowed.bots) {
    const destination = botById(received, bot.id);
    assert.deepEqual([destination.id, destination.name, destination.title, destination.section, destination.persona],
      [bot.id, bot.name, bot.title, bot.section, bot.persona]);
    assert.deepEqual(destination.messages.map(message => [message.role, message.text]), bot.messages.map(message => [message.role, message.text]));
  }
  // A late renderer snapshot may carry old metadata. Main-owned fields must
  // survive the actual save IPC; do not alter names or user-editable persona.
  const stale = clone(allowed); botById(stale, plannerId).title = 'stale title'; botById(stale, plannerId).section = 'stale section';
  assert((await page.evaluate(state => window.grokbot.saveState(state), stale)).ok);
  const saved = await page.evaluate(() => window.grokbot.loadState());
  assert.equal(botById(saved, plannerId).title, 'Planning'); assert.equal(botById(saved, plannerId).section, proposal.section);
  const beforeRestart = { requests: requests.length, runs: sortedIds(audit.runs),
    actionTasks: sortedIds(audit.actionTasks), tasks: await page.evaluate(() => window.grokbot.listTasks()),
    messages: saved.bots.map(bot => ({ id: bot.id, messages: bot.messages })), hostId: host.id };
  phase = 'idle'; await app.close(); app = null;
  app = await launch(); page = await app.firstWindow(); await page.waitForSelector('.bot-item'); await observePage();
  assert.deepEqual(await inspectBuild(), actualBuild); await sleep(750);
  const restored = await page.evaluate(() => window.grokbot.loadState());
  const restoredAudit = await page.evaluate(() => window.grokbot.auditList({ limit: 200 }));
  fs.writeFileSync(path.join(output, 'fleet-hygiene-restarted-audit.json'), JSON.stringify(restoredAudit, null, 2) + '\n');
  const restoredHost = (await page.evaluate(() => window.grokbot.info())).executionHost;
  assert.deepEqual(restored.bots.map(bot => [bot.id, bot.name, bot.title, bot.section, bot.persona]),
    allowed.bots.map(bot => [bot.id, bot.name, bot.title, bot.section, bot.persona]));
  assert.deepEqual(restored.bots.map(bot => ({ id: bot.id, messages: bot.messages })), beforeRestart.messages);
  assert.deepEqual(sortedIds(restoredAudit.runs), beforeRestart.runs); assert.deepEqual(sortedIds(restoredAudit.actionTasks), beforeRestart.actionTasks);
  assert.deepEqual(await page.evaluate(() => window.grokbot.listTasks()), beforeRestart.tasks);
  restartEvidence = { hostId: restoredHost.id, hostAvailable: restoredHost.available, runIds: sortedIds(restoredAudit.runs),
    actionTaskIds: sortedIds(restoredAudit.actionTasks), requestsBefore: beforeRestart.requests, requestsAfter: requests.length,
    metadataExportAndImportPreserved: true, staleSnapshotProtected: true };
  record('metadata经原生导出与隔离迁移保留，迟到快照受保护，冷启动恢复且不自动请求模型',
    restoredHost.id === host.id && restoredHost.available && requests.length === beforeRestart.requests && restored.primaryBotId === mainId);

  for (const { report } of reports) {
    assert.equal(report.routine.id, 'bot-fleet-hygiene'); assert.equal(report.routine.schedule, '0 9 * * 1');
    assert.equal(report.routine.timezone, 'Asia/Shanghai'); assert.equal(report.routine.declared, true);
    assert.equal(report.routine.declaredOnly, true); assert.equal(report.routine.enabled, false);
    assert.equal(report.semanticReview.required, true);
  }
  assert.equal(restoredAudit.runs.length, 2); assert.equal(requests.length, 6);
  assert.equal(fs.readFileSync(spaceFile, 'utf8'), manifestText);
  record('周一09:00上海例行仅声明且未启用调度，重启未产生额外运行', true,
    { routine: reports[0].report.routine, schedulerVerified: false });

  const rendererConfig = await page.evaluate(() => window.grokbot.getConfig());
  const sensitiveOutputs = [fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'),
    fs.readFileSync(path.join(dir, 'tool-history.json'), 'utf8'), JSON.stringify(reports), JSON.stringify(bundle), JSON.stringify(rendererConfig)];
  assert(sensitiveOutputs.every(text => !text.includes(fixtureKey)));
  assert(!JSON.stringify(reports).includes('PRIVATE_MEMORY_'));
  assert.equal(providerErrors.length, 0); assert.equal(runtimeErrors.length, 0);
  assert.equal((await page.evaluate(() => window.__hygieneErrors)).length, 0);
  record('Key不进入Bot、审查结果、审计、迁移包或渲染层配置；审查不带私有记忆', true);
})().catch(error => {
  failure = { message: error.message, stack: error.stack }; console.error(error.stack || error); process.exitCode = 1;
}).finally(async () => {
  if (page && !page.isClosed()) {
    try { fs.writeFileSync(path.join(output, 'fleet-hygiene-dom.txt'), await page.locator('body').innerText()); } catch (_) {}
    try { fs.writeFileSync(path.join(output, 'fleet-hygiene-live-events.json'), JSON.stringify(await page.evaluate(() => ({
      approvals: window.__hygieneApprovals, events: window.__hygieneEvents, errors: window.__hygieneErrors
    })), null, 2) + '\n'); } catch (_) {}
  }
  if (app) await app.close().catch(error => { if (!failure) { failure = { message: 'App cleanup: ' + error.message }; process.exitCode = 1; } });
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const receipt = { ok: !failure && results.length === 8, generatedAt: new Date().toISOString(), version: expectedVersion,
    versionMeaning: actualBuild ? actualBuild.versionMeaning : 'Build identity was not verified; no acceptance claim',
    packaged: actualBuild ? actualBuild.packaged : null, candidateSource: actualBuild ? actualBuild.candidateSource : null,
    sourceRoot: root, selectedExecutable: executable || null, sourceSha256: actualBuild && actualBuild.sourceSha256 || null,
    actualBuild: actualBuild || null, environment: 'Real isolated ' + (actualBuild ? actualBuild.packaged ? 'packaged App' : 'source Electron' : 'unverified Electron build') + ' + native IPC + DOM authorization clicks + owned localhost provider',
    realProviders: false, realAccounts: false, publishedAppModified: false, userDataIsolated: true,
    scope: actualBuild && actualBuild.packaged ? 'Packaged-build native identity/authorization acceptance with owned fixtures; paid providers excluded' :
      'Native identity/authorization source verification; packaged-build and paid-provider acceptance excluded',
    reference: { file: manifestFile, sha256: manifestSha256, manifestVersion: '1.1.0', namingStandard: 'v4' },
    hostId: host && host.id || null, approvalEvidence, restartEvidence, exportedMetadata,
    scheduler: { implementedByThisTest: false, enabled: false, declaredOnly: true },
    results, passed: results.length, failed: failure ? 1 : 0, requests, reports, providerErrors, runtimeErrors,
    ...(failure ? { failure } : {}) };
  fs.writeFileSync(path.join(output, 'fleet-hygiene-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(results.length + '/8 passed' + (failure ? '; failed' : ''));
  // The receipt retains identities and results; isolated fixture credentials
  // and userData are never copied into the evidence directory.
  fs.rmSync(dir, { recursive: true, force: true });
});
