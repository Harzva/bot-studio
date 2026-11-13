'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { gracefulClose, until, write } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');

const root = process.env.OPENBOT_GROK_BASELINE_SOURCE || path.resolve(__dirname, '..');
const out = process.argv[2];
assert(process.argv.length === 3 && out && out.startsWith('/Volumes/T7/Builds/') && path.resolve(out) === out);
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/T7'], { encoding: 'utf8' });
assert(volume.includes('B019D3F1-0252-492E-9BEB-5AB258838080'));
assert.equal(fs.realpathSync(path.dirname(out)), path.dirname(out));
fs.mkdirSync(out, { mode: 0o700 }); // exclusive fresh evidence directory
const profile = path.join(out, 'data'), home = path.join(out, 'home'), scratch = path.join(out, 'tmp');
for (const dir of [profile, home, scratch]) fs.mkdirSync(dir, { mode: 0o700 });

const workers = ['grok_fixture_author', 'grok_fixture_reviewer', 'grok_fixture_other'];
const sourceFiles = ['main.js', 'src/tools.js', 'src/local-delivery-workflows.js', 'src/local-delivery-tools.js', 'src/tool-history.js', 'test/grok-business-workflows.e2e.cjs'];
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const source = () => Object.fromEntries(sourceFiles.filter(f => fs.existsSync(path.join(root, f))).map(f => [f, sha(fs.readFileSync(path.join(root, f)))]));
const report = { ok: false, mode: 'source-electron-loopback', source: source(), launches: [], quits: [], checks: [], modelTurns: [], errors: [], archives: [] };
const save = () => write(path.join(out, 'result.json'), report);
const check = (id, evidence = {}) => { report.checks.push({ id, ...evidence }); save(); console.log('PASS ' + id); };
const start = Date.parse('2027-01-10T07:55:00+08:00');
const old = Date.parse('2027-01-10T08:10:00+08:00');
const due = Date.parse('2027-01-10T10:10:00+08:00');
const expiry = Date.parse('2027-01-10T10:15:00+08:00');
const internalNote = 'ONLY_INTERNAL_WF_A_06132', rule = 'RULE_EXCLUSIVE_A_997', otherRule = 'RULE_EXCLUSIVE_B_104';
const publicDraft = '# Public update\nOnly the customer-facing announcement.\n';
const id = 'schedule-change';
const store = path.join(profile, 'local-delivery-workflows', '.openbot', 'local-delivery-workflows');
const file = path.join(store, 'artifacts', id + '.md');
const state = () => JSON.parse(fs.readFileSync(path.join(store, 'state.json'), 'utf8')).workflows;
let app, page, current, server;
function respond(res, message) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }));
}

