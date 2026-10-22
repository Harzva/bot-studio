'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-desktop.js'), 'utf8');
const i18n = fs.readFileSync(path.join(__dirname, '../renderer/openbot-i18n.js'), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));
const han = /[\u3400-\u9fff]/;

// Run the real language helper and desktop renderer in a VM. Deferred bridge
// receipts exercise authored notices without launching an App or any service.
function fixture(locale = 'en', options = {}) {
  const requests = [], prompts = [], elements = new Map();
  const node = (dataset = {}) => {
    const handlers = new Map();
    return { dataset, value: '', textContent: '',
      addEventListener: (name, handler) => handlers.set(name, handler),
      removeEventListener: (name, handler) => { if (handlers.get(name) === handler) handlers.delete(name); },
      emit(name = 'click') { handlers.get(name)?.({ currentTarget: this, preventDefault() {} }); }
    };
  };
  const element = key => { if (!elements.has(key)) elements.set(key, node()); return elements.get(key); };
  const card = Object.assign(node(), {
    querySelector: selector => element(selector.match(/\[data-ob-desktop-([^\]]+)\]/)[1]),
    querySelectorAll: selector => selector.includes('launch') ? ['editor', 'files', 'browser'].map(app => {
      const button = element('launch-' + app); button.dataset.obDesktopLaunch = app; return button;
    }) : selector.includes('save') ? [Object.assign(element('save'), { dataset: { obDesktopSave: '会议纪要.md' } })] : []
  });
  const document = Object.assign(node(), { hidden: true, documentElement: {}, body: { contains: value => value === card } });
  const enqueue = (operation, body) => new Promise((resolve, reject) => requests.push({ operation, body, resolve, reject }));
  const window = { navigator: { language: locale }, location: { search: '' }, document,
    confirm: prompt => { prompts.push(prompt); return options.allowPermission === true; },
    OpenBotBridge: { desktopRequest: body => enqueue(body.operation, body),
      desktopSaveFile: body => enqueue('save-file', body), desktopSelectFile: body => enqueue('select-file', body),
      dispatchTask: body => enqueue('dispatch', body) }
  };
  const context = vm.createContext({ window, document, URLSearchParams, setTimeout: () => 1, clearTimeout() {} });
  if (!options.noI18n) vm.runInContext(i18n, context);
  vm.runInContext(source, context);
  const api = window.OpenBotDesktop, state = api.stateFor('owned');
  const bot = { id: 'owned', name: '中文名字', executionLocation: 'node' };
  const frame = (extra = {}) => ({ ok: true, botId: bot.id, hostId: 'owned_node', screenDriverId: 'linux-desktop',
    screenId: 'owned_screen', generation: 2, inputRevision: 3, ...extra });
  const running = () => Object.assign(state, frame(), { statusAt: Date.now(), running: true, available: true,
    desktopEnabled: true, owner: 'human', shot: frame({ dataUrl: 'data:image/png;base64,b3duZWQ=' }) });
  const bind = () => api.bind({ querySelector: () => card }, bot, { rerender() {} });
  const html = () => api.html({ bot });
  return { api, state, bot, frame, running, bind, html, requests, prompts, element, window };
}

for (const [locale, label] of [['en', 'Cloud Linux desktop'], ['zh-CN', '云端 Linux 桌面']]) {
  test(`${locale}: unavailable desktop localizes labels, placeholders and accessibility without enabling input`, () => {
    const f = fixture(locale), html = f.html();
    assert.ok(html.includes(`aria-label="${label}"`));
    assert.match(html, /data-ob-desktop-text[^>]*disabled/);
    assert.match(html, /data-ob-desktop-task[^>]*disabled/);
    assert.ok(html.includes(locale === 'en' ? 'Cloud desktop unavailable' : '云端桌面不可用'));
    assert.ok(html.includes(locale === 'en' ? 'aria-label="Cloud desktop shortcut"' : 'aria-label="云桌面快捷键"'));
    assert.ok(html.includes(locale === 'en' ? 'placeholder="Take control to enter UTF-8 text in the current app"' : 'placeholder="接管后输入 UTF-8 文本到当前应用"'));
    assert.ok(html.includes(locale === 'en' ? 'placeholder="Give the cloud desktop Bot a task, e.g. save a note in the editor"' : 'placeholder="交给云桌面 Bot 的任务，例如：打开编辑器保存一份说明"'));
    if (locale === 'en') assert.doesNotMatch(html, han);
    assert.equal(f.requests.length, 0);
  });

  test(`${locale}: ready desktop exposes translated controls and preserves targeting attributes`, () => {
    const f = fixture(locale); f.running();
    const html = f.html();
    for (const label of (locale === 'en' ? ['Human control', 'Return to Bot', 'Close desktop', 'Paste text', 'Import file', 'Editor', 'File manager', 'Browser'] : ['人工接管', '交还 Bot', '关闭桌面', '粘贴文本', '导入文件', '编辑器', '文件管理器', '浏览器'])) assert.ok(html.includes(label));
    assert.match(html, /data-bot-id="owned"/);
    assert.match(html, /data-ob-desktop-control="release"/);
    assert.match(html, /data-ob-desktop-launch="editor"/);
    assert.match(html, /data-ob-desktop-text (?![^>]*disabled)[^>]*>/);
    assert.ok(html.includes(locale === 'en' ? 'alt="Cloud Linux desktop screenshot"' : 'alt="云端 Linux 桌面截图"'));
    if (locale === 'en') assert.doesNotMatch(html, han);
    f.state.owner = 'agent';
    assert.ok(f.html().includes(locale === 'en' ? 'Take control' : '接管桌面'));
    assert.match(f.html(), /data-ob-desktop-control="takeover"/);
  });
}

