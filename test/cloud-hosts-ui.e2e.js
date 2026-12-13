'use strict';

// Hidden Electron fixture over the production renderer. The bridge contains
// only controlled hosts/Bots; no SSH, external network, user profile or live
// node is accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { revealInspector } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_CLOUD_HOSTS_UI_EVIDENCE || path.resolve(root, '../../research/cloud-shared-desktops-20261025/ui'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cloud-hosts-ui-'));
const preloadPath = path.join(tmp, 'fixture-preload.js');
const bootstrapPath = path.join(tmp, 'hidden-electron.js');
const userdataPath = path.join(tmp, 'userdata');
const checkNames = [];
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? ': ' + detail : ''));
  checkNames.push({ name, ok: true, ...(detail ? { detail } : {}) });
  console.log('PASS | ' + name);
}

const bridgeMethodNames = [...new Set([...fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8')
  .matchAll(/\b(?:bridge|window\.grokbot|grokbot)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)].map(match => match[1]))];
const fixtureState = {
  version: 7, activeId: 'host_worker_a', primaryBotId: 'host_worker_a', configOpen: false,
  view: 'chat', orgMinimal: false, botMode: 'all', activeSpaceId: '', showProgress: true,
  showToolDetails: false, showBotInteractions: true, shared: { files: [], skills: [] },
  bots: [
    { id: 'host_worker_a', name: 'Owned Worker A', avatar: 'orbit', color: '#5b8cff', model: 'grok-4',
      temperature: 0.7, toolsEnabled: true, executionLocation: 'local', settingsRevision: 4,
      persona: '', messages: [{ role: 'bot', text: 'Preserved chat history fixture' }], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } },
    { id: 'host_worker_b', name: 'Owned Worker B', avatar: 'sprout', color: '#22c55e', model: 'grok-4',
      temperature: 0.7, toolsEnabled: true, executionLocation: 'node', nodeHostId: 'host-b', settingsRevision: 7,
      persona: '', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }
  ]
};
const fixtureHosts = [
  { id: 'node-a', hostId: 'host-a', name: 'Owned host A', url: 'https://host-a.fixture.invalid', hasToken: true, tokenMasked: '••••a' },
  { id: 'node-b', hostId: 'host-b', name: 'Owned host B', url: 'https://host-b.fixture.invalid', hasToken: true, tokenMasked: '••••b' }
];