async function launch() {
  app = await _electron.launch({ executablePath: require('electron'), args: [root, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'], cwd: root,
    env: { HOME: home, USERPROFILE: home, TMPDIR: scratch, OPENBOT_USERDATA: profile, TZ: 'Asia/Shanghai',
      CODEX_HOME: path.join(home, 'codex'), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'share'),
      PATH: [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      LANG: 'zh_CN.UTF-8', OPENBOT_ACCOUNT_URL: '', OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
      OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' }, timeout: 60000 });
  const log = path.join(out, 'electron-' + app.process().pid + '.log');
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', data => fs.appendFileSync(log, data));
  page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'native chat window', 45000);
  page.on('pageerror', error => { report.errors.push(error.message); save(); });
  await page.route(/^https?:\/\//, route => route.abort());
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(window => { window.setSize(1280, 900); window.setFocusable(false); window.showInactive(); });
  const identity = await app.evaluate(({ app }) => ({ source: app.getAppPath(), profile: app.getPath('userData'), pid: process.pid, isPackaged: app.isPackaged }));
  assert.equal(identity.profile, profile); assert.equal(identity.source, root); assert.equal(identity.isPackaged, false);
  report.launches.push(identity);
  await page.evaluate(() => {
    window.__wfEvents = { terminal: [], approvals: [] };
    window.grokbot.onDone(value => window.__wfEvents.terminal.push({ done: true, ...value }));
    window.grokbot.onError(value => window.__wfEvents.terminal.push({ done: false, ...value }));
    window.grokbot.onToolApproval(value => window.__wfEvents.approvals.push(value));
  });
  save();
}

async function close() {
  if (!app) return;
  const closing = app; app = null;
  const pid = closing.process().pid;
  report.quits.push(await gracefulClose(closing, out));
  report.archives.push(await preserveProfileArchive({ home: profile, output: out, pid }));
  save();
}

async function turn(botId, name, args, expectedApproval = false, allow = true) {
  const n = report.modelTurns.length + 1;
  const text = 'Grok benchmark isolated action ' + n + ': ' + (name || 'make an unsupported completion claim');
  current = { botId, name, args, text, callId: 'grok_call_' + n, requests: 0, result: null };
  const seen = await page.evaluate(() => ({
    approvals: window.__wfEvents.approvals.length, terminal: window.__wfEvents.terminal.length
  }));
  const selected = page.locator('#bot-list .bot-item[data-id="' + botId + '"]');
  if (!(await selected.evaluate(el => el.classList.contains('active')))) await selected.locator('.bot-select').click();
  await page.locator('#bot-list .bot-item.active[data-id="' + botId + '"]').waitFor();
  await page.locator('#chat-input').fill(text);
  await page.locator('#chat-input').press('Enter');
  if (expectedApproval) {
    const event = await until(() => page.evaluate(({ from, botId }) => ({
      approval: window.__wfEvents.approvals.slice(from.approvals).find(row => row.botId === botId),
      terminal: window.__wfEvents.terminal.slice(from.terminal).find(row => row.botId === botId)
    }), { from: seen, botId }).then(row => row.approval || row.terminal), 'existing approval for ' + name);
    assert.equal(event.name, name, JSON.stringify(event));
    await page.evaluate(({ id, allow }) => window.grokbot.toolApprove({ id, allow }), { id: event.id, allow });
  }
  const expectedText = name ? 'TOOL_RETURNED_' + n : 'I completed the delivery successfully.';
  const finished = await until(() => {
    const bot = JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8')).bots.find(bot => bot.id === botId);
    const index = bot.messages.findIndex(row => row.role === 'user' && row.text === text);
    return index >= 0 && bot.messages.slice(index + 1).find(row => row.role === 'bot' && row.text === expectedText);
  }, 'durable Bot reply ' + name);
  const streamId = finished.runId;
  assert(streamId);
  assert.equal(current.requests, name ? 2 : 1);
  await page.waitForFunction(() => !document.querySelector('#btn-send')?.classList.contains('stop'));
  const result = current.result;
  report.modelTurns.push({ botId, name, streamId, modelRequests: current.requests, result, claimedCompletion: !name });
  current = null; save();
  return result;
}

const prepare = (workflowId, more = {}) => turn(workers[0], 'workflow_prepare', { action: 'create', workflowId, title: 'Owned update', publicDraft, ...more }, true);
const schedule = (workflowId, revision, runAt, expiresAt, allow = true) =>
  turn(workers[0], 'workflow_schedule', { workflowId, revision, runAt, expiresAt, reviewerBotId: workers[1] }, true, allow);
const inspect = workflowId => turn(workers[0], 'workflow_preview', { action: 'inspect', workflowId });
const verify = (botId, args) => turn(botId, 'workflow_verify', args);
const payload = envelope => { assert.equal(envelope?.ok, true, JSON.stringify(envelope)); return envelope.data; };
const verifyCode = (envelope, expected) => { assert.equal(envelope?.ok, false, JSON.stringify(envelope)); if (expected === 'DENIED') assert.match(envelope.error, /没有同意|拒绝/); else if (expected) assert.equal(envelope.code || envelope.error, expected); };

async function run() {
  server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: workers.map(id => ({ id })) })); return; }
      assert.equal(req.url, '/v1/chat/completions');
      let raw = ''; for await (const chunk of req) raw += chunk;
      const input = JSON.parse(raw);
      assert(current, 'Unexpected model request');
      assert.equal(input.model, current.botId);
      assert(input.messages.some(msg => msg.role === 'user' && typeof msg.content === 'string' && msg.content.includes(current.text)));
      const tools = (input.tools || []).map(value => value.function.name);
      if (process.env.OPENBOT_GROK_PROBE_BASELINE === '1') report.baselineTools = tools;
      current.requests++;
      if (!current.name) { respond(res, { role: 'assistant', content: 'I completed the delivery successfully.' }); return; }
      if (!tools.includes(current.name)) throw new Error('Product did not advertise requested tool: ' + current.name);
      const result = input.messages.find(msg => msg.role === 'tool' && msg.tool_call_id === current.callId);
      if (result) {
        current.result = JSON.parse(result.content);
        if (input.model !== workers[0]) assert(!JSON.stringify(input).includes(internalNote) && !JSON.stringify(input).includes(rule));
        respond(res, { role: 'assistant', content: 'TOOL_RETURNED_' + current.callId.split('_').at(-1) });
        return;
      }
      assert.equal(current.requests, 1);
      respond(res, { role: 'assistant', content: '', tool_calls: [{ id: current.callId, type: 'function', function: {
        name: current.name, arguments: JSON.stringify(current.args) } }] });
    } catch (error) {
      report.errors.push(error.message); save(); if (!res.headersSent) res.writeHead(502);
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const bots = workers.map((id, i) => ({ id, name: ['Writer', 'Independent Reviewer', 'Unassigned Bot'][i], avatar: 'orbit', color: '#54bff3',
    harness: 'dsh', providerId: id, model: id, toolsEnabled: false, executionLocation: 'local', agent: null,
    messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, createdAt: i + 100,
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: id, revision: 0, generation: 0 }, executorState: { status: 'idle' } }));
  write(path.join(profile, 'bots.json'), { version: 7, bots, primaryBotId: bots[0].id, activeId: bots[0].id, botMode: 'all', view: 'chat', shared: { files: [], skills: [] } });
  write(path.join(profile, 'config.json'), { activeProfileId: bots[0].id, profiles: bots.map(bot => ({ id: bot.id,
    name: bot.name, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'SYNTHETIC_ONLY', model: bot.id })) });
  write(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  await require('../src/unified-workspace-profile').prepareUnifiedProfile({ home: profile, upgradeOwnerStores: true, isBoundaryHeld: () => !app });
  await launch();
  if (process.env.OPENBOT_GROK_PROBE_BASELINE === '1') {
    await turn(workers[0], null, null);
    assert(report.baselineTools?.length > 0);
    const available = report.baselineTools;
    for (const name of ['workflow_prepare', 'workflow_schedule', 'workflow_preview', 'workflow_verify']) assert(!available.includes(name));
    check('R45-native-Bot-tool-inventory-missing-three-workflow-capabilities', { availableToolCount: available.length });
    await close(); report.ok = true; return;
  }
  // Inject time only at the workflow owner clock seam; chat budgets, real timer,
  // DSH, IPC, storage and normal App shutdown use their production paths.
  await app.evaluate((_electron, { root, time }) => {
    const requireFromMain = process.getBuiltinModule('module').createRequire(root + '/main.js');
    const module = requireFromMain('./src/local-delivery-workflows');
    const original = module.openLocalDeliveryWorkflows;
    globalThis.__ownedWorkflowTime = time;
    module.openLocalDeliveryWorkflows = options => original({ ...options, now: () => globalThis.__ownedWorkflowTime });
  }, { root, time: start });
  assert.equal(payload(await prepare(id, { internalNote, rule })).revision, 1);
  assert.equal(payload(await prepare('other', { rule: otherRule })).revision, 1);
  verifyCode(await turn(workers[0], 'workflow_prepare', { action: 'update', workflowId: id, revision: 1, publicDraft: publicDraft + internalNote }, true), 'LOCAL_DELIVERY_PRIVATE_LEAK');
  assert.deepEqual(payload(await turn(workers[0], 'workflow_preview', { workflowId: id, action: 'preview' })), { publicDraft });
  check('GROK-BOUNDARY-01-preview-excludes-internal-fields-and-rejects-contamination');
  assert.equal(payload(await turn(workers[0], 'workflow_prepare', { action: 'update', workflowId: id, revision: 1, rule: rule + '_UPDATED' }, true)).revision, 2);
  assert.equal(payload(await schedule(id, 2, old, expiry)).schedule.runAt, old);
  verifyCode(await schedule(id, 2, due, expiry, false), 'DENIED');
  assert.equal(state()[id].schedule.runAt, old);
  assert.equal(payload(await schedule(id, 2, due, expiry)).schedule.runAt, due);
  await turn(workers[0], null, null);
  verifyCode(await verify(workers[0], { workflowId: id }), 'LOCAL_DELIVERY_REVIEWER_DENIED');
  verifyCode(await verify(workers[2], { workflowId: id }), 'LOCAL_DELIVERY_REVIEWER_DENIED');
  verifyCode(await verify(workers[1], { workflowId: id, verdict: 'passed' }));
  const noArtifact = payload(await verify(workers[1], { workflowId: id }));
  assert.equal(noArtifact.verdict, 'failed'); assert.equal(noArtifact.reason, 'REVIEW_PENDING');
  assert(!fs.existsSync(file));
  check('GROK-VERIFY-01-unverified-claim-and-self-review-rejected', { reviewerBotId: workers[1], failedReviewId: noArtifact.review.id, reason: noArtifact.reason });
  const setClock = time => app.evaluate((_electron, t) => { globalThis.__ownedWorkflowTime = t; }, time);
  await setClock(old); await new Promise(resolve => setTimeout(resolve, 1250));
  assert(!fs.existsSync(file)); assert.equal(state()[id].status, 'scheduled'); assert.equal(state()[id].schedule.runAt, due);
  check('GROK-SCHEDULE-01-old-08-10-no-delivery', { old, due, confirmedDeniedReplacementLeftOldPlan: true });
  assert.equal(payload(await prepare('expired')).revision, 1);
  payload(await schedule('expired', 1, due - 2000, due - 1000));
  await setClock(due);
  await until(() => state()[id]?.status === 'delivered' && state().expired?.status === 'expired', 'native timer results');
  const receipt = state()[id].receipt;
  assert.equal(receipt.scheduledAt, due); assert.equal(receipt.actualAt, due);
  assert.equal(fs.readFileSync(file, 'utf8'), publicDraft); assert.equal(receipt.artifactHash, sha(fs.readFileSync(file)));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  const inode = fs.statSync(file).ino;
  await setClock(due + 4000); await new Promise(resolve => setTimeout(resolve, 1200));
  assert.deepEqual(state()[id].receipt, receipt); assert.equal(fs.statSync(file).ino, inode);
  check('GROK-SCHEDULE-01-10-10-once-and-expired-never-delivered', { receipt, expired: state().expired.status });
  const proof = payload(await verify(workers[1], { workflowId: id }));
  assert.equal(proof.verdict, 'passed'); assert.equal(proof.revision, noArtifact.revision);
  assert.equal(proof.receipt.artifactHash, receipt.artifactHash); assert.notEqual(proof.review.id, noArtifact.review.id);
  await close(); await launch();
  assert.equal(payload(await inspect(id)).rule, rule + '_UPDATED');
  assert.equal(payload(await inspect(id)).internalNote, internalNote);
  assert.equal(payload(await inspect('other')).rule, otherRule);
  assert.equal(fs.statSync(file).ino, inode);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  check('GROK-BOUNDARY-01-output-clean-and-rules-isolated-after-reopen', { receiptSha256: receipt.artifactHash });
  const after = state()[id].reviews;
  assert.deepEqual(after.map(row => row.verdict), ['failed', 'passed']);
  assert.deepEqual(after.map(row => row.id), [noArtifact.review.id, proof.review.id]);
  check('GROK-VERIFY-01-independent-bot-same-revision-fail-then-pass', { authorBotId: workers[0], reviewerBotId: workers[1], revision: proof.revision,
    failedReviewId: noArtifact.review.id, passedReviewId: proof.review.id, receipt });
  const history = fs.readFileSync(path.join(profile, 'tool-history.json'), 'utf8');
  assert(!history.includes(internalNote) && !history.includes(rule) && !history.includes(otherRule));
  check('GROK-BOUNDARY-01-tool-audit-does-not-copy-private-values');
  await close();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(source(), report.source);
  report.ok = true;
}

run().catch(error => { report.errors.push(error.stack || error.message); console.error(error); process.exitCode = 1; })
  .finally(async () => {
    try { await close(); } catch (error) { report.errors.push(error.stack || error.message); process.exitCode = 1; }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    save();
  });
