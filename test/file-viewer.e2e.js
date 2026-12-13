'use strict';
// 文件查看器端到端：真实应用 + 独立查看窗口。
// 只打本地夹具，不联网、不调用模型；证据截图落在临时目录。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { execFileSync } = require('node:child_process');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');

const root = path.resolve(__dirname, '..');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-e2e-'));
const out = process.env.OPENBOT_VIEWER_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-evidence-'));
fs.mkdirSync(out, { recursive: true });
const checks = [], teardown = [], identities = [], rendererErrors = [], archiveProofs = [];
const sourceBefore = fingerprint(root).sourceSha256;
const selectedApp = process.argv[2] && path.resolve(process.argv[2]);
let instance = null, failure = null;
function validate() {
  assert.equal(fingerprint(root).sourceSha256, sourceBefore);
  if (selectedApp) assert(validateConsolidatedCandidate(selectedApp, out, root), 'Use the exact owned consolidated candidate');
}
async function archiveAfterExit(home) {
  const started = Date.now();
  try {
    const result = await waitForProfileArchive({ home, timeoutMs: 30000 });
    assert(['complete', 'unused'].includes(result.status));
    if (result.status === 'unused') assert(!fs.existsSync(path.join(home, 'unified-workspace/workspace.db')));
    const helpers = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(line => line.includes(' --archive-after-exit ' + home + ' '));
    assert.deepEqual(helpers, [], 'Owned profile archive helper must exit before restart/removal');
    archiveProofs.push({ ok: true, home, elapsedMs: Date.now() - started, result, ownedHelpers: [] });
  } catch (error) {
    archiveProofs.push({ ok: false, home, elapsedMs: Date.now() - started, error: { code: error.code, message: error.message } });
    throw error;
  }
}
async function close() {
  if (!instance) return;
  const closing = instance; instance = null;
  try { teardown.push(await gracefulClose(closing, out, { timeoutMs: 55000 })); await archiveAfterExit(ud); }
  catch (error) { teardown.push(error.quitProof || { graceful: false, error: error.message }); throw error; }
}

const spaceDir = path.join(ud, 'spaces', 'pet_0', 'files');
fs.mkdirSync(spaceDir, { recursive: true, mode: 0o700 });

const MD = ['# 使用指南', '', '准备**三步**走：', '', '- 先建 Bot', '- 再给文件', '- 最后派单', '', '```js', 'console.log("hi");', '```', '', '| 阶段 | 负责人 |', '| --- | --- |', '| 起草 | 主脑 |', '| 校对 | 审校 |', ''].join('\n');
const HTML = '<!doctype html><html><head><style>body{background:#eef;color:#123;font-family:sans-serif}</style></head><body><h1>静态页</h1><p id="ok">无脚本渲染</p><script>window.__executed=true</script></body></html>';
const TXT = '第一行\n第二行：OpenBot 文件查看器\n';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// 有效的 0.05 秒 8kHz 8bit 单声道 WAV（正弦），Chromium 可直接解码。
function tinyWav() {
  const rate = 8000, seconds = 0.05, n = Math.floor(rate * seconds);
  const buf = Buffer.alloc(44 + n);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34);
  buf.write('data', 36); buf.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) buf.writeUInt8(128 + Math.round(60 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i);
  return buf;
}
const WAV = tinyWav();

const FILES = {
  '指南.md': MD,
  '页面.html': HTML,
  '笔记.txt': TXT,
  '派单-写指南-a1b2c3.md': MD
};
for (const [name, content] of Object.entries(FILES)) fs.writeFileSync(path.join(spaceDir, name), content);
fs.writeFileSync(path.join(spaceDir, '徽标.png'), PNG);
fs.writeFileSync(path.join(spaceDir, '提示音.wav'), WAV);

