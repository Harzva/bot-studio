'use strict';

// Renders the production cloud wizard markup, CSS and JS in a hidden Electron
// BrowserWindow. The bridge below is controlled test data: no SSH, model API,
// production app, or existing OpenBot user data is accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(root, 'research/cloud-shared-desktops-20261025/ui/formal-ui');
const source = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
const cloudJs = path.join(root, 'renderer/openbot-cloud.js');
const i18nJs = path.join(root, 'renderer/openbot-i18n.js');
const inlineStyle = source.match(/<style>([\s\S]*?)<\/style>/)?.[1];
const cloudStart = source.indexOf('<div id="cloud-mask" class="hidden">');
const cloudEnd = source.indexOf('\n\n<div id="toast"', cloudStart);
const cloudMarkup = cloudStart >= 0 && cloudEnd > cloudStart ? source.slice(cloudStart, cloudEnd) : '';
const cloudTrigger = source.match(/<button class="side-action" id="btn-cloud"[\s\S]*?<\/button>/)?.[0] || '';
assert(inlineStyle && cloudMarkup && cloudTrigger, 'production cloud markup and base CSS must be present');

const checkNames = [
  'Debian 12+ 或 Ubuntu 22.04+',
  '已安装 Node.js 22.19.0+ 与 npm',
  '原生安装工具（apt-get、runuser、flock）',
  'SSH 与主机服务网络一致',
  '至少 512 MiB 当前可用内存',
  '至少 10 GiB 可用磁盘'
];
const changeNames = [
  '专用 openbot 用户（UID/GID 10001）',
  '共享系统软件与工作目录，每个 Bot 独立虚拟桌面和浏览器资料',
  '原生 Node 服务与一个桌面管理服务，浏览器按需启动',
  '仅服务器 127.0.0.1:4718；本机通过 SSH 隧道连接'
];
const changeEnglishNames = [
  'Dedicated openbot user (UID/GID 10001)',
  'Shared system software and work directories; each Bot has its own virtual desktop and browser profile',
  'Native Node service and one desktop manager service; browsers start on demand',
  'Server listens on 127.0.0.1:4718 only; connect locally through an SSH tunnel'
];
const botRecords = Array.from({ length: 8 }, (_, index) => ({
  id: 'fixture-bot-' + String(index + 1).padStart(2, '0'),
  name: index === 7 ? 'Long Review Bot with a deliberately readable name 08' : '研究 Bot ' + String(index + 1).padStart(2, '0'),
  model: 'fixture-model-' + String(index + 1).padStart(2, '0'),
  harness: index % 2 ? 'pi' : 'legacy',
  available: true
}));

const checks = [];
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? ': ' + detail : ''));
  checks.push({ name, ok: true, ...(detail ? { detail } : {}) });
  console.log('PASS | ' + name);
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-shared-ui-'));
fs.mkdirSync(evidence, { recursive: true });
const cssLinks = ['openbot-macos.css', 'openbot-quiet-ui.css', 'openbot-cloud.css', 'openbot-dark-theme.css'].map(file =>
  '<link rel="stylesheet" href="' + pathToFileURL(path.join(root, 'renderer', file)).href + '">').join('\n');