const preloadSource = `
'use strict';
const { contextBridge } = require('electron');
const clone = value => JSON.parse(JSON.stringify(value));
let state = ${JSON.stringify(fixtureState)};
let hosts = ${JSON.stringify(fixtureHosts)};
let defaultNodeId = 'node-a';
let bindError = '';
let connectFailureHost = '';
const calls = [];
const connected = { 'node-a': true, 'node-b': false };
const epochs = { 'node-a': 91, 'node-b': 2 };
const botRows = {
  'node-a': [
    { id: 'host_worker_a', available: true, toolsEnabled: true },
    { id: 'host_worker_b', available: true, toolsEnabled: true }
  ],
  'node-b': [
    { id: 'host_worker_a', available: true, toolsEnabled: true },
    { id: 'host_worker_b', available: true, toolsEnabled: true }
  ]
};
function nodeView(id) {
  const selected = hosts.find(node => node.id === (id || defaultNodeId)) || { id: '', hostId: '', name: '', url: '', hasToken: false, tokenMasked: '' };
  return { ...clone(selected), defaultNodeId, nodes: clone(hosts), vaultDir: '/fixture/shared', device: 'fixture' };
}
function statusFor(id) {
  const node = hosts.find(item => item.id === id);
  const hostId = node && node.hostId || '';
  return { id, nodeId: id, name: node && node.name || id, hostId, url: node && node.url || '', ok: true,
    available: true, connected: !!connected[id], epoch: epochs[id],
    host: connected[id] ? { id: hostId, name: node.name, platform: 'linux' } : null,
    sessionId: connected[id] ? 'fixture-session-' + id : '', appVersion: '1.2.3',
    runtime: { appVersion: '1.2.3', runtimeId: 'fixture-runtime-' + id, build: { status: 'source-snapshot' }, primaryStatus: 'unreported' },
    bots: connected[id] ? clone(botRows[id]) : [], screenDrivers: [],
    message: connected[id] ? 'Execution session connected' : 'Execution session not connected' };
}
function poolStatus() {
  const nodes = hosts.map(node => statusFor(node.id));
  const selected = nodes.find(node => node.id === defaultNodeId) || null;
  return { ...(selected || { ok: true, connected: false, epoch: 0, host: null, bots: [], screenDrivers: [], message: 'No saved hosts' }),
    defaultNodeId, defaultHostId: selected && selected.hostId || '', nodes, anyConnected: nodes.some(node => node.connected) };
}
const listeners = {};
const handlers = {
  loadState: () => clone(state),
  saveState: snapshot => { state = clone(snapshot); calls.push({ method: 'saveState' }); return { ok: true }; },
  getConfig: () => ({ hasKey: false, apiKeyMasked: '', source: 'none', profiles: [], activeProfileId: '',
    baseUrl: 'https://api.fixture.invalid/v1', summaryModel: 'fixture' }),
  info: () => ({ appVersion: '1.2.3', executionHost: { id: 'local-fixture', name: 'Fixture Mac' },
    runtime: { appVersion: '1.2.3', runtimeId: 'fixture-local-runtime', platform: 'darwin', build: { status: 'source-snapshot' } } }),
  nodeGet: id => { calls.push({ method: 'nodeGet', nodeId: id || '' }); return nodeView(id); },
  nodeDefault: id => {
    calls.push({ method: 'nodeDefault', nodeId: id });
    if (!hosts.some(node => node.id === id)) return { ok: false, message: 'Fixture host not found' };
    defaultNodeId = id; return { ok: true, ...nodeView(id) };
  },
  nodeSet: patch => {
    calls.push({ method: 'nodeSet', patch: clone(patch) });
    let node = hosts.find(item => item.id === patch.id);
    if (!node) { node = { id: 'node-c', hostId: '', name: 'Owned host C', url: '', hasToken: false, tokenMasked: '' }; hosts.push(node); }
    if (typeof patch.url === 'string') node.url = patch.url;
    if (typeof patch.token === 'string' && patch.token) { node.hasToken = true; node.tokenMasked = '••••c'; }
    if (!defaultNodeId) defaultNodeId = node.id;
    return { ok: true, nodeId: node.id, ...nodeView(node.id) };
  },
  nodeTest: request => { calls.push({ method: 'nodeTest', request: clone(request) }); return { ok: true, name: request.nodeId === 'node-b' ? 'Owned host B' : 'Owned host A', bots: 2, channels: [], vault: { files: 0 } }; },
  nodeExecutionStatus: () => poolStatus(),
  nodeExecutionConnect: id => {
    calls.push({ method: 'nodeExecutionConnect', nodeId: id });
    if (connectFailureHost === id) return Promise.reject(new Error('Fixture refused host B connection.'));
    connected[id] = true;
    const pool = poolStatus(); return { ...pool, selectedNodeId: id, selectedStatus: statusFor(id) };
  },
  nodeExecutionDisconnect: id => { calls.push({ method: 'nodeExecutionDisconnect', nodeId: id }); connected[id] = false; return poolStatus(); },
  nodeBindBot: request => {
    calls.push({ method: 'nodeBindBot', request: clone(request) });
    if (bindError) return { ok: false, message: bindError };
    const bot = state.bots.find(item => item.id === request.botId);
    if (!bot || (bot.settingsRevision || 0) !== request.expectedRevision) return { ok: false, message: 'Bot settings changed; reload and retry.' };
    if (request.executionLocation === 'local') {
      if (Object.hasOwn(request, 'hostId')) return { ok: false, message: 'Local binding must not include hostId.' };
      bot.executionLocation = 'local';
    } else {
      if (typeof request.hostId !== 'string' || Object.hasOwn(request, 'executionLocation')) return { ok: false, message: 'Cloud binding requires only an explicit hostId.' };
      bot.executionLocation = 'node'; bot.nodeHostId = request.hostId;
    }
    bot.settingsRevision++;
    return { ok: true, state: clone(state) };
  },
  nodePushFleet: id => { calls.push({ method: 'nodePushFleet', nodeId: id || '' }); return { ok: true, report: { added: [], replaced: [], renamed: [], skipped: [], totalBots: 2 } }; },
  nodePullFleet: id => { calls.push({ method: 'nodePullFleet', nodeId: id || '' }); return { ok: true, state: clone(state), report: { added: [], replaced: [], renamed: [], skipped: [], totalBots: 2 } }; },
  cloudChoices: () => ({ ok: true, bots: clone(state.bots), savedNode: nodeView(), jobs: [] }),
  tailscaleStatus: () => ({ ok: false, running: false }),
  vaultInfo: () => ({ ok: true, dir: '/fixture/shared', files: [] }),
  nodeVaultList: () => ({ ok: true, files: [] }),
  listTasks: () => ({ ok: true, tasks: [] }),
  listAgents: () => ({ ok: true, agents: [] }),
  listCreationExecutors: () => ({ ok: true, executors: [] }),
  officeAvailability: () => ({ ok: true, bots: [] }),
  channelStatus: () => ({}),
  getChannelAccess: () => ({}),
  computerCapabilities: () => ({ ok: true, capabilities: [] }),
  desktopCompanionStatus: () => ({ ok: true, enabled: false }),
  runtimeHealth: () => ({ ok: true, status: 'unknown' }),
  checkRuntimeHealth: () => ({ ok: true, status: 'unknown' }),
  onNodeExecutionStatus: callback => { listeners.nodeExecution = callback; return () => { delete listeners.nodeExecution; }; }
};
const methods = ${JSON.stringify(bridgeMethodNames)};
const bridge = {};
for (const name of methods) {
  if (name.startsWith('on')) {
    bridge[name] = callback => { listeners[name] = callback; return () => { delete listeners[name]; }; };
  } else {
    bridge[name] = (...args) => {
      const handler = handlers[name];
      if (handler) return Promise.resolve(handler(...args));
      return Promise.resolve({ ok: true });
    };
  }
}
contextBridge.exposeInMainWorld('grokbot', bridge);
contextBridge.exposeInMainWorld('cloudHostsFixture', {
  calls: () => clone(calls),
  state: () => clone(state),
  setBindError: value => { bindError = String(value || ''); },
  setConnectFailureHost: value => { connectFailureHost = String(value || ''); }
});
`;
fs.writeFileSync(preloadPath, preloadSource);
fs.writeFileSync(bootstrapPath, [
  "'use strict';",
  "const { app, BrowserWindow } = require('electron');",
  'app.setPath("userData", process.env.OPENBOT_CLOUD_HOSTS_UI_USERDATA);',
  'app.whenReady().then(async function(){',
  ' const win=new BrowserWindow({show:false,width:1440,height:940,backgroundColor:"#1d1d1d",webPreferences:{preload:process.env.OPENBOT_CLOUD_HOSTS_UI_PRELOAD,contextIsolation:true,nodeIntegration:false,sandbox:true}});',
  ' await win.loadFile(process.env.OPENBOT_CLOUD_HOSTS_UI_RENDERER,{query:{uiLanguage:"zh-CN"}});',
  '});',
  'app.on("window-all-closed",function(){app.quit();});'
].join('\n'));

