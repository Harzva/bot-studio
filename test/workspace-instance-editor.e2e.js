'use strict';

// Chromium acceptance for the production workspace renderer + CSS. The org
// store and instance settings adapter are real; only the browser bridge is a
// test host so delayed/uncertain/error responses can be controlled safely.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createWorkspaceInstanceSettings } = require('../src/workspace-instance-settings');

const root = path.resolve(__dirname, '..');
const runRoot = path.dirname(root);
const evidence = process.env.OPENBOT_UI_EVIDENCE || path.join(runRoot, 'ui');
const tmpRoot = path.join(runRoot, 'tmp');
const browserPath = '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const editableFields = ['name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section', 'tags', 'skills',
  'model', 'providerId', 'temperature', 'harness', 'roleLabelOverrides'];

function copy(value) { return JSON.parse(JSON.stringify(value)); }
function waitFor(predicate, timeout = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeout) return reject(new Error('Timed out waiting for browser bridge state'));
      setTimeout(poll, 20);
    };
    poll();
  });
}

async function main() {
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(browserPath)) throw new Error('The configured Chromium binary is missing');
  const home = fs.mkdtempSync(path.join(tmpRoot, 'workspace-instance-editor-'));
  fs.chmodSync(home, 0o700);
  const bots = [
    { id: 'brain', name: '协调员', persona: '协调工作', harness: 'legacy' },
    { id: 'analyst', name: '分析师', persona: '先核对证据，再说明结论。', role: '财务分析', style: '直接、克制、给出依据。',
      model: 'example-model', harness: 'legacy', temperature: 0.4, avatar: 'pal-peek', color: '#7aa2f7',
      skills: [{ id: 'class-private', name: '类私有技能', desc: '不应进入实例默认编辑器' }] }
  ];
  const providers = [{ id: 'primary', name: 'Main provider', apiKey: 'PRIVATE_TEST_KEY' }];
  const service = await openOrgWorkspaceService({ home, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'fixture' }) });
  const a = service.createSpace({ name: '财务研究 A', leaderBotId: 'brain', memberBotIds: ['brain', 'analyst'] }).spaces[0];
  const b = service.createSpace({ name: '财务研究 B', leaderBotId: 'brain', memberBotIds: ['brain', 'analyst'] }).spaces[1];
  const unsupported = service.createSpace({ name: 'CLI 验收空间', leaderBotId: 'brain', memberBotIds: ['brain', 'analyst'] }).spaces[2];
  const settings = createWorkspaceInstanceSettings({ organization: service, getBots: () => bots, getProviders: () => providers, assertOpen() {} });
  const controls = { holdNextRead: false, readPending: null, saveMode: 'normal', unsupportedSpaceId: unsupported.id, saveCalls: [] };
  const bridgeMethods = {
    orgWorkspaceState: () => service.state(),
    orgWorkspaceView: input => service.view(input),
    orgWorkspaceProfile: input => service.profile(input),
    orgWorkspaceAssets: input => service.sharedAssets(input),
    orgWorkspaceFiles: input => service.instanceFiles(input),
    orgWorkspaceInstanceRead: input => {
      if (controls.holdNextRead) {
        controls.holdNextRead = false;
        return new Promise(resolve => { controls.readPending = { resolve, input: copy(input) }; });
      }
      const result = settings.read(input);
      if (input.spaceId === controls.unsupportedSpaceId) {
        return Object.assign({}, result, { execution: { kind: 'native', supported: false, reason: 'Local CLI sessions are not supported for this space.' } });
      }
      return result;
    },
    orgWorkspaceInstanceSave: input => {
      controls.saveCalls.push(copy(input));
      if (controls.saveMode === 'uncertain-no-commit') {
        controls.saveMode = 'normal';
        return { ok: false, code: 'COMMIT_UNCERTAIN', message: '保存结果暂不能确认。', commitUncertain: true, readbackRequired: true };
      }
      try { return settings.save(input); }
      catch (error) { return { ok: false, code: error.code, message: error.message, committed: error.committed, readbackRequired: error.readbackRequired, commitUncertain: error.commitUncertain }; }
    }
  };
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  let passed = false;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const chooseSpace = async spaceId => page.evaluate(({ spaceId }) => {
      OpenBotOrgWorkspaces.select({ spaceId, mode: 'private' });
      OpenBotOrgWorkspaces.select({ spaceId, botId: 'analyst', mode: 'private' });
    }, { spaceId });
    await page.exposeFunction('hostCall', ({ method, input }) => {
      const fn = bridgeMethods[method];
      if (typeof fn !== 'function') throw new Error('Missing synthetic bridge method: ' + method);
      return fn(input);
    });
    const inlineStyles = [...fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
      .map(match => match[1]).join('\n');
    await page.setContent('<style>' + inlineStyles + '\nhtml,body{height:100%;overflow:hidden}body{display:block;margin:0}#fixture{height:calc(100vh - 32px);margin:16px}body>header{display:none}</style><div id="fixture"></div>');
    await page.addStyleTag({ path: path.join(root, 'renderer/openbot-org-workspaces.css') });
    await page.addScriptTag({ path: path.join(root, 'renderer/openbot-avatars.js') });
    await page.addScriptTag({ path: path.join(root, 'renderer/openbot-org-workspaces.js') });
    await page.evaluate(() => {
      window.OpenBotI18n = { locale: 'zh-CN', t(zh, en) { return this.locale === 'en' && typeof en === 'string' ? en : zh; } };
    });
    const setTheme = async theme => page.evaluate(value => {
      let style = document.getElementById('instance-editor-theme');
      if (!style) { style = document.createElement('style'); style.id = 'instance-editor-theme'; document.head.appendChild(style); }
      style.textContent = value === 'light'
        ? ':root{--bg:#f6f7f9;--bg-side:#ffffff;--bg-panel:#ffffff;--bg-hover:#eef0f3;--bg-active:#e6e9ed;--border:#d4d9df;--text:#191c20;--text-2:#535c67;--text-3:#707a86;--accent:#4c70b2;--danger:#b83b34;--ok:#34794b}'
        : ':root{--bg:#0e1014;--bg-side:#14171c;--bg-panel:#181c22;--bg-hover:#1f242c;--bg-active:#232a34;--border:#262c35;--text:#e8ebef;--text-2:#9aa3b0;--text-3:#6b7482;--accent:#5b8cff;--danger:#e5534b;--ok:#4ade80}';
    }, theme);
    await page.evaluate(({ spaceId }) => {
      const mapping = { orgWorkspaceState: 'orgWorkspaceState', orgWorkspaceView: 'orgWorkspaceView', orgWorkspaceProfile: 'orgWorkspaceProfile',
        orgWorkspaceAssets: 'orgWorkspaceAssets', orgWorkspaceFiles: 'orgWorkspaceFiles', orgWorkspaceInstanceRead: 'orgWorkspaceInstanceRead', orgWorkspaceInstanceSave: 'orgWorkspaceInstanceSave' };
      const bridge = Object.fromEntries(Object.entries(mapping).map(([name, method]) => [name, input => hostCall({ method, input })]));
      OpenBotOrgWorkspaces.init({ bridge });
      OpenBotOrgWorkspaces.mountInline({ host: document.querySelector('#fixture'), spaceId, botId: 'analyst', mode: 'private' });
    }, { spaceId: a.id });
    await page.locator('#org-workspaces-assets-open').waitFor();
    await page.locator('#org-workspaces-assets-open').click();
    await page.locator('#org-workspaces-assets-tab-instance[aria-selected="true"]').waitFor();
    await page.locator('#org-workspaces-instance-name').waitFor();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.equal(await page.locator('#org-workspaces-assets-tab-instance').getAttribute('aria-selected'), 'true', 'instance properties is the default tab');
    assert.equal(await page.locator('#org-workspaces-instance-advanced').evaluate(node => node.open), false, 'advanced fields are collapsed initially');
    assert.equal(await page.locator('#org-workspaces-instance-skills').count(), 0, 'skills are not piled into the default view');
    await page.screenshot({ path: path.join(evidence, 'U01-instance-default-zh-dark-1440.png') });

    await page.locator('#org-workspaces-instance-advanced > summary').click();
    await page.locator('#org-workspaces-instance-model').waitFor();
    await page.locator('.org-workspaces-instance-skill-list').waitFor({ state: 'attached' });
    await page.locator('.org-workspaces-instance-add').filter({ hasText: '添加技能' }).waitFor();
    assert.equal(await page.locator('#org-workspaces-instance-skills').count(), 0, 'skills are edited as rows, not JSON');
    await page.screenshot({ path: path.join(evidence, 'U02-instance-advanced-zh-dark-1440.png') });
    await page.locator('#org-workspaces-instance-advanced > summary').click();

    const aOriginal = settings.read({ spaceId: a.id, botId: 'analyst' });
    const aName = '财务分析师 A';
    await page.locator('#org-workspaces-instance-name').fill(aName);
    await page.locator('#org-workspaces-instance-persona').fill('A_SPACE_PERSONA: 核对财务口径和证据。');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), false, 'edited fields are dirty and can be saved');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    assert.equal(await page.locator('#org-workspaces-instance-dirty-count').innerText(), '', 'verified save clears dirty fields');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), true, 'verified save disables a clean form');
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.name, aName, 'A persisted through real workspace instance store');
    assert.notEqual(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.instanceId, settings.read({ spaceId: b.id, botId: 'analyst' }).instance.instanceId);

    const unchangedReopenDraft = '服务器未变时仍保留草稿';
    await page.locator('#org-workspaces-instance-style').fill(unchangedReopenDraft);
    assert.notEqual(await page.locator('#org-workspaces-instance-dirty-count').innerText(), '', 'editing creates a persisted dirty draft');
    await page.locator('#org-workspaces-assets-back').click();
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.equal(await page.locator('#org-workspaces-instance-style').inputValue(), unchangedReopenDraft, 'closing and reopening without server changes preserves the draft');
    assert.notEqual(await page.locator('#org-workspaces-instance-dirty-count').innerText(), '', 'reopened unchanged draft remains dirty');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), false, 'reopened unchanged draft remains saveable');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.style, unchangedReopenDraft);

    // A stale CAS response preserves the local form until the user reads and
    // explicitly reviews the latest server revision.
    const localPersona = 'A_LOCAL_DRAFT: 保留本地复核草稿。';
    await page.locator('#org-workspaces-instance-style').fill('新的本地表达风格');
    const beforeExternal = settings.read({ spaceId: a.id, botId: 'analyst' });
    settings.save({ spaceId: a.id, botId: 'analyst', expectedRevision: beforeExternal.instance.revision, patch: { role: '服务器端更新的职责' } });
    await page.locator('#org-workspaces-instance-persona').fill(localPersona);
    await page.locator('#org-workspaces-instance-save').click();
    await page.locator('#org-workspaces-instance-conflict').waitFor();
    assert.equal(await page.locator('#org-workspaces-instance-persona').inputValue(), localPersona, 'stale conflict keeps the local draft');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), true, 'stale conflict blocks writes');
    await page.locator('#org-workspaces-instance-refresh').click();
    await page.locator('#org-workspaces-instance-server-review').waitFor();
    await page.locator('#org-workspaces-instance-server-review > summary').click();
    await page.locator('#org-workspaces-instance-review-ack:not([disabled])').waitFor();
    assert.match(await page.locator('#org-workspaces-instance-server-review').innerText(), /服务器|Server/);
    await page.locator('#org-workspaces-instance-review-ack').check();
    await page.locator('#org-workspaces-instance-continue').click();
    assert.equal(await page.locator('#org-workspaces-instance-persona').inputValue(), localPersona, 'review confirmation preserves local text');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), false, 'saving resumes only after explicit review');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.role, '服务器端更新的职责', 'patch save did not overwrite unrelated server change');
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.persona, localPersona);

    // A draft persisted while the panel is closed keeps its old base. On
    // reopening, only fields changed locally survive the explicit review.
    const reopenedLocalStyle = '面板重开后保留本地风格';
    await page.locator('#org-workspaces-instance-style').fill(reopenedLocalStyle);
    await page.locator('#org-workspaces-assets-back').click();
    const beforeReopenExternal = settings.read({ spaceId: a.id, botId: 'analyst' });
    settings.save({ spaceId: a.id, botId: 'analyst', expectedRevision: beforeReopenExternal.instance.revision, patch: { role: '面板关闭期间服务器职责' } });
    await page.locator('#org-workspaces-assets-open').click();
    await page.locator('#org-workspaces-instance-conflict').waitFor();
    assert.equal(await page.locator('#org-workspaces-instance-style').inputValue(), reopenedLocalStyle, 'closing the panel preserved its dirty draft');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), true, 'reopened stale draft is not silently advanced to the new revision');
    await page.locator('#org-workspaces-instance-server-review > summary').click();
    await page.locator('#org-workspaces-instance-review-ack:not([disabled])').waitFor();
    await page.locator('#org-workspaces-instance-review-ack').check();
    await page.locator('#org-workspaces-instance-continue').click();
    assert.equal(await page.locator('#org-workspaces-instance-role').inputValue(), '面板关闭期间服务器职责', 'review merge keeps unrelated server values');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.style, reopenedLocalStyle);
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.role, '面板关闭期间服务器职责', 'reopening then saving does not restore the stale role');

    // An uncertain result fences saving until a successful read-back. The
    // simulated save does not commit, and the browser does not retry it.
    await page.locator('#org-workspaces-instance-style').fill('尚待确认的表达风格');
    controls.saveMode = 'uncertain-no-commit';
    controls.holdNextRead = true;
    const savesBefore = controls.saveCalls.length;
    await page.locator('#org-workspaces-instance-save').click();
    await waitFor(() => controls.readPending !== null);
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), true, 'uncertain commit keeps the save control fenced');
    assert.equal(controls.saveCalls.length, savesBefore + 1, 'only one save request was issued');
    const beforeUnknownExternal = settings.read({ spaceId: a.id, botId: 'analyst' });
    settings.save({ spaceId: a.id, botId: 'analyst', expectedRevision: beforeUnknownExternal.instance.revision, patch: { role: 'unknown 回读期间的服务器职责' } });
    const pending = controls.readPending;
    controls.readPending = null;
    pending.resolve(settings.read(pending.input));
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('本地草稿仍保留'));
    assert.equal(await page.locator('#org-workspaces-instance-style').inputValue(), '尚待确认的表达风格', 'failed/unknown write keeps the draft');
    assert.equal(await page.locator('#org-workspaces-instance-role').inputValue(), 'unknown 回读期间的服务器职责', 'read-back keeps unrelated server changes instead of restoring stale draft fields');
    assert.equal(await page.locator('#org-workspaces-instance-save').isDisabled(), false, 'successful read-back releases the fence');
    assert.equal(controls.saveCalls.length, savesBefore + 1, 'read-back did not retry the save');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.style, '尚待确认的表达风格');
    assert.equal(settings.read({ spaceId: a.id, botId: 'analyst' }).instance.profile.role, 'unknown 回读期间的服务器职责', 'retry patches only the edited field');
    assert.deepEqual(Object.keys(controls.saveCalls.at(-1).patch), ['style'], 'unrelated server fields are not included in the follow-up patch');

    // Exercise keyboard tabs, light mode, English, a short viewport and scroll.
    await page.evaluate(() => { OpenBotI18n.locale = 'en'; });
    await setTheme('light');
    await page.setViewportSize({ width: 980, height: 620 });
    await page.locator('#org-workspaces-assets-tab-instance').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#org-workspaces-assets-tab-shared').getAttribute('aria-selected'), 'true', 'ArrowRight moves through tabs');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.locator('#org-workspaces-assets-tab-instance').getAttribute('aria-selected'), 'true', 'ArrowLeft returns to instance properties');
    await page.locator('#org-workspaces-instance-advanced > summary').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-assets-panel').scrollHeight > document.querySelector('#org-workspaces-assets-panel').clientHeight);
    await page.locator('#org-workspaces-assets-panel').evaluate(node => { node.scrollTop = 0; });
    await page.screenshot({ path: path.join(evidence, 'U03-instance-short-window-en-light-980.png') });
    await page.locator('#org-workspaces-assets-panel').evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.locator('#org-workspaces-instance-save').waitFor();
    assert.equal(await page.locator('#org-workspaces-instance-save').isVisible(), true, 'the save action remains reachable after scrolling');

    // Per-space draft and saved data isolation, using the same Bot class.
    await chooseSpace(b.id);
    await page.locator('#org-workspaces-assets-open').waitFor();
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.equal(await page.locator('#org-workspaces-instance-name').inputValue(), '分析师', 'space B starts from its own creation snapshot');
    const bName = '财务分析师 B';
    await page.locator('#org-workspaces-instance-name').fill(bName);
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('The saved values are verified'));
    assert.equal(settings.read({ spaceId: b.id, botId: 'analyst' }).instance.profile.name, bName);
    await chooseSpace(a.id);
    await page.locator('#org-workspaces-assets-open').waitFor();
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.equal(await page.locator('#org-workspaces-instance-name').inputValue(), aName, 'A remains isolated after saving B');
    assert.equal(settings.read({ spaceId: b.id, botId: 'analyst' }).instance.profile.name, bName, 'B remains isolated after reopening A');

    // A late response for A must not replace B after the selection changes.
    await page.locator('#org-workspaces-assets-back').click();
    controls.holdNextRead = true;
    await page.locator('#org-workspaces-assets-open').click();
    await waitFor(() => controls.readPending !== null);
    const late = controls.readPending;
    controls.readPending = null;
    assert.equal(late.input.spaceId, a.id);
    await chooseSpace(b.id);
    late.resolve(settings.read(late.input));
    await page.locator('#org-workspaces-assets-open').waitFor();
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.equal(await page.locator('#org-workspaces-instance-name').inputValue(), bName, 'the stale A response cannot overwrite B');

    // Unsupported execution is reported for the space conversation entry,
    // while instance fields remain editable.
    await chooseSpace(unsupported.id);
    await page.locator('#org-workspaces-assets-open').waitFor();
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    assert.match(await page.locator('.org-workspaces-instance-execution').innerText(), /This space conversation entry is not supported yet/);
    assert.equal(await page.locator('#org-workspaces-instance-name').isDisabled(), false, 'unsupported execution does not disable property editing');
    await page.screenshot({ path: path.join(evidence, 'U04-instance-unsupported-en-light-980.png') });
    await page.locator('#org-workspaces-instance-name').focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'org-workspaces-instance-persona', 'Tab reaches the next labelled field');
    await page.locator('#org-workspaces-instance-name').fill('CLI 实例名称 Enter');
    await page.locator('#org-workspaces-instance-name').press('Enter');
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('The saved values are verified'));
    await page.locator('#org-workspaces-instance-name').focus();
    await page.keyboard.press('Escape');
    await page.locator('#org-workspaces-assets-open').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'org-workspaces-assets-open', 'Escape returns focus to the assets entry');

    // Dark mode and a conflict recovery state at 980x620 provide the other
    // language/theme/viewport combination for visual review.
    await page.evaluate(() => { OpenBotI18n.locale = 'zh-CN'; });
    await setTheme('dark');
    await page.setViewportSize({ width: 980, height: 620 });
    await page.locator('#org-workspaces-assets-open').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-name')?.disabled === false);
    await page.locator('#org-workspaces-instance-style').fill('短窗滚动与焦点检查');
    const current = settings.read({ spaceId: unsupported.id, botId: 'analyst' });
    settings.save({ spaceId: unsupported.id, botId: 'analyst', expectedRevision: current.instance.revision, patch: { persona: '并发更新' } });
    await page.locator('#org-workspaces-instance-save').click();
    await page.locator('#org-workspaces-instance-conflict').waitFor();
    await page.screenshot({ path: path.join(evidence, 'U05-instance-conflict-zh-dark-980.png') });

    const checklist = [
      'U01 — 目标面板将空间、Bot 与来源类放在同一上下文区；没有重复列出同一成员关系。',
      'U02 — 实例属性页只有一个保存动作；没有恢复继承或重置按钮。',
      'U03 — 名称、人设、职责、表达风格优先显示；头像、连接、运行内核、标签与技能在高级属性内。',
      'U04 — 头像控件沿用已有头像选择器；实例差异用文字列出，保留可见键盘焦点。',
      'U05 — 保存结果、服务错误、冲突和不支持的空间对话入口均有可读提示；本页不承载停止/授权操作。',
      'U06 — 共享资料、实例文件、实例属性是三个互斥页；技能按行编辑，无 JSON 文本堆。',
      'U07 — 使用项目主题变量与细分隔线；无额外浮层或装饰卡片；980×620 可滚动到保存动作。',
      'U08 — Chromium 实测 Tab/Arrow/Enter/Escape、返回焦点、A/B 隔离、迟到响应、CAS 冲突复核与回读栅栏。'
    ];
    fs.writeFileSync(path.join(evidence, 'U01-U08.md'), checklist.join('\n') + '\n', { mode: 0o600 });
    passed = true;
    console.log(JSON.stringify({ result: 'passed', browser: 'Chromium', scope: 'production workspace renderer + CSS; real org store/settings adapter; synthetic controlled browser bridge', spaces: { a: a.id, b: b.id, unsupported: unsupported.id }, saves: controls.saveCalls.length, screenshots: ['U01-instance-default-zh-dark-1440.png', 'U02-instance-advanced-zh-dark-1440.png', 'U03-instance-short-window-en-light-980.png', 'U04-instance-unsupported-en-light-980.png', 'U05-instance-conflict-zh-dark-980.png'].map(name => path.join(evidence, name)), checklist: path.join(evidence, 'U01-U08.md') }, null, 2));
  } finally {
    await browser.close();
    await service.close();
    if (passed) fs.rmSync(home, { recursive: true, force: true });
    else console.error('Retained isolated instance test store for failure review:', home);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