const fixtureHtml = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>OpenBot cloud wizard UI fixture</title><style>' + inlineStyle +
  '\n.fixture-cloud-trigger{position:fixed;left:18px;bottom:18px;z-index:1}\n' +
  '</style>' + cssLinks + '</head><body><button class="side-action fixture-cloud-trigger" id="btn-cloud" type="button">Connect cloud</button>' +
  cloudMarkup + '<script src="' + pathToFileURL(i18nJs).href + '"></script><script src="' + pathToFileURL(cloudJs).href + '"></script>' +
  '<script>\n' +
  'window.__cloudCalls=[];window.__pendingDeploy=null;window.__cloudProgress=null;\n' +
  'var fixtureBots=' + JSON.stringify(botRecords) + ';\n' +
  'var fixtureChecks=' + JSON.stringify(checkNames) + ';\n' +
  'var fixtureChanges=' + JSON.stringify(changeNames) + ';\n' +
  'window.__cloudBridge={\n' +
  ' cloudChoices:async function(){window.__cloudCalls.push({method:"choices"});return {bots:fixtureBots,savedNode:null,jobs:[]};},\n' +
  ' cloudTunnel:async function(req){window.__cloudCalls.push({method:"tunnel",target:req.target,remotePort:req.remotePort});return {ok:true,url:"http://127.0.0.1:"+req.remotePort};},\n' +
  ' cloudReview:async function(req){window.__cloudCalls.push({method:"review",url:req.url,token:req.token});return {ok:true,id:"fixture-review",url:req.url,host:{name:"Fixture node"},bots:[fixtureBots[0]]};},\n' +
  ' cloudInspect:async function(req){window.__cloudCalls.push({method:"inspect",target:req.target});return {ok:true,id:"fixture-inspection",ready:true,facts:{existingNode:false},checks:fixtureChecks.map(function(name){return {name:name,ok:true};})};},\n' +
  ' cloudPrepare:async function(req){window.__cloudCalls.push({method:"prepare",botIds:req.botIds.slice(),copyModels:req.copyModels});return {ok:true,id:"fixture-plan",target:req.target||"fixture.invalid",hostname:"fixture-host",bots:fixtureBots.filter(function(bot){return req.botIds.includes(bot.id);}).map(function(bot){return {id:bot.id,name:bot.name,model:bot.model,harness:bot.harness};}),changes:fixtureChanges,resources:"所有 Bot 共享主机资源；实际并发取决于可用内存与任务负载",modelCredentialsCopied:req.copyModels};},\n' +
  ' cloudDeploy:async function(req){window.__cloudCalls.push({method:"deploy",planId:req.planId});return new Promise(function(resolve){window.__pendingDeploy=resolve;});},\n' +
  ' cloudCancel:async function(){window.__cloudCalls.push({method:"cancel"});var locale=window.OpenBotI18n.locale;if(window.__pendingDeploy){var resolve=window.__pendingDeploy;window.__pendingDeploy=null;resolve({ok:false,message:locale==="en"?"Deployment stopped for review. Check server status before retrying.":"部署已停止，等待核查服务器状态。重试前请先检查服务器。"});}return {ok:true,message:"已请求停止；已发生的安装保留，请重新检查服务器，不会自动重试"};},\n' +
  ' onCloudProgress:function(callback){window.__cloudProgress=callback;},\n' +
  '};window.__emitCloudProgress=function(event){if(window.__cloudProgress)window.__cloudProgress(event);};\n' +
  'window.OpenBotI18n.ready.then(function(){if(window.OpenBotI18n.locale==="en")fixtureBots=fixtureBots.map(function(bot,index){return Object.assign({},bot,{name:index===7?"Long Review Bot with a deliberately readable name 08":"Research Bot "+String(index+1).padStart(2,"0")});});window.OpenBotI18n.localize(document);window.OpenBotCloud.init({bridge:window.__cloudBridge,onAdvanced:function(){}});window.OpenBotCloud.open();});\n' +
  '</script></body></html>';
const fixturePath = path.join(tmp, 'cloud-wizard.html');
const bootstrapPath = path.join(tmp, 'hidden-electron.js');
const userdataPath = path.join(tmp, 'userdata');
fs.writeFileSync(fixturePath, fixtureHtml);
fs.writeFileSync(bootstrapPath, [
  "'use strict';",
  "const { app, BrowserWindow } = require('electron');",
  'app.setPath("userData", process.env.OPENBOT_CLOUD_UI_USERDATA);',
  'app.whenReady().then(async function(){',
  ' const win=new BrowserWindow({show:false,width:1440,height:940,backgroundColor:"#1d1d1d",webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});',
  ' await win.loadFile(process.env.OPENBOT_CLOUD_UI_FIXTURE,{query:{uiLanguage:"zh-CN"}});',
  '});',
  'app.on("window-all-closed",function(){app.quit();});'
].join('\n'));

