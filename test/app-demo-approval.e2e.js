'use strict';
// Rendering fixture only: real source Electron, no provider/native demo execution.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const volume = execFileSync('/usr/sbin/diskutil', ['info', '-plist', '/Volumes/酷狼'], { encoding: 'utf8' });
assert.match(volume, /<key>VolumeUUID<\/key>\s*<string>E5044FBA-A5A7-3437-8953-7D9124EB9EBC<\/string>/);
const parent = '/Volumes/酷狼/构建产物/OpenBot/app-demo-approval-ui';
fs.mkdirSync(parent, { recursive: true });
const output = fs.mkdtempSync(path.join(parent, 'run-'));
const isolated = createIsolatedUiHome('openbot-demo-approval-');
const source = path.resolve(__dirname, '..');
const bot = { id: 'demo-review', name: '演示伙伴', avatar: 'pal-sprout', color: '#5b8cff', harness: 'dsh',
  model: 'fixture-only', providerId: '', toolsEnabled: false, agent: null, executionLocation: 'local',
  persona: '', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } };
assert.equal(new Store(isolated.profile).save({ bots: [bot], activeId: bot.id, primaryBotId: bot.id,
  configOpen: false, orgMinimal: false, view: 'chat', showToolDetails: false, showProgress: true,
  shared: { files: [], skills: [] } }).ok, true);
const report = { kind: 'rendering fixture; no real tool approval or native demo', output, source, profile: isolated.profile, screenshots: [], errors: [],
  foregroundContractValidation: { invalidRejected: [], sourceMismatchForSelfRejected: false, ownAppHasNoActivationRow: false } };
console.log(JSON.stringify({ output, profile: isolated.profile }));

const longNarration = '镜头说明用于确认完整旁白不会被摘要截断。'.repeat(28);
const longEnglishNarration = 'Narration remains complete in the approval review; this sentence is intentionally repeated to verify the entire plan is retained. '.repeat(12);
const steps = Array.from({ length: 30 }, (_, index) => {
  const locator = { id: index === 0 ? 'demo-textarea:17' : index === 1 ? 'demo-clear-button:23' : 'opaque-control-' + index + ':17' };
  const action = index % 4 === 0
    ? { type: 'type', locator, text: index === 0 ? '<b>制作</b> OpenBot 演示视频' : ('步骤内容 ' + (index + 1)) }
    : index % 4 === 1 ? { type: 'click', locator }
      : index % 4 === 2 ? { type: 'press', locator }
        : { type: 'scroll', locator, deltaX: 0, deltaY: 360 };
  return { id: 'private-step-id-' + index,
    narration: index === 29 ? longNarration + '\n' + longEnglishNarration : '旁白说明：镜头 ' + (index + 1) + ' 展示当前操作。',
    action,
    precondition: { kind: 'ax', locator, property: 'value', equals: index === 0 ? '' : '开始前状态 ' + index },
    expected: { kind: 'ax', locator, property: 'value', equals: index === 0 ? '<b>制作</b> OpenBot 演示视频' : '完成后状态 ' + index },
    holdMs: index % 2 ? 1250 : 0 };
});
const approval = { id: 'fixture-review', botId: 'demo-review', runId: 'fixture-turn', name: 'app_demo_run',
  title: '录制并执行已审应用演示', risk: 'confirm', summary: '模型提供的摘要不替代固定演示方案。',
  args: { planRef: '11111111-1111-4111-8111-111111111111', planHash: 'a'.repeat(64), hostVerification: {
    schema: 1, source: 'application', targetName: 'Safari', botId: 'demo-review', turnId: 'fixture-turn', runId: 'fixture-run',
    planRef: '11111111-1111-4111-8111-111111111111', planHash: 'a'.repeat(64), voice: 'Tingting', rate: 180,
    foreground: { required: true, timing: 'before-recording', maxAttempts: 1 },
    controls: [
      { id: 'demo-textarea:17', role: 'AXTextArea', title: '演示文案', description: '演示用文字输入区域' },
      { id: 'demo-clear-button:23', role: 'AXButton', title: '<b>清除</b>', description: '清空当前输入' }
    ],
    audio: { system: true, microphone: true },
    plan: { schemaVersion: 1, id: 'fixture-plan', target: { bundleId: 'com.apple.Safari', pid: 12345, processBirth: '123456.123456', windowId: 123 },
      maxRecordingSeconds: 180, steps }
  } } };