test('all initial, available, recovery and cleanup display states have English copy', () => {
  const f = fixture();
  for (const state of [{}, { configured: true }, { available: true }, { recoveryNeeded: true },
    { cleanupRequired: true, desktopEnabled: true }, { available: true, running: true },
    { available: true, running: true, filesLoaded: true }]) {
    Object.assign(f.state, { configured: false, available: false, running: false, recoveryNeeded: false,
      cleanupRequired: false, desktopEnabled: false, filesLoaded: false }, state);
    assert.doesNotMatch(f.html(), han);
  }
});

test('Chinese rendering is the fallback when the language helper is absent', () => {
  const normal = fixture('zh-CN'), fallback = fixture('en', { noI18n: true });
  assert.equal(fallback.html(), normal.html());
  normal.running(); fallback.running();
  assert.equal(fallback.html(), normal.html());
});

test('English UI preserves Chinese drafts, filenames and raw backend diagnostics', () => {
  const f = fixture(); f.running();
  Object.assign(f.state, { draftText: '编辑器中的中文 <草稿>', taskDraft: '保留这个中文任务',
    files: [{ name: '中文文件 <原文>.md', size: 5 }], error: '节点原始诊断：权限不足', taskNotice: '用户自定义任务说明' });
  const html = f.html();
  assert.match(html, /编辑器中的中文 &lt;草稿&gt;/);
  assert.match(html, /value="保留这个中文任务"/);
  assert.match(html, /中文文件 &lt;原文&gt;.md/);
  assert.match(html, /节点原始诊断：权限不足/);
  assert.match(html, /用户自定义任务说明/);
  assert.match(html, />Save<\/button>/);
});

test('permission confirmations use the active language and cancellation sends no request', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const f = fixture(locale); f.running(); f.bind();
    for (const enabled of ['true', 'false']) {
      f.element('permission').dataset.enabled = enabled;
      f.element('permission').emit();
    }
    await turn();
    assert.equal(f.requests.length, 0);
    assert.equal(f.prompts.length, 2);
    if (locale === 'en') {
      assert.match(f.prompts[0], /^Allow this Bot/); assert.match(f.prompts[1], /^Revoke desktop access/);
      for (const prompt of f.prompts) assert.doesNotMatch(prompt, han);
    } else { assert.match(f.prompts[0], /^开启云端桌面权限/); assert.match(f.prompts[1], /^关闭云端桌面权限/); }
  }
});

test('English capture fallback and recovery copy do not replace raw Chinese errors', async () => {
  const f = fixture(); f.running();
  const capture = f.api.capture(f.state); await turn();
  f.requests[0].resolve({ ok: false }); await capture;
  assert.equal(f.state.error, 'Screenshot failed');
  assert.match(f.html(), /Connection recovery needed/);
  f.running(); f.state.recoveryNeeded = false;
  const raw = f.api.capture(f.state); await turn();
  f.requests[1].resolve({ ok: false, message: '节点原始错误：稍后重试' }); await raw;
  assert.equal(f.state.error, '节点原始错误：稍后重试');
  assert.match(f.html(), /节点原始错误：稍后重试/);
});

