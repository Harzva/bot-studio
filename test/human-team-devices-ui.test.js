'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_UI_EVIDENCE;
const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'renderer/openbot-human-team.css'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer/openbot-human-team.js'), 'utf8');

const devices = [
  { id:'mac-local', name:'MacStudio', platform:'darwin', online:true, executor:false, execution:{ state:'controller', readyBotCount:0 } },
  { id:'nas-device', name:'NAS <script>alert(1)</script>', platform:'linux', online:true, executor:true, lastSeen:Date.now()-120000, execution:{ state:'ready', readyBotCount:1 } },
  { id:'offline-stale', name:'Harzva', platform:'linux', online:false, executor:true, lastSeen:Date.now()-3600000, execution:{ state:'ready', readyBotCount:3 } },
  { id:'executor-off', name:'MacBook', platform:'darwin', online:true, executor:false, execution:{ state:'ready', readyBotCount:2 } },
  { id:'future-state', name:'Future state', platform:'win32', online:true, executor:true, execution:{ state:'new-state', readyBotCount:9 } },
  { id:'presence-unknown', name:'Presence unknown', platform:'linux', online:null, executor:true, lastSeen:Date.now()-5000, execution:{ state:'ready', readyBotCount:2 } },
  { id:'executor-unknown', name:'Executor unknown', platform:'linux', online:true, executor:null, execution:{ state:'ready', readyBotCount:2 } },
  { id:'ready-count-missing', name:'Ready count missing', platform:'linux', online:true, executor:true, execution:{ state:'ready' } },
  { id:'ready-count-negative', name:'Ready count negative', platform:'linux', online:true, executor:true, execution:{ state:'ready', readyBotCount:-1 } },
  { id:'ready-count-zero', name:'Ready count zero', platform:'linux', online:true, executor:true, execution:{ state:'ready', readyBotCount:0 } },
  { id:'offline-valid-time', name:'Offline with valid time', platform:'linux', online:false, executor:true, lastSeen:Date.now()-90000, execution:{ state:'offline', readyBotCount:0 } },
  { id:'offline-invalid-time', name:'Offline with invalid time', platform:'linux', online:false, executor:true, lastSeen:'not-a-timestamp', execution:{ state:'offline', readyBotCount:0 } },
  { id:'offline-future-time', name:'Offline with future time', platform:'linux', online:false, executor:true, lastSeen:Date.now()+60000, execution:{ state:'offline', readyBotCount:0 } },
  { id:'revoked-device', name:'Revoked', platform:'linux', online:true, executor:true, execution:{ state:'ready', readyBotCount:1 }, revoked:true },
];

function check(results, name, condition) {
  assert.ok(condition, name);
  results.push(name);
}