function geometry(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('.cloud-modal').getBoundingClientRect();
    const body = document.querySelector('.cloud-body');
    return {
      viewport: { width: innerWidth, height: innerHeight },
      modal: { left: modal.left, right: modal.right, top: modal.top, bottom: modal.bottom, width: modal.width, height: modal.height },
      cloudBody: { clientWidth: body.clientWidth, scrollWidth: body.scrollWidth, clientHeight: body.clientHeight, scrollHeight: body.scrollHeight },
      colors: { modal: getComputedStyle(document.querySelector('.cloud-modal')).backgroundColor, page: getComputedStyle(document.body).backgroundColor }
    };
  });
}

async function runExistingSSHFlow(page, locale, prefix, recordScreenshots) {
  const expectedPortLabel = locale === 'en' ? 'Node service port' : '节点服务端口';
  const expectedPortError = locale === 'en' ? 'integer node service port' : '整数节点服务端口';
  await page.locator('#cloud-existing').click();
  await page.locator('#cloud-use-ssh').check();
  await page.locator('#cloud-ssh-existing').waitFor({ state: 'visible' });
  check(prefix + ' SSH selection reveals the host and node port fields while hiding the direct URL',
    await page.locator('#cloud-existing-target').isVisible() && await page.locator('#cloud-existing-remote-port').isVisible() &&
      await page.locator('#cloud-direct-address').isHidden());
  check(prefix + ' node service port label is localized and defaults to 4718',
    await page.locator('#cloud-existing-remote-port').inputValue() === '4718' &&
      (await page.locator('label[for="cloud-existing-remote-port"]').innerText()) === expectedPortLabel);

  await page.locator('#cloud-use-ssh').uncheck();
  check(prefix + ' turning SSH off hides both SSH fields and restores the direct URL field',
    await page.locator('#cloud-ssh-existing').isHidden() && await page.locator('#cloud-direct-address').isVisible());
  await page.locator('#cloud-use-ssh').check();
  check(prefix + ' turning SSH back on restores the default port field',
    await page.locator('#cloud-ssh-existing').isVisible() && await page.locator('#cloud-existing-remote-port').inputValue() === '4718');

  const sshGeometry = await geometry(page);
  check(prefix + ' SSH form remains within the viewport without horizontal overflow',
    sshGeometry.modal.left >= 0 && sshGeometry.modal.right <= sshGeometry.viewport.width &&
      sshGeometry.modal.bottom <= sshGeometry.viewport.height && sshGeometry.cloudBody.scrollWidth <= sshGeometry.cloudBody.clientWidth,
    JSON.stringify(sshGeometry));
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-ssh-form.png') });

  await page.locator('#cloud-use-ssh').focus();
  await page.keyboard.press('Tab');
  check(prefix + ' Tab reaches the SSH host field', await page.locator('#cloud-existing-target').evaluate(el => document.activeElement === el));
  await page.keyboard.press('Tab');
  check(prefix + ' Tab reaches the numeric node service port field', await page.locator('#cloud-existing-remote-port').evaluate(el => document.activeElement === el));
  await page.keyboard.press('Tab');
  check(prefix + ' Tab continues from port to the access token field', await page.locator('#cloud-access-token').evaluate(el => document.activeElement === el));

  await page.locator('#cloud-existing-target').fill('fixture-host');
  await page.locator('#cloud-access-token').fill('fixture-access-token');
  const portInput = page.locator('#cloud-existing-remote-port');
  for (const invalidValue of ['', '4718.5', '65536']) {
    await portInput.fill(invalidValue);
    await page.locator('#cloud-test-existing').click();
    await page.waitForFunction(() => document.querySelector('#cloud-status').classList.contains('error'));
    const errorText = await page.locator('#cloud-status').innerText();
    check(prefix + ' rejects ' + (invalidValue || 'an empty value') + ' with a clear integer/range error',
      errorText.includes(expectedPortError) && await page.locator('#cloud-status.error').isVisible(), errorText);
    const tunnelCount = await page.evaluate(() => window.__cloudCalls.filter(call => call.method === 'tunnel').length);
    check(prefix + ' invalid port does not request an SSH tunnel', tunnelCount === 0, 'tunnel calls: ' + tunnelCount);
    if (recordScreenshots && invalidValue === '4718.5') {
      await page.waitForFunction(() => !document.querySelector('#cloud-test-existing').disabled);
      await page.screenshot({ path: path.join(evidence, prefix + '-ssh-invalid-port.png') });
    }
    await page.waitForFunction(() => !document.querySelector('#cloud-test-existing').disabled);
  }

  await portInput.fill('4718');
  await page.locator('#cloud-test-existing').focus();
  await page.keyboard.press('Enter');
  await page.locator('[data-cloud-step="connect-review"]').waitFor({ state: 'visible' });
  const defaultState = await page.evaluate(() => ({
    tunnel: window.__cloudCalls.filter(call => call.method === 'tunnel').slice(-1)[0],
    review: window.__cloudCalls.filter(call => call.method === 'review').slice(-1)[0]
  }));
  check(prefix + ' default port reaches cloudTunnel as numeric 4718',
    defaultState.tunnel && defaultState.tunnel.target === 'fixture-host' && defaultState.tunnel.remotePort === 4718 && typeof defaultState.tunnel.remotePort === 'number',
    JSON.stringify(defaultState.tunnel));
  check(prefix + ' default tunnel URL and access token reach node review',
    defaultState.review && defaultState.review.url === 'http://127.0.0.1:4718' && defaultState.review.token === 'fixture-access-token',
    JSON.stringify(defaultState.review));
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-ssh-node-review.png') });

  await page.keyboard.press('Escape');
  check(prefix + ' Escape closes node review and restores focus to the cloud trigger',
    await page.locator('#cloud-mask').evaluate(el => el.classList.contains('hidden')) &&
      await page.locator('#btn-cloud').evaluate(el => document.activeElement === el));
  await page.evaluate(() => window.OpenBotCloud.open());
  await page.locator('[data-cloud-step="choose"]').waitFor({ state: 'visible' });
  await page.locator('#cloud-existing').click();
  await page.locator('#cloud-use-ssh').check();
  await page.locator('#cloud-access-token').fill('fixture-access-token');
  await portInput.fill('17418');
  await page.locator('#cloud-test-existing').click();
  await page.locator('[data-cloud-step="connect-review"]').waitFor({ state: 'visible' });
  const alternateState = await page.evaluate(() => ({
    tunnel: window.__cloudCalls.filter(call => call.method === 'tunnel').slice(-1)[0],
    review: window.__cloudCalls.filter(call => call.method === 'review').slice(-1)[0]
  }));
  check(prefix + ' alternate port reaches cloudTunnel as numeric 17418',
    alternateState.tunnel && alternateState.tunnel.target === 'fixture-host' && alternateState.tunnel.remotePort === 17418 && typeof alternateState.tunnel.remotePort === 'number',
    JSON.stringify(alternateState.tunnel));
  check(prefix + ' alternate tunnel URL reaches node review',
    alternateState.review && alternateState.review.url === 'http://127.0.0.1:17418' && alternateState.review.token === 'fixture-access-token',
    JSON.stringify(alternateState.review));
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.OpenBotCloud.open());
  await page.locator('[data-cloud-step="choose"]').waitFor({ state: 'visible' });
  return { sshGeometry, defaultState, alternateState };
}