const filesMeta = [
  { id: 'f1', name: '指南.md', content: MD, size: MD.length, ts: 1 },
  { id: 'f2', name: '页面.html', content: HTML, size: HTML.length, ts: 2 },
  { id: 'f3', name: '笔记.txt', content: TXT, size: TXT.length, ts: 3 },
  { id: 'f4', name: '徽标.png', size: PNG.length, ts: 4 },
  { id: 'f5', name: '提示音.wav', size: WAV.length, ts: 5 },
  { id: 'f_t1', name: '派单-写指南-a1b2c3.md', taskId: 't1', size: MD.length, ts: 6 }
];
const bots = [{ id: 'pet_0', name: '门门', avatar: 'peek', color: '#5b8cff', model: 'grok-4', temperature: 0.7, toolsEnabled: false,
  messages: [{ id: 'msg_t1', role: 'bot', kind: 'task', taskId: 't1', agent: '本机执行器', text: '派单完成 · 写指南\n\n已经写好。', ts: 7 }],
  files: filesMeta, skills: [], persona: '', channels: {}, memory: { profile: '', journal: [] } }];
fs.writeFileSync(path.join(ud, 'bots.json'), JSON.stringify({ version: 3, bots, activeId: 'pet_0', primaryBotId: 'pet_0', shared: { files: [], skills: [] } }));

