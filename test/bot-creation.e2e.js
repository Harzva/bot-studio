#!/usr/bin/env node
'use strict';

// Real renderer, preload, creation IPC, storage and ACP runtime. Only owned
// provider executables are fixtures; no installed App or real login HOME.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');

const root = path.resolve(__dirname, '..');

// Only the frozen unified candidate is added here; canonical authorization is unchanged.
const unifiedEvidenceRoot = path.resolve(root, '..', 'native-mainline-evidence', '20261021-unified-workspace');
const unifiedCandidate = path.join(unifiedEvidenceRoot, 'package/frozen11/output/OpenBot-darwin-arm64/OpenBot.app');
function validateUnifiedCandidate(candidate, evidenceOutput) {
  if (candidate !== unifiedCandidate) return false;
  const regular = (file, directory) => {
    const stat = fs.lstatSync(file);
    assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file, 'candidate paths cannot follow symlinks');
    assert(directory ? stat.isDirectory() : stat.isFile(), 'candidate path type');
  };
  regular(candidate, true);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  regular(archive, false); regular(executable, false); fs.accessSync(executable, fs.constants.X_OK);
  assert(evidenceOutput.startsWith(unifiedEvidenceRoot + path.sep), 'candidate output must stay in unified evidence');
  const asar = require('@electron/asar'), crypto = require('node:crypto');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  const source = fingerprint(root);
  assert.equal(build.sourceSha256, source.sourceSha256); assert.equal(build.version, require('../package.json').version);
  assert.equal(pkg.version, build.version);
  // Match release-check: packager removes only these development metadata keys
  // and the root lockfile; bind their original input bytes through build.files.
  assert.deepEqual(build.files, source.files, 'candidate original source inputs');
  const normalizePackage = value => {
    const normalized = { ...value };
    for (const key of ['private', 'scripts', 'devDependencies']) delete normalized[key];
    return normalized;
  };
  assert.deepEqual(pkg, normalizePackage(require('../package.json')), 'candidate normalized package identity');
  const frozenFile = path.join(unifiedEvidenceRoot, 'package/frozen11/frozen-release-input.json');
  regular(frozenFile, false);
  const frozen = JSON.parse(fs.readFileSync(frozenFile, 'utf8'));
  assert.equal(frozen.sourceRoot, root); assert.equal(frozen.candidateApp, candidate);
  assert.equal(frozen.sourceSha256, source.sourceSha256);
  assert.match(frozen.asarSha256, /^[a-f0-9]{64}$/);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), frozen.asarSha256, 'B-verified frozen ASAR');
  for (const [file, expected] of Object.entries(source.files)) {
    if (file === 'package.json' || file === 'package-lock.json') continue;
    assert.equal(crypto.createHash('sha256').update(asar.extractFile(archive, file)).digest('hex'), expected, 'candidate ASAR bytes: ' + file);
  }
  return true;
}

const selectedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || path.join(root, '../native-mainline-evidence/20261021-executor-logos/ui'));
if (selectedApp) assert(require('./consolidation-candidate-helper').validateConsolidatedCandidate(selectedApp, output, root) || validateUnifiedCandidate(selectedApp, output), 'Only an exact verified frozen candidate is allowed');
const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-creation-ui-owned-')));
const userData = path.join(owned, 'data'), userHome = path.join(owned, 'home'), binDir = path.join(owned, 'bin');
const marker = path.join(owned, 'protocol.jsonl'), auth = path.join(owned, 'auth.json');
const primaryId = 'creation_preserved_primary';
const checks = [], screenshots = [], identities = [], errors = [], network = [], teardown = [], logs = [];
const sourceBefore = fingerprint();
let app, page, failure, originalBot;
fs.mkdirSync(output, { recursive: true });
function write(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); }
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const events = () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
const prompts = () => events().filter(row => row.event === 'prompt');
const current = () => page.evaluate(() => window.grokbot.loadState());
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, maximum = 18000) {
  const deadline = Date.now() + maximum;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await sleep(60); }
  throw new Error('Timeout: ' + label);
}
function pass(name, detail) { checks.push({ name, ok: true, ...(detail ? { detail } : {}) }); console.log('PASS ' + name); }
async function capture(name) {
  await page.waitForTimeout(150);
  const filename = name + '.png'; await page.screenshot({ path: path.join(output, filename) }); screenshots.push(filename);
}
async function send(text) { await page.locator('#chat-input').fill(text); await page.locator('#btn-send').click(); }
async function reply(id, text) {
  return until(async () => (await current()).bots.find(bot => bot.id === id)?.messages.some(message => message.role === 'bot' && message.text.includes(text)), text + ' is durably saved');
}
async function idle() { await until(async () => !await page.locator('#btn-send.stop').count(), 'composer leaves running state'); }