async function runLocale(page, win, locale, scheme, width, height, prefix, recordScreenshots) {
  await page.goto(pathToFileURL(fixturePath).href + '?uiLanguage=' + encodeURIComponent(locale));
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
  await win.evaluate((target, size) => target.setSize(size.width, size.height), { width, height });
  await page.waitForFunction(value => window.OpenBotI18n && window.OpenBotI18n.locale === value && !document.querySelector('#cloud-mask').classList.contains('hidden'), locale);
  await page.waitForTimeout(120);
  check(prefix + ' opens the production cloud chooser in ' + locale + '/' + scheme,
    await page.locator('#cloud-title').innerText() === (locale === 'en' ? 'Connect cloud' : '连接云端'));
  check(prefix + ' chooser explains a native shared host with per-Bot desktops and profiles',
    (await page.locator('#cloud-new span').innerText()).includes(locale === 'en' ? 'without a container or VM' : '不创建容器或虚拟机'));
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-choose.png') });

  const sshState = await runExistingSSHFlow(page, locale, prefix.replace('cloud-shared-', 'cloud-existing-ssh-'), recordScreenshots);
  await page.locator('#cloud-existing').focus();
  await page.keyboard.press('Tab');
  check(prefix + ' keyboard Tab reaches the second choice',
    await page.locator('#cloud-new').evaluate(el => document.activeElement === el));
  await page.keyboard.press('Enter');
  await page.locator('[data-cloud-step="server"]').waitFor({ state: 'visible' });
  await page.locator('#cloud-server-target').fill('fixture.invalid');
  await page.locator('#cloud-check-server').focus();
  await page.keyboard.press('Enter');
  await page.locator('#cloud-deploy-options').waitFor({ state: 'visible' });
  const checkText = await page.locator('#cloud-checks').innerText();
  const expectedCheckLabels = locale === 'en'
    ? ['Debian 12+ or Ubuntu 22.04+', 'Node.js 22.19.0+ and npm installed', 'Native installation tools (apt-get, runuser, flock)', 'SSH and host services use the same network', 'At least 512 MiB of currently available memory', 'At least 10 GiB of free disk space']
    : checkNames;
  check(prefix + ' inspect shows the SSH/host network match and native-runtime admission labels', expectedCheckLabels.every(label => checkText.includes(label)));
  check(prefix + ' preflight no longer mentions Docker', !/docker|容器|镜像/i.test(checkText));
  const geometryAfterInspect = await geometry(page);
  check(prefix + ' modal remains inside the viewport without horizontal content overflow',
    geometryAfterInspect.modal.left >= 0 && geometryAfterInspect.modal.right <= width && geometryAfterInspect.cloudBody.scrollWidth <= geometryAfterInspect.cloudBody.clientWidth,
    JSON.stringify(geometryAfterInspect));
  const modalRed = Number(geometryAfterInspect.colors.modal.match(/[\d.]+/)[0]);
  check(prefix + ' renders the requested ' + scheme + ' theme from production styles', scheme === 'light' ? modalRed > 200 : modalRed < 100,
    geometryAfterInspect.colors.modal);
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-preflight.png') });

  for (const bot of botRecords) await page.locator('input[name="cloud-local-bot"][value="' + bot.id + '"]').check();
  await page.locator('#cloud-copy-models').check();
  await page.locator('#cloud-prepare').click();
  await page.locator('[data-cloud-step="deploy-review"]').waitFor({ state: 'visible' });
  const recordedCalls = await page.evaluate(() => window.__cloudCalls.slice());
  const prepared = recordedCalls.find(call => call.method === 'prepare');
  check(prefix + ' prepares the selected eight Bots and records explicit configuration-copy consent',
    prepared && prepared.botIds.length === 8 && prepared.copyModels === true);
  const reviewState = await page.evaluate(() => ({
    botCount: document.querySelectorAll('#cloud-plan-bots li').length,
    changes: document.querySelector('#cloud-plan-changes').textContent,
    resources: document.querySelector('#cloud-plan-resources').textContent,
    locale: window.OpenBotI18n.locale
  }));
  const expectedChanges = locale === 'en' ? changeEnglishNames : changeNames;
  check(prefix + ' review lists every selected Bot and the deployment plan contains shared-host details',
    reviewState.botCount === 8 && expectedChanges.every(value => reviewState.changes.includes(value)) &&
      (reviewState.resources.includes('所有 Bot 共享主机资源') || reviewState.resources.includes('All Bots share host resources')),
    JSON.stringify(reviewState));
  check(prefix + ' review has no duplicate post-plan action status', (await page.locator('#cloud-status').innerText()) === '');
  if (locale === 'en') check(prefix + ' English fixture uses English Bot names without changing user-name localization behavior',
    !/[\u3400-\u9fff]/.test(reviewState.changes) && (await page.locator('#cloud-plan-bots').innerText()).includes('Research Bot 01'));
  await page.locator('.cloud-body').evaluate(el => { el.scrollTop = 0; });
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-review.png') });
  const summary = page.locator('[data-cloud-step="deploy-review"] details summary');
  await summary.focus();
  await page.keyboard.press('Enter');
  check(prefix + ' scope and resource disclosure opens with Enter', await page.locator('[data-cloud-step="deploy-review"] details').evaluate(el => el.open));
  await page.locator('#cloud-plan-changes').scrollIntoViewIfNeeded();
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-review-scope.png') });
  await page.locator('#cloud-start-deploy').scrollIntoViewIfNeeded();
  const actionGeometry = await page.evaluate(() => {
    const action = document.querySelector('#cloud-start-deploy').getBoundingClientRect();
    const body = document.querySelector('.cloud-body').getBoundingClientRect();
    const footer = document.querySelector('.cloud-actions').getBoundingClientRect();
    return { action: { top: action.top, bottom: action.bottom, left: action.left, right: action.right }, body: { top: body.top, bottom: body.bottom }, footer: { top: footer.top } };
  });
  check(prefix + ' expanded-review primary action is fully visible after scrolling to the end',
    actionGeometry.action.top >= actionGeometry.body.top && actionGeometry.action.bottom <= actionGeometry.body.bottom && actionGeometry.action.bottom <= actionGeometry.footer.top,
    JSON.stringify(actionGeometry));
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-review-actions.png') });

  await page.locator('#cloud-start-deploy').click();
  await page.locator('[data-cloud-step="progress"]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => typeof window.__pendingDeploy === 'function');
  await page.evaluate(() => window.__emitCloudProgress({ phase: 'image' }));
  const phaseText = locale === 'en' ? 'Installing shared desktop and browser components' : '安装共享桌面与浏览器组件';
  check(prefix + ' keeps the image phase key but displays shared desktop/browser copy',
    (await page.locator('#cloud-status').innerText()).includes(phaseText));
  check(prefix + ' keeps Stop visible and actionable during deployment', await page.locator('#cloud-stop').isVisible() && await page.locator('#cloud-stop').isEnabled());
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-progress.png') });
  await page.locator('#cloud-stop').click();
  await page.waitForFunction(() => document.querySelector('#cloud-status').classList.contains('error') && !document.querySelector('#cloud-stop').checkVisibility());
  check(prefix + ' stop requests cancellation and preserves an actionable server-review failure',
    (await page.evaluate(() => window.__cloudCalls.map(call => call.method))).includes('cancel') &&
      (await page.locator('#cloud-status').innerText()).includes(locale === 'en' ? 'Deployment stopped for review' : '部署已停止'));
  check(prefix + ' stopped error retains the current in-progress heading/bar while the red review message remains visible',
    await page.locator('[data-cloud-step="progress"] h4').innerText() === (locale === 'en' ? 'Deploying node' : '正在部署节点') &&
      await page.locator('.cloud-progress').isVisible() && await page.locator('#cloud-status.error').isVisible());
  if (recordScreenshots) await page.screenshot({ path: path.join(evidence, prefix + '-stopped-error.png') });
  await page.keyboard.press('Escape');
  check(prefix + ' Escape closes the wizard and restores focus to its trigger',
    await page.locator('#cloud-mask').evaluate(el => el.classList.contains('hidden')) &&
      await page.locator('#btn-cloud').evaluate(el => document.activeElement === el));
  return { geometryAfterInspect, ssh: sshState, calls: await page.evaluate(() => window.__cloudCalls.slice()) };
}

(async () => {
  const env = { ...process.env, OPENBOT_CLOUD_UI_FIXTURE: fixturePath, OPENBOT_CLOUD_UI_USERDATA: userdataPath };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executablePath = process.env.OPENBOT_UI_ELECTRON || require('electron');
  const app = await _electron.launch({ executablePath, args: [bootstrapPath], cwd: root, env, timeout: 45000 });
  let page;
  try {
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    const errors = [];
    const unexpectedRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (!request.url().startsWith('file:')) unexpectedRequests.push(request.url()); });
    const win = await app.browserWindow(page);
    await win.evaluate(target => target.setSize(1440, 940));
    const zhDark = await runLocale(page, win, 'zh-CN', 'dark', 1440, 940, 'cloud-shared-1440-dark-zh', true);
    const enLight = await runLocale(page, win, 'en', 'light', 980, 820, 'cloud-shared-980-light-en', true);
    check('fixture makes no network requests and has no renderer exceptions', !unexpectedRequests.length && !errors.length,
      JSON.stringify({ unexpectedRequests, errors }));
    const receipt = {
      ok: true,
      fixture: 'Hidden Electron BrowserWindow rendering the exact #cloud-mask markup from renderer/index.html, production inline CSS plus renderer/openbot-macos.css, renderer/openbot-quiet-ui.css, renderer/openbot-cloud.css, renderer/openbot-dark-theme.css and renderer/openbot-cloud.js, with an in-memory controlled bridge.',
      limits: 'No full app shell, preload/main IPC, actual SSH connection, model provider, real user data or live Linux host. cloudTunnel and cloudReview return controlled fixture values. Screenshots are focused wizard fixture evidence, not full-app or live-cloud acceptance. The stopped-error screen retains the prior “Deploying node” heading/progress bar; the red status message explicitly instructs a server review before retrying.',
      thresholdInterpretation: 'The preflight lists at least 512 MiB of currently available memory and at least 10 GiB of free disk as install admission checks. Those checks do not guarantee capacity for multiple browser instances; the plan says all Bots share host resources and actual concurrency depends on available memory and task load.',
      routes: ['existing node SSH selection', 'default 4718 and alternate 17418 tunnel routing', 'empty, fractional and out-of-range port rejection before bridge call', 'inspect', 'prepare 8 Bots', 'deployment review', 'shared desktop/browser progress phase', 'stop/cancellation', 'visible error and server-review guidance', 'Tab/Enter/Escape keyboard actions'],
      uiAcceptance: {
        U01: 'Not applicable to the cloud wizard; it does not render task relationships or teammate pairs.',
        U02: 'Pass in scope: cleared the repeated post-plan status; the confirmation paragraph is the single explanation of deployment effects.',
        U03: 'Pass in scope: no button row is added; primary confirmation and Stop are clear, low-frequency Advanced remains in the footer.',
        U04: 'Not applicable to this wizard; it renders no Bot avatars or role badges. Keyboard focus remains visible.',
        U05: 'Pass: deploy confirmation is visible after scrolling expanded review to the end; Stop is visible while busy; the stopped error stays red and instructs review.',
        U06: 'Pass: one SSH node service port input appears only when SSH is selected and uses the existing cloud-field style; invalid values produce an explicit error before any tunnel call. Deployment still has one Bot-selection list and one model-copy consent checkbox.',
        U07: 'Pass in scope: the new port uses the existing vertical field rhythm without adding a card or page; the 1440x908 and 980x788 rendered SSH states fit the viewport with no horizontal overflow. At 980px the expanded review action is fully visible after scrolling to the end; intermediate scroll positions can clip content at the scroll viewport.',
        U08: 'Pass for hidden wizard fixture: exercised SSH toggle, Tab through host/port/token, Enter to check the default port, Escape/focus restoration, empty/fractional/out-of-range rejection without bridge calls, numeric 4718/17418 tunnel arguments, plus inspect, prepare, deploy, stop and failure. No full-app cases are claimed.'
      },
      matrix: { zhDark1440: zhDark.geometryAfterInspect, zhDark1440SSH: zhDark.ssh, enLight980: enLight.geometryAfterInspect, enLight980SSH: enLight.ssh },
      screenshots: fs.readdirSync(evidence).filter(name => (name.startsWith('cloud-shared-') || name.startsWith('cloud-existing-ssh-')) && name.endsWith('.png')).sort(),
      checks,
      errors,
      unexpectedRequests
    };
    fs.writeFileSync(path.join(evidence, 'cloud-shared-ui-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    fs.rmSync(path.join(evidence, 'cloud-shared-ui-failure.json'), { force: true });
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(checks.length + ' UI checks passed');
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
  try {
    fs.writeFileSync(path.join(evidence, 'cloud-shared-ui-failure.json'), JSON.stringify({ ok: false, message: error.message, stack: error.stack, checks }, null, 2) + '\n');
  } catch {}
});