async function poll(fn) { for (let i = 0; i < 300; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw Error('Timed out'); }

async function launch() {
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,out,root,process.argv[2]);
  validate();
  const env = { ...process.env, OPENBOT_USERDATA: ud, OPENBOT_NO_FOREGROUND: process.env.OPENBOT_NO_FOREGROUND || '1' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  instance = await electron.launch({
    executablePath: process.argv[2] ? path.join(process.argv[2], 'Contents/MacOS/OpenBot') : require('electron'),
    args: process.argv[2] ? ['--use-mock-keychain'] : [root, '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'],
    cwd: root,
    env,
    timeout: 45000,
  });
  await poll(() => instance.windows().some(p => p.url().endsWith('/renderer/index.html')));
  const main = instance.windows().find(p => p.url().endsWith('/renderer/index.html'));
  main.on('pageerror', error => rendererErrors.push(error.message));
  const identity = await instance.evaluate(({ app }) => ({ pid: process.pid, packaged: app.isPackaged, appPath: app.getAppPath(), home: app.getPath('userData'), version: app.getVersion() }));
  assert.equal(identity.home, ud); assert.equal(identity.packaged, Boolean(selectedApp));
  assert.equal(identity.appPath, selectedApp ? path.join(selectedApp, 'Contents/Resources/app.asar') : root);
  const info = await main.evaluate(() => window.grokbot.info());
  assert.equal(info.runtime.build.sourceSha256, sourceBefore);
  identities.push({ ...identity, sourceSha256: info.runtime.build.sourceSha256 });
  return main;
}

async function viewerPage() {
  await poll(() => instance.windows().some(p => new URL(p.url()).pathname.endsWith('/renderer/file-viewer.html')));
  const p = instance.windows().find(p => new URL(p.url()).pathname.endsWith('/renderer/file-viewer.html'));
  await p.waitForSelector('#fv-name');
  return p;
}

async function viewFileFromSpace(main, name) {
  // quiet-ui：行的次要按钮悬停才可点（opacity:0 + pointer-events:none → hover 后恢复）。
  const file = filesMeta.find(item => item.name === name);
  assert(file, 'Unknown owned file fixture');
  const row = main.locator('.space-item[data-fid="' + file.id + '"]');
  await row.hover();
  await main.waitForTimeout(220);
  await row.locator('[data-view-file]').first().click();
  const v = await viewerPage();
  await poll(async () => (await v.locator('#fv-name').textContent()) === name);
  return v;
}

(async () => {
  const main = await launch();
  await main.waitForSelector('#bot-list .bot-item');

  // ── 空间视图：查看按钮 ──
  await more(main, '.view-tab[data-view="space"]');
  await main.waitForSelector('#space-view .space-item');
  assert.equal(await main.locator('#space-view [data-view-file]').count(), 6);
  checks.push('空间文件列表 6 行各带「查看」按钮');

  // ── Markdown：渲染 + 原文切换 ──
  let v = await viewFileFromSpace(main, '指南.md');
  // 自定义协议不进入 Resource Timing；用只读 CDP 网络事件观察真实请求。
  const protocolRequests = [];
  const viewerNetwork = await instance.context().newCDPSession(v);
  viewerNetwork.on('Network.requestWillBeSent', event => {
    if (event.request.url.startsWith('openbot-view://')) protocolRequests.push(event.request.url);
  });
  await viewerNetwork.send('Network.enable');
  assert.match(await v.locator('#fv-meta').innerText(), /Markdown/);
  assert.equal(await v.locator('.fv-md .md-h1').innerText(), '使用指南');
  assert.equal(await v.locator('.fv-md .md-list li').count(), 3);
  assert.equal(await v.locator('.fv-md .md-table tbody tr').count(), 2);
  assert.equal(await v.locator('.fv-md strong').first().innerText(), '三步');
  assert.ok((await v.locator('.fv-md .md-pre code').innerText()).includes('console.log'));
  checks.push('Markdown 渲染：标题/列表/表格/粗体/围栏代码');
  await v.click('#fv-toggle');
  await v.waitForSelector('pre.fv-source');
  assert.ok((await v.locator('pre.fv-source').innerText()).includes('# 使用指南'));
  await v.click('#fv-toggle');
  await v.waitForSelector('.fv-md .md-h1');
  checks.push('原文/渲染来回切换');
  await v.screenshot({ path: path.join(out, '01-markdown.png') });

  // ── HTML：沙箱 iframe，无脚本 ──
  v = await viewFileFromSpace(main, '页面.html');
  const frame = v.locator('iframe.fv-frame');
  await frame.waitFor();
  const htmlUrl = await frame.getAttribute('src');
  assert.equal(await frame.getAttribute('sandbox'), '');
  assert.match(await v.locator('#fv-meta').innerText(), /脚本不执行/);
  checks.push('HTML 走 sandbox="" 静态 iframe，页头标注脚本不执行');

  // ── 图片 / 音频 / 文本 ──
  v = await viewFileFromSpace(main, '徽标.png');
  const img = v.locator('img.fv-media');
  await img.waitFor();
  assert.ok((await img.getAttribute('src')).startsWith('openbot-view://'));
  assert.equal(await instance.evaluate(async ({ net }, url) => (await net.fetch(url)).status, htmlUrl), 404);
  checks.push('切换文件后，上一文件实际协议令牌立即 404');
  v = await viewFileFromSpace(main, '提示音.wav');
  const audio = v.locator('audio');
  await audio.waitFor();
  await v.waitForFunction(() => { const a = document.querySelector('audio'); return a && a.readyState >= 1; });
  checks.push('图片经协议显示；WAV 音频真实解码（readyState≥1）');
  v = await viewFileFromSpace(main, '笔记.txt');
  await v.waitForSelector('pre.fv-text');
  assert.ok((await v.locator('pre.fv-text').innerText()).includes('第二行'));
  checks.push('文本按原文显示');
  // 已签发能力不能绕过后续空间范围变化。只替换本测试的临时文件。
  const activeTextUrl = protocolRequests.at(-1);
  assert.ok(activeTextUrl && activeTextUrl.startsWith('openbot-view://'));
  assert.ok(decodeURIComponent(new URL(activeTextUrl).pathname).endsWith('/笔记.txt'));
  const textPath = path.join(spaceDir, '笔记.txt');
  const outsidePath = path.join(ud, 'outside-fixture.txt');
  fs.writeFileSync(outsidePath, 'must never be served outside the Bot files');
  fs.unlinkSync(textPath); fs.symlinkSync(outsidePath, textPath);
  assert.equal(await instance.evaluate(async ({ net }, url) => (await net.fetch(url)).status, activeTextUrl), 404);
  fs.unlinkSync(textPath); fs.writeFileSync(textPath, TXT);
  checks.push('签发后把文件换成空间外符号链接，实际协议重新校验并返回 404');

  // ── 安全边界 ──
  assert.equal(await v.evaluate(() => typeof require), 'undefined');
  assert.equal(await v.evaluate(() => typeof window.grokbot), 'undefined');
  const prefs = await instance.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().find(w => new URL(w.webContents.getURL()).pathname.endsWith('/file-viewer.html')).webContents.getLastWebPreferences());
  assert.equal(prefs.sandbox, true); assert.equal(prefs.nodeIntegration, false);
  const viewerHtml = await v.content();
  assert.ok(!viewerHtml.includes(ud), '查看窗口页面不得出现 userData 路径');
  checks.push('查看窗口 sandbox+无 node/无主窗桥；页面不含真实路径（只有 openbot-view 令牌）');
  await v.emulateMedia({ colorScheme: 'dark' });
  await v.waitForTimeout(300);
  await v.screenshot({ path: path.join(out, '02-viewer-dark.png') });
  await v.emulateMedia({ colorScheme: 'light' });
  await v.waitForTimeout(300);
  await v.screenshot({ path: path.join(out, '03-viewer-light.png') });

  // ── 聊天：任务产物卡片 ──
  await more(main, '.view-tab[data-view="chat"]');
  await main.waitForSelector('#messages .msg');
  const taskCard = main.locator('.msg .msg-file', { hasText: '派单-写指南-a1b2c3.md' });
  await taskCard.waitFor();
  await taskCard.locator('[data-view-msg-file]').click();
  await poll(async () => (await v.locator('#fv-name').textContent()) === '派单-写指南-a1b2c3.md');
  checks.push('任务消息下的产物卡片点「查看」直接打开对应文件');
  await main.screenshot({ path: path.join(out, '04-chat-task-card.png') });

  // Controlled native file:card event → actual renderer save; does not claim model/tool invocation.
  const before = await main.locator('#messages .msg-file').count();
  await instance.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/renderer/index.html'))
      .webContents.send('file:card', { botId: 'pet_0', name: '笔记.txt', kind: 'text' });
  });
  await poll(async () => (await main.locator('#messages .msg-file').count()) === before + 1);
  assert.match(await main.locator('#messages .msg', { hasText: '递给你查看' }).innerText(), /笔记\.txt/);
  await poll(() => {
    const saved = JSON.parse(fs.readFileSync(path.join(ud, 'bots.json')));
    const bot = saved.bots.find(b => b.id === 'pet_0');
    return bot.messages.some(m => m.kind === 'file-card' && m.fileView && m.fileView.name === '笔记.txt');
  });
  checks.push('受控原生 file:card 事件经真实渲染与保存形成持久消息；未声称模型调用 files_present');

  // ── 关闭/重建：令牌不能跨查看窗口生命周期 ──
  const viewerUrl = v.url();
  await v.locator('.fv-md .md-h1').waitFor();
  const finalFileUrl = protocolRequests.at(-1);
  assert.ok(finalFileUrl);
  assert.ok(decodeURIComponent(new URL(finalFileUrl).pathname).endsWith('/派单-写指南-a1b2c3.md'));
  await v.close();
  assert.equal(await instance.evaluate(async ({ net }, url) => (await net.fetch(url)).status, finalFileUrl), 404);
  await taskCard.locator('[data-view-msg-file]').click();
  v = await viewerPage();
  await v.locator('.fv-md .md-h1').waitFor();
  assert.equal(await v.locator('#fv-name').innerText(), '派单-写指南-a1b2c3.md');
  assert.equal(await v.locator('.fv-md .md-h1').innerText(), '使用指南');
  checks.push('关闭查看窗口后旧令牌 404，重建新窗口首次内容仍正常加载');

  // ── 独立渲染组件夹具：可控延迟传输，真实 Chromium + 原查看器代码 ──
  // 不更改应用函数/真实桥；第二个无 preload 的隔离窗口只装测试自有传输。
  const componentReady = instance.waitForEvent('window');
  await instance.evaluate(({ BrowserWindow }) => {
    const componentWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
    componentWindow.loadURL('about:blank');
  });
  const component = await componentReady;
  await component.addInitScript(() => {
    window.__reads = [];
    window.openbotViewer = { onOpen(callback) { window.__openOwnedFile = callback; }, reveal() {}, systemOpen() {} };
    window.fetch = (url, options) => new Promise((resolve, reject) => {
      // 故意忽略 abort 的完成语义：模拟已完成而排队中的旧响应，epoch 必须仍挡住。
      window.__reads.push({ url, signal: options.signal, resolve: text => resolve({ ok: true, text: async () => text }), reject });
    });
  });
  await component.goto(viewerUrl);
  await component.waitForFunction(() => typeof window.__openOwnedFile === 'function');
  await component.evaluate(() => {
    window.__openOwnedFile({ name: 'A.txt', kind: 'text', size: 10, viewUrl: 'openbot-view://view/fixtureAAAA00000000/A.txt' });
    window.__openOwnedFile({ name: 'B.txt', kind: 'text', size: 10, viewUrl: 'openbot-view://view/fixtureBBBB00000000/B.txt' });
    window.__reads[1].resolve('owned content B');
  });
  await component.waitForFunction(() => document.querySelector('#fv-body').textContent === 'owned content B');
  assert.equal(await component.evaluate(() => window.__reads[0].signal.aborted), true);
  await component.evaluate(() => window.__reads[0].resolve('stale owned content A'));
  await component.waitForTimeout(80);
  assert.equal(await component.locator('#fv-name').innerText(), 'B.txt');
  assert.equal(await component.locator('#fv-body').innerText(), 'owned content B');
  checks.push('独立 Chromium 渲染夹具：A→B 取消旧读取，晚到 A 不覆盖 B 的标题或内容');

  await component.evaluate(() => window.__openOwnedFile({ name: 'A.md', kind: 'markdown', size: 10, viewUrl: 'openbot-view://view/fixtureCCCC00000000/A.md' }));
  await component.evaluate(() => window.__reads[2].resolve('# owned markdown A'));
  await component.locator('.fv-md .md-h1').waitFor();
  await component.click('#fv-toggle');
  await component.evaluate(() => {
    window.__openOwnedFile({ name: 'C.txt', kind: 'text', size: 10, viewUrl: 'openbot-view://view/fixtureDDDD00000000/C.txt' });
    window.__reads[4].resolve('owned content C');
  });
  await component.waitForFunction(() => document.querySelector('#fv-body').textContent === 'owned content C');
  await component.evaluate(() => window.__reads[3].reject(new Error('stale owned source failure')));
  await component.waitForTimeout(80);
  assert.equal(await component.evaluate(() => window.__reads[3].signal.aborted), true);
  assert.equal(await component.locator('#fv-name').innerText(), 'C.txt');
  assert.equal(await component.locator('#fv-body').innerText(), 'owned content C');
  checks.push('原文读取后切换文件，旧读取晚失败也不覆盖当前文件');
  await component.close();

  await close();
  const reopened = await launch();
  await reopened.waitForSelector('#messages .msg');
  const state = await reopened.evaluate(() => window.grokbot.loadState());
  assert.equal(state.bots.find(bot => bot.id === 'pet_0').messages.filter(message => message.kind === 'file-card' && message.fileView?.name === '笔记.txt').length, 1);
  await reopened.locator('.msg .msg-file', { hasText: '派单-写指南-a1b2c3.md' }).locator('[data-view-msg-file]').click();
  const restoredViewer = await viewerPage();
  await restoredViewer.locator('.fv-md .md-h1').waitFor();
  assert.equal(await restoredViewer.locator('#fv-name').innerText(), '派单-写指南-a1b2c3.md');
  checks.push('正常退出与真实重启保留受控递送卡且不重复，原任务产物仍能打开独立查看器');
  assert.deepEqual(rendererErrors, []);
  validate();
})().catch(e => { failure = { message: e.message, stack: e.stack }; console.error(e); process.exitCode = 1; }).finally(async () => {
  try { await close(); } catch (error) { failure ||= { message: error.message }; process.exitCode = 1; }
  try { validate(); } catch (error) { failure ||= { message: error.message }; process.exitCode = 1; }
  const receipt = { ok: !failure, checks, passed: checks.length, sourceSha256: sourceBefore, selectedApp, identities, teardown, archiveProofs, rendererErrors,
    failure, retainedProfile: failure ? ud : null, fixture: 'Actual packaged viewer/preload/protocol with synthetic files; controlled native file:card event tests renderer persistence; delayed-fetch cases use an explicitly separate component window. No model, production data, real native dialogs or standalone source-viewer claim.' };
  fs.writeFileSync(path.join(out, 'file-viewer-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify({ ok: receipt.ok, checks: checks.length, evidence: out }));
});
