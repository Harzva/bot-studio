'use strict';

// Signed-app acceptance. The preceding release writes a synthetic conversation;
// the candidate reads and continues it in the same isolated data directory.
// Usage: TMPDIR=<task>/tmp node test/dsh-rc5-packaged-acceptance.e2e.cjs \
//   <managed-candidate.app> <candidate-asar-sha256>
// Use --baseline-only to validate the preceding release fixture independently.
// OPENBOT_WEMEDIA_ACCEPTANCE_CONFIG may point to an owner-only adapter config on SanDisk.
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { fileURLToPath } = require('node:url');
const { promisify } = require('node:util');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { Store } = require('../src/store');
const { prepareUnifiedProfile, preflightUnifiedProfileWhenReady } = require('../src/unified-workspace-profile');
const { createIsolatedUiHome, removeOwnedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');

const worktree = fs.realpathSync(path.join(__dirname, '..'));
const task = path.dirname(worktree);
const approvedVolume = '/Volumes/SanDisk';
const formal = '/Users/mac/Applications/Bot Studio.app';
const baselineSha256 = '44b70b6f86a0519be0320e2d4ba0711dbd7731ad5be54256a4a4ef94744e3b41';
const botId = 'grok-wemediabot';
const primaryId = 'rc5_inert_primary';
const consumerId = 'rc5_acceptance_codex';
const model = 'isolated-dsh-rc5-model';
const digest = value => createHash('sha256').update(value).digest('hex');
const exec = promisify(execFile);
const verifiedPlugin = '/Volumes/SanDisk/Downloads/DSH-Wemedia/plugins/dsh-media-desk-2.7.2.tgz';
const verifiedPluginSha256 = '937bbf3511b9459ed661279872c514442bc9347df791cabe7144a38a84a5e1a6';
const nativeApprovalSource = path.join(__dirname, 'fixtures/dsh-rc5-native-approval.swift');
const fixtures = {
  baseline: { input: 'RC5_SYNTHETIC_BASELINE_61E3', reply: 'RC5_SYNTHETIC_OLD_REPLY_B0F9' },
  candidate: { input: 'RC5_SYNTHETIC_CONTINUE_F8DD', reply: 'RC5_SYNTHETIC_NEW_REPLY_850A' },
  modelActions: { input: 'RC5_SYNTHETIC_WEMEDIA_TOOLS_953E', reply: 'RC5_SYNTHETIC_WEMEDIA_DONE_D5D7' },
};
const panels = {
  harzva: { panelId: 'wemedia-harzva/materials', actionId: 'list_materials', artifactId: 'wb-harzva-dsh-wemedia-workbench', version: '0.2.0' },
  mediaDesk: { panelId: 'wemedia-community/ideas', actionId: 'list_ideas', artifactId: 'wb-woniuniuniu-dsh-media-desk', version: '2.7.2' },
};

function argumentsFor(panel) {
  return panel === panels.harzva ? { kind: 'video', query: '385712', limit: 1 } : { limit: 1 };
}

function checkActionData(panel, receipt) {
  assert.equal(receipt.status, 'completed', JSON.stringify({ status: receipt.status, code: receipt.code }));
  const items = receipt.result?.items;
  assert(Array.isArray(items) && items.length > 0);
  if (panel === panels.harzva) assert(items[0].title.includes('385712') && items[0].kind === 'video');
  else assert(typeof items[0].id === 'string');
  return items.length;
}

function summarizeReceipt(receipt) {
  const { result, ...metadata } = receipt;
  return { ...metadata, ...(result ? { resultSha256: digest(JSON.stringify(result)), itemCount: result.items?.length } : {}) };
}

function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); }

