'use strict';
// Real source or exactly pinned packaged App, AX, recording, TTS and file cards. Model decisions default to
// a disclosed loopback fixture; --live-provider uses the configured real provider.
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store'), { Config } = require('../src/config');
const { fingerprint } = require('../src/build-fingerprint');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');

const source = path.resolve(__dirname, '..');
const captureSource = process.argv.includes('--application') ? 'application' : 'app';
const liveProvider = process.argv.includes('--live-provider');
const packaged = process.argv.includes('--packaged'), download = process.argv.includes('--download');
const interruptDemo = process.argv.includes('--interrupt-demo');
assert(process.argv.slice(2).every(arg => ['--application', '--live-provider', '--packaged', '--download', '--interrupt-demo'].includes(arg)));
assert(!interruptDemo || (captureSource === 'application' && !liveProvider), 'Interruption acceptance uses the external target and disclosed model fixture');
const candidateIdentity = packaged ? require('./app-demo-candidate-helper').validateAppDemoCandidate(source) : null;
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/酷狼'], { encoding: 'utf8' });
assert.match(volume, /<key>VolumeUUID<\/key>\s*<string>E5044FBA-A5A7-3437-8953-7D9124EB9EBC<\/string>/);
const parent = '/Volumes/酷狼/构建产物/OpenBot/app-demo-formal-host';
fs.mkdirSync(parent, { recursive: true });
const output = fs.mkdtempSync(path.join(parent, 'run-'));
const isolated = createIsolatedUiHome('openbot-demo-live-');
isolated.env.PATH = '/Users/mac/.local/bin:/opt/homebrew/bin:/usr/bin:/bin';
const catalog = require('../src/desktop-capture-release.json');
assert(process.env.OPENBOT_DEMO_PLUGIN_BUNDLE, 'Pass the exact owned, catalog-pinned archive as OPENBOT_DEMO_PLUGIN_BUNDLE');
const bundle = fs.realpathSync(process.env.OPENBOT_DEMO_PLUGIN_BUNDLE);
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
assert.equal(sha(bundle), catalog.asset.sha256);
assert.equal(catalog.version, '0.2.0');
const botId = 'demo-host';
const lifecycle = '/Volumes/酷狼/构建产物/OpenBot/demo-live-calculator/editing-vcg5jim3/calculator-lifecycle';
const calculatorRecord = path.join(output, 'calculator-owned.json');
const report = { kind: 'real native demo; ' + (liveProvider ? 'real provider decisions' : 'loopback model decisions') + '; automated approval UI', captureSource,
  output, source, candidateIdentity, pluginInstallMode: download ? 'download' : 'import', profile: isolated.profile, bundle, pluginSha256: sha(bundle),
  sourceBefore: fingerprint(source).sourceSha256, requests: [], checks: [], screenshots: [], errors: [] };
