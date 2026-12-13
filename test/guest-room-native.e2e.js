'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron, chromium } = require('playwright-core');
const { Store } = require('../src/store');
const { prepareUnifiedProfile, preflightUnifiedProfileWhenReady } = require('../src/unified-workspace-profile');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { fingerprint } = require('../src/build-fingerprint');
const { gracefulClose, until } = require('./org-chart-fixtures');

const checkout = path.resolve(__dirname, '..');
const releaseApp = process.env.OPENBOT_TEST_RELEASE_APP;
if (releaseApp) assert(releaseApp.startsWith('/Volumes/SanDisk/OpenBot/build-runs/') &&
  releaseApp.endsWith('/Bot Studio.app') && fs.realpathSync(releaseApp) === releaseApp);
const evidence = process.env.OPENBOT_GUEST_ROOM_EVIDENCE;
const clean = error => String(error.stack || error).replace(/([#&](?:token|pair|invite)=)[a-zA-Z0-9_-]+/g, '$1[redacted]');
const write = (filename, data) => fs.writeFileSync(path.join(evidence, filename), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
assert(evidence && fs.realpathSync(evidence) === evidence && fs.readdirSync(evidence).length === 0);
const report = { ok: false, checks: [], rendererErrors: [], sourceStart: fingerprint(checkout).sourceSha256 };
let app, browser, authority, model;

function record(value) {
  report.checks.push(value);
  console.log('PASS ' + value);
}
function folder(name) {
  const dir = path.join(evidence, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
async function seed(data, provider) {
  const bot = { id: 'native_room_owner', name: '小栈', avatar:'orbit', color:'#075bff', model:'native-room-fixture',
    persona:'NATIVE_PERSONA_CANARY', harness:'dsh', toolsEnabled:false, containerEnabled:false,
    agent:null, channels:{}, messages:[{ id:'local-chat-message', role:'user', text:'NATIVE_PRIVATE_DAILY_CANARY', ts:Date.now() }],
    memory:{ profile:'NATIVE_MEMORY_CANARY', journal:[] }, files:[], skills:[] };
  assert.equal(new Store(data).save({ version:7, bots:[bot], activeId:bot.id, primaryBotId:bot.id, view:'chat',
    shared:{files:[],skills:[]} }).ok, true);
  write('data/config.json', { baseUrl:provider, model:'native-room-fixture', apiKey:'owned-synthetic-room-model-key' });
  write('data/ui-appearance.json', { schema:1, theme:'light', language:'zh-CN' });
  const boundary = { home:data, isBoundaryHeld:() => true };
  await prepareUnifiedProfile({ ...boundary, upgradeOwnerStores:true });
  await preflightUnifiedProfileWhenReady(boundary);
}
async function startModel() {
  const requests = [];
  const server = http.createServer((req,res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        if (!req.url.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
        const body = JSON.parse(Buffer.concat(chunks));
        requests.push({ body, auth: req.headers.authorization });
        res.writeHead(200, { 'Content-Type':'application/json' });
        res.end(JSON.stringify({ model:'native-room-fixture', choices:[{ message:{ role:'assistant', content:'小栈收到房间里的这条提问。' }, finish_reason:'stop' }] }));
      } catch (_) { res.writeHead(400); res.end(); }
    });
  });
  await new Promise((resolve,reject) => server.listen(0,'127.0.0.1',resolve).once('error',reject));
  return { url:'http://127.0.0.1:' + server.address().port + '/v1', requests,
    close:() => new Promise((resolve,reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}
async function signIn(page) {
  const call = (action,input) => page.evaluate(({ action,input }) => window.grokbot.platformAccountAction({ action,input }), { action,input });
  const start = await call('start',{ deviceName:'Native room fixture' });
  assert.equal(start.ok, true, start.code);
  await until(async () => (await call('poll',{ flowId:start.status.flow.id })).status?.connected === true, 'owner account signs in',15000);
}
function env(home, data, temp) {
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|CFFIXED_USER_HOME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY/i.test(key)));
  return { ...cleanEnv, HOME:home, USERPROFILE:home, TMPDIR:temp, PATH:'/usr/bin:/bin', OPENBOT_USERDATA:data,
    OPENBOT_ACCOUNT_URL:authority.url, OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]', OPENBOT_CODEX_HISTORY_SOURCES:'[]', OPENBOT_AGENT_HISTORY_SOURCES:'[]' };
}
async function verify() {
  const home = folder('home'), data = folder('data'), temp = folder('temp');
  model = await startModel();
  await seed(data, model.url);
  authority = await createPlatformAccountServer({ directory:path.join(evidence,'authority'), guestRooms:true, guestRoomGames:true,
    provider:{
      async beginDevice() { return { deviceCode:'native-room-fixture', userCode:'ROOM-2026', verificationUri:'https://github.com/login/device', expiresIn:900, interval:1 }; },
      async pollDevice() { return { status:'authorized', accessToken:'fixture-account-response', scopes:['read:user'], tokenType:'bearer', expiresIn:null }; },
      async identify() { return { id:'987654321', login:'native-room-owner', displayName:'房主' }; }
    } });
  app = await _electron.launch({ executablePath:releaseApp ? path.join(releaseApp, 'Contents/MacOS/Bot Studio') : require('electron'),
    args:[...(releaseApp ? [] : [checkout]),'--use-mock-keychain','--disable-features=DeclarativePerformanceObserver'],
    cwd:checkout, env:env(home,data,temp), timeout:45000 });
  const page = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'owned Electron renderer');
  if (releaseApp) {
    report.packagedPath = await app.evaluate(({ app }) => app.isPackaged && app.getAppPath());
    assert.equal(report.packagedPath, path.join(releaseApp, 'Contents/Resources/app.asar'));
  }
  page.setDefaultTimeout(18000);
  page.on('pageerror', error => report.rendererErrors.push(clean(error)));
  await page.emulateMedia({ reducedMotion:'reduce' });
  await app.evaluate(({ app: electron, BrowserWindow }, dataPath) => {
    if (electron.getPath('userData') !== dataPath) throw Error('Owner userData mismatch');
    const window = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/renderer/index.html'));
    window.setSize(1190, 840);
    window.show();
  }, data);
  await signIn(page);
  await page.locator('#btn-more').press('Enter');
  await page.locator('#btn-guest-rooms').press('Enter');
  const room = page.locator('#openbot-guest-rooms');
  await room.waitFor({ state:'visible' });
  await room.getByText('新建房间',{exact:true}).click();
  await room.getByLabel('房间名称').fill('工作间验收');
  await room.getByRole('button',{name:'创建',exact:true}).click();
  await room.getByRole('heading',{name:'工作间验收'}).waitFor();
  await room.getByRole('button',{name:'成员和邀请'}).click();
  await room.getByLabel('来宾可以连接自己的 Bot').check();
  await room.getByRole('button',{name:'生成邀请'}).click();
  const link = await room.getByLabel('游客邀请链接').inputValue();
  assert.equal(new URL(link).origin, authority.url);
  assert.match(new URL(link).hash, /^#invite=[a-f0-9-]{36}&token=[a-zA-Z0-9_-]{43}$/);
  assert.ok(await room.getByText('持链接的来宾可加入一次。',{exact:true}).isVisible());
  await page.screenshot({ path:path.join(evidence,'native-room-invite.png'), mask:[room.getByLabel('游客邀请链接')] });
  record('Native entry creates a real room and copies a scoped guest invitation');

  browser = await chromium.launch({ executablePath:process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  const context = await browser.newContext({ viewport:{ width:390,height:844 }, isMobile:true, colorScheme:'light' });
  const guest = await context.newPage();
  guest.setDefaultTimeout(18000);
  guest.on('pageerror', error => report.rendererErrors.push(clean(error)));
  report.guestHttp = [];
  guest.on('response', response => {
    const pathname = new URL(response.url()).pathname;
    if (pathname.startsWith('/v1/rooms/')) report.guestHttp.push({ pathname, status:response.status() });
  });
  await guest.goto(link,{ waitUntil:'domcontentloaded' });
  await guest.locator('#join-name').fill('访客小岚');
  await guest.locator('#join-button').click();
  try { await guest.locator('#send-form').waitFor({ state:'visible' }); }
  catch (error) {
    report.guestStatus = await guest.locator('#room-status').textContent();
    await guest.screenshot({ path:path.join(evidence,'guest-join-diagnostic.png') });
    throw error;
  }
  await room.getByRole('button',{name:'消息',exact:true}).click();
  await room.getByRole('textbox',{name:'房间消息'}).fill('桌面发出的合成问候');
  await room.getByRole('button',{name:'发送',exact:true}).click();
  await guest.locator('#room-messages').getByText('桌面发出的合成问候',{exact:true}).waitFor();
  await guest.locator('#message-draft').fill('访客网页发出的合成问候');
  await guest.locator('#send-button').click();
  await room.getByRole('log').getByText('访客网页发出的合成问候',{exact:true}).waitFor();
  record('Desktop owner and signed-out mobile guest exchange real room messages in both directions');

  await room.getByRole('button',{name:'Bot',exact:true}).click();
  await room.getByLabel('我的 Bot').selectOption('native_room_owner');
  await room.getByRole('button',{name:'连接到房间',exact:true}).click();
  await room.getByRole('textbox',{name:'问题',exact:true}).fill('请回答这一条合成房间问题。');
  await room.getByRole('button',{name:'发送给 Bot',exact:true}).click();
  await guest.locator('#room-messages').getByText('小栈收到房间里的这条提问。',{exact:true}).waitFor();
  const requests = model.requests.filter(item => JSON.stringify(item.body).includes('请回答这一条合成房间问题。'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, 'Bearer owned-synthetic-room-model-key');
  assert.ok(!requests[0].body.tools || !requests[0].body.tools.length);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /NATIVE_(?:PERSONA|MEMORY|PRIVATE_DAILY)_CANARY/);
  record('An explicitly selected local Bot sends one reply using its configured model and room-only context');
  await room.getByRole('button',{name:'消息',exact:true}).click();
  await page.screenshot({ path:path.join(evidence,'native-room-light.png') });
  await guest.screenshot({ path:path.join(evidence,'guest-room-390.png') });
  assert.deepEqual(report.rendererErrors, []);
  report.ok = true;
}

verify().catch(error => { report.error = clean(error); console.error(report.error); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  if (app) {
    try { report.close = await gracefulClose(app, evidence); } catch (error) { report.close = { error: clean(error) }; }
    if (!report.close.graceful) { report.ok = false; process.exitCode = 1; }
  }
  await Promise.allSettled([authority?.close(),model?.close()]);
  report.sourceEnd = fingerprint(checkout).sourceSha256;
  if (report.sourceEnd !== report.sourceStart) { report.ok = false; process.exitCode = 1; }
  write('acceptance.json',report);
});