function candidateIdentity(bundle, expected, dshVersion) {
  assert.equal(fs.realpathSync(bundle), bundle);
  const asar = path.join(bundle, 'Contents/Resources/app.asar');
  const executable = path.join(bundle, 'Contents/MacOS/Bot Studio');
  const sha256 = digest(fs.readFileSync(asar));
  assert.equal(sha256, expected);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { timeout: 90000 });
  const dshDir = path.join(bundle, 'Contents/Resources/app.asar.unpacked/node_modules/@deepseek-ai/dsh');
  const dsh = json(path.join(dshDir, 'package.json'));
  assert.equal(dsh.version, dshVersion);
  return { bundle, asar, sha256, executable, dshVersion: dsh.version, dshCli: path.join(dshDir, dsh.bin.dsh) };
}

function nativeLogs(profile) {
  const botProfile = json(path.join(profile, 'dsh', botId, 'profile.json'));
  const expectedRoot = path.join(profile, 'dsh', botId) + '/';
  assert(botProfile.dshHome.startsWith(expectedRoot));
  const logsRoot = path.join(botProfile.dshHome, 'sessions');
  assert.equal(fs.realpathSync(logsRoot), logsRoot);
  return fs.readdirSync(logsRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      const raw = fs.readFileSync(file);
      return { file: path.relative(profile, file), sha256: digest(raw), bytes: raw.length, raw: raw.toString('utf8') };
    });
}

function requireNativeTurn(logs, fixture) {
  const log = logs.find(entry => entry.raw.includes(fixture.input) && entry.raw.includes(fixture.reply));
  assert(log, `Missing the actual DSH JSONL turn for ${fixture.input}`);
  const { file, sha256, bytes } = log;
  return { file, sha256, bytes };
}

function fixtureBot(id, fields) {
  return {
    id, name: id === botId ? 'WeMediaBot' : id === consumerId ? 'RC5 Codex acceptance' : 'Inert primary',
    avatar: 'orbit', color: '#2878f2',
    executionLocation: 'local', toolsEnabled: false, containerEnabled: false, permissionRevision: 0,
    settingsRevision: 0, files: [], skills: [], channels: {}, messages: [], memory: { profile: '', journal: [] },
    ...fields,
  };
}

async function waitForArchive(profile) {
  const marker = ` --archive-after-exit ${profile} ${profile}.unified-recovery `;
  let quiet = 0;
  await until(async () => {
    const { stdout } = await exec('/bin/ps', ['-Ao', 'command=']);
    quiet = stdout.includes(marker) ? 0 : quiet + 1;
    return quiet === 3;
  }, 'isolated archive worker has stopped', 20000);
}

async function verifyPluginCli(identity, owned, env, output) {
  assert.equal(digest(fs.readFileSync(verifiedPlugin)), verifiedPluginSha256);
  const pluginHome = path.join(owned, 'dsh-cli');
  fs.mkdirSync(pluginHome, { mode: 0o700 });
  const plugin = 'dsh-media-desk';
  const profile = path.join(pluginHome, 'profiles/web');
  const installed = path.join(profile, 'node_modules', plugin);
  const cliEnv = {
    ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: pluginHome,
    PATH: [path.dirname(process.execPath), path.dirname(execFileSync('/bin/zsh', ['-lc', 'command -v pnpm'], { encoding: 'utf8' }).trim()), '/usr/bin', '/bin'].join(':'),
  };
  const run = async (name, args) => {
    try {
      const result = await exec(identity.executable, [identity.dshCli, ...args], { cwd: owned, env: cliEnv, timeout: 120000, maxBuffer: 1024 * 1024 });
      fs.writeFileSync(path.join(output, `dsh-cli-${name}.log`), result.stdout + result.stderr, { mode: 0o600 });
      return result.stdout;
    } catch (error) {
      fs.writeFileSync(path.join(output, `dsh-cli-${name}-failure.log`), (error.stdout || '') + (error.stderr || ''), { mode: 0o600 });
      throw Error(`Bundled DSH CLI ${name} failed, see dsh-cli-${name}-failure.log`);
    }
  };
  assert.match(await run('version', ['--version']), /(^|\s)0\.2\.2-rc\.5(\s|$)/);
  await run('add', ['plugin', '--profile', 'web', 'add', verifiedPlugin]);
  assert.equal(json(path.join(installed, 'package.json')).version, '2.7.2');
  const lock = path.join(profile, 'pnpm-lock.yaml');
  assert(fs.readFileSync(lock, 'utf8').includes(plugin));
  await run('remove', ['plugin', '--profile', 'web', 'remove', plugin]);
  assert.equal(fs.existsSync(installed), false);
  assert(!Object.hasOwn(json(path.join(profile, 'package.json')).dependencies || {}, plugin));
  return { package: plugin, version: '2.7.2', archiveSha256: verifiedPluginSha256, added: true, removed: true };
}