function seed() {
  for (const dir of [binDir, userHome, userData]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  write(auth, { authenticated: false });
  const provider = `#!${process.execPath}
'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const kind=path.basename(process.argv[1]),args=process.argv.slice(2);
const record=value=>fs.appendFileSync(process.env.OWNED_ADAPTER_MARKER,JSON.stringify({...value,agent:kind,pid:process.pid})+'\\n');
if(args.length===1&&args[0]==='--version'){record({event:'version'});console.log(kind+' owned-fixture 1.2.3');process.exit(0);}
if(!((args.length===1&&['--acp','acp'].includes(args[0]))||(kind==='copilot'&&JSON.stringify(args)===JSON.stringify(['--acp','--stdio'])))){record({event:'wrong-transport',args});process.stderr.write('Only ACP is supported');process.exit(91);}
record({event:'start',args,cwd:process.cwd(),home:process.env.HOME});
const session='owned-'+kind+'-'+process.pid;
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let pending;
process.on('SIGTERM',()=>{record({event:'terminated'});process.exit(0);});
readline.createInterface({input:process.stdin}).on('line',line=>{
 let request;try{request=JSON.parse(line);}catch{return;}
 record({event:'method',method:request.method,sessionId:request.params?.sessionId});
 if(request.method==='initialize')return send({id:request.id,result:{protocolVersion:1,agentInfo:{name:'Owned '+kind,version:'1.2.3'},authMethods:[{id:'native-login',name:'Native login'}],agentCapabilities:{loadSession:true}}});
 if(request.method==='session/new'){
  if(kind==='codebuddy'&&!JSON.parse(fs.readFileSync(process.env.OWNED_ADAPTER_AUTH,'utf8')).authenticated){record({event:'auth-required'});return send({id:request.id,error:{code:-32000,message:'OWNED_NATIVE_LOGIN_REQUIRED'}});}
  record({event:'session-new',sessionId:session,cwd:request.params.cwd,mcpServers:request.params.mcpServers});
  return send({id:request.id,result:{sessionId:session,modes:{currentModeId:'owned',availableModes:[{id:'owned',name:'Owned mode'}]}}});
 }
 if(request.method==='session/load'){record({event:'session-load',sessionId:request.params.sessionId});return send({id:request.id,result:{}});}
 if(request.method==='session/prompt'){
  const text=(request.params.prompt||[]).map(item=>item.text||'').join('');
  const label=text.includes('[WAIT]')?'WAIT':text.includes('[SECOND]')?'SECOND':text.includes('[CUSTOM_RESTART]')?'CUSTOM_RESTART':text.includes('[CUSTOM]')?'CUSTOM':'FIRST';
  record({event:'prompt',label,sessionId:request.params.sessionId});
  send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OWNED_ACP_'+label}}}});
  if(label==='WAIT'){pending=request.id;return;}
  return send({id:request.id,result:{stopReason:'end_turn'}});
 }
 if(request.method==='session/cancel'){record({event:'canceled'});if(pending)send({id:pending,result:{stopReason:'cancelled'}});return;}
 if(request.id!=null)send({id:request.id,error:{code:-32601,message:'Unsupported owned fixture method'}});
});
`;
  for (const binary of ['codebuddy', 'qwen', 'kimi', 'cline', 'copilot', 'owned-custom-acp']) fs.writeFileSync(path.join(binDir, binary), provider, { mode: 0o700 });
  write(path.join(userData, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });
  write(path.join(userData, 'bots.json'), { version: 3, primaryBotId: primaryId, activeId: primaryId,
    showProgress: true, showToolDetails: false, showBotInteractions: false, chatHistorySide: 'right', companionMode: 'quiet',
    configOpen: false, view: 'chat', boardLayout: 'grid', boardDrafts: {}, shared: { skills: [], files: [] },
    bots: [{ id: primaryId, name: '原有主 Bot', color: '#5b8cff', avatar: 'orbit', persona: 'Preserve owned identity',
      model: 'unused-owned-model', providerId: '', harness: 'legacy', toolsEnabled: false, executionLocation: 'local',
      agent: null, createdAt: 100, messages: [{ role: 'bot', text: '原有记录保留', ts: 101 }], files: [], skills: [],
      channels: { telegram: { connected: false } }, memory: { profile: 'OWNED_MEMORY', journal: [] }, summary: null }] });
  write(path.join(userData, 'config.json'), { apiKey: 'OWNED_UNUSED_KEY', baseUrl: 'http://127.0.0.1:9/v1', model: 'unused-owned-model', profiles: [] });
}

async function launch(label) {
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) ||
    ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
  Object.assign(env, { OPENBOT_USERDATA: userData, HOME: userHome, CODEX_HOME: path.join(userHome, '.codex'),
    PATH: binDir + path.delimiter + '/usr/bin:/bin', OWNED_ADAPTER_MARKER: marker, OWNED_ADAPTER_AUTH: auth });
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  app.process().stdout?.on('data', bytes => logs.push({ label, stream: 'stdout', text: bytes.toString() }));
  app.process().stderr?.on('data', bytes => logs.push({ label, stream: 'stderr', text: bytes.toString() }));
  page = await app.firstWindow(); page.setDefaultTimeout(9000);
  await page.emulateMedia({ colorScheme: null });
  page.on('pageerror', error => errors.push({ label, message: error.message }));
  page.on('request', request => { if (/^https?:/.test(request.url())) network.push({ label, url: request.url() }); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  const identity = await app.evaluate(({ app, session }) => {
    global.__adapterNetwork = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
      global.__adapterNetwork.push(details.url); done({ cancel: true });
    });
    return { userData: app.getPath('userData'), appPath: app.getAppPath(), packaged: app.isPackaged, executable: process.execPath, version: app.getVersion(), userHome: process.env.HOME };
  });
  assert.equal(identity.userHome, userHome); assert.equal(identity.userData, userData); assert.equal(identity.appPath, selectedApp ? path.join(selectedApp, 'Contents/Resources/app.asar') : root); assert.equal(identity.packaged, Boolean(selectedApp));
  assert.equal(identity.version, require('../package.json').version);
  if (selectedApp) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(executable));
  const info = await page.evaluate(() => window.grokbot.info());
  identity.sourceSha256 = info.runtime.build.sourceSha256; identity.label = label;
  assert.equal(identity.sourceSha256, sourceBefore.sourceSha256, 'runtime must match this frozen source');
  identities.push(identity);
  await page.evaluate(() => {
    window.__adapterEvents = { done: [], errors: [] };
    window.grokbot.onDone(value => window.__adapterEvents.done.push(value));
    window.grokbot.onError(value => window.__adapterEvents.errors.push(value));
  });
  await sleep(600);
}