console.log(JSON.stringify({ output, profile: isolated.profile }));
const persist = () => fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(report, null, 2));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = name => { report.checks.push(name); console.log('PASS ' + name); persist(); };
let electron, page, finalResult, fixtureFailure, provider, configBefore;
const providerCalls = new Set();
const requestTool = (name, args, index) => ({ id: 'demo_fixture_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function nextMessage(body) {
  assert(body.tools.some(t => t.function?.name === 'app_demo_prepare'));
  assert(body.tools.some(t => t.function?.name === 'app_demo_run'));
  const results = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  const latest = results.at(-1);
  if (interruptDemo && latest?.ok === false) {
    assert(report.interruptionFocusRequest, 'The test must have deliberately moved focus first');
    assert.match(latest.error, /演示已停止，尚未完成全部分镜/);
    report.interruptedToolResult = latest;
    // Prove that a normal model stop cannot override the native failed outcome.
    return { role: 'assistant', content: 'MODEL_NORMAL_STOP_MUST_NOT_BE_PUBLISHED' };
  }
  if (latest) assert.equal(latest.ok, true, JSON.stringify(latest));
  const data = latest?.data;
  let call;
  if (!results.length) call = requestTool('app_demo_prepare', captureSource === 'app' ? { action: 'inspect', source: 'app' } : { action: 'list-apps' }, results.length + 1);
  else if (Array.isArray(data?.applications)) {
    const matches = data.applications.filter(row => /Calculator|计算器/.test(row.name));
    assert.equal(matches.length, 1, 'Only the one explicitly launched Calculator window');
    call = requestTool('app_demo_prepare', { action: 'inspect', source: 'application', targetId: matches[0].targetId }, results.length + 1);
  }
  else if (data?.inspection) {
    assert(data.voices.includes('Tingting'), 'Use an already installed voice');
    let steps;
    if (captureSource === 'application') {
      assert.equal(data.inspection.identity.pid, report.calculator.pid);
      assert.equal(data.inspection.identity.windowId, report.calculator.windowId);
      const rows = data.inspection.candidates;
      const regions = rows.filter(row => row.role === 'AXScrollArea' && row.descriptionKnown && row.description === '编辑字段');
      assert.equal(regions.length, 1, 'Unique actual Calculator edit region');
      const values = rows.filter(row => row.parentId === regions[0].id && row.role === 'AXStaticText' && row.valueKnown && typeof row.value === 'string');
      assert.equal(values.length, 1, 'Unique actual expression text');
      const initial = values[0].value;
      assert(/^[\u200e\u200f]*[0-9]+$/.test(initial), 'Owned Calculator must expose a plain numeric expression: ' + JSON.stringify(initial));
      const prefix = initial.match(/^[\u200e\u200f]*/)[0], zero = prefix + '0', outputLocator = { id: values[0].id };
      const clears = rows.filter(row => row.role === 'AXButton' && row.secure === false && row.securityKnown && ['清除', '全部清除'].includes(row.description));
      assert.equal(clears.length, 1, 'Unique real Clear button');
      steps = ['1', '2', '3'].map((digit, index) => {
        const buttons = rows.filter(row => row.role === 'AXButton' && row.secure === false && row.securityKnown && (row.description === digit || row.title === digit));
        assert.equal(buttons.length, 1, 'Unique real digit button ' + digit);
        return { id: 'digit-' + digit, narration: ['点击一，输入第一位。', '点击二，组成十二。', '点击三，组成一百二十三。'][index], holdMs: 4500,
          action: { type: 'press', locator: { id: buttons[0].id } },
          precondition: { kind: 'ax', locator: outputLocator, property: 'value', equals: index ? prefix + '123'.slice(0, index) : zero },
          expected: { kind: 'ax', locator: outputLocator, property: 'value', equals: prefix + '123'.slice(0, index + 1) } };
      });
      steps.unshift({ id: 'clear', narration: '先清除当前输入，从零开始演示。', holdMs: 4500,
        action: { type: 'press', locator: { id: clears[0].id } },
        precondition: { kind: 'ax', locator: outputLocator, property: 'value', equals: initial },
        expected: { kind: 'ax', locator: outputLocator, property: 'value', equals: zero } });
      report.actualCandidate = values[0];
    } else {
    const candidates = data.inspection.candidates.filter(c => c.role === 'AXTextArea' && c.secure === false && c.securityKnown === true);
    assert.equal(candidates.length, 1, 'Use only the unique actual text area in this private App');
    const candidate = candidates[0], rawValue = candidate.semantics?.AXValue;
    const before = typeof candidate.value === 'string' ? candidate.value : rawValue?.value;
    assert.equal(before, '', 'The owned chat draft must be empty before the demo');
    assert.equal(candidate.valueKnown, true);
    const locator = { id: candidate.id };
    const texts = ['演示第一步。', '演示第一步。继续补充第二步。'];
    steps = texts.map((text, i) => ({ id: 'draft-' + (i + 1), narration: i ? '继续补充第二段文案。' : '输入第一段演示文案。', holdMs: 4500,
      action: { type: 'type', locator, text },
      precondition: { kind: 'ax', locator, property: 'value', equals: i ? texts[i - 1] : before },
      expected: { kind: 'ax', locator, property: 'value', equals: text } }));
    report.actualCandidate = candidate;
    }
    report.inspectionIdentity = data.inspection.identity;
    call = requestTool('app_demo_prepare', { action: 'plan', draft: JSON.stringify({ maxRecordingSeconds: 45, steps, voice: 'Tingting', rate: 180 }) }, results.length + 1);
  } else if (data?.planRef && data?.planHash) {
    report.planRef = data.planRef; report.planHash = data.planHash;
    call = requestTool('app_demo_run', { planRef: data.planRef, planHash: data.planHash }, results.length + 1);
  } else {
    assert.equal(data?.ok, true, JSON.stringify(data));
    assert.equal(data.status, 'completed'); finalResult = data;
    return { role: 'assistant', content: 'DEMO_REAL_MEDIA_COMPLETED：实际录制及配音文件已经送回聊天。' };
  }
  return { role: 'assistant', content: '', tool_calls: [call] };
}
const server = http.createServer((req, res) => {
  let bytes = '';
  req.on('data', chunk => { bytes += chunk; });
  req.on('end', async () => {
    let message, usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    try {
      const body = JSON.parse(bytes);
      assert(report.requests.length < 8, 'No unbounded model loop');
      report.requests.push(body);
      if (liveProvider) {
        const result = body.messages.filter(m => m.role === 'tool').at(-1);
        if (result) {
          const value = JSON.parse(result.content); assert.equal(value.ok, true, result.content);
          if (value.data?.status === 'completed') { assert.equal(value.data.ok, true); finalResult = value.data; }
        }
        const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 60000);
        providerCalls.add(abort);
        try {
          const started = Date.now();
          const response = await fetch(provider.baseUrl.replace(/\/$/, '') + '/chat/completions', { method: 'POST', signal: abort.signal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + provider.apiKey },
            body: JSON.stringify({ ...body, model: provider.model, max_tokens: 3200,
              tools: body.tools.filter(tool => ['app_demo_prepare', 'app_demo_run'].includes(tool.function?.name)), stream: false }) });
          assert.equal(response.ok, true, 'Real provider HTTP ' + response.status);
          const result = await response.json(); message = result.choices?.[0]?.message;
          assert(message && message.role === 'assistant');
          usage = result.usage;
          (report.providerRequests ||= []).push({ configuredModel: provider.model, reportedModel: result.model || null,
            elapsedMs: Date.now() - started, usage: result.usage, finishReason: result.choices[0].finish_reason });
        } finally { clearTimeout(timer); providerCalls.delete(abort); }
      } else message = nextMessage(body);
    } catch (error) {
      fixtureFailure = error; report.fixtureError = error.stack;
      message = { role: 'assistant', content: 'DEMO_FIXTURE_FAILED: ' + error.message };
    }
    persist();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage }));
  });
});
async function until(fn, label, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (fixtureFailure) throw fixtureFailure;
    if (await fn()) return;
    await sleep(100);
  }
  throw Error('Timed out: ' + label);
}
async function shot(name) {
  const file = path.join(output, name + '.png');
  await page.screenshot({ path: file }); report.screenshots.push(file); persist();
}
async function install() {
  const first = await page.evaluate(() => window.grokbot.capturePluginStatus());
  assert.equal(first.status.state, 'not-installed');
  let installed;
  if (download) {
    assert.equal(first.status.downloadAvailable, true);
    await page.locator('.chat-input-bar').hover(); await page.locator('#app-observe-button').click();
    const button = page.locator('[data-plugin-control="primary"]');
    await until(() => button.isEnabled(), 'public plugin download ready');
    await button.click();
    await until(async () => {
      const result = await page.evaluate(() => window.grokbot.capturePluginStatus());
      if (result.status.state === 'failed') throw Error(result.status.message);
      return result.status.state === 'installed';
    }, 'actual public Download and install button', 90000);
    installed = await page.evaluate(() => window.grokbot.capturePluginStatus());
    assert.equal(installed.status.bytes, catalog.asset.bytes);
  } else {
    await electron.evaluate(({ dialog }, file) => { globalThis.__demoDialog = dialog.showOpenDialog; dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, bundle);
    try { installed = await page.evaluate(() => window.grokbot.capturePluginImport()); }
    finally { await electron.evaluate(({ dialog }) => { dialog.showOpenDialog = globalThis.__demoDialog; delete globalThis.__demoDialog; }); }
    await page.locator('.chat-input-bar').hover(); await page.locator('#app-observe-button').click();
  }
  assert.equal(installed.ok, true, installed.message);
  assert.equal(installed.status.state, 'installed'); assert.equal(installed.status.enabled, false);
  const enable = page.locator('[data-plugin-action="enable"]'); await enable.waitFor({ state: 'visible' });
  await until(() => enable.isEnabled(), 'plugin enable ready'); await enable.click();
  await until(async () => (await page.evaluate(() => window.grokbot.capturePluginStatus())).status.enabled, 'actual Enable button');
  report.plugin = await page.evaluate(() => window.grokbot.capturePluginStatus());
  await page.keyboard.press('Escape');
  const status = await page.evaluate(id => window.grokbot.appRecordingStatus({ botId: id }), botId);
  assert.equal(status.screenPermission, 'granted'); assert.equal(status.microphonePermission, 'granted');
  check('exact catalog-pinned plugin ' + (download ? 'downloaded from public release' : 'imported') + ' and enabled through real UI in an isolated profile');
}
(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const config = new Config(isolated.profile);
    if (liveProvider) {
      const original = new Config('/Users/mac/Library/Application Support/openbot');
      provider = original.effective('deepseek'); assert(provider.apiKey && provider.model === 'deepseek-flash');
      configBefore = sha(original.file);
      report.provider = { profile: 'deepseek', baseUrl: provider.baseUrl, model: provider.model,
        credentials: 'read-only original config, held only in proxy memory; never stored in private profile or receipt', maxCalls: 8, perCallTimeoutMs: 60000 };
    }
    assert(config.upsertProfile({ id: 'fixture', name: 'Local demo fixture', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'isolated-fixture', model: 'demo-fixture' }).ok);
    config.selectProfile('fixture');
    const store = new Store(isolated.profile);
    assert.equal(store.save({ bots: [{ id: botId, name: '演示伙伴', avatar: 'pal-sprout', color: '#5b8cff', harness: 'dsh',
      model: 'demo-fixture', providerId: 'fixture', toolsEnabled: false, agent: null, executionLocation: 'local', persona: '',
      messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }],
      activeId: botId, primaryBotId: botId, view: 'chat', configOpen: false, showToolDetails: false, shared: { files: [], skills: [] } }).ok, true);
    if (captureSource === 'application') {
      const targetHome = path.join(isolated.owned, 'calculator-home'); fs.mkdirSync(targetHome, { mode: 0o700 });
      report.calculatorLifecycleSha256 = sha(lifecycle);
      report.calculator = JSON.parse(execFileSync(lifecycle, ['launch', calculatorRecord, targetHome], { encoding: 'utf8', timeout: 25000 }));
    }
    electron = await _electron.launch({ executablePath: candidateIdentity?.executable || require('electron'), args: packaged ? [] : [source], cwd: source, env: isolated.env, timeout: 45000 });
    page = await electron.firstWindow(); page.setDefaultTimeout(12000);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.waitForSelector('#chat-input');
    await (await electron.browserWindow(page)).evaluate(window => window.setSize(1440, 940));
    report.identity = await electron.evaluate(({ app }) => ({ source: app.getAppPath(), packaged: app.isPackaged, profile: app.getPath('userData'), pid: process.pid, accessibilityBefore: app.isAccessibilitySupportEnabled() }));
    assert.equal(report.identity.source, candidateIdentity?.archive || source); assert.equal(report.identity.profile, isolated.profile);
    assert.equal(report.identity.packaged, packaged);
    await install();
    const instruction = captureSource === 'app'
      ? '使用app_demo_prepare和app_demo_run，演示当前OpenBot草稿框。先inspect source=app读取真实控件，再plan两步：第一步输入“演示第一步。”；第二步输入完整的“演示第一步。继续补充第二步。”。不要按回车或发送草稿。每步4.5秒停留、短中文旁白，Tingting语速180，总时限45秒。前后条件检查实际文本框的精确value。方案经审批后开始录制，完成后直接说明视频已回传。'
      : '使用app_demo_prepare和app_demo_run，为唯一刚启动的计算器Calculator录一段输入数字演示。先list-apps选择计算器，再inspect source=application，不选择OpenBot或桌面。计算器可能恢复上次数字：第一步按真实“清除”或“全部清除”按钮，确认变为零；随后按真实AX数字按钮依次点击1、2、3，得到1、12、123。共四步，每步4.5秒停留、短中文旁白，Tingting语速180，总时限45秒。前后条件使用“编辑字段”区域真实AXStaticText的完整value，保留其中U+200E等方向标记，不用计算结果区域。使用本次inspect的真实ID制定plan，再run等待审批；不要调用其他工具，不重试失败动作。完成后说明视频已回传。';
    await page.locator('#chat-input').fill(instruction);
    await page.locator('#btn-send').click();
    await until(() => page.locator('[data-app-demo-review="ready"]').isVisible(), 'complete real host plan approval', liveProvider ? 180000 : 60000);
    const review = page.locator('[data-app-demo-review="ready"]');
    const stepCount = captureSource === 'app' ? 2 : 4;
    assert.equal(await review.locator('[data-app-demo-step]').count(), stepCount);
    const text = await review.innerText();
    for (const word of ['Tingting', '系统声音', '麦克风', captureSource === 'app' ? 'Bot Studio' : '切到前台']) assert(text.includes(word));
    const preparedRoot = path.join(store.workDir(botId), 'app-demos');
    const preparedPlans = fs.readdirSync(preparedRoot).map(id => path.join(preparedRoot, id, 'plan.json')).filter(file => fs.existsSync(file));
    assert.equal(preparedPlans.length, 1);
    report.preparedContract = JSON.parse(fs.readFileSync(preparedPlans[0]));
    assert.equal(report.preparedContract.source, captureSource);
    assert.equal(report.preparedContract.plan.target.pid, captureSource === 'app' ? report.identity.pid : report.calculator.pid);
    // Playwright clicks do not activate a macOS application. Bring only this
    // owned test window forward once, as a person opening the approval would.
    // Keep the real focus assertion; never approve or replay native actions if
    // activation fails or another application retains focus.
    const hostWindow = await electron.browserWindow(page);
    const hostWindowId = await hostWindow.evaluate(window => window.id);
    report.approvalFocusRequest = await electron.evaluate(({ app, BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id);
      if (!window || window.isDestroyed()) throw new Error('Owned approval window is unavailable');
      app.focus({ steal: true });
      window.focus();
      return { pid: process.pid, windowId: id, attempts: 1 };
    }, hostWindowId);
    assert.equal(report.approvalFocusRequest.pid, report.identity.pid);
    await until(() => hostWindow.evaluate(window => window.isFocused()), 'owned approval window foreground', 5000);
    report.hostFocusedBeforeApproval = await (await electron.browserWindow(page)).evaluate(window => window.isFocused());
    assert.equal(report.hostFocusedBeforeApproval, true, 'Approval must occur in the actual foreground OpenBot');
    await shot('01-real-plan-approval');
    assert.equal((await page.evaluate(id => window.grokbot.appRecordingStatus({ botId: id }), botId)).active, null);
    await page.locator('[data-approval-allow]').click();
    if (interruptDemo) {
      await until(async () => (await page.evaluate(id => window.grokbot.appRecordingStatus({ botId: id }), botId)).active?.state === 'recording', 'real external recording ready');
      report.interruptionFocusRequest = await electron.evaluate(({ app, BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id);
        if (!window || window.isDestroyed()) throw new Error('Owned interruption window unavailable');
        app.focus({ steal: true }); window.focus();
        return { pid: process.pid, windowId: id, attempts: 1 };
      }, hostWindowId);
      await until(() => page.locator('#messages .msg.error').filter({ hasText: '应用演示未完成' }).isVisible(), 'host rejects normal model stop after native interruption');
      await until(() => page.locator('.ob-companion-open[data-presence="error"]').isVisible(), 'companion shows failure, not completion');
      assert(report.interruptedToolResult);
      assert(!(await page.locator('#messages').innerText()).includes('MODEL_NORMAL_STOP_MUST_NOT_BE_PUBLISHED'));
      assert.equal(await page.locator('#messages .msg-file').count(), 0);
      assert.equal((await page.evaluate(id => window.grokbot.appRecordingStatus({ botId: id }), botId)).active, null);
      const runRoot = path.dirname(preparedPlans[0]);
      report.director = JSON.parse(fs.readFileSync(path.join(runRoot, 'director.json')));
      assert.equal(report.director.reason, 'action_rejected');
      assert.notEqual(report.director.status, 'completed');
      const rejected = report.director.timeline.find(step => step.actionEvidence?.status === 'rejected');
      assert.equal(rejected?.actionEvidence.evidence.code, 'focus_changed');
      assert.equal(rejected.actionEvidence.evidence.effect, 'none');
      assert.equal(rejected.actionEvidence.evidence.nativeEvidence.attempted, false);
      assert.equal(rejected.actionEvidence.evidence.nativeEvidence.foreground.frontmostPID, report.identity.pid);
      assert.equal(report.director.capture.stopEvidence.physicalClosure.captureClosed, true);
      fs.cpSync(runRoot, path.join(output, 'interrupted-demo'), { recursive: true });
      const recordingId = report.director.capture.startEvidence.recordingId;
      fs.cpSync(path.join(isolated.profile, 'app-recordings', recordingId), path.join(output, 'partial-raw-recording'), { recursive: true });
      await shot('02-honest-interruption');
      check('real focus loss stopped native actions and capture; host rejected model completion and displayed failure without film cards');
      report.sourceAfter = fingerprint(source).sourceSha256; assert.equal(report.sourceAfter, report.sourceBefore);
      assert.deepEqual(report.errors, []);
      report.expectedSafetyStop = true; report.ok = true; return;
    }
    await until(() => !!finalResult, 'real AX recording narration publication', liveProvider ? 240000 : 180000);
    report.result = finalResult;
    await until(() => page.locator('#messages .msg-file').count().then(n => n === 2), 'actual two file cards');
    await until(() => page.locator('#btn-send').getAttribute('aria-label').then(s => s === '发送'), 'normal end of Bot turn');
    await shot('02-real-video-in-chat');
    const runRoot = path.join(store.workDir(botId), 'app-demos', finalResult.runId);
    report.approval = JSON.parse(fs.readFileSync(path.join(runRoot, 'approval.json')));
    report.director = JSON.parse(fs.readFileSync(path.join(runRoot, 'director.json')));
    assert.equal(report.approval.hostPID, report.identity.pid);
    if (captureSource === 'app') {
      assert.equal(report.approval.ownWindow.targetPID, report.identity.pid);
      assert.equal(report.approval.ownWindow.sameHost, true);
    } else {
      report.activation = JSON.parse(fs.readFileSync(path.join(runRoot, 'activation-result.json')));
      assert.equal(report.activation.status, 'verified');
      assert.equal(report.activation.result.identity.pid, report.calculator.pid);
      assert.equal(report.activation.result.evidence.verified, true);
      assert.equal(report.activation.result.evidence.beforeForeground.frontmostPID, report.identity.pid);
      assert.equal(report.activation.result.evidence.focusedWindowMatches, true);
    }
    assert.equal(report.director.status, 'completed'); assert.equal(report.director.timeline.length, stepCount);
    assert(report.director.timeline.every(step => step.status === 'verified'));
    const recordingRoot = path.join(isolated.profile, 'app-recordings', finalResult.recordingId);
    report.recording = JSON.parse(fs.readFileSync(path.join(recordingRoot, 'recording.json')));
    assert.equal(report.recording.source, captureSource);
    assert(report.recording.audioSampleCounts.system > 0 && report.recording.audioSampleCounts.microphone > 0);
    const film = path.join(runRoot, 'export/film.mp4');
    report.probe = JSON.parse(execFileSync('/Users/mac/.local/bin/ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', film], { encoding: 'utf8' }));
    assert(Number(report.probe.format.duration) > 8);
    assert.equal(report.probe.streams.filter(s => s.codec_type === 'video').length, 1);
    assert(report.probe.streams.filter(s => s.codec_type === 'audio').length >= 3);
    // Preserve the actual variable-rate demux time base during decode validation.
    // A default output time base can itself round distinct timestamps together.
    const decodeArgs = ['-v', 'error', '-i', film, '-map', '0:v', '-map', '0:a', '-fps_mode:v', 'passthrough', '-enc_time_base:v', 'demux', '-f', 'null', '-'];
    const decoded = spawnSync('/Users/mac/.local/bin/ffmpeg', decodeArgs, { encoding: 'utf8', timeout: 30000 });
    report.decode = { args: decodeArgs, exit: decoded.status, stderr: decoded.stderr, error: decoded.error?.message };
    assert.equal(decoded.status, 0); assert.equal(decoded.stderr, '');
    fs.cpSync(runRoot, path.join(output, 'demo'), { recursive: true });
    fs.cpSync(recordingRoot, path.join(output, 'raw-recording'), { recursive: true });
    report.film = { path: path.join(output, 'demo/export/film.mp4'), sha256: sha(film) };
    for (const [index, time] of [1, 4, 7, Number(report.probe.format.duration) - 0.3].entries()) {
      const frame = path.join(output, 'film-frame-' + index + '.png');
      execFileSync('/Users/mac/.local/bin/ffmpeg', ['-v', 'error', '-ss', String(time), '-i', film, '-frames:v', '1', frame], { timeout: 15000 });
      report.screenshots.push(frame);
    }
    const cards = store.load().bots.find(b => b.id === botId).messages.filter(m => m.kind === 'file-card');
    assert.equal(cards.length, 2); report.persistedCards = cards;
    const filmCard = page.locator('#messages .msg-file').filter({ hasText: 'film.mp4' });
    const newViewer = electron.waitForEvent('window', { predicate: window => window !== page, timeout: 12000 });
    await filmCard.locator('[data-view-msg-file]').click();
    const viewer = await newViewer;
    await viewer.waitForSelector('video');
    await until(() => viewer.locator('video').evaluate(v => v.readyState >= 1 && v.videoWidth > 0), 'video card metadata');
    report.playback = await viewer.locator('video').evaluate(async v => { v.muted = true; await v.play(); return { source: v.currentSrc, width: v.videoWidth, height: v.videoHeight, duration: v.duration }; });
    await until(() => viewer.locator('video').evaluate(v => v.currentTime > 0.1), 'video card actually plays');
    await viewer.close();
    report.accessibilityAfter = await electron.evaluate(({ app }) => app.isAccessibilitySupportEnabled());
    assert.equal(report.accessibilityAfter, report.identity.accessibilityBefore);
    assert.equal((await page.evaluate(id => window.grokbot.appRecordingStatus({ botId: id }), botId)).active, null);
    check((captureSource === 'app' ? 'same App process operated its real AX text area' : 'actual host activated and operated its exact external Calculator window') + ', recorded native video/audio, synthesized narration and persisted playable film/SRT cards');
    assert.deepEqual(report.errors, []);
    report.sourceAfter = fingerprint(source).sourceSha256; assert.equal(report.sourceAfter, report.sourceBefore);
    report.ok = true;
  } catch (error) { report.ok = false; report.error = error.stack; }
  finally {
    if (electron) {
      try {
        if (page && !page.isClosed()) await shot('99-final-state');
        report.exit = await gracefulClose(electron, output, { timeoutMs: 45000 });
        report.archive = await preserveProfileArchive({ home: isolated.profile, output, pid: report.identity?.pid || electron.process().pid });
      } catch (error) { report.ok = false; report.closeError = error.stack; }
    }
    for (const abort of providerCalls) abort.abort();
    if (fs.existsSync(calculatorRecord)) {
      try { report.calculatorExit = JSON.parse(execFileSync(lifecycle, ['terminate', calculatorRecord], { encoding: 'utf8', timeout: 18000 })); }
      catch (error) { report.ok = false; report.calculatorCloseError = error.message; }
    }
    if (liveProvider && configBefore) {
      report.originalConfigUnchanged = sha('/Users/mac/Library/Application Support/openbot/config.json') === configBefore;
      if (!report.originalConfigUnchanged) { report.ok = false; report.error = 'Original provider configuration changed during acceptance'; }
    }
    await new Promise(resolve => server.close(resolve));
    if (candidateIdentity) {
      try { assert.deepEqual(require('./app-demo-candidate-helper').validateAppDemoCandidate(source), candidateIdentity); }
      catch (error) { report.ok = false; report.candidateChangedError = error.stack; }
    }
    persist(); console.log(JSON.stringify({ output, ok: report.ok, error: report.error, closeError: report.closeError }));
    if (!report.ok) process.exitCode = 1;
  }
})();