function installPrivateFixture(profile, file) {
  assert.equal(fs.realpathSync(file), file);
  assert(file.startsWith(approvedVolume + '/OpenBot/'));
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size > 0 && stat.size < 16384);
  const hub = path.join(profile, 'dsh-hub');
  assert.equal(fs.realpathSync(hub), hub);
  fs.copyFileSync(file, path.join(hub, 'wemedia-actions.json'), fs.constants.COPYFILE_EXCL);
  fs.chmodSync(path.join(hub, 'wemedia-actions.json'), 0o600);
}

async function main() {
  const [candidate, expected] = process.argv.slice(2);
  const baselineOnly = candidate === '--baseline-only';
  assert.match(task, /^\/Volumes\/SanDisk\/OpenBot\/dsh-rc5-wemediabot-\d{8}\.[A-Za-z0-9]+$/);
  assert.equal(fs.realpathSync(os.tmpdir()), path.join(task, 'tmp'));
  const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', approvedVolume]);
  const field = name => execFileSync('/usr/bin/plutil', ['-extract', name, 'raw', '-o', '-', '-'], { input: volume, encoding: 'utf8' }).trim();
  assert.equal(field('VolumeUUID'), 'D7B5671D-0661-4446-8AEF-08F7345F662B');
  assert.equal(field('MountPoint'), approvedVolume);
  const old = candidateIdentity(formal, baselineSha256, '0.2.1-rc.2');
  let next;
  if (!baselineOnly) {
    assert.match(candidate || '', /^\/Volumes\/SanDisk\/OpenBot\/build-runs\/build\.[A-Za-z0-9_-]+\/output(?:\.noindex)?\/Bot Studio-darwin-arm64\/Bot Studio\.app$/);
    assert.match(expected || '', /^[a-f0-9]{64}$/);
    const build = path.dirname(path.dirname(path.dirname(candidate)));
    const lifecycle = json(path.join(build, 'lifecycle-exit.json'));
    assert.equal(lifecycle.run, build);
    assert.equal(lifecycle.state, 'completed');
    assert.equal(lifecycle.exitCode, 0);
    assert.equal(lifecycle.command.at(-1), worktree);
    next = candidateIdentity(candidate, expected, '0.2.2-rc.5');
  }
  const output = fs.mkdtempSync(path.join(task, 'evidence/packaged-acceptance-'));
  const { owned, profile, env } = createIsolatedUiHome('dsh-rc5-acceptance-');
  assert(profile.startsWith(path.join(task, 'tmp') + '/'));
  const report = { mode: baselineOnly ? 'baseline-only' : 'candidate-upgrade', old, next,
    tests: {}, requests: [], workbenchAttempts: [], starts: [], exits: [], errors: [] };
  const reportFile = path.join(output, 'receipt.json');
  let app, page, phase, pluginCliProof;
  const nativeApproval = path.join(owned, 'native-approval');
  let nextApproval = 0;
  const token = randomUUID();
  const save = () => {
    const pending = reportFile + '.tmp';
    writeJson(pending, report);
    fs.renameSync(pending, reportFile);
  };
  const modelRecords = [];
  const modelApprovals = [];

  function exactToolRequest(name, args) {
    return { role: 'assistant', content: '', tool_calls: [{ id: `rc5_call_${modelRecords.length}`, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] };
  }

  function modelStep(body, fixture) {
    if (!modelRecords.length) {
      assert.deepEqual(body.tools?.map(tool => tool.function.name).sort(), ['dsh_workbench_invoke', 'dsh_workbench_list', 'dsh_workbench_status'],
        'A focused WeMediaBot with general tools disabled must receive only the three guarded workbench tools');
      modelRecords.push({ phase: 'list' });
      return exactToolRequest('dsh_workbench_list', {});
    }
    const previous = modelRecords.at(-1);
    const tool = body.messages.filter(message => message.role === 'tool').at(-1);
    const toolOutput = JSON.parse(tool?.content || 'null');
    assert.equal(toolOutput?.ok, true, JSON.stringify({ ok: toolOutput?.ok, code: toolOutput?.code }));
    if (previous.phase === 'list') {
      const view = toolOutput.data.workbench;
      assert.equal(view.botId, botId);
      assert.match(view.revision, /^[a-f0-9]{64}$/);
      for (const panel of Object.values(panels)) assert(view.panels.some(row => row.id === panel.panelId));
      return startModelAction('harzva', view.revision);
    }
    const receipt = toolOutput.data.receipt;
    assert.equal(receipt.requestId, previous.requestId);
    const attempt = report.workbenchAttempts.find(row => row.requestId === receipt.requestId);
    assert(attempt);
    attempt.receipt = summarizeReceipt(receipt);
    save();
    if (previous.phase === 'invoke') {
      assert.equal(receipt.status, 'accepted');
      modelRecords.push({ ...previous, phase: 'status', polls: 1 });
      return exactToolRequest('dsh_workbench_status', { requestId: receipt.requestId });
    }
    if (receipt.status === 'accepted') {
      assert(previous.polls < 20, 'Model action failed to settle within its bounded status poll budget');
      modelRecords.push({ ...previous, polls: previous.polls + 1 });
      return exactToolRequest('dsh_workbench_status', { requestId: receipt.requestId });
    }
    checkActionData(panels[previous.provider], receipt);
    assert.equal(receipt.botId, botId);
    modelRecords.push({ phase: 'completed', provider: previous.provider, receipt: summarizeReceipt(receipt) });
    if (previous.provider === 'harzva') return startModelAction('mediaDesk', previous.revision);
    return { role: 'assistant', content: fixture.reply };
  }

  function startModelAction(provider, revision) {
    const panel = panels[provider];
    const requestId = randomUUID();
    const attempt = { route: 'bot', requestId, panelId: panel.panelId, actionId: panel.actionId };
    report.workbenchAttempts.push(attempt);
    save();
    // Resolve real owner approval concurrently with the blocked tool run. The
    // APP PID and exact sheet text are both checked by ownerDecision.
    const approval = ownerDecision(panel, true).then(() => {
      attempt.nativeDecision = 'approved';
      save();
    }).catch(error => {
      report.errors.push(error.message);
      return false;
    });
    modelApprovals.push(approval);
    modelRecords.push({ phase: 'invoke', provider, revision, requestId });
    return exactToolRequest('dsh_workbench_invoke', { requestId, workbenchRevision: revision, panelId: panel.panelId,
      actionId: panel.actionId, argumentsJson: JSON.stringify(argumentsFor(panel)) });
  }

  const gateway = http.createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const fixture = fixtures[phase];
      assert(fixture, 'Unsolicited model request outside a synthetic turn');
      if (phase !== 'modelActions') assert(!report.requests.some(entry => entry.phase === phase), 'A synthetic turn was replayed');
      let raw = '';
      for await (const chunk of req) { raw += chunk; assert(raw.length < 2 * 1024 * 1024); }
      const body = JSON.parse(raw);
      assert.equal(body.model, model);
      const messages = JSON.stringify(body.messages);
      assert(messages.includes(fixture.input));
      if (phase === 'candidate') {
        assert(messages.includes(fixtures.baseline.input), 'Prior user message context was lost');
        assert(messages.includes(fixtures.baseline.reply), 'Prior assistant message context was lost');
      }
      const message = phase === 'modelActions' ? modelStep(body, fixture) : { role: 'assistant', content: fixture.reply };
      const finishReason = message.tool_calls ? 'tool_calls' : 'stop';
      report.requests.push({ phase, stream: !!body.stream, priorConversation: phase === 'candidate', tools: (body.tools || []).map(tool => tool.function.name) });
      const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = message.tool_calls ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) } : message;
        res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model, choices: [{ message, finish_reason: finishReason }], usage }));
      }
    } catch (error) {
      report.errors.push(error.message.replaceAll(token, '[fixture-key]'));
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Owned fixture gateway rejected this request' } }));
    }
  });

  function seed() {
    const config = new Config(profile);
    assert.equal(config.upsertProfile({ id: 'rc5_fixture', name: 'Owned loopback fixture', apiKey: token,
      baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, model }).ok, true);
    assert.equal(config.selectProfile('rc5_fixture').ok, true);
    const bots = [fixtureBot(botId, { harness: 'dsh', agent: null, providerId: 'rc5_fixture', model,
      executorBinding: { schema: 1, executorId: 'dsh', transport: null, model, revision: 0, generation: 0 } }),
    fixtureBot(consumerId, { harness: '', agent: { id: 'codex', transport: 'appserver', model: 'fixture-codex' }, model: 'fixture-codex',
      executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'fixture-codex', revision: 0, generation: 0, codexHomeMode: 'default' } }),
    fixtureBot(primaryId, { harness: 'dsh', agent: null, providerId: 'rc5_fixture', model })];
    assert.equal(new Store(profile).save({ bots, activeId: botId, primaryBotId: primaryId, view: 'chat', botMode: 'all', configOpen: false,
      shared: { files: [], skills: [] } }).ok, true);
    writeJson(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  }

  async function start(identity) {
    app = await _electron.launch({ executablePath: identity.executable, args: ['--use-mock-keychain', '--disable-background-networking'], cwd: worktree,
      env: { ...env, OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' }, timeout: 45000 });
    const actual = await app.evaluate(({ app: electron }) => ({ profile: electron.getPath('userData'), asar: electron.getAppPath(), packaged: electron.isPackaged,
      executable: process.execPath, pid: process.pid }));
    assert.deepEqual(actual, { profile, asar: identity.asar, packaged: true, executable: identity.executable, pid: app.process().pid });
    report.starts.push({ ...actual, dshVersion: identity.dshVersion });
    page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'packaged workspace window', 30000);
    assert.equal(fileURLToPath(page.url()), path.join(identity.asar, 'renderer/index.html'));
    page.on('pageerror', error => report.errors.push(error.message));
    await page.locator('#chat-input').waitFor({ timeout: 20000 });
    save();
  }

  async function stop() {
    const closing = app;
    app = null;
    page = null;
    try { report.exits.push(await gracefulClose(closing, output, { timeoutMs: 75000 })); }
    catch (error) { report.exits.push(error.quitProof || { error: error.message }); throw error; }
    await waitForArchive(profile);
    save();
  }

  async function visible(text, timeout = 30000) {
    await page.waitForFunction(({ botId, text }) => Array.from(document.querySelectorAll('#messages .msg')).some(node =>
      node.dataset.chatBotId === botId && node.getClientRects().length && node.textContent.includes(text)), { botId, text }, { timeout });
  }

  function storedTurn(fixture) {
    const messages = new Store(profile).load()?.bots.find(row => row.id === botId)?.messages || [];
    const user = messages.find(row => row.role === 'user' && row.text?.includes(fixture.input));
    const assistant = messages.find(row => row.role === 'bot' && row.text?.trim() === fixture.reply);
    return user && assistant ? { userId: user.id, assistantId: assistant.id, contentSha256: digest(user.text + '\n' + assistant.text) } : null;
  }

  async function sendTurn(name) {
    const fixture = fixtures[name];
    phase = name;
    await page.locator('#btn-send.stop').waitFor({ state: 'hidden' });
    await page.locator('#chat-input').fill(fixture.input);
    await page.locator('#btn-send').click();
    await visible(fixture.reply, name === 'modelActions' ? 330000 : undefined);
    const record = await until(() => storedTurn(fixture), 'exact durable synthetic conversation', 30000);
    phase = undefined;
    return record;
  }

  async function prepareMarket() {
    if (!await page.locator('#bot-right-pane').isVisible()) await page.locator('#btn-bot-sessions').click();
    await page.locator('#bot-pane-tab-dsh').click();
    await page.locator('#workbench-dsh-open-market').click();
    const frame = await until(() => page.frames().find(row => row.url().startsWith('openbot-dsh://')), 'bound candidate DSH market');
    async function change(verb, artifactId) {
      const response = await frame.evaluate(async ({ verb, artifactId }) => {
        const raw = await fetch(`/api/dsh-fish/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ artifactId }) });
        return { status: raw.status, result: await raw.json() };
      }, { verb, artifactId });
      assert.equal(response.status, 200, JSON.stringify(response));
      assert.equal(response.result.artifactId, artifactId);
      return response.result;
    }
    const harzva = await change('install', panels.harzva.artifactId);
    const media = await change('install', panels.mediaDesk.artifactId);
    assert.equal(harzva.version, panels.harzva.version);
    assert.equal(media.version, panels.mediaDesk.version);
    assert(harzva.enabled && media.enabled);
    const removed = await change('remove', panels.mediaDesk.artifactId);
    assert.equal(removed.enabled, false);
    const installed = () => json(path.join(profile, 'dsh-hub/workbenches.json')).bots.find(row => row.botId === botId)?.workbenches.map(row => row.id);
    assert.deepEqual(installed(), [panels.harzva.artifactId]);
    assert.equal((await change('install', panels.mediaDesk.artifactId)).enabled, true);
    assert.deepEqual(installed(), [panels.harzva.artifactId, panels.mediaDesk.artifactId]);
    await page.locator('dialog.ob-dsh-hub').getByRole('button', { name: /去右侧工作台|Open Workbench/ }).click();
    return { installed: [harzva.artifactId, media.artifactId], removedAndReinstalled: media.artifactId };
  }

  async function ownerDecision(panel, approve) {
    const expected = `${panel.panelId} / ${panel.actionId}`;
    const button = approve ? '批准执行' : '取消';
    const image = path.join(output, `native-approval-${++nextApproval}.png`);
    const pid = app.process().pid;
    await until(async () => {
      assert.equal(app.process().pid, pid, 'Approval candidate process changed');
      const { stdout } = await exec(nativeApproval, [String(pid), expected, button, image], { timeout: 10000 });
      return stdout.trim() === 'clicked';
    }, `physical candidate owner approval button for ${expected}`, 25000);
  }

  async function sharedStatus(requestId) {
    const response = await page.evaluate(({ consumerId, requestId }) => window.grokbot.sharedDshWorkbenchStatus(consumerId, requestId), { consumerId, requestId });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.receipt.requestId, requestId);
    return response.receipt;
  }

  async function verifySharedActions() {
    await page.getByRole('button', { name: /(?:切换到|Switch to) RC5 Codex acceptance/ }).click();
    if (!await page.locator('#bot-right-pane').isVisible()) await page.locator('#btn-bot-sessions').click();
    await page.locator('#bot-pane-tab-dsh').click();
    const shared = page.locator('#workbench-shared-dsh');
    await shared.locator(`#workbench-shared-dsh-provider option[value="${botId}"]`).waitFor({ state: 'attached' });
    await shared.locator('#workbench-shared-dsh-provider').selectOption(botId);
    await shared.locator('#workbench-shared-dsh-bind').click();
    const workbench = await until(async () => {
      const payload = await page.evaluate(id => window.grokbot.sharedDshWorkbenchView(id), consumerId);
      return payload.ok && payload.workbench;
    }, 'real shared action view after owner grant');
    assert.equal(workbench.botId, botId);
    assert.match(workbench.revision, /^[a-f0-9]{64}$/);
    for (const { panelId, actionId } of Object.values(panels)) {
      assert(workbench.panels.find(panel => panel.id === panelId)?.actions.some(action => action.id === actionId), `Missing registered ${panelId}/${actionId}`);
    }

    async function run(panel, approve) {
      const request = { requestId: randomUUID(), workbenchRevision: workbench.revision, panelId: panel.panelId,
        actionId: panel.actionId, arguments: argumentsFor(panel) };
      const attempt = { route: 'shared', requestId: request.requestId, panelId: panel.panelId, actionId: panel.actionId };
      report.workbenchAttempts.push(attempt);
      save();
      const invoke = () => page.evaluate(({ consumerId, request }) => window.grokbot.sharedDshWorkbenchInvoke(consumerId, request), { consumerId, request });
      const accepted = await invoke();
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      assert.equal(accepted.receipt.status, 'accepted');
      assert.equal(accepted.receipt.requestId, request.requestId);
      attempt.receipt = summarizeReceipt(accepted.receipt);
      save();
      assert.equal((await sharedStatus(request.requestId)).status, 'accepted');
      await ownerDecision(panel, approve);
      attempt.nativeDecision = approve ? 'approved' : 'canceled';
      save();
      const terminal = await until(async () => {
        const receipt = await sharedStatus(request.requestId);
        if (receipt.status === 'accepted') await delay(250);
        return receipt.status !== 'accepted' && receipt;
      }, `original shared action receipt for ${panel.panelId}`, 225000);
      attempt.receipt = summarizeReceipt(terminal);
      save();
      assert.equal(terminal.status, approve ? 'completed' : 'canceled', JSON.stringify(terminal));
      assert.equal(terminal.botId, botId);
      assert.equal(terminal.consumerBotId, consumerId);
      if (approve) checkActionData(panel, terminal);
      else assert.equal(terminal.code, 'DSH_WORKBENCH_APPROVAL_CANCELED');
      const replay = await invoke();
      assert.equal(replay.ok, true);
      assert.deepEqual(replay.receipt, terminal, 'Same ID must resolve to the original request without re-executing it');
      return terminal;
    }

    const denied = await run(panels.harzva, false);
    const harzva = await run(panels.harzva, true);
    const mediaDesk = await run(panels.mediaDesk, true);
    return { denied, harzva, mediaDesk };
  }

  async function selectWeMediaBot() {
    const overlay = page.locator('#ob-executor-switch-overlay');
    const close = overlay.locator('[data-executor-switch-close="true"]');
    const select = page.getByRole('button', { name: /(?:切换到|Switch to) WeMediaBot/ });
    await until(async () => {
      if (await overlay.isVisible()) {
        await close.click();
        await overlay.waitFor({ state: 'hidden' });
        return false;
      }
      try {
        await select.click({ timeout: 1200 });
        return true;
      } catch (error) {
        if (await overlay.isVisible()) return false;
        throw error;
      }
    }, 'select WeMediaBot after closing the isolated executor settings', 10000);
    await overlay.waitFor({ state: 'hidden' });
    const restored = new Store(profile).load();
    assert.equal(restored?.primaryBotId, primaryId);
    assert.equal(restored?.bots.find(row => row.id === botId)?.toolsEnabled, false);
  }

  let passed = false;
  try {
    if (!baselineOnly && process.env.OPENBOT_WEMEDIA_ACCEPTANCE_CONFIG) {
      const moduleCache = path.join(owned, 'swift-module-cache');
      fs.mkdirSync(moduleCache, { mode: 0o700 });
      await exec('/usr/bin/xcrun', ['swiftc', '-module-cache-path', moduleCache, '-o', nativeApproval, nativeApprovalSource],
        { cwd: owned, env: { ...process.env, TMPDIR: env.TMPDIR, CLANG_MODULE_CACHE_PATH: moduleCache }, timeout: 90000 });
    }
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    seed();
    const boundary = { home: profile, isBoundaryHeld: () => true };
    await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores: true });
    await preflightUnifiedProfileWhenReady(boundary);
    await start(old);
    const oldTurn = await sendTurn('baseline');
    await stop();
    assert.deepEqual(storedTurn(fixtures.baseline), oldTurn);
    const previousDshLog = requireNativeTurn(nativeLogs(profile), fixtures.baseline);
    report.tests.baseline = { oldTurn, previousDshLog };
    save();
    if (baselineOnly) {
      assert.deepEqual(report.errors, []);
      assert.deepEqual(report.requests.map(entry => entry.phase), ['baseline']);
      passed = true;
      return;
    }

    await start(next);
    await visible(fixtures.baseline.input);
    await visible(fixtures.baseline.reply);
    assert.deepEqual(storedTurn(fixtures.baseline), oldTurn);
    assert.deepEqual(requireNativeTurn(nativeLogs(profile), fixtures.baseline), previousDshLog);
    assert.equal(report.requests.length, 1, 'Reopening the candidate must not replay the prior turn');
    await page.screenshot({ path: path.join(output, 'candidate-restored-history.png'), animations: 'disabled' });
    const newTurn = await sendTurn('candidate');
    await stop();
    assert.deepEqual(storedTurn(fixtures.baseline), oldTurn);
    assert.deepEqual(storedTurn(fixtures.candidate), newTurn);
    assert.deepEqual(requireNativeTurn(nativeLogs(profile), fixtures.baseline), previousDshLog);
    const newDshLog = requireNativeTurn(nativeLogs(profile), fixtures.candidate);
    report.tests.history = { oldTurn, newTurn, previousDshLog, newDshLog, priorContextReachedRealDshGateway: true, unsolicitedReplay: false };
    save();
    pluginCliProof = verifyPluginCli(next, owned, env, output).then(result => {
      report.tests.pluginCli = result;
      save();
    }, error => {
      report.errors.push(error.message);
      save();
    });
    if (process.env.OPENBOT_WEMEDIA_ACCEPTANCE_CONFIG) {
      installPrivateFixture(profile, process.env.OPENBOT_WEMEDIA_ACCEPTANCE_CONFIG);
      await start(next);
      report.tests.market = await prepareMarket();
      save();
      const sharedActions = await verifySharedActions();
      report.tests.sharedActions = Object.values(sharedActions).map(summarizeReceipt);
      save();
      await selectWeMediaBot();
      const modelTurn = await sendTurn('modelActions');
      await Promise.all(modelApprovals);
      const completed = modelRecords.filter(item => item.phase === 'completed');
      assert.deepEqual(completed.map(item => item.provider), ['harzva', 'mediaDesk']);
      report.tests.modelActions = { modelTurn, completed };
      await stop();
      await start(next);
      for (const original of Object.values(sharedActions)) assert.deepEqual(await sharedStatus(original.requestId), original);
      report.tests.sharedReceiptReopen = true;
      await stop();
    }
    await pluginCliProof;
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.requests.filter(entry => entry.phase !== 'modelActions').map(entry => entry.phase), ['baseline', 'candidate']);
    passed = true;
  } catch (error) {
    report.failure = error.message.replaceAll(token, '[fixture-key]');
    if (page) await page.screenshot({ path: path.join(output, 'failure.png'), timeout: 4000 }).catch(() => {});
    throw error;
  } finally {
    try {
      if (app) await stop();
      await pluginCliProof;
      gateway.closeAllConnections();
      await new Promise(resolve => gateway.close(resolve));
      if (passed) removeOwnedUiHome(owned);
    } finally {
      report.passed = passed;
      save();
      console.log(`Packaged DSH acceptance receipt: ${reportFile}`);
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