async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const file = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, signalSent: false, graceful: false }; teardown.push(entry);
  const exited = new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve({ code: child.exitCode, signal: child.signalCode }) : child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const impl = closing._connection?.toImpl?.(closing);
    const nodeSocket = impl?._nodeConnection?._transport?._ws, browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
    // Match the reviewed Electron44/Playwright teardown in agent-workspace.e2e:
    // normal App quit runs while attached, then the test debuggers detach.
    await closing.evaluate(({ app }, filename) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => fs.appendFileSync(filename, JSON.stringify({ event, code }) + '\n'));
      setTimeout(() => { inspector.close(); app.quit(); }, 500);
      return { scheduled: true };
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(row => row.event === 'quit'), 'normal App quit', 45000);
    browserSocket.terminate();
    let timer;
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); })]).finally(() => clearTimeout(timer));
    assert(result, 'Owned Electron must exit after normal quit'); assert.equal(result.code, 0); assert.equal(result.signal, null);
    entry.lifecycle = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    for (const event of ['before-quit', 'will-quit', 'quit']) assert(entry.lifecycle.some(row => row.event === event));
    Object.assign(entry, { exitCode: result.code, signal: result.signal, graceful: true });
    entry.profileArchive = await preserveProfileArchive({ home: userData, output: output, pid: child.pid });
    await closing.close();
  } catch (error) {
    entry.error = error.message;
    if (child.exitCode === null && child.signalCode === null) { entry.signalSent = true; entry.forcedFailureCleanup = true; child.kill('SIGKILL'); await exited; }
    throw error;
  }
}