test('English input failure uses authored fallback notice and never changes Chinese input payload', async () => {
  const f = fixture(); f.running(); f.state.draftText = '原始中文输入'; f.bind();
  f.element('send-text').emit(); await turn();
  assert.equal(f.requests[0].body.action.text, '原始中文输入');
  assert.equal(f.requests[0].body.screenDriverId, 'linux-desktop');
  f.requests[0].reject(new Error('')); await turn();
  assert.equal(f.state.error, 'Cloud desktop operation failed');
  assert.equal(f.state.draftText, '原始中文输入');
  assert.match(f.state.actionNotice, /the operation may have run/);
  assert.doesNotMatch(f.state.actionNotice, han);
  f.requests[1].resolve(f.frame({ dataUrl: 'data:image/png;base64,b3duZWQ=' })); await turn();
});

test('English file receipts keep Chinese filenames and localized working-directory fallback', async () => {
  const f = fixture(); f.running(); f.bind();
  f.element('save').emit(); await turn();
  assert.equal(f.requests[0].body.name, '会议纪要.md');
  f.requests[0].resolve({ ok: true, name: '会议纪要.md' }); await turn();
  assert.equal(f.state.filesNotice, 'Saved 会议纪要.md');
  f.element('files').emit(); await turn();
  f.requests[1].resolve({ ok: false }); await turn();
  assert.equal(f.state.filesNotice, 'Could not read the working directory. Refresh files to try again.');
});

test('English task submission localizes authored status while preserving user task and backend result', async () => {
  const f = fixture(); f.running(); f.state.taskDraft = '请保存中文会议记录'; f.bind();
  f.element('dispatch').emit(); await turn();
  assert.equal(f.element('task-status').textContent, 'Submitting desktop task…');
  assert.equal(f.requests[0].body.instruction, '请保存中文会议记录');
  assert.equal(f.requests[0].body.title, 'Cloud desktop task');
  assert.equal(f.requests[0].body.mode, 'desktop');
  f.requests[0].resolve({ ok: true, task: { id: 'owned_task', botId: 'owned', hostId: 'owned_node', screenDriverId: 'linux-desktop' } }); await turn();
  assert.equal(f.state.taskNotice, 'Task submitted. See the task panel for progress and results.');
  f.element('dispatch').emit(); await turn();
  f.requests[1].resolve({ ok: false, message: '节点原始任务反馈' }); await turn();
  assert.equal(f.state.taskNotice, '节点原始任务反馈');
});

test('recovery and cleanup placeholders describe the pending state in both languages', () => {
  for (const locale of ['en', 'zh-CN']) {
    const f = fixture(locale); f.running();
    Object.assign(f.state, { shot: null, recoveryNeeded: true });
    const recovery = f.html();
    assert.ok(recovery.includes(locale === 'en' ? 'Waiting for desktop reconnection' : '等待桌面连接恢复'));
    assert.ok(!recovery.includes(locale === 'en' ? 'Cloud desktop is not running' : '云桌面尚未启动'));
    Object.assign(f.state, { running: false, available: false, cleanupRequired: true });
    const cleanup = f.html();
    assert.ok(cleanup.includes(locale === 'en' ? 'Desktop closure unconfirmed' : '桌面关闭待确认'));
    assert.match(cleanup, /data-ob-desktop-retry-close/);
    if (locale === 'en') assert.doesNotMatch(cleanup + recovery, han);
  }
});

test('task ownership and unknown acknowledgements stay localized without losing raw diagnostics', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const f = fixture(locale); f.running(); f.state.taskDraft = '原始任务'; f.bind();
    f.element('dispatch').emit(); await turn();
    f.requests[0].resolve({ ok: true, task: { id: 'owned_task', botId: 'owned', hostId: 'owned_node', screenDriverId: 'linux-desktop' } });
    await turn();
    f.state.hostId = 'new_node';
    assert.ok(f.html().includes(locale === 'en' ? 'Task submitted on the original node' : '任务已在原节点提交'));
    f.element('dispatch').emit(); await turn();
    f.requests[1].reject(new Error('raw channel diagnostic')); await turn();
    assert.match(f.state.taskNotice, /raw channel diagnostic/);
    assert.ok(f.state.taskNotice.includes(locale === 'en' ? 'Task submission is unconfirmed' : '未确认任务提交结果'));
    if (locale === 'en') assert.doesNotMatch(f.state.taskNotice, han);
    assert.equal(f.state.taskDraft, '原始任务');
    assert.equal(f.requests.length, 2);
  }
});