async function makePage(browser, options = {}) {
  const page = await browser.newPage({ viewport:options.viewport || { width:1280, height:850 }, colorScheme:options.scheme || 'light' });
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html><html lang="' + (options.language || 'zh-CN') + '"><head><meta charset="utf-8"><style>' + css + '</style><style>' +
    ':root{--bg:#fff;--bg-panel:#fafafa;--bg-hover:#ececf0;--bg-active:#e3e7ed;--border:#d3d3d9;--border-soft:#e8e8ec;--text:#222226;--text-2:#51515a;--text-3:#686871;--accent:#0866d5;--mac-action:#0866d5;--mac-control:#fff;--mac-scrim:rgb(25 25 30 / 24%);--danger:#bd332c;--ok:#237344}' +
    '@media(prefers-color-scheme:dark){:root{--bg:#171a20;--bg-panel:#1d2128;--bg-hover:#282e38;--bg-active:#303845;--border:#373e49;--border-soft:#2b313a;--text:#e8ebef;--text-2:#b5bdc8;--text-3:#9aa3b0;--accent:#78a5ff;--mac-action:#477bd4;--mac-control:#20252d;--mac-scrim:rgb(5 6 8 / 68%);--danger:#ff8a83;--ok:#6bd695}}' +
    'body{margin:0;background:#c9c9cb;color:var(--text);font:13px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}</style></head><body><button id="opener">Settings</button></body></html>');
  await page.addScriptTag({ content:`
    window.OpenBotI18n={locale:'zh-CN',t:(zh,en)=>document.documentElement.lang==='en'?en:zh};
    window.fixture={calls:[],status:{ok:true,configured:true,signedIn:true,identityURL:'https://harzva.online',nodeURL:'https://harzva.online',user:{id:'harzva',name:'harzva'},network:{available:true,localDeviceId:'mac-local',devices:${JSON.stringify(devices)},hosts:[
      {id:'nas-host',name:'NAS',isDefault:false,connected:true,state:'ready',readyBotCount:1},
      {id:'aliyun-host',name:'aliyun-ts',isDefault:true,connected:false,state:'ready',readyBotCount:4},
      {id:'unknown-host',name:'Unknown node',isDefault:false,connected:true,state:'new-state',readyBotCount:8},
      {id:'ready-host-missing',name:'Ready count missing',isDefault:false,connected:true,state:'ready'},
      {id:'ready-host-negative',name:'Ready count negative',isDefault:false,connected:true,state:'ready',readyBotCount:-1},
      {id:'ready-host-zero',name:'Ready count zero',isDefault:false,connected:true,state:'ready',readyBotCount:0},
      {id:'unknown-connection-host',name:'Unknown connection',isDefault:false,connected:null,state:'ready',readyBotCount:1}
    ]}}};
    window.bridgeExecSubs=[];
    window.bridge={humanTeam:async(action,input)=>{fixture.calls.push({action,input:input||{}});if(action==='networkConnect'&&typeof fixture.applyConnect==='function')fixture.applyConnect();if(action==='status')return structuredClone(fixture.status);if(action==='state')return {account:fixture.status.user,teams:[],members:[],rooms:[],departments:[],transfers:[]};if(action==='authCapabilities')return {ok:true,passwordLogin:true,emailLogin:false,emailBinding:false};if(action==='ssoProviders')return {ok:true,providers:[]};if(action==='networkConnect')return {ok:true};if(action==='networkRevoke')return {ok:true};return {ok:true};},
      onNodeExecutionStatus:cb=>{window.bridgeExecSubs.push(cb);return ()=>{const at=window.bridgeExecSubs.indexOf(cb);if(at>=0)window.bridgeExecSubs.splice(at,1);};}};
  `});
  await page.addScriptTag({ path:path.join(root, 'renderer/openbot-human-team.js') });
  await page.evaluate(() => { OpenBotHumanTeam.init({ bridge, personal:true }); OpenBotHumanTeam.open({ opener:document.getElementById('opener') }); });
  await page.locator('[data-account-panel="devices"]').waitFor();
  return page;
}