async function creation() {
  await page.locator('#btn-new-bot').focus(); await page.keyboard.press('Enter');
  await page.locator('#m-executor-trigger').waitFor({ state: 'visible' });
  await until(async () => !await page.locator('#m-executor').isDisabled(), 'executor inventory');
}
async function selectExecutor(id) {
  await page.locator('#m-executor-trigger').click();
  const option = page.locator('#m-executor-popover [data-executor-id="' + id + '"]');
  await option.scrollIntoViewIfNeeded(); await option.click();
  await until(async () => (await page.locator('#m-executor').inputValue()) === id, 'visible executor choice ' + id);
}
async function discoveryFault(kind) {
  await app.evaluate(({ app }, kind) => {
    const require = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
    const agents = require('./src/agents'), original = agents.detectAgents;
    agents.detectAgents = options => {
      agents.detectAgents = original;
      if (kind === 'fail') return Promise.reject(new Error('OWNED_CATALOG_READ_FAILURE'));
      return new Promise((resolve, reject) => { global.__releaseCreationDiscovery = () => Promise.resolve(original(options)).then(resolve, reject); });
    };
  }, kind);
}
async function create(executorId, name) {
  const startedBefore = events().filter(row => row.event === 'start').length;
  await creation(); await selectExecutor(executorId);
  await page.locator('#m-name').fill(name); await page.locator('#m-persona').fill('OWNED_CREATION_PERSONA');
  await page.locator('#m-create').click();
  await until(async () => !await page.locator('#modal-mask').isVisible(), 'new Bot committed');
  const state = await current(), bot = state.bots.find(bot => bot.id === state.activeId);
  assert.equal(bot.name, name); assert.equal(bot.persona, 'OWNED_CREATION_PERSONA');
  assert.equal(state.primaryBotId, primaryId); assert.deepEqual(state.bots.find(bot => bot.id === primaryId), originalBot);
  if (bot.agent?.transport === 'acp') {
    await page.locator('[data-executor-switch-overlay]').waitFor();
    assert.equal(events().filter(row => row.event === 'start').length, startedBefore, 'new Bot configuration opens without starting the agent');
    await page.locator('[data-executor-switch-close]').click();
  }
  return bot;
}

