'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-desktop.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const i18n = fs.readFileSync(path.join(__dirname, '../renderer/openbot-i18n.js'), 'utf8');
const turn = () => new Promise(resolve => setImmediate(resolve));
const han = /[\u3400-\u9fff]/;
function rendererFunction(name, nextName) {
  const start = indexSource.indexOf(`function ${name}(`);
  const end = indexSource.indexOf(`\nfunction ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `index.html contains ${name}`);
  return indexSource.slice(start, end).trim();
}

// Run the real language helper and desktop renderer in a VM. Deferred bridge
// receipts exercise authored notices without launching an App or any service.
function fixture(locale = 'en', options = {}) {
  const requests = [], prompts = [], elements = new Map();
  let remoteStatus = options.remoteStatus || null;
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
  const bind = () => api.bind({ querySelector: () => card }, bot, { rerender() {}, remoteStatus });
  const html = () => api.html({ bot, remoteStatus });
  return { api, state, bot, frame, running, bind, html, requests, prompts, element, window,
    setRemoteStatus(value) { remoteStatus = value; } };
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
    assert.ok(html.includes(locale === 'en' ? 'This node does not report file completion verification' : '当前节点未报告文件完成核验能力'));
    assert.doesNotMatch(html, /data-ob-desktop-artifact-name/);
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
    assert.ok(html.includes(locale === 'en' ? 'An independent virtual desktop on a shared host' : '共享主机上的独立虚拟桌面'));
    assert.doesNotMatch(html, /isolated container|独立容器/);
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

test('remote Bot presentation uses only its pinned host and the remote execution plan', () => {
  const f = fixture();
  const bot = { ...f.bot, nodeHostId: 'nas_host', model: 'local-model-must-not-leak' };
  const remoteBot = { id: bot.id, available: true, toolsEnabled: true,
    plan: { apiExecution: { model: 'deepseek-v3', mode: 'browser' } },
    screenDrivers: [{ id: 'linux-desktop', capabilities: ['workspace-file-verification'] }] };
  const execution = { defaultHostId: 'other_host', nodes: [
    { hostId: 'other_host', name: 'Other node', connected: true, bots: [{ id: bot.id, available: true, plan: { apiExecution: { model: 'wrong-model' } } }] },
    { hostId: 'nas_host', name: 'NAS Scout', connected: true, bots: [remoteBot] }
  ] };
  const projected = f.api.remoteStatusForBot(bot, execution);
  assert.equal(projected.hostId, 'nas_host');
  assert.equal(projected.hostName, 'NAS Scout');
  assert.equal(projected.model, 'deepseek-v3');
  assert.equal(projected.available, true);
  assert.equal(projected.desktopArtifactSupported, true);
  assert.match(projected.summary, /NAS Scout.*deepseek-v3.*Ready on node/);
  assert.doesNotMatch(projected.summary, /local-model-must-not-leak|wrong-model/);

  const disconnected = f.api.remoteStatusForBot(bot, { defaultHostId: 'nas_host', nodes: [
    { hostId: 'nas_host', name: 'NAS Scout', connected: false, bots: [] }
  ] });
  assert.equal(disconnected.status, 'disconnected');
  assert.equal(disconnected.available, false);
  assert.match(disconnected.summary, /NAS Scout.*Host not connected/);

  const unconfigured = f.api.remoteStatusForBot(bot, { defaultHostId: 'nas_host', nodes: [
    { hostId: 'nas_host', name: 'NAS Scout', connected: true, bots: [{ id: bot.id, available: false, toolsEnabled: false }] }
  ] });
  assert.equal(unconfigured.status, 'not-ready');
  assert.equal(unconfigured.model, '');
  assert.match(unconfigured.summary, /Model not configured.*Remote model or execution is not configured/);

  const toolsOff = f.api.remoteStatusForBot(bot, { defaultHostId: 'nas_host', nodes: [
    { hostId: 'nas_host', name: 'NAS Scout', connected: true, bots: [{ ...remoteBot, toolsEnabled: false }] }
  ] });
  assert.equal(toolsOff.modelAvailable, true);
  assert.equal(toolsOff.available, false);
  assert.equal(toolsOff.status, 'tools-disabled');
});

test('a reachable desktop corrects a stale unconnected row without changing the readiness verdict', () => {
  const f = fixture();
  const bot = { ...f.bot, nodeHostId: 'nas_host' };
  const staleExecution = { defaultHostId: 'nas_host', nodes: [
    { hostId: 'nas_host', name: 'NAS Scout', connected: false, bots: [] }
  ] };
  // Without a successful desktop reply the row keeps the plain verdict.
  const plain = f.api.remoteStatusForBot(bot, staleExecution);
  assert.equal(plain.status, 'disconnected');
  assert.match(plain.summary, /NAS Scout.*Host not connected/);

  // A desktop status reply crosses the node control channel; when it still
  // succeeds the summary must not keep claiming the host is disconnected.
  Object.assign(f.state, { statusAt: Date.now(), available: true, recoveryNeeded: false, hostId: 'nas_host' });
  const reachable = f.api.remoteStatusForBot(bot, staleExecution);
  assert.equal(reachable.status, 'disconnected');
  assert.equal(reachable.available, false);
  assert.match(reachable.summary, /NAS Scout.*Desktop reachable.*execution status pending refresh/);
  assert.doesNotMatch(reachable.summary, /Host not connected/);

  // A failed desktop probe (recovery pending) loses that benefit.
  Object.assign(f.state, { recoveryNeeded: true });
  const failed = f.api.remoteStatusForBot(bot, staleExecution);
  assert.match(failed.summary, /NAS Scout.*Host not connected/);
});

test('a live desktop driver capability keeps artifact verification during a stale execution row', () => {
  const f = fixture('en');
  const bot = { ...f.bot, nodeHostId: 'nas_host' };
  const staleExecution = { defaultHostId: 'nas_host', nodes: [
    { hostId: 'nas_host', name: 'NAS Scout', connected: false, bots: [] }
  ] };
  Object.assign(f.state, { statusAt: Date.now(), available: true, recoveryNeeded: false, hostId: 'nas_host',
    driver: { capabilities: ['workspace-file-verification'] } });
  const stale = f.api.remoteStatusForBot(bot, staleExecution);
  assert.equal(stale.desktopArtifactSupported, false, 'the stale row itself reports no capability');
  const html = f.api.html({ bot, remoteStatus: stale });
  assert.match(html, /Verify a saved file \(optional\)/);
  assert.doesNotMatch(html, /does not report file completion verification/);

  // Without a live driver capability the honest unavailable note stays.
  const f2 = fixture('en');
  Object.assign(f2.state, { statusAt: Date.now(), available: true, recoveryNeeded: false, hostId: 'nas_host' });
  const stale2 = f2.api.remoteStatusForBot(bot, staleExecution);
  const html2 = f2.api.html({ bot, remoteStatus: stale2 });
  assert.match(html2, /does not report file completion verification/);
  assert.doesNotMatch(html2, /data-ob-desktop-artifact-name/);
});

test('node Bot connection wording describes the node, not the local provider key', () => {
  const context = vm.createContext({ window: {}, tr: (zh, en) => zh });
  const source = rendererFunction('remoteConnectionLabel', 'renderHeader');
  vm.runInContext(source, context);
  const label = context.remoteConnectionLabel;
  assert.equal(label(null), '');
  assert.equal(label({ available: true, status: 'ready' }), '节点模型已就绪');
  assert.equal(label({ available: false, status: 'disconnected' }), '执行会话未连接');
  assert.equal(label({ available: false, status: 'unreported' }), '执行会话未连接');
  assert.equal(label({ available: false, status: 'host-missing' }), '执行会话未连接');
  assert.equal(label({ available: false, status: 'not-ready' }), '节点未就绪');
  assert.equal(label({ available: false, status: 'tools-disabled' }), '节点未就绪');

  // Node status changes only its own connection label. The independent
  // screen preview must not be overwritten by an account or host refresh.
  vm.runInContext(rendererFunction('inspectorConnectionText','renderConfig'), context);
  assert.equal(context.inspectorConnectionText({}, { available:true }), '节点模型已就绪');
  assert.equal(context.inspectorConnectionText({}, { hostName:'NAS', model:'owned', stateLabel:'远端可执行' }),
    'NAS · owned · 远端可执行');
  assert(indexSource.includes('inspectorConnectionText(b,remoteStatus),inspectorView)'));
  for(const [start,end] of [['function loadNodeExecution()', 'function requestInitialNodeExecutionStatus()'],
    ['nodeExecutionSub = bridge.onNodeExecutionStatus(', 'var selectedStatus=nodeExecutionForBot(bot,status)']]){
    const begin=indexSource.indexOf(start);
    assert.ok(begin>=0 && indexSource.indexOf(end,begin)>begin);
    assert.match(indexSource.slice(begin,indexSource.indexOf(end,begin)),/refreshInspectorConnection\(bot\)/);
  }
  assert(!indexSource.includes('#inspector-connection .inspector-screen-status'));
});

test('node status caches and performs one initial read without settings DOM', async () => {
  const nodeInfo = { execution: null, executionRequest: 0, executionLoading: false, selectedNodeId: '' };
  const sidebarAvailability = [];
  const initial = { defaultNodeId: 'nas_node', defaultHostId: 'nas_host', connected: true,
    host: { id: 'nas_host', name: 'NAS Scout' }, statusRevision: 1,
    nodes: [{ id: 'nas_node', nodeId: 'nas_node', hostId: 'nas_host', name: 'NAS Scout', connected: true,
      bots: [{ id: 'owned', available: true, toolsEnabled: true }] }] };
  let reads = 0;
  const context = vm.createContext({
    document: { querySelector: () => null }, window: { OpenBotNodeExecutionState: require('../renderer/openbot-node-execution-state') }, nodeInfo,
    bridge: { nodeExecutionStatus() { reads += 1; return Promise.resolve(initial); } },
    $: () => null, tr: zh => zh, renderHeader() {}, activeBot: () => null, rerenderScreenWorkspace() {},
    refreshSidebarRoutes() { sidebarAvailability.push(nodeInfo.execution.nodes[0].connected); },
    renderNodeHostSelector() { throw new Error('settings DOM must not be required for caching'); },
    renderNodeRuntimeInfo() { throw new Error('settings DOM must not be required for caching'); }
  });
  const parts = [rendererFunction('renderNodeExecutionStatus', 'loadNodeExecution'),
    rendererFunction('loadNodeExecution', 'requestInitialNodeExecutionStatus'),
    rendererFunction('requestInitialNodeExecutionStatus', 'reportNodeExecutionActionError')];
  vm.runInContext(parts.join('\n'), context);
  const first = context.requestInitialNodeExecutionStatus();
  const second = context.requestInitialNodeExecutionStatus();
  await Promise.all([first, second]);
  assert.equal(reads, 1);
  assert.equal(nodeInfo.execution.nodes[0].bots[0].toolsEnabled, true);
  assert.equal(nodeInfo.execution.defaultHostId, 'nas_host');
  context.renderNodeExecutionStatus({ ...initial, statusRevision: 2, nodes: [
    { ...initial.nodes[0], connected: false, bots: [] }
  ] });
  assert.equal(nodeInfo.execution.nodes[0].connected, false);
  assert.deepEqual(sidebarAvailability, [true,false]);
});

test('artifact verification appears only when the remote desktop driver advertises its capability', async () => {
  const f = fixture('en', { remoteStatus: { hostId: 'owned_node', hostName: 'NAS Scout', model: 'deepseek-v3',
    statusLabel: 'Ready on node', summary: 'NAS Scout · Model deepseek-v3 · Ready on node',
    title: 'Remote host: NAS Scout · Model: deepseek-v3 · Status: Ready on node', desktopArtifactSupported: true } });
  f.running();
  let html = f.html();
  assert.match(html, /<details class="ob-desktop-artifact"/);
  assert.match(html, /Verify a saved file \(optional\)/);
  assert.match(html, /data-ob-desktop-artifact-name/);
  assert.match(html, /data-ob-desktop-artifact-content/);
  assert.match(html, /NAS Scout.*deepseek-v3.*Ready on node/);
  assert.doesNotMatch(html, /isolated container|独立容器/);

  // With neither the row nor the live desktop driver reporting the
  // capability, the honest unavailable note stays. The live driver reply is
  // the direct source: when it does report the capability, the form appears
  // even if the (possibly stale) execution row lost it — covered by the
  // dedicated stale-row test above.
  const oldNode = fixture('en', { remoteStatus: { hostId: 'owned_node', desktopArtifactSupported: false } });
  oldNode.state.driver = {};
  oldNode.running(); html = oldNode.html();
  assert.match(html, /This node does not report file completion verification/);
  assert.doesNotMatch(html, /data-ob-desktop-artifact-name/);
});

test('dispatch sends optional exact UTF-8 artifact only for a named file', async () => {
  const f = fixture('zh-CN', { remoteStatus: { hostId: 'owned_node', desktopArtifactSupported: true } });
  f.running(); f.bind();
  f.element('task').value = '请保存说明'; f.element('task').emit('input');
  f.element('artifact-name').value = '说明.txt'; f.element('artifact-name').emit('input');
  f.element('artifact-content').value = '第一行\n第二行'; f.element('artifact-content').emit('input');
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests[0].body.desktopArtifact.name, '说明.txt');
  assert.equal(f.requests[0].body.desktopArtifact.content, '第一行\n第二行');
  assert.equal(f.requests[0].body.hostId, 'owned_node');
  f.requests[0].resolve({ ok: false, message: 'fixture rejection' }); await turn();

  f.element('artifact-name').value = ''; f.element('artifact-name').emit('input');
  f.element('artifact-content').value = 'content without a filename'; f.element('artifact-content').emit('input');
  f.element('dispatch').emit(); await turn();
  assert.equal(Object.hasOwn(f.requests[1].body, 'desktopArtifact'), false);
  assert.equal(f.requests[1].body.instruction, '请保存说明');
  f.requests[1].resolve({ ok: false, message: 'fixture rejection' }); await turn();
  f.element('artifact-name').value = 'empty.txt'; f.element('artifact-name').emit('input');
  f.element('artifact-content').value = ''; f.element('artifact-content').emit('input');
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests[2].body.desktopArtifact.name, 'empty.txt');
  assert.equal(f.requests[2].body.desktopArtifact.content, '');
});

test('artifact drafts survive rerenders per bot and host, without crossing host bindings', () => {
  const f = fixture('en', { remoteStatus: { hostId: 'owned_node', desktopArtifactSupported: true } });
  f.running(); f.bind();
  f.element('task').value = 'task for owned host'; f.element('task').emit('input');
  f.element('artifact-name').value = 'owned.txt'; f.element('artifact-name').emit('input');
  f.element('artifact-content').value = 'owned content'; f.element('artifact-content').emit('input');
  f.setRemoteStatus({ hostId: 'other_node', desktopArtifactSupported: true });
  let html = f.html();
  assert.match(html, /data-ob-desktop-task value=""/);
  assert.match(html, /data-ob-desktop-artifact-name value=""/);
  assert.match(html, /data-ob-desktop-artifact-content[^>]*><\/textarea>/);
  f.setRemoteStatus({ hostId: 'owned_node', desktopArtifactSupported: true });
  html = f.html();
  assert.match(html, /value="task for owned host"/);
  assert.match(html, /value="owned\.txt"/);
  assert.match(html, />owned content<\/textarea>/);
});

test('artifact names and UTF-8 content are bounded before dispatch', async () => {
  const f = fixture('en', { remoteStatus: { hostId: 'owned_node', desktopArtifactSupported: true } });
  f.running(); f.bind();
  f.element('task').value = 'write a file';
  f.element('artifact-name').value = '../escape.txt';
  f.element('artifact-content').value = 'expected';
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests.length, 0);
  assert.match(f.state.taskNotice, /Use one filename/);
  f.element('artifact-name').value = 'a'.repeat(161);
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests.length, 0);
  f.element('artifact-name').value = '.hidden';
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests.length, 0);
  f.element('artifact-name').value = 'large.txt';
  f.element('artifact-content').value = 'x'.repeat(1024 * 1024 + 1);
  f.element('dispatch').emit(); await turn();
  assert.equal(f.requests.length, 0);
  assert.match(f.state.taskNotice, /must not exceed 1 MiB/);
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