let electron, page, englishIsolated;
const sessions = [];
(async () => {
  try {
    electron = await _electron.launch({ executablePath: require('electron'), args: [source], cwd: source, env: isolated.env, timeout: 45000 });
    sessions.push({ electron, profile:isolated.profile, language:'zh-CN', pid:null, closed:false });
    page = await electron.firstWindow(); page.setDefaultTimeout(12000);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.waitForSelector('#chat-input');
    report.identity = await electron.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), pid: process.pid }));
    sessions[0].pid = report.identity.pid;
    assert.equal(report.identity.path, source); assert.equal(report.identity.data, isolated.profile);
    const sendApproval = async event => electron.evaluate(({ BrowserWindow }, request) => BrowserWindow.getAllWindows()[0].webContents.send('tool:approval', request), event || approval);
    await sendApproval();
    for (const width of [1440, 980]) {
      await (await electron.browserWindow(page)).evaluate((window, nextWidth) => window.setSize(nextWidth, 820), width);
      await page.locator('[data-approval-id="fixture-review"] [data-app-demo-review="ready"]').waitFor({ state: 'visible' });
      await page.waitForTimeout(150);
      const file = path.join(output, 'approval-' + width + '-zh.png');
      await page.screenshot({ path: file }); report.screenshots.push(file);
    }
    const mainReview = page.locator('[data-approval-id="fixture-review"] [data-app-demo-review="ready"]');
    const stepsBox = mainReview.locator('[data-app-demo-steps]');
    assert.equal(await mainReview.locator('[data-app-demo-step]').count(), 30, 'Every step must render with details preference off');
    const visible = await mainReview.innerText();
    const chineseCardText = await page.locator('[data-approval-id="fixture-review"]').innerText();
    assert(chineseCardText.includes('录制并执行应用演示'), 'The approval card title must be visible in Chinese');
    for (const text of ['Safari', '180 秒', '系统声音', '麦克风', 'Tingting', '180', '30', '窗口前台', '开始前会将所选应用窗口切到前台（仅尝试一次；无法确认焦点时会停止录制）', longNarration, longEnglishNarration, '<b>制作</b> OpenBot 演示视频'])
      assert(visible.includes(text), 'Missing complete approval review content: ' + text.slice(0, 45));
    const firstStepText = await mainReview.locator('[data-app-demo-step="1"]').innerText();
    const secondStepText = await mainReview.locator('[data-app-demo-step="2"]').innerText();
    const thirdStepText = await mainReview.locator('[data-app-demo-step="3"]').innerText();
    assert(firstStepText.includes('演示文案 · 演示用文字输入区域 · 文本框'), 'The text area should use its host title, description, and friendly role');
    assert(secondStepText.includes('<b>清除</b> · 清空当前输入 · 按钮'), 'The button title/description and role should be readable text');
    assert(thirdStepText.includes('按下控件 控件 A'), 'Unlabelled controls should keep the local human-readable fallback');
    for (const secret of ['opaque-control-0', 'private-step-id-0', '12345', 'a'.repeat(64)]) assert(!visible.includes(secret), 'Opaque host field leaked into the main review');
    assert.equal(await mainReview.locator('b').count(), 0, 'Untrusted plan strings must render as text');
    const scrollMetrics = await stepsBox.evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, maxHeight: getComputedStyle(el).maxHeight }));
    report.scrollMetrics = scrollMetrics;
    assert(scrollMetrics.scrollHeight > scrollMetrics.clientHeight + 100, 'Thirty-step plan must scroll inside its review region');
    assert.notEqual(scrollMetrics.maxHeight, 'none', 'Plan review needs a bounded scroll region');
    assert((await mainReview.locator('.tool-approval-demo-steps-heading').innerText()).includes('在列表内滚动查看全部'), 'The full-plan scroll affordance should be explicit');
    const bottomStepReachable = await stepsBox.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      const box = el.getBoundingClientRect();
      const lastNarration = el.querySelector('[data-app-demo-step="30"] .tool-approval-demo-row:last-child').getBoundingClientRect();
      return { scrollTop:el.scrollTop, maxScroll:el.scrollHeight-el.clientHeight,
        narrationBottom:lastNarration.bottom, viewportBottom:box.bottom,
        narrationVisible:lastNarration.top < box.bottom && lastNarration.bottom > box.top };
    });
    report.bottomStepReachable = bottomStepReachable;
    assert(bottomStepReachable.scrollTop >= bottomStepReachable.maxScroll - 2 && bottomStepReachable.narrationVisible
      && bottomStepReachable.narrationBottom <= bottomStepReachable.viewportBottom + 2,
      'The final narration must be reachable by scrolling the plan region to its end');
    await stepsBox.evaluate(el => { el.scrollTop = 0; });
    for (const selector of ['[data-approval-allow="fixture-review"]','[data-approval-deny="fixture-review"]','[data-approval-stop="fixture-review"]']) {
      const control = page.locator(selector); assert.equal(await control.isVisible(), true, 'Decision controls must remain available');
      const bounds = await control.boundingBox(); assert(bounds && bounds.height > 0 && bounds.y < 820, 'Decision control must not be clipped from the window');
    }
    assert.equal(await mainReview.locator('.tool-approval-demo-advanced[open]').count(), 0, 'Advanced raw contract starts collapsed');

    await mainReview.locator('.tool-approval-demo-advanced summary').click();
    const raw = await mainReview.locator('.tool-approval-demo-advanced pre').innerText();
    assert(raw.includes('planHash') && raw.includes('12345') && raw.includes('opaque-control-29:17'), 'Advanced detail should expose the complete raw host contract');
    assert.equal(await mainReview.locator('[data-app-demo-step]').count(), 30);

    // A regular approval remains on the existing compact path and receives no demo plan panel.
    const regular = { id: 'fixture-normal', botId: 'demo-review', name: 'supervision_start', title: '普通工具审批',
      summary: '常规审批摘要', risk: 'confirm', args: { path: '/fixture/opaque' } };
    await electron.evaluate(({ BrowserWindow }, event) => BrowserWindow.getAllWindows()[0].webContents.send('tool:approval', event), regular);
    const regularCard = page.locator('[data-approval-id="fixture-normal"]'); await regularCard.waitFor({ state: 'visible' });
    assert.equal(await regularCard.locator('[data-app-demo-review]').count(), 0, 'Non-demo approvals must retain the existing layout');
    assert.equal(await regularCard.locator('[data-approval-allow="fixture-normal"]').isVisible(), true);
    assert.equal(await regularCard.locator('.tool-approval-details').count(), 0, 'Normal arguments remain hidden when tool details are off');

    for (const invalidForeground of [
      { required:false, timing:'before-recording', maxAttempts:1 },
      { required:true, timing:'after-recording', maxAttempts:1 },
      { required:true, timing:'before-recording', maxAttempts:0 },
      { required:true, timing:'before-recording', maxAttempts:1, retries:1 }
    ]) {
      const invalid = JSON.parse(JSON.stringify(approval));
      invalid.id = 'fixture-invalid-foreground-' + String(invalidForeground.maxAttempts) + '-' + String(invalidForeground.timing) + '-' + String(invalidForeground.required) + ('retries' in invalidForeground ? '-extra' : '');
      invalid.args.hostVerification.foreground = invalidForeground;
      await sendApproval(invalid);
      const invalidReview = page.locator('[data-approval-id="' + invalid.id + '"] [data-app-demo-review="invalid"]');
      await invalidReview.waitFor({ state:'visible' });
      assert.equal(await page.locator('[data-approval-id="' + invalid.id + '"] [data-app-demo-review="ready"]').count(), 0,
        'Mismatched or non-strict foreground contracts must not render as verified');
      report.foregroundContractValidation.invalidRejected.push(invalid.id);
    }

    const invalidSelf = JSON.parse(JSON.stringify(approval));
    invalidSelf.id = 'fixture-invalid-foreground-self-required';
    invalidSelf.args.hostVerification.source = 'app';
    invalidSelf.args.hostVerification.targetName = 'Bot Studio';
    invalidSelf.args.hostVerification.foreground = { required:true, timing:'before-recording', maxAttempts:1 };
    await sendApproval(invalidSelf);
    const invalidSelfReview = page.locator('[data-approval-id="' + invalidSelf.id + '"] [data-app-demo-review="invalid"]');
    await invalidSelfReview.waitFor({ state:'visible' });
    assert.equal(await page.locator('[data-approval-id="' + invalidSelf.id + '"] [data-app-demo-review="ready"]').count(), 0);
    report.foregroundContractValidation.sourceMismatchForSelfRejected = true;

    const ownApp = JSON.parse(JSON.stringify(approval));
    ownApp.id = 'fixture-foreground-own-app';
    ownApp.args.hostVerification.source = 'app';
    ownApp.args.hostVerification.targetName = 'Bot Studio';
    ownApp.args.hostVerification.foreground = { required:false, timing:'before-recording', maxAttempts:0 };
    await sendApproval(ownApp);
    const ownAppReview = page.locator('[data-approval-id="' + ownApp.id + '"] [data-app-demo-review="ready"]');
    await ownAppReview.waitFor({ state:'visible' });
    const ownAppText = await ownAppReview.innerText();
    assert(ownAppText.includes('Bot Studio（当前应用窗口）') && !ownAppText.includes('窗口前台'), 'The Bot Studio source should not claim an external-window activation');
    report.foregroundContractValidation.ownAppHasNoActivationRow = true;

    const englishApproval = JSON.parse(JSON.stringify(approval));
    englishApproval.id = 'fixture-foreground-en';
    await page.evaluate(() => {
      window.__appDemoApprovalPreviousI18n = window.OpenBotI18n;
      const englishI18n = Object.create(window.OpenBotI18n);
      englishI18n.t = (_zh, en) => en;
      window.OpenBotI18n = englishI18n;
    });
    try {
      await sendApproval(englishApproval);
      const englishReview = page.locator('[data-approval-id="fixture-foreground-en"] [data-app-demo-review="ready"]');
      await englishReview.waitFor({ state:'visible' });
      const englishForegroundCopy = await englishReview.innerText();
      assert(englishForegroundCopy.includes('Window focus')
        && englishForegroundCopy.includes('brought forward once before recording')
        && englishForegroundCopy.includes('stops if focus cannot be verified'), 'English foreground instructions should render in the approval DOM');
      const englishForegroundShot = path.join(output, 'approval-foreground-en.png');
      await page.locator('[data-approval-id="fixture-foreground-en"]').screenshot({ path: englishForegroundShot });
      report.screenshots.push(englishForegroundShot);
      report.englishForegroundCopy = englishForegroundCopy;
    } finally {
      await page.evaluate(() => {
        window.OpenBotI18n = window.__appDemoApprovalPreviousI18n;
        delete window.__appDemoApprovalPreviousI18n;
      });
    }

    if (process.argv.includes('--controls-fixture')) {
      report.skippedEnglishFixture = true;
    } else {
      // Restart a second isolated source app with the actual persisted English preference.
      sessions[0].exit = await gracefulClose(electron, output, { timeoutMs: 45000 });
      sessions[0].archive = await preserveProfileArchive({ home: isolated.profile, output, pid: sessions[0].pid });
      sessions[0].closed = true;
      report.exit = sessions[0].exit; report.archive = sessions[0].archive;
      electron = null; page = null;

      englishIsolated = createIsolatedUiHome('openbot-demo-approval-en-');
      fs.writeFileSync(path.join(englishIsolated.profile, 'ui-appearance.json'), JSON.stringify({ schema:1, theme:'light', language:'en' }), { mode:0o600 });
      assert.equal(new Store(englishIsolated.profile).save({ bots: [bot], activeId: bot.id, primaryBotId: bot.id,
        configOpen: false, orgMinimal: false, view: 'chat', showToolDetails: false, showProgress: true,
        shared: { files: [], skills: [] } }).ok, true);
      electron = await _electron.launch({ executablePath: require('electron'), args: [source], cwd: source, env: englishIsolated.env, timeout: 45000 });
      sessions.push({ electron, profile:englishIsolated.profile, language:'en', pid:null, closed:false });
      page = await electron.firstWindow(); page.setDefaultTimeout(12000);
      page.on('pageerror', error => report.errors.push(error.message));
      await page.waitForSelector('#chat-input');
      report.englishIdentity = await electron.evaluate(({ app }) => ({ path: app.getAppPath(), data: app.getPath('userData'), pid: process.pid }));
      sessions[1].pid = report.englishIdentity.pid;
      assert.equal(report.englishIdentity.path, source); assert.equal(report.englishIdentity.data, englishIsolated.profile);
      report.englishLocale = await page.evaluate(() => window.OpenBotI18n.locale);
      assert.equal(report.englishLocale, 'en', 'English fixture must use the actual startup preference');
      await (await electron.browserWindow(page)).evaluate(window => window.setSize(980, 820));
      await sendApproval();
      const englishReview = page.locator('[data-approval-id="fixture-review"] [data-app-demo-review="ready"]');
      await englishReview.waitFor({ state: 'visible' });
      const english = await englishReview.innerText();
      const englishCardText = await page.locator('[data-approval-id="fixture-review"]').innerText();
      report.englishVisibleText = englishCardText;
      const englishFile = path.join(output, 'approval-980-en.png');
      await page.screenshot({ path: englishFile }); report.screenshots.push(englishFile);
      assert(englishCardText.includes('Review app demo plan'), 'The approval card title must be visible in English');
      for (const text of ['Source and target', 'Safari', 'Up to 180 s', 'System audio', 'Microphone', 'Voice', 'Rate', 'Step 30', 'Before', 'Expected', 'Narration'])
        assert(english.includes(text), 'Missing English approval review copy: ' + text);
    }

    report.visibleText = visible;
    report.ok = report.errors.length === 0;
  } catch (error) { report.ok = false; report.error = error.stack; }
  finally {
    for (const session of sessions) {
      if (session.closed) continue;
      try {
        session.exit = await gracefulClose(session.electron, output, { timeoutMs: 45000 });
        session.closed = true;
        session.archive = await preserveProfileArchive({ home: session.profile, output, pid: session.pid || session.electron.process().pid });
      } catch (error) { report.ok = false; report.closeError = (report.closeError || '') + error.stack; }
    }
    report.sessions = sessions.map(session => ({ profile:session.profile, language:session.language, pid:session.pid,
      exit:session.exit, archive:session.archive, closed:session.closed }));
    fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ output, ok: report.ok, error: report.error, closeError: report.closeError }));
    if (!report.ok) process.exitCode = 1;
  }
})();