(async () => {
  seed(); await launch('zh-initial'); originalBot = (await current()).bots.find(bot => bot.id === primaryId);
  await creation();
  assert.equal(await page.locator('#m-executor').inputValue(), 'dsh');
  const options = await page.locator('#m-executor option').evaluateAll(nodes => nodes.map(n => ({ id: n.value, disabled: n.disabled, text: n.textContent })));
  assert.equal(options.length, require('../src/agents').CATALOG.length + 3);
  assert.equal(await page.locator('#m-executor optgroup').count(), 0);
  assert(options.find(row => row.id === 'agent:codex').disabled);
  assert.equal(events().filter(row => row.event === 'start').length, 0);
  await capture('01-new-bot-default-dsh-zh');
  await page.locator('#m-executor-trigger').click();
  await until(() => page.locator('#m-executor-options img').evaluateAll(images => images.length === 19 && images.every(img => img.complete && img.naturalWidth > 0)), 'all executor brand marks load locally');
  await capture('10-executor-logo-list-zh');
  await page.locator('#modal-mask > .modal').screenshot({ path: path.join(output, '16-executor-picker-detail-zh.png') });
  screenshots.push('16-executor-picker-detail-zh.png');
  await page.locator('#m-executor-options [data-executor-id="agent:cline"]').scrollIntoViewIfNeeded();
  await capture('10b-executor-logo-list-tail-zh');
  await page.locator('#m-executor-search').press('End');
  assert.equal(await page.locator('#m-executor').inputValue(), 'dsh');
  await page.locator('#m-executor-search').press('Home');
  await page.locator('#m-executor-search').press('ArrowDown');
  assert(await page.locator('#m-executor-search').getAttribute('aria-activedescendant'));
  await page.locator('#m-executor-search').fill('KIMI');
  assert.equal(await page.locator('#m-executor-options [data-executor-id]').count(), 1);
  await capture('11-executor-search-kimi');
  await page.locator('#m-executor-search').press('Enter');
  assert.equal(await page.locator('#m-executor').inputValue(), 'agent:kimi');
  await page.locator('#m-executor-trigger').click(); await page.locator('#m-executor-search').fill('Codex');
  assert.equal(await page.locator('#m-executor-options [data-executor-id="agent:codex"]').getAttribute('aria-disabled'), 'true');
  await page.locator('#m-executor-search').press('Enter');
  assert.equal(await page.locator('#m-executor').inputValue(), 'agent:kimi');
  await page.locator('#m-executor-search').fill('NO_MATCH_OWNED_278');
  await page.locator('#m-executor-empty').waitFor({ state: 'visible' }); await capture('12-executor-search-empty');
  await page.locator('#m-executor-search').press('Escape');
  assert(await page.locator('#modal-mask').isVisible()); assert.equal(await page.locator('#m-executor-trigger').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#m-executor-trigger').evaluate(node => node === document.activeElement), true);
  pass('All 19 branded choices load offline; visible search, keyboard selection, disabled choices, empty result and Escape focus return work');
  await selectExecutor('agent:kimi');
  assert.equal(await page.locator('#m-model').isVisible(), false);
  assert.match(await page.locator('#m-executor-note').innerText(), /登录|login/i);
  await capture('02-new-bot-kimi-native-zh');
  await page.locator('#m-cancel').click();
  pass('One flat initialization catalog defaults to DSH; absent programs are disabled and native credentials/models remain separate');

  await discoveryFault('fail');
  await page.locator('#btn-new-bot').focus(); await page.keyboard.press('Enter');
  await page.locator('#m-executor-retry').waitFor({ state: 'visible' });
  assert(await page.locator('#m-create').isDisabled()); await page.locator('#m-name').fill('目录失败保留的草稿');
  await capture('09-catalog-failure-with-retry');
  await page.locator('#m-executor-retry').click();
  await until(async () => !await page.locator('#m-executor').isDisabled(), 'catalog retry recovers');
  assert.equal(await page.locator('#m-name').inputValue(), '目录失败保留的草稿');
  await page.locator('#m-cancel').click();
  await discoveryFault('delay');
  await page.locator('#btn-new-bot').focus(); await page.keyboard.press('Enter');
  await until(() => app.evaluate(() => typeof global.__releaseCreationDiscovery === 'function'), 'delayed discovery begins');
  await page.locator('#m-cancel').click(); await creation();
  await selectExecutor('pi');
  await app.evaluate(() => global.__releaseCreationDiscovery()); await page.waitForTimeout(180);
  assert.equal(await page.locator('#m-executor').inputValue(), 'pi'); await page.locator('#m-cancel').click();
  pass('Catalog failure disables creation and supports retry; a late response from a closed modal cannot reset the reopened choice');

  const ids = [];
  for (const executor of ['dsh', 'pi', 'legacy']) {
    const bot = await create(executor, '初始化 ' + executor); ids.push(bot.id);
    assert.equal(bot.harness, executor); assert.equal(bot.agent, null); assert(bot.model);
  }
  pass('All three API frameworks persist their explicit initial choice through the real renderer, preload and host');

  for (const id of ['kimi', 'cline', 'copilot', 'codebuddy']) {
    const bot = await create('agent:' + id, '初始化 ' + id); ids.push(bot.id);
    assert.equal(bot.agent.id, id); assert.equal(bot.agent.transport, 'acp'); assert.equal(bot.agent.model, '');
    if (['kimi', 'copilot'].includes(id)) {
      await send('[FIRST] Owned initialization ' + id); await reply(bot.id, 'OWNED_ACP_FIRST'); await idle();
      assert(events().some(row => row.event === 'start' && row.agent === id));
    }
  }
  const another = await create('agent:kimi', '第二个 Kimi'); ids.push(another.id);
  assert.equal(new Set(ids).size, ids.length);
  await capture('03-distinct-created-bots-zh');
  pass('Kimi, Cline, Copilot and CodeBuddy select ACP and open read-only initial configuration; two Kimi Bots keep independent identities');

  await creation(); await selectExecutor('agent:cline');
  await page.locator('#m-name').fill('保留我的草稿');
  fs.renameSync(path.join(binDir, 'cline'), path.join(binDir, 'cline-disabled'));
  const beforeFailure = (await current()).bots.length;
  await page.locator('#m-create').click();
  await until(async () => !await page.locator('#m-create').isDisabled(), 'failed submit becomes editable');
  assert.equal(await page.locator('#m-name').inputValue(), '保留我的草稿');
  assert.equal((await current()).bots.length, beforeFailure);
  await capture('04-missing-executor-preserves-draft');
  fs.renameSync(path.join(binDir, 'cline-disabled'), path.join(binDir, 'cline'));
  await page.locator('#m-name').fill('已修正的草稿');
  await page.locator('#m-create').click();
  await until(async () => !await page.locator('#modal-mask').isVisible(), 'corrected form commits after failure');
  const corrected = await current();
  assert.equal(corrected.bots.find(bot => bot.id === corrected.activeId)?.name, '已修正的草稿');
  await page.locator('[data-executor-switch-overlay]').waitFor();
  await capture('04b-created-bot-initial-configuration');
  await page.locator('[data-executor-switch-close]').click();
  pass('Executable removal is rejected by the host; draft remains editable and an explicit corrected retry succeeds');

  // The currently active Bot was initialized by the new modal, not onboarding.
  await send('[FIRST] Initialize with ACP and send a real owned protocol turn.');
  await reply((await current()).activeId, 'OWNED_ACP_FIRST'); await idle();
  await send('[SECOND] Reuse the initialized Bot session.');
  await reply((await current()).activeId, 'OWNED_ACP_SECOND'); await idle();
  const clineStarts = events().filter(row => row.agent === 'cline' && row.event === 'start');
  assert.equal(clineStarts.length, 1);
  assert.equal(new Set(prompts().filter(row => row.agent === 'cline').map(row => row.sessionId)).size, 1);
  await capture('05-created-cline-two-turn-chat');
  await send('[WAIT] Stop this owned test turn.');
  await until(() => events().some(row => row.label === 'WAIT'), 'wait prompt');
  await page.locator('#btn-send.stop').click(); await idle();
  await until(() => events().some(row => row.event === 'canceled' || row.event === 'terminated'), 'native stop');
  pass('A modal-created Cline Bot reaches the actual native runtime, reuses ACP across turns and stops through the visible composer');

  await appAction(page, '#btn-settings'); await page.locator('#set-language').selectOption('en');
  await page.waitForFunction(() => /restart|重启/i.test(document.querySelector('#set-language-status').textContent));
  await close(); await launch('en-restart');
  const restored = await current();
  for (const id of ids) assert(restored.bots.some(bot => bot.id === id));
  assert.equal(restored.primaryBotId, primaryId); assert.deepEqual(restored.bots.find(bot => bot.id === primaryId), originalBot);
  const before = prompts().length;
  await creation(); assert.equal(await page.locator('#m-executor').inputValue(), 'dsh');
  assert.doesNotMatch(await page.locator('#m-executor-note').innerText(), /[\u3400-\u9fff]/);
  await capture('06-new-bot-default-dsh-en');
  await selectExecutor('agent:copilot');
  assert.doesNotMatch(await page.locator('#m-executor-note').innerText(), /[\u3400-\u9fff]/);
  await capture('07-new-bot-copilot-en');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 940)); await capture('08-new-bot-native-en-980');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 720));
  await page.locator('#m-executor-trigger').click(); await capture('13-executor-logo-list-en-980');
  await page.locator('#m-executor-search').press('Escape'); await page.locator('#m-cancel').click();
  await appAction(page, '#btn-settings'); await page.locator('#set-theme').selectOption('dark'); await page.locator('#set-close').click();
  await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches);
  await creation(); await page.locator('#m-executor-trigger').click(); await capture('14-executor-logo-list-dark-980');
  await page.locator('#m-executor-search').press('Escape'); await page.locator('#m-cancel').click();
  // Owned registry metadata fixture: unknown native IDs cannot borrow API marks.
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
    require('./src/agents').registerAdapter({ schema: 'openbot.agent-adapter', version: 1, id: 'dsh', name: 'Owned custom adapter', command: 'owned-missing-custom',
      transports: { acp: { args: ['acp'], protocolVersion: 1 } }, capabilities: { models: 'native-default', sessions: 'oneshot', mcp: 'none' } });
  });
  await creation(); await page.locator('#m-executor-trigger').click(); await page.locator('#m-executor-search').fill('Owned custom');
  const unknown = page.locator('#m-executor-options [data-executor-id="agent:dsh"] img');
  assert.match(await unknown.getAttribute('src'), /generic\.svg$/);
  await until(() => unknown.evaluate(img => img.complete && img.naturalWidth > 0), 'neutral custom adapter icon');
  await capture('15-custom-adapter-neutral-logo');
  pass('English, dark and narrow layouts display local logos; unknown custom IDs use a neutral mark rather than an API brand');
  assert.equal(prompts().length, before);
  assert.deepEqual(await app.evaluate(() => global.__adapterNetwork), []); assert.deepEqual(network, []); assert.deepEqual(errors, []);
  assert(!events().some(row => row.event === 'wrong-transport'));
  assert.equal(fingerprint().sourceSha256, sourceBefore.sourceSha256);
  pass('Actual restart retains all executor choices; English and 980px UI launch no task, contact no provider and preserve the frozen source');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
  const protocol = events();
  await close().catch(error => { failure ||= { message: error.message, stack: error.stack }; });
  if (!failure && teardown.length && teardown.every(entry => entry.graceful && entry.profileArchive?.ok)) {
    try { fs.rmSync(owned, { recursive: true, force: true }); }
    catch (error) { failure ||= { message: error.message, stack: error.stack }; }
  }
  write(path.join(output, 'bot-creation-verification.json'), { schema: 'openbot.bot-creation-ui/1', ok: !failure, passed: checks.length,
    checks, screenshots, sourceBefore, sourceAfter: fingerprint(), identities, rendererErrors: errors, network, teardown, logs, protocol,
    temporaryProfilesRemoved: !fs.existsSync(owned), retainedFailureFixtures: failure ? owned : null, failure,
    limits: 'Owned ACP executables, discovery-failure/timing and unknown-adapter metadata fixtures: proves real renderer, creation IPC, storage and native routing, not actual vendor login or model compatibility. No installed App, production services or real user home used.' });
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});