test('personal devices are grouped and show independent OpenBot and execution states', async () => {
  assert.ok(output && path.isAbsolute(output), 'Set OPENBOT_UI_EVIDENCE to an owned T7 evidence folder');
  fs.mkdirSync(output, { recursive:true });
  const browser = await chromium.launch({ executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:true });
  const variants = [];
  try {
    for (const variant of [
      { name:'light-wide-zh', scheme:'light', viewport:{width:1280,height:850}, language:'zh-CN' },
      { name:'dark-narrow-zh', scheme:'dark', viewport:{width:390,height:760}, language:'zh-CN' },
      { name:'light-wide-en', scheme:'light', viewport:{width:1280,height:850}, language:'en' },
    ]) {
      const page = await makePage(browser, variant);
      const results = [];
      check(results, 'device count excludes revoked records', await page.locator('.ht-device-row[data-device-id]').count() === devices.filter(device => !device.revoked).length);
      check(results, 'current device is grouped separately', await page.locator('.ht-device-section h3').first().textContent() === (variant.language==='en'?'This device':'本机设备'));
      check(results, 'execution hosts have a separate group and are not account devices', await page.locator('.ht-host-row[data-host-id]').count() === 7 && await page.locator('.ht-device-row[data-device-id="nas-host"]').count() === 0);
      check(results, 'coordinator is shown as a configured service', (await page.locator('.ht-service-list').innerText()).includes('harzva.online'));
      check(results, 'mesh status is referred to the existing network page', (await page.locator('.ht-account-page-heading').innerText()).includes(variant.language==='en'?'network page':'设备网络页面'));
      const countText = number => variant.language==='en' ? new RegExp('\\b' + number + ' ready Bots?\\b') : new RegExp(number + ' 个 Bot');
      check(results, 'host ready snapshot is not shown when host is disconnected', (await page.locator('.ht-host-row[data-host-id="aliyun-host"]').innerText()).includes(variant.language==='en'?'Not ready for tasks':'暂不可接任务') && !countText(4).test(await page.locator('.ht-host-row[data-host-id="aliyun-host"]').innerText()));
      check(results, 'offline stale-ready device is unavailable for tasks', (await page.locator('.ht-device-row[data-device-id="offline-stale"]').innerText()).includes(variant.language==='en'?'Not ready for tasks':'暂不可接任务') && !countText(3).test(await page.locator('.ht-device-row[data-device-id="offline-stale"]').innerText()));
      check(results, 'controller with stale ready state remains controller', (await page.locator('.ht-device-row[data-device-id="executor-off"]').innerText()).includes(variant.language==='en'?'Task reception disabled':'接收任务已关闭') && !countText(2).test(await page.locator('.ht-device-row[data-device-id="executor-off"]').innerText()));
      check(results, 'unknown state is displayed as unknown', (await page.locator('.ht-device-row[data-device-id="future-state"]').innerText()).includes(variant.language==='en'?'Execution availability unknown':'执行能力未知'));
      check(results, 'unknown presence is not called offline or ready', (await page.locator('.ht-device-row[data-device-id="presence-unknown"]').innerText()).includes(variant.language==='en'?'OpenBot status unknown':'OpenBot 状态未知') && !countText(2).test(await page.locator('.ht-device-row[data-device-id="presence-unknown"]').innerText()));
      check(results, 'unknown task setting is not called controller or ready', (await page.locator('.ht-device-row[data-device-id="executor-unknown"]').innerText()).includes(variant.language==='en'?'Task reception setting unknown':'接收任务设置未知') && !countText(2).test(await page.locator('.ht-device-row[data-device-id="executor-unknown"]').innerText()));
      check(results, 'ready without a positive Bot count stays unknown', (await page.locator('.ht-device-row[data-device-id="ready-count-missing"]').innerText()).includes(variant.language==='en'?'Ready Bot count unknown':'可接任务数量未知') && !(await page.locator('.ht-device-row[data-device-id="ready-count-missing"] .ht-device-execution').evaluate(el => el.classList.contains('is-ready'))));
      check(results, 'negative ready Bot count stays unknown', (await page.locator('.ht-device-row[data-device-id="ready-count-negative"]').innerText()).includes(variant.language==='en'?'Ready Bot count unknown':'可接任务数量未知'));
      check(results, 'zero ready Bots are unavailable, not ready', (await page.locator('.ht-device-row[data-device-id="ready-count-zero"]').innerText()).includes(variant.language==='en'?'No Bot is ready for tasks':'暂无可接任务的 Bot'));
      check(results, 'valid lastSeen appears only on an offline device', (await page.locator('.ht-device-row[data-device-id="offline-valid-time"]').innerText()).includes(variant.language==='en'?'Last connected:':'上次连接：') && !(await page.locator('.ht-device-row[data-device-id="nas-device"]').innerText()).includes(variant.language==='en'?'Last connected:':'上次连接：'));
      check(results, 'invalid and future lastSeen values stay unknown', (await page.locator('.ht-device-row[data-device-id="offline-invalid-time"]').innerText()).includes(variant.language==='en'?'Last connection time unknown':'上次连接时间未知') && !(await page.locator('.ht-device-row[data-device-id="offline-invalid-time"]').innerText()).includes('not-a-timestamp') && (await page.locator('.ht-device-row[data-device-id="offline-future-time"]').innerText()).includes(variant.language==='en'?'Last connection time unknown':'上次连接时间未知'));
      check(results, 'host ready without positive Bot count stays unknown', (await page.locator('.ht-host-row[data-host-id="ready-host-missing"]').innerText()).includes(variant.language==='en'?'Execution availability unknown':'可执行状态未知') && (await page.locator('.ht-host-row[data-host-id="ready-host-negative"]').innerText()).includes(variant.language==='en'?'Execution availability unknown':'可执行状态未知'));
      check(results, 'zero ready host Bots are unavailable', (await page.locator('.ht-host-row[data-host-id="ready-host-zero"]').innerText()).includes(variant.language==='en'?'No Bot is ready for tasks':'暂无可接任务的 Bot'));
      check(results, 'unknown host connection remains unknown', (await page.locator('.ht-host-row[data-host-id="unknown-connection-host"]').innerText()).includes(variant.language==='en'?'Execution host status unknown':'执行主机状态未知') && !(await page.locator('.ht-host-row[data-host-id="unknown-connection-host"]').innerText()).includes(variant.language==='en'?'ready Bot':'可接任务'));
      check(results, 'remote connect action remains available', await page.locator('[data-action="connect-device"][data-device-id="nas-device"]').count() === 1);
      check(results, 'current device has no revoke action', await page.locator('[data-action="revoke-device"][data-device-id="mac-local"]').count() === 0);
      check(results, 'untrusted device label is escaped', await page.locator('.ht-device-row[data-device-id="nas-device"] script').count() === 0 && (await page.locator('.ht-device-row[data-device-id="nas-device"]').innerText()).includes('<script>'));
      check(results, 'narrow and wide layouts have no horizontal overflow', await page.locator('#human-team-dialog .ht-content').evaluate(el => el.scrollWidth <= el.clientWidth));
      await page.screenshot({ path:path.join(output, variant.name + '.png'), fullPage:false });
      if (variant.name === 'light-wide-zh') {
        await page.locator('#human-team-dialog .ht-content').evaluate(el => { el.scrollTop=el.scrollHeight; });
        await page.screenshot({ path:path.join(output, 'light-wide-zh-bottom.png'), fullPage:false });
        await page.locator('#human-team-dialog .ht-content').evaluate(el => { el.scrollTop=0; });
      }
      await page.locator('[data-action="connect-device"][data-device-id="nas-device"]').click();
      await page.waitForFunction(() => fixture.calls.some(call => call.action === 'networkConnect' && call.input.deviceId === 'nas-device'));
      check(results, 'connect action still dispatches for the selected device', true);
      await page.locator('[data-device-id="nas-device"] .ht-device-more > summary').click();
      check(results, 'revoke remains behind the device details menu', await page.locator('[data-action="revoke-device"][data-device-id="nas-device"]').isVisible());
      await page.locator('[data-action="revoke-device"][data-device-id="nas-device"]').click();
      check(results, 'revoke asks for the existing second confirmation', (await page.locator('[data-action="confirm-revoke-device"][data-device-id="nas-device"]').count()) === 1 && !(await page.evaluate(() => fixture.calls.some(call => call.action === 'networkRevoke'))));
      await page.locator('[data-action="confirm-revoke-device"][data-device-id="nas-device"]').click();
      await page.waitForFunction(() => fixture.calls.some(call => call.action === 'networkRevoke' && call.input.deviceId === 'nas-device'));
      variants.push({ name:variant.name, checks:results });
      await page.close();
    }
    const settingsEntry = html.includes('id="set-my-devices"') && html.includes('data-setting="我的设备"') && html.includes("$('#set-my-devices').addEventListener('click'");
    check(variants[0].checks, 'Settings → Sync exposes and opens My devices', settingsEntry);
    const files = ['renderer/index.html','renderer/openbot-human-team.js','renderer/openbot-human-team.css','test/human-team-devices-ui.test.js'];
    const receipt = { ok:true, scope:'isolated personal-device renderer fixture; no formal App, login service, or production host accessed', variants, errors:[], files:Object.fromEntries(files.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')])) };
    fs.writeFileSync(path.join(output,'result.json'), JSON.stringify(receipt,null,2)+'\n');
    assert.equal(settingsEntry, true);
    console.log(JSON.stringify(receipt));
  } finally { await browser.close(); }
});

test('device readiness follows connect and pool status pushes without a manual refresh or a new poll', async () => {
  assert.ok(output && path.isAbsolute(output), 'Set OPENBOT_UI_EVIDENCE to an owned T7 evidence folder');
  fs.mkdirSync(output, { recursive:true });
  const browser = await chromium.launch({ executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:true });
  const results = [];
  try {
    const page = await makePage(browser, { scheme:'light', viewport:{width:1280,height:850}, language:'zh-CN' });
    const countText = number => new RegExp(number + ' 个 Bot');
    const rowText = () => page.locator('.ht-device-row[data-device-id="nas-device"]').innerText();
    const statusCalls = () => page.evaluate(() => fixture.calls.filter(call => call.action === 'status').length);
    // Start from the honest pre-connect projection: an online executor whose
    // host has no connected execution session yet.
    await page.evaluate(() => {
      const device = fixture.status.network.devices.find(item => item.id === 'nas-device');
      device.execution = { state:'unconnected', readyBotCount:0 };
      const host = fixture.status.network.hosts.find(item => item.id === 'nas-host');
      host.connected = false; host.state = 'unconnected'; host.readyBotCount = 0;
    });
    await page.evaluate(() => OpenBotHumanTeam.refresh());
    await page.waitForFunction(() => fixture.calls.filter(call => call.action === 'status').length >= 2);
    check(results, 'pre-connect row shows no ready Bot', !(countText(1)).test(await rowText()) && (await rowText()).includes('执行端未连接'));
    const callsBeforeConnect = await statusCalls();

    // Connecting completes in the main process before the receipt returns, so
    // the follow-up status read must refresh the row on its own — no manual
    // refresh click and no wait for the periodic poll.
    await page.evaluate(() => {
      fixture.applyConnect = () => {
        const device = fixture.status.network.devices.find(item => item.id === 'nas-device');
        device.execution = { state:'ready', readyBotCount:1 };
        const host = fixture.status.network.hosts.find(item => item.id === 'nas-host');
        host.connected = true; host.state = 'ready'; host.readyBotCount = 1;
      };
    });
    await page.locator('[data-action="connect-device"][data-device-id="nas-device"]').click();
    await page.waitForFunction(() => fixture.calls.some(call => call.action === 'networkConnect' && call.input.deviceId === 'nas-device'));
    await page.waitForFunction(() => fixture.calls.filter(call => call.action === 'status').length >= 3);
    check(results, 'connect receipt is followed by its own status read', (await statusCalls()) > callsBeforeConnect);
    await page.waitForFunction(() => /1 个 Bot/.test(document.querySelector('.ht-device-row[data-device-id="nas-device"]').innerText));
    check(results, 'ready Bot count appears right after connect without manual refresh', (countText(1)).test(await rowText()));
    await page.screenshot({ path:path.join(output, 'connect-auto-refresh-zh.png'), fullPage:false });

    // The execution pool already broadcasts node status changes; the devices
    // panel must follow that existing push instead of polling on its own.
    const callsBeforePush = await statusCalls();
    await page.evaluate(() => {
      const device = fixture.status.network.devices.find(item => item.id === 'nas-device');
      device.execution = { state:'unconnected', readyBotCount:0 };
      const host = fixture.status.network.hosts.find(item => item.id === 'nas-host');
      host.connected = false; host.state = 'unconnected'; host.readyBotCount = 0;
      window.bridgeExecSubs.forEach(cb => cb({ epoch: 2 }));
    });
    await page.waitForFunction(() => fixture.calls.filter(call => call.action === 'status').length >= 4, null, { timeout: 4000 });
    check(results, 'pool status push triggers one coalesced status read', (await statusCalls()) === callsBeforePush + 1);
    await page.waitForFunction(() => document.querySelector('.ht-device-row[data-device-id="nas-device"]').innerText.includes('执行端未连接'));
    check(results, 'row drops the ready count after the disconnect push', !(countText(1)).test(await rowText()));

    // No push-driven reads while the panel is closed: the subscription stays
    // passive so closing the dialog does not keep issuing status calls.
    await page.evaluate(() => OpenBotHumanTeam.close());
    const callsBeforeClose = await statusCalls();
    await page.evaluate(() => { window.bridgeExecSubs.forEach(cb => cb({ epoch: 3 })); });
    await page.waitForTimeout(1000);
    check(results, 'closed panel ignores pool status pushes', (await statusCalls()) === callsBeforeClose);
    const files = ['renderer/openbot-human-team.js','test/human-team-devices-ui.test.js'];
    const receipt = { ok:true, scope:'isolated personal-device renderer fixture; no formal App, login service, or production host accessed', checks:results,
      files:Object.fromEntries(files.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')])) };
    fs.writeFileSync(path.join(output,'auto-refresh-result.json'), JSON.stringify(receipt,null,2)+'\n');
    await page.close();
    console.log(JSON.stringify(receipt));
  } finally { await browser.close(); }
});