(async () => {
  fs.mkdirSync(evidence, { recursive: true });
  const env = { ...process.env,
    OPENBOT_CLOUD_HOSTS_UI_USERDATA: userdataPath,
    OPENBOT_CLOUD_HOSTS_UI_PRELOAD: preloadPath,
    OPENBOT_CLOUD_HOSTS_UI_RENDERER: path.join(root, 'renderer/index.html') };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const app = await _electron.launch({ executablePath: require('electron'), args: [bootstrapPath], cwd: root, env, timeout: 45000 });
  let page;
  try {
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    const errors = [], unexpectedRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (!request.url().startsWith('file:')) unexpectedRequests.push(request.url()); });
    const win = await app.browserWindow(page);
    await win.evaluate(target => target.setSize(1440, 940));
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    if (!await page.locator('#cfg-name').isVisible()) {
      await page.locator('#btn-more').click();
      await page.locator('#toggle-config').click();
    }
    await revealInspector(page, '#cfg-execution-location');
    await page.locator('#cfg-execution-location').waitFor();
    await page.waitForFunction(() => document.querySelector('#cfg-execution-location option[value="host:host-a"]'));
    const initialOptions = await page.locator('#cfg-execution-location').locator('option').allTextContents();
    check('Bot setting offers local, default and each saved host', initialOptions.some(text => text.includes('本机 Mac')) &&
      initialOptions.some(text => text.includes('默认主机 · Owned host A')) && initialOptions.some(text => text.includes('Owned host B')),
      JSON.stringify(initialOptions));
    await page.locator('#cfg-execution-location').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'cloud-hosts-bot-location-dark-zh.png') });
    await (await app.browserWindow(page)).evaluate(target => target.setSize(980, 820));
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await page.goto('file://' + path.join(root, 'renderer/index.html') + '?uiLanguage=en');
    await page.locator('#chat-input').waitFor();
    await revealInspector(page, '#cfg-execution-location');
    await page.locator('#cfg-execution-location').scrollIntoViewIfNeeded();
    const compactLocationBounds = await page.locator('#cfg-execution-location').evaluate(element => {
      const box=element.getBoundingClientRect(), panel=document.querySelector('#config-panel').getBoundingClientRect();
      return { width:innerWidth, bodyScrollWidth:document.body.scrollWidth, left:box.left, right:box.right, panelLeft:panel.left, panelRight:panel.right };
    });
    check('English execution-location control remains within the 980 px window', compactLocationBounds.bodyScrollWidth <= compactLocationBounds.width + 1 &&
      compactLocationBounds.left >= compactLocationBounds.panelLeft - 1 && compactLocationBounds.right <= compactLocationBounds.panelRight + 1,
      JSON.stringify(compactLocationBounds));
    await page.screenshot({ path: path.join(evidence, 'cloud-hosts-bot-location-light-en-980.png') });
    await (await app.browserWindow(page)).evaluate(target => target.setSize(1440, 940));
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto('file://' + path.join(root, 'renderer/index.html') + '?uiLanguage=zh-CN');
    await page.locator('#chat-input').waitFor();
    await revealInspector(page, '#cfg-execution-location');
    await page.locator('#cfg-execution-location').scrollIntoViewIfNeeded();

    await page.locator('#cfg-execution-location').selectOption('node');
    await page.waitForFunction(() => window.cloudHostsFixture.calls().some(call => call.method === 'nodeBindBot'));
    let state = await page.evaluate(() => window.cloudHostsFixture.state());
    let botA = state.bots.find(bot => bot.id === 'host_worker_a');
    let bindCall = (await page.evaluate(() => window.cloudHostsFixture.calls())).filter(call => call.method === 'nodeBindBot').at(-1);
    check('default Bot binding passes empty hostId with the current settings revision', bindCall.request.botId === 'host_worker_a' &&
      bindCall.request.hostId === '' && bindCall.request.expectedRevision === 4 && botA.executionLocation === 'node' && botA.nodeHostId === '');

    await page.locator('#btn-settings').click();
    await page.locator('#set-tab-data').click();
    await page.locator('#set-node').click();
    await page.locator('#node-mask').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#node-select option[value="node-b"]'));
    await page.locator('#node-select').selectOption('node-b');
    await page.locator('#node-execution-connect').waitFor({ state: 'visible' });
    await page.evaluate(() => window.cloudHostsFixture.setConnectFailureHost('node-b'));
    await page.locator('#node-execution-connect').click();
    await page.waitForFunction(() => document.querySelector('#node-execution-status').textContent.includes('Fixture refused host B connection'));
    const failedHostLabels = await page.locator('#node-select option').allTextContents();
    check('host B connect failure stays scoped while host A remains visibly connected',
      (await page.locator('#node-execution-status').innerText()).includes('Fixture refused host B connection') &&
      failedHostLabels.some(text => text.includes('Owned host A') && text.includes('已连接')) &&
      failedHostLabels.some(text => text.includes('Owned host B') && text.includes('未连接')),
      JSON.stringify(failedHostLabels));
    await page.evaluate(() => window.cloudHostsFixture.setConnectFailureHost(''));
    await page.locator('#node-execution-connect').click();
    await page.waitForFunction(() => document.querySelector('#node-execution-status').textContent.includes('Owned host B'));
    check('selected host B connects with its lower epoch instead of being rejected by host A epoch',
      (await page.locator('#node-execution-status').innerText()).includes('Owned host B') &&
      (await page.evaluate(() => window.cloudHostsFixture.calls())).some(call => call.method === 'nodeExecutionConnect' && call.nodeId === 'node-b'));
    await page.locator('#node-test').click();
    await page.waitForFunction(() => window.cloudHostsFixture.calls().some(call => call.method === 'nodeTest'));
    const testCall = (await page.evaluate(() => window.cloudHostsFixture.calls())).filter(call => call.method === 'nodeTest').at(-1);
    check('test connection is scoped to the selected saved host', testCall.request.nodeId === 'node-b');

    await page.locator('#node-make-default').click();
    await page.waitForFunction(() => window.cloudHostsFixture.state().bots.find(bot => bot.id === 'host_worker_b').nodeHostId === 'host-b');
    await page.waitForFunction(() => window.cloudHostsFixture.calls().some(call => call.method === 'nodeDefault' && call.nodeId === 'node-b'));
    state = await page.evaluate(() => window.cloudHostsFixture.state());
    check('changing the default leaves a Bot pinned to host B unchanged', state.bots.find(bot => bot.id === 'host_worker_a').nodeHostId === '' &&
      state.bots.find(bot => bot.id === 'host_worker_b').nodeHostId === 'host-b');
    await page.waitForFunction(() => !document.querySelector('#toast').classList.contains('show'));
    await page.screenshot({ path: path.join(evidence, 'cloud-hosts-node-dialog-dark-zh.png') });

    await page.locator('#node-add-host').click();
    await page.locator('#cloud-mask').waitFor({ state: 'visible' });
    check('Add host opens the existing cloud wizard', await page.locator('#cloud-title').innerText() === '连接云端' &&
      await page.locator('[data-cloud-step="choose"]').isVisible());
    await page.locator('#cloud-close').click();
    await page.locator('#node-close').click();

    await page.locator('#cfg-execution-location').selectOption('host:host-a');
    await page.waitForFunction(() => window.cloudHostsFixture.calls().some(call => call.method === 'nodeBindBot' && call.request.hostId === 'host-a'));
    state = await page.evaluate(() => window.cloudHostsFixture.state());
    check('explicit Bot host binding stores the selected host ID', state.bots.find(bot => bot.id === 'host_worker_a').nodeHostId === 'host-a');

    await page.evaluate(() => window.cloudHostsFixture.setBindError('Fixture requires pending tasks to finish first.'));
    await page.locator('#cfg-execution-location').selectOption('node');
    await page.waitForFunction(() => document.querySelector('#cfg-execution-location-note').textContent.includes('Fixture requires pending tasks'));
    check('binding rejection stays visible and does not replace the saved host selection',
      await page.locator('#cfg-execution-location').inputValue() === 'host:host-a' &&
      (await page.locator('#cfg-execution-location-note').getAttribute('class')).includes('error'));
    await page.evaluate(() => window.cloudHostsFixture.setBindError(''));
    state = await page.evaluate(() => window.cloudHostsFixture.state());
    botA = state.bots.find(bot => bot.id === 'host_worker_a');
    const localRevision = botA.settingsRevision;
    const messagesBeforeLocalBind = botA.messages.slice();
    await page.locator('#cfg-execution-location').selectOption('local');
    await page.waitForFunction(() => window.cloudHostsFixture.calls().some(call => call.method === 'nodeBindBot' && call.request.executionLocation === 'local'));
    await page.waitForFunction(() => window.cloudHostsFixture.state().bots.find(bot => bot.id === 'host_worker_a').executionLocation === 'local');
    state = await page.evaluate(() => window.cloudHostsFixture.state()); botA = state.bots.find(bot => bot.id === 'host_worker_a');
    const localBindCall = (await page.evaluate(() => window.cloudHostsFixture.calls())).filter(call => call.method === 'nodeBindBot').at(-1);
    check('Node-to-local uses an explicit local bind without hostId and applies the returned state',
      JSON.stringify(localBindCall.request) === JSON.stringify({ botId: 'host_worker_a', expectedRevision: localRevision, executionLocation: 'local' }) &&
      botA.executionLocation === 'local' && botA.nodeHostId === 'host-a' && JSON.stringify(botA.messages) === JSON.stringify(messagesBeforeLocalBind),
      JSON.stringify({ request: localBindCall.request, executionLocation: botA.executionLocation, nodeHostId: botA.nodeHostId }));

    check('hidden fixture makes no network requests or renderer exceptions', unexpectedRequests.length === 0 && errors.length === 0,
      JSON.stringify({ unexpectedRequests, errors }));
    const receipt = {
      ok: true,
      fixture: 'Hidden Electron BrowserWindow loading the production renderer/index.html with an isolated in-memory bridge and two controlled hosts/Bots.',
      limits: 'No external network, SSH, live node, user profile, visible window or App runtime. Bridge responses are fixtures; backend IPC authorization and live node availability are not claimed here.',
      contracts: ['nodeGet(nodeId)', 'nodeDefault(nodeId)', 'nodeTest({nodeId,...})', 'nodeExecutionConnect/Disconnect(nodeId)',
        'nodeBindBot({botId,hostId,expectedRevision}) for cloud and nodeBindBot({botId,expectedRevision,executionLocation:"local"}) for local'],
      checks: checkNames,
      sourceFiles: Object.fromEntries(['renderer/index.html', 'test/cloud-hosts-ui.e2e.js'].map(file => {
        const crypto = require('node:crypto');
        return [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')];
      })),
      screenshots: ['cloud-hosts-bot-location-dark-zh.png', 'cloud-hosts-node-dialog-dark-zh.png'],
      unexpectedRequests, errors
    };
    fs.writeFileSync(path.join(evidence, 'cloud-hosts-ui-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(checkNames.length + ' cloud-host UI checks passed');
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
  try {
    const base=path.join(evidence,'cloud-hosts-ui-failure.json');let destination=base,index=1;
    while(fs.existsSync(destination)){destination=path.join(evidence,'cloud-hosts-ui-failure-'+index+'.json');index++;}
    fs.writeFileSync(destination,JSON.stringify({ ok:false,message:error.message,stack:error.stack,checks:checkNames },null,2)+'\n');
  } catch {}
});
