#!/usr/bin/env node
'use strict';
// Opt-in real-account acceptance. No fixtures, model proxies, catalogue overrides or product state writes.
// OPENBOT_PRODUCT_PHASE=setup|complete|review-recovery|stop|revoke|verify|all
// OPENBOT_PRODUCT_OUT=<private evidence directory> [OPENBOT_PRODUCT_EXECUTABLE=<candidate .app executable>]
// Packaged runs also require OPENBOT_EXPECTED_ASAR_SHA256. Source runs omit executable.
// Optional OPENBOT_CODEX_BIN selects an installed official CLI via a transparent PATH symlink.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const phase = process.env.OPENBOT_PRODUCT_PHASE;
if (!phase || process.argv.includes('--help')) {
  console.log('Opt-in only. Set OPENBOT_PRODUCT_PHASE=setup|complete|review-recovery|stop|revoke|verify|all and OPENBOT_PRODUCT_OUT. Packaged runs: OPENBOT_PRODUCT_EXECUTABLE + OPENBOT_EXPECTED_ASAR_SHA256. Optional OPENBOT_API_CONFIG/OPENBOT_API_PROFILE/OPENBOT_CODEX_BIN/OPENBOT_CODEX_MODEL. Each phase reuses private run-state.json and isolated userData. setup uses real API configuration but sends no chat; remaining phases spend real model/CLI quota.');
  process.exit(0);
}
assert(['setup','complete','review-recovery','stop','revoke','verify','all'].includes(phase), 'Unknown phase');
const OUT = path.resolve(process.env.OPENBOT_PRODUCT_OUT || path.join(root, '..', 'native-mainline-evidence', '20261021-supervisor-longtask', 'delegated-supervisor-final', 'product'));
fs.mkdirSync(OUT, { recursive: true, mode: 0o700 }); fs.chmodSync(OUT, 0o700);
assert.equal(fs.realpathSync(OUT), OUT, 'Evidence directory must not contain symlinks');
const stateFile = path.join(OUT, 'run-state.json');
let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { schema: 1, home: path.join(OUT, 'isolated-userData'), steps: [], shots: [], exits: [], missions: {} };
assert.equal(state.schema, 1); assert.equal(state.home, path.join(OUT, 'isolated-userData'));
fs.mkdirSync(state.home, { recursive: true, mode: 0o700 }); fs.chmodSync(state.home, 0o700);
assert.equal(fs.realpathSync(state.home), state.home);
const save = () => { const temp = stateFile + '.tmp'; fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(temp, stateFile); fs.chmodSync(stateFile, 0o600); };
const lock = path.join(OUT, 'run.lock');
const lockFd = fs.openSync(lock, 'wx', 0o600); fs.writeFileSync(lockFd, String(process.pid)); fs.closeSync(lockFd);
const secrets = [];
const redact = s => secrets.reduce((value, secret) => secret ? value.split(secret).join('[REDACTED]') : value, String(s)).replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
const writeEvidence = (name, value) => fs.writeFileSync(path.join(OUT, name), redact(JSON.stringify(value, null, 2)) + '\n', { mode: 0o600 });
const hash = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const step = label => { state.steps.push({ at: new Date().toISOString(), phase, label }); save(); console.log(label); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let app, page, failure, profile;
const until = async (fn, label, ms = 120000, interval = 250) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(interval); }
  throw new Error('Timeout: ' + label);
};
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const persistent = () => readJson(path.join(state.home, 'supervision.json')).missions;
const board = () => { const v = readJson(path.join(state.home, 'tasks.json')); return Array.isArray(v) ? v : v.tasks; };
const missions = () => page.evaluate(async () => { const r = await window.grokbot.supervisionList(); if (!r.ok) throw new Error(r.message); return r.data; });
const tasks = () => page.evaluate(async () => (await window.grokbot.listTasks()).tasks);
const workerIds = async missionId => (await tasks()).filter(t => t.parentTaskId === missionId && t.botId === state.workerId).map(t => t.id).sort();
async function shot(name) {
  // Never capture API keys or any password fields. Do not collect console/network payloads.
  const file = `${Date.now()}-${phase}-${name}.png`;
  await page.screenshot({ path: path.join(OUT, file), mask: [page.locator('input[type=password], #set-key')], fullPage: false });
  state.shots.push(file); save();
}
function executable() {
  const value = process.env.OPENBOT_PRODUCT_EXECUTABLE;
  if (!value) return { executablePath: require('electron'), args: [root], source: true };
  assert(path.isAbsolute(value) && fs.existsSync(value), 'Candidate executable must be an existing absolute path');
  const actual = fs.realpathSync(value);
  assert(!actual.startsWith('/Users/mac/Applications/OpenBot.app/') && !actual.startsWith('/Applications/OpenBot.app/'), 'Canonical app is forbidden; use the verified candidate');
  assert(actual.endsWith('.app/Contents/MacOS/OpenBot'), 'Expected candidate OpenBot.app executable');
  const asar = path.join(path.dirname(actual), '..', 'Resources', 'app.asar');
  assert.match(process.env.OPENBOT_EXPECTED_ASAR_SHA256 || '', /^[a-f0-9]{64}$/, 'Packaged run needs expected frozen ASAR hash');
  assert.equal(hash(asar), process.env.OPENBOT_EXPECTED_ASAR_SHA256, 'Candidate ASAR mismatch');
  state.artifact = { executable: actual, asarSha256: hash(asar) };
  return { executablePath: actual, args: [], source: false };
}
function cliPath() {
  // src/agents.js findBin + BotCreationService both discover Codex through process PATH.
  // This symlink uses that normal supported route; it never alters CATALOG or CLI arguments.
  const supplied = process.env.OPENBOT_CODEX_BIN;
  if (!supplied) return process.env.PATH;
  assert(path.isAbsolute(supplied)); fs.accessSync(supplied, fs.constants.X_OK);
  const binary = fs.realpathSync(supplied), bin = path.join(OUT, 'cli-bin');
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const link = path.join(bin, 'codex');
  if (fs.existsSync(link)) assert.equal(fs.realpathSync(link), binary); else fs.symlinkSync(binary, link);
  state.cli = { path: binary, sha256: hash(binary), version: execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim() };
  return bin + ':' + process.env.PATH;
}
async function launch() {
  const spec = executable();
  const runIdentity = spec.source ? { kind: 'source', sourceSha256: require('../src/build-fingerprint').fingerprint(root).sourceSha256 } :
    { kind: 'packaged', executable: state.artifact.executable, asarSha256: state.artifact.asarSha256 };
  if (state.runIdentity) assert.deepEqual(state.runIdentity, runIdentity, 'Do not mix source or different packaged artifacts in one acceptance run');
  else {
    assert(!Object.keys(state.missions || {}).length && !state.completeVerified && !state.reviewRecoveryVerified && !state.stopVerified && !state.permissionRevokeVerified, 'Prior acceptance results without a frozen run identity cannot be adopted');
    state.runIdentity = runIdentity; save();
  }
  const env = { ...process.env, OPENBOT_USERDATA: state.home, PATH: cliPath() };
  for (const key of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','GROKBOT_USERDATA','NODE_EXTRA_CA_CERTS']) delete env[key];
  const { _electron } = require('playwright-core');
  app = await _electron.launch({ executablePath: spec.executablePath, args: spec.args, cwd: root, env, timeout: 60000 });
  const identity = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), version: app.getVersion(), executable: process.execPath,
    packaged: app.isPackaged, appPath: app.getAppPath() }));
  assert.equal(identity.userData, state.home, 'App did not isolate userData');
  assert.equal(identity.packaged, !spec.source);
  if (!spec.source) { assert.equal(identity.executable, state.artifact.executable); assert.equal(identity.appPath, path.resolve(path.dirname(identity.executable), '..', 'Resources', 'app.asar')); }
  state.runtime = identity; save();
  page = await until(() => app.windows().find(p => p.url().endsWith('/renderer/index.html')), 'workbench window', 60000);
  await page.waitForFunction(() => !!window.grokbot && !!document.querySelector('#btn-new-bot'));
  state.runtime.build = (await page.evaluate(() => window.grokbot.info())).runtime?.build;
  assert.equal(state.runtime.build?.sourceSha256, require('../src/build-fingerprint').fingerprint(root).sourceSha256, 'Actual runtime must match the frozen source'); save();
  if(state.primaryBefore)await assertPrimaryUnchanged();
  step('Launched verified candidate with private userData');
}
async function quit() {
  if (!app) return;
  const child = app.process();
  await app.evaluate(({ app }) => app.quit());
  await until(() => child.exitCode !== null, 'normal app quit', 60000);
  state.exits.push({ pid: child.pid, code: child.exitCode, signal: child.signalCode }); save();
  assert.equal(child.exitCode, 0); assert.equal(child.signalCode, null); app = null; page = null;
}
async function selectBot(id) {
  await page.locator(`.bot-item[data-id="${id}"] .bot-select`).click();
  await until(() => page.evaluate(id => document.querySelector(`.bot-item[data-id="${id}"]`)?.classList.contains('active'), id), 'active bot');
}
async function market(tab = 'templates') {
  if (!await page.locator('#ob-market[open]').count()) { await page.click('#btn-more'); await page.click('#btn-market'); }
  await page.waitForSelector('#ob-market[open]'); await page.click(`#ob-market [data-tab="${tab}"]`);
}
async function closeMarket() {
  await page.locator('#ob-market header button').click();
  await page.waitForSelector('#ob-market[open]', { state: 'hidden' });
}
async function permission() {
  return page.evaluate(async botId => {const r=await window.grokbot.supervisionPermissionGet({botId});if(!r.ok)throw new Error(r.message);return r.data;},state.supervisorId);
}
async function assertPrimaryUnchanged() {
  const snapshot=await page.evaluate(async botId=>{const s=await window.grokbot.loadState();return{primaryBotId:s.primaryBotId,bots:s.bots.map(b=>({id:b.id})),supervisorId:botId};},state.supervisorId);
  assert.equal(snapshot.primaryBotId,state.primaryBefore,'Original primary Bot changed');
  if(state.supervisorId){
    assert.notEqual(state.supervisorId,snapshot.primaryBotId,'Supervisor must remain nonprimary');
    state.supervisorManageBots=require('../src/bot-permissions').effectiveBotPermissions(snapshot,state.supervisorId).manageBots;
    assert.equal(state.supervisorManageBots,false,'Supervision must not grant general management');save();
  }
  return snapshot.primaryBotId;
}
async function installedSupervisor() {
  await market('installed');
  await page.fill('#ob-market .ob-market-toolbar input[type=search]','');
  await page.locator('#ob-market .ob-market-row[data-market-id="awesome/supervisor"]').click();
}
async function changePermission(enabled,label) {
  const before=await permission();assert.equal(before.eligible,true,before.reason);assert.equal(before.enabled,!enabled,'Expected a real permission transition');
  await installedSupervisor();
  const button=page.locator(enabled?'#ob-market-supervision-permission-grant':'#ob-market-supervision-permission-revoke');
  await button.waitFor({state:'visible'});assert(!await button.isDisabled());await button.scrollIntoViewIfNeeded();await shot(label+'-before-click');await button.click();
  await page.waitForSelector('#ob-market-supervision-permission-dialog[open]');await shot(label+'-confirmation');
  await page.click('#ob-market-supervision-permission-confirm');
  await page.waitForSelector('#ob-market-supervision-permission-dialog',{state:'detached'});
  const actual=await until(async()=>{const p=await permission();return p.enabled===enabled&&p.revision>before.revision?p:false;},label+' persisted');
  const receipt=await page.evaluate(async()=>{const r=await window.grokbot.marketInstallStatus();if(!r.ok)throw new Error(r.message);return r.data.find(v=>v.entryId==='awesome/supervisor');});
  assert.deepEqual(receipt.supervisionPermission,actual,'Installed status must use host-confirmed permission');
  await assertPrimaryUnchanged();await shot(label+'-confirmed');return actual;
}
async function setup() {
  assert(!state.setupDone, 'setup already completed');
  const config = readJson(process.env.OPENBOT_API_CONFIG || path.join(process.env.HOME, 'Library/Application Support/OpenBot/config.json'));
  profile = config.profiles?.find(p => p.id === (process.env.OPENBOT_API_PROFILE || 'deepseek'));
  assert(profile?.apiKey && profile?.baseUrl && profile?.model, 'Existing API profile missing'); secrets.push(profile.apiKey);
  if (!state.apiModel) {
  await page.click('#btn-settings'); await page.click('[data-settings-tab="model"]');
  await page.fill('#set-base', profile.baseUrl); await page.fill('#set-key', profile.apiKey); await page.fill('#set-model', profile.model);
  await page.click('#set-save');
  await until(() => page.evaluate(() => document.querySelector('#set-mask').classList.contains('hidden')), 'API settings saved', 60000);
  state.apiModel = profile.model; save();
  }
  if (!state.workerId) {
  await page.click('#btn-new-bot'); await page.fill('#m-name', '长期任务开发执行BOT');
  await until(() => page.evaluate(() => document.querySelector('#m-executor-trigger')?.disabled === false), 'executor detection');
  await page.click('#m-executor-trigger'); await page.fill('#m-executor-search', 'Codex');
  const option = page.locator('#m-executor-options .executor-option').filter({ hasText: 'Codex' }).first();
  await option.waitFor(); assert(!await option.isDisabled(), 'Codex CLI unavailable via normal product detection'); await option.click();
  await page.click('#m-create');
  await until(() => page.evaluate(() => document.querySelector('#modal-mask').classList.contains('hidden')), 'Codex bot creation');
  state.workerId = await page.evaluate(async () => (await window.grokbot.loadState()).bots.find(b => b.name === '长期任务开发执行BOT' && b.agent?.id === 'codex')?.id);
  assert(state.workerId); save();
  }
  // Fresh-home renderer seeding is asynchronous. The real UI creation path flushes
  // it before host create; freeze the original primary only after that round-trip.
  if(!state.primaryBefore){
    assert(!state.supervisorId&&!Object.keys(state.missions||{}).length,'Primary baseline must precede supervisor import and execution');
    let prior='',stableReads=0;
    const bootstrap=await until(async()=>{
      const value=await page.evaluate(async workerId=>{const s=await window.grokbot.loadState();if(!s?.bots.some(b=>b.id===workerId)||!s.bots.some(b=>b.id===s.primaryBotId))return null;return{primaryId:s.primaryBotId,botIds:s.bots.map(b=>b.id).sort()};},state.workerId);
      if(!value)return false;
      const signature=JSON.stringify(value);stableReads=signature===prior?stableReads+1:1;prior=signature;
      return stableReads>=3?value:false;
    },'stable primary after first real UI Bot creation',60000,350);
    state.primaryBefore=bootstrap.primaryId;state.primaryBaselineStage='after-first-ui-creation';
    state.primaryBootstrap={via:'product-create-ui',workerId:state.workerId,primaryId:bootstrap.primaryId,botIds:bootstrap.botIds,stableReads};save();
  }
  assert.equal(state.primaryBaselineStage,'after-first-ui-creation','Legacy bootstrap observation cannot become the original-primary baseline');
  await assertPrimaryUnchanged();
  if (process.env.OPENBOT_CODEX_MODEL) {
    // Supported per-Bot Codex model setting; do not rewrite local CLI config.
    await selectBot(state.workerId);
    await page.evaluate(() => {
      const panel = document.querySelector('#config-panel');
      if (panel?.classList.contains('collapsed')) document.querySelector('#toggle-config')?.click();
      if (document.querySelector('#inspector-advanced')?.hidden) document.querySelector('#inspector-advanced-toggle')?.click();
      const details = document.querySelector('#cfg-agent-model')?.closest('details');
      if (details && !details.open) details.querySelector('summary')?.click();
    });
    await page.locator('#cfg-agent-model').fill(process.env.OPENBOT_CODEX_MODEL);
    await until(() => page.evaluate(async ({id,model}) => (await window.grokbot.loadState()).bots.find(b => b.id === id)?.agent?.model === model,
      {id:state.workerId,model:process.env.OPENBOT_CODEX_MODEL}), 'Codex per-Bot model saved');
    state.cliModel = process.env.OPENBOT_CODEX_MODEL; save();
  }
  await shot('worker-created');
  if (!state.supervisorId) {
  await market();
  const sources = await page.evaluate(async () => (await window.grokbot.marketSources()).data);
  assert.equal(sources.length, 1); assert.equal(sources[0].id, 'awesome-bot');
  assert.equal(sources[0].url, 'https://harzva.github.io/awesome-bot/registry/index.json');
  await page.fill('#ob-market .ob-market-toolbar input[type=search]', '监督');
  const row = page.locator('#ob-market .ob-market-row[data-market-id="awesome/supervisor"]').first();
  let templateResponse, readError;
  for (let attempt=0;attempt<3;attempt++) {
    try {
      await until(() => page.locator('#ob-market > .ob-market-status').textContent().then(t => !/正在读取市场|Loading market/.test(t)), 'public market UI loading completes', 90000);
      if (!await row.count() || !await row.isVisible()) throw new Error('Public supervisor row is not available after catalog load');
      await row.click();
      templateResponse = await page.evaluate(async () => window.grokbot.marketTemplateDetail({entryId:'awesome/supervisor',version:'1.1.0'}));
      writeEvidence('public-template-response-attempt-'+attempt+'.json',templateResponse);
      assert.equal(templateResponse.ok,true,templateResponse.message||'Public template lookup failed');
      break;
    } catch(error) {
      readError=error;
      const diagnostics=await page.evaluate(async()=>({
        catalog:await window.grokbot.marketTemplates(),sources:await window.grokbot.marketSources(),
        visibleStatus:document.querySelector('#ob-market > .ob-market-status')?.textContent
      }));
      writeEvidence('public-market-read-attempt-'+attempt+'.json',{error:error.message,...diagnostics});
      console.error('Public market read attempt '+attempt+': '+error.message);
      if(attempt<2) await page.click('#ob-market-refresh');
    }
  }
  if(!templateResponse?.ok) throw readError||new Error('Public supervisor remains unavailable');
  writeEvidence('public-template-response.json',templateResponse);
  const template = templateResponse.data;
  assert.equal(template?.version, '1.1.0', 'Public supervisor 1.1.0 not available');
  assert.equal(template.source.id, 'awesome-bot'); state.publicTemplate = { version: template.version, integrity: template.integrity, source: template.source }; save();
  await page.click('#ob-market-install'); await page.waitForSelector('#ob-market-plan[open]'); await shot('public-install-plan');
  await page.click('#ob-market-plan .ob-market-primary');
  await until(async () => (await page.evaluate(async () => (await window.grokbot.marketInstallStatus()).data))?.some(r => r.entryId === 'awesome/supervisor' && r.botAlive), 'public install', 120000);
  const receipt = await page.evaluate(async () => (await window.grokbot.marketInstallStatus()).data.find(r => r.entryId === 'awesome/supervisor'));
  assert.equal(receipt.version, '1.1.0'); assert.equal(receipt.sourceId, 'awesome-bot');
  assert.equal(receipt.integrity, template.integrity); state.supervisorId = receipt.botId; state.installReceipt = receipt; save();
  await closeMarket();
  }
  await selectBot(state.supervisorId);
  await until(async () => page.evaluate(() => {
    const panel = document.querySelector('#config-panel');
    if (panel?.classList.contains('collapsed')) { document.querySelector('#toggle-config')?.click(); return false; }
    if (document.querySelector('#inspector-advanced')?.hidden) document.querySelector('#inspector-advanced-toggle')?.click();
    const n = document.querySelector('#cfg-tools-enabled');
    const details=n?.closest('details'); if(details && !details.open) details.querySelector('summary')?.click();
    const r = n?.getBoundingClientRect(); return !!(r?.width && r?.height);
  }), 'advanced bot configuration');
  await page.evaluate(() => { const n = document.querySelector('#cfg-tools-enabled'); if (!n.checked) n.click(); });
  await until(() => page.evaluate(async id => (await window.grokbot.loadState()).bots.find(b=>b.id===id)?.toolsEnabled===true,state.supervisorId),'tools persisted');
  await sleep(350);
  await until(async () => {
    const saved=await page.evaluate(async id=>(await window.grokbot.loadState()).bots.find(b=>b.id===id)?.model,state.supervisorId);
    if(saved===profile.model)return true;
    try {
      const option=await page.evaluate(model=>{
        const panel=document.querySelector('#config-panel');
        if(panel?.classList.contains('collapsed'))document.querySelector('#toggle-config')?.click();
        if(document.querySelector('#inspector-advanced')?.hidden)document.querySelector('#inspector-advanced-toggle')?.click();
        const n=document.querySelector('#cfg-model');
        for(let p=n?.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open)p.querySelector('summary')?.click();
        const opt=n&&[...n.options].find(o=>o.value===model||o.value.endsWith(':'+model));
        return opt?.value||'custom';
      },profile.model);
      await page.locator('#cfg-model').waitFor({state:'visible',timeout:3000});
      await page.locator('#cfg-model').selectOption(option);
      await sleep(350);
      if(option==='custom'){
        await page.evaluate(()=>{
          if(document.querySelector('#inspector-advanced')?.hidden)document.querySelector('#inspector-advanced-toggle')?.click();
          const n=document.querySelector('#cfg-model-custom');
          for(let p=n?.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open)p.querySelector('summary')?.click();
        });
        await page.locator('#cfg-model-custom').waitFor({state:'visible',timeout:3000});
        await page.locator('#cfg-model-custom').fill(profile.model,{timeout:3000});
      }
      await sleep(350);
      return await page.evaluate(async ({id,model})=>(await window.grokbot.loadState()).bots.find(b=>b.id===id)?.model===model,{id:state.supervisorId,model:profile.model});
    }catch(error){writeEvidence('model-ui-retry-'+Date.now()+'.json',{error:error.message});return false;}
  },'model selected visibly and persisted',60000,500);
  await until(() => page.evaluate(async ({ id, model }) => { const s = await window.grokbot.loadState(), b = s.bots.find(b => b.id === id); return s.primaryBotId !== id && b?.toolsEnabled === true && b.model === model; }, { id: state.supervisorId, model: profile.model }), 'nonprimary supervisor model/tools');
  await assertPrimaryUnchanged();
  const currentPermission=await permission();
  if(!state.permissionGrant){
    assert.equal(currentPermission.enabled,false,'Fresh imported role must not inherit supervision');
    const granted=await changePermission(true,'initial-grant');
    state.permissionGrant={via:'market-ui',supervisorId:state.supervisorId,primaryBefore:state.primaryBefore,primaryAfter:await assertPrimaryUnchanged(),enabled:granted.enabled,revision:granted.revision};save();
  }else{assert.equal(currentPermission.enabled,true);assert.equal(state.permissionGrant.via,'market-ui');}
  await closeMarket();
  state.authorityContract='market-ui-nonprimary-v1';state.setupDone = true; save(); await shot('configured'); step('Public Awesome supervisor 1.1.0 installed and explicitly configured through UI');
}
const checks = [ { kind: 'node-check', file: 'tasks.cjs', timeoutMs: 30000 }, { kind: 'node-test', file: 'acceptance.test.cjs', timeoutMs: 30000 } ];
const ACCEPTANCE = `const test = require('node:test');
const assert = require('node:assert/strict');
const {normalizeTasks, summarizeTasks} = require('./tasks.cjs');
test('normalizes titles and default done without mutating input', () => {
 const input=[{id:'a',title:'  First  '},{id:'b',title:'Second',done:true}];
 const before=JSON.stringify(input);
 assert.deepEqual(normalizeTasks(input), [{id:'a',title:'First',done:false},{id:'b',title:'Second',done:true}]);
 assert.equal(JSON.stringify(input),before);
});
test('summarizes actual task state',()=>assert.deepEqual(summarizeTasks(normalizeTasks([{id:'a',title:'A'},{id:'b',title:'B',done:true}])),{total:2,done:1,pending:1}));
test('empty list has zero counts',()=>assert.deepEqual(summarizeTasks(normalizeTasks([])),{total:0,done:0,pending:0}));
test('rejects non-array inputs',()=>{for(const v of [null,{},'tasks']) assert.throws(()=>normalizeTasks(v));});
test('rejects duplicate ids',()=>assert.throws(()=>normalizeTasks([{id:'a',title:'A'},{id:'a',title:'B'}])));
test('rejects invalid records and done values',()=>{for(const v of [null,{id:'',title:'A'},{id:2,title:'A'},{id:'a',title:'  '},{id:'a',title:'A',done:'yes'}]) assert.throws(()=>normalizeTasks([v]));});
`;
const acceptanceSha = crypto.createHash('sha256').update(ACCEPTANCE).digest('hex');
function acceptanceInput() {
  const work = path.join(state.home, 'spaces', state.workerId, 'work');
  assert.equal(fs.realpathSync(path.dirname(work)), path.dirname(work), 'Product worker space must exist without symlinks');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  assert.equal(fs.realpathSync(work), work, 'Worker workspace must not contain symlinks');
  const file = path.join(work, 'acceptance.test.cjs');
  if (fs.existsSync(file)) assert.equal(hash(file), acceptanceSha, 'Executor changed fixed acceptance tests');
  else fs.writeFileSync(file, ACCEPTANCE, { mode: 0o444, flag: 'wx' });
  state.acceptance = { file, sha256: acceptanceSha, provenance: 'Predeclared acceptance input, created by harness before task; executor must leave it unchanged.' }; save();
}
function goal(mode) {
  const staged = mode === 'complete';
  const instruction = staged
    ? '本任务采用预设两阶段交付来验证多轮续派，不声称自然返工。第一轮仅交付正向核心：normalizeTasks支持有效任务列表、裁剪title、done缺省false、不修改原输入；summarizeTasks输出total/done/pending。第一轮先交付这些正向能力，未交付的边界校验如实说明，交回真实宿主验收。收到后续continue再补齐非数组、重复ID、无效record/id/title/done的拒绝规则。不得故意破坏已做好的能力。'
    : '完整实现normalizeTasks与summarizeTasks，包括全部正向和边界规则，交付并运行固定真实验收。';
  const slow = ['stop','revoke'].includes(mode) ? '本轮先用一个本地Node进程正常等待90秒，再检查工程；等待只为给用户主动停止留下操作窗口。' : '';
  return `请直接使用supervision_start，为本机执行BOT ${state.workerId} 启动任务，不要改用普通tasks_send，不要先问问题。原始目标：在执行者工作目录交付无需依赖的Node CommonJS待办数据处理小工程tasks.cjs，导出normalizeTasks和summarizeTasks。normalizeTasks要求数组；每项id为非空字符串且唯一、title裁剪后非空、done可缺省为false但有值必须boolean；不修改输入，保留顺序；summarizeTasks输出total/done/pending。完成标准：固定acceptance.test.cjs全部六组真实断言成功和tasks.cjs语法通过。验收文件由用户预置，必须读取理解，不许修改、删除、跳过、替换测试或增加旁路hook；其SHA256为${acceptanceSha}。maxRounds=${staged ? 4 : 2}。checks必须精确为${JSON.stringify(checks)}。第一轮instruction包含：${instruction} ${slow} 不得读取账号、网络、home资料或修改工作目录外文件。监督者依据真实checksResult：仍缺边界且失败则continue明确补齐实现，保留固定测试；全部通过才complete。`;
}
async function approve() {
  const button = page.locator('[data-approval-allow]').first();
  if (await button.count() && await button.isVisible()) {
    // Every allowance remains an actual product approval button activation.
    await button.click(); state.approvals = (state.approvals || 0) + 1; save();
  }
}
async function submit(mode) {
  assert(state.setupDone && state.workerId && state.supervisorId, 'Run setup first');
  assert.equal(state.authorityContract,'market-ui-nonprimary-v1','Legacy setup cannot satisfy delegated supervision acceptance');
  assert.equal(state.permissionGrant?.via,'market-ui');assert.equal(state.permissionGrant?.enabled,true);
  assert.equal(state.permissionGrant?.supervisorId,state.supervisorId);assert.equal(state.permissionGrant?.primaryBefore,state.primaryBefore);
  assert.equal(state.permissionGrant?.primaryAfter,state.primaryBefore);assert.notEqual(state.supervisorId,state.primaryBefore);
  if (state.missions[mode]) return state.missions[mode]; // Never resend after an uncertain/failed phase.
  await assertPrimaryUnchanged();assert.equal((await permission()).enabled,true,'Explicit supervision grant required');
  acceptanceInput();
  await selectBot(state.supervisorId);
  const before = new Set((await missions()).map(m => m.id));
  state.pendingSubmission = { mode, before: [...before], at: new Date().toISOString() }; save();
  await page.fill('#chat-input', goal(mode)); await shot(mode + '-handover'); await page.click('#btn-send');
  const m = await until(async () => {
    await approve(); const values = await missions(); return values.find(m => !before.has(m.id) && m.workerBotId === state.workerId);
  }, 'new real supervision mission', 300000, 300);
  state.missions[mode] = m.id; delete state.pendingSubmission; save();
  assert.deepEqual(m.checks, checks, 'Actual approved check schema differs from requested Node checks');
  assert(m.checkContract?.node?.sha256 && m.checkContract?.cwd, 'Host did not freeze Node identity and workspace');
  step('Real mission approved: ' + mode + ' / ' + m.id);
  return m.id;
}
function verifyResults(m) {
  assert.equal(hash(state.acceptance.file), acceptanceSha, 'Acceptance criteria changed');
  assert.equal(m.status, 'complete'); assert.deepEqual(m.checks, checks);
  assert.equal(m.checkContract?.repeat, 'each-round-and-before-completion');
  assert.equal(m.checksResult?.length, checks.length);
  for (const result of m.checksResult) {
    assert.equal(result.ok, true); assert.equal(result.exitCode, 0); assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.match(result.inputs?.sha256, /^[a-f0-9]{64}$/); assert(result.receiptId && result.receiptFile);
    const actual = fs.realpathSync(result.receiptFile);
    assert(actual.startsWith(path.join(state.home, 'supervision-evidence', m.id) + path.sep));
    const receipt = readJson(actual);
    assert.equal(receipt.missionId, m.id); assert.equal(receipt.stage, 'complete');
    assert.equal(receipt.ok, true); assert.equal(receipt.inputStable, true);
    assert.equal(receipt.node.sha256, m.checkContract.node.sha256); assert.equal(receipt.cwd, m.checkContract.cwd);
    if (result.kind === 'node-test') {
      assert(result.summary.passed >= 6, 'Expected six actual passing test groups');
      assert.equal(result.summary.failed, 0); assert.equal(result.summary.cancelled, 0);
      assert.equal(result.summary.skipped, 0); assert.equal(result.summary.todo, 0);
    }
  }
}
async function completeMission(mode) {
  const id = await submit(mode);
  const m = await until(async () => {
    await approve(); const v = (await missions()).find(m => m.id === id);
    if (v?.status === 'needs_user' || v?.status === 'paused') throw new Error(mode + ' did not complete: ' + v.status + ': ' + v.reason);
    return v?.status === 'complete' ? v : false;
  }, mode + ' complete with real Node receipts', 30 * 60000, 500);
  verifyResults(m);
  if (mode === 'complete') {
    assert(m.round >= 2 && m.history.some(h => h.action === 'continue'), 'Preset staged delivery must produce a real continue and later completion');
    const evidence = path.join(state.home, 'supervision-evidence', id);
    const receipts = fs.readdirSync(evidence).filter(f => f.endsWith('.json')).map(f => readJson(path.join(evidence, f)));
    assert(receipts.some(r => r.round === 1 && r.check?.kind === 'node-test' && r.ok === false && r.exitCode !== 0), 'Missing real first-stage incomplete-boundary test receipt');
  }
  writeEvidence(mode + '-mission.json', { mission: m, workerTaskIds: await workerIds(id) });
  await shot(mode + '-complete'); step(mode + ' real host Node acceptance passed'); return m;
}
async function restartVerify(id, status, expectedIds) {
  await quit(); await launch();
  await sleep(Number(process.env.OPENBOT_QUIET_MS || 12000));
  const m = (await missions()).find(m => m.id === id);
  assert.equal(m?.status, status); assert.deepEqual(await workerIds(id), expectedIds, 'Restart dispatched an extra worker');
  assert.equal(await page.locator('[data-approval-allow]').count(), 0, 'Unexpected approval after stable restart');
  return m;
}
async function completionPhase() {
  const m = await completeMission('complete'), ids = await workerIds(m.id);
  const restored = await restartVerify(m.id, 'complete', ids); verifyResults(restored);
  state.completeVerified = true; save(); await shot('complete-restart'); step('Preset staged delivery reached complete and survives restart without new worker');
}
async function reviewRecovery() {
  const id = await submit('review-recovery');
  if (!state.reviewQuit) {
    const interrupted = await until(async () => {
      await approve();
      let m, task;
      try {
        m = persistent().find(m => m.id === id);
        task = m?.pending && board()?.find(t => t.id === m.pending.id);
      } catch (_) { return false; } // Atomic disk reads may race a rename; never write task/mission state.
      if (m?.status !== 'active') throw new Error('Review window missed; do not claim review recovery');
      return m.pending?.kind === 'review' && m.pending.phase === 'submitted' && m.verification?.phase === 'done' &&
        task?.status === 'running' && task.executorKind === 'api' && task.transport === 'api' ? { m, task } : false;
    }, 'submitted running read-only API review with checks done', 20 * 60000, 75);
    const ids = await workerIds(id);
    state.reviewQuit = { missionId: id, reviewTaskId: interrupted.task.id, round: interrupted.m.round, workerIds: ids }; save();
    // No screenshot pause here: normal quit must catch the actual real-model review window.
    await quit();
    const persisted = persistent().find(m => m.id === id);
    const prior = board().find(t => t.id === state.reviewQuit.reviewTaskId);
    writeEvidence('review-before-restart.json', { mission: { id: persisted.id, status: persisted.status, pending: persisted.pending, verification: persisted.verification }, task: { id: prior?.id, status: prior?.status, executorKind: prior?.executorKind, transport: prior?.transport } });
    assert.equal(prior?.status, 'interrupted', 'Review finished before normal quit; recovery scenario not exercised');
    await launch();
  }
  const m = await completeMission('review-recovery');
  assert(m.reviewAttempts >= 1, 'No persisted read-only review retry');
  assert.equal(m.round, state.reviewQuit.round, 'Review recovery changed worker round');
  assert.deepEqual(await workerIds(id), state.reviewQuit.workerIds, 'Review recovery re-executed worker');
  const ownTasks = (await tasks()).filter(t => t.parentTaskId === id);
  assert(ownTasks.some(t => /_review_retry_[12]$/.test(t.id) && t.status === 'done'), 'Missing completed review retry task');
  state.reviewRecoveryVerified = true; save(); await shot('review-recovered'); step('Normal quit interrupted API review; restart retried read-only review without worker replay');
}
async function stopPhase() {
  const id = await submit('stop');
  if (!state.stopSnapshot) {
    await until(async () => {
      await approve(); const m = (await missions()).find(m => m.id === id);
      if (m?.status !== 'active') throw new Error('Stop window missed: ' + m?.status);
      return m.pendingKind === 'worker' && (await tasks()).some(t => t.parentTaskId === id && t.botId === state.workerId && t.status === 'running');
    }, 'real worker running before user stop', 20 * 60000, 150);
    await market('installed'); await page.locator('#ob-market .ob-market-row').filter({ hasText: '任务监督 BOT' }).first().click();
    const stop = page.locator(`.ob-market-mission[data-mission-id="${id}"] button`).filter({ hasText: /停止托管|Stop supervising/ });
    await stop.waitFor();
    await page.locator(`.ob-market-mission[data-mission-id="${id}"] .ob-market-mission-head`).scrollIntoViewIfNeeded();
    await stop.scrollIntoViewIfNeeded(); await shot('stop-before-click'); await stop.click();
    await until(async () => (await missions()).some(m => m.id === id && m.status === 'paused'), 'UI stop persists paused', 60000);
    state.stopSnapshot = { id, workerIds: await workerIds(id), round: (await missions()).find(m => m.id === id).round }; save();
  }
  const stopped = await restartVerify(id, 'paused', state.stopSnapshot.workerIds);
  assert.equal(stopped.round, state.stopSnapshot.round);
  await sleep(Number(process.env.OPENBOT_QUIET_MS || 12000));
  assert.deepEqual(await workerIds(id), state.stopSnapshot.workerIds);
  assert((await tasks()).filter(t => t.parentTaskId === id && t.botId === state.workerId).every(t => !['running','queued','pending'].includes(t.status)), 'Stopped worker still active');
  state.stopVerified = true; save(); await shot('stop-restart'); step('UI stop remains paused after normal quit/restart; no new worker');
}
async function revokePhase() {
  const id=await submit('revoke');
  if(!state.revokeSnapshot){
    await until(async()=>{await approve();const m=(await missions()).find(m=>m.id===id);if(m?.status!=='active')throw new Error('Revoke window missed: '+m?.status);return m.pendingKind==='worker'&&(await tasks()).some(t=>t.parentTaskId===id&&t.botId===state.workerId&&t.status==='running');},'real running worker before permission revoke',20*60000,150);
    const revoked=await changePermission(false,'active-revoke');
    const paused=await until(async()=>(await missions()).find(m=>m.id===id&&m.status==='paused'),'revoke durably paused mission',60000);
    state.revokeSnapshot={round:paused.round,workerIds:await workerIds(id),permissionRevision:revoked.revision};save();
  }
  const restored=await restartVerify(id,'paused',state.revokeSnapshot.workerIds);
  assert.equal(restored.round,state.revokeSnapshot.round);assert.equal((await permission()).enabled,!!state.regrantSnapshot,'Persisted permission disagrees with revoke/regrant checkpoint');
  assert((await tasks()).filter(t=>t.parentTaskId===id).every(t=>!['queued','running','pending'].includes(t.status)),'Revoked worker/review remains active');
  if(!state.regrantSnapshot){
    const granted=await changePermission(true,'regrant');assert(granted.revision>state.revokeSnapshot.permissionRevision);
    const paused=(await missions()).find(m=>m.id===id);assert.equal(paused.status,'paused');
    state.regrantSnapshot={missionStatus:paused.status,round:paused.round,workerIds:await workerIds(id),permissionRevision:granted.revision};save();
  }
  await sleep(Number(process.env.OPENBOT_QUIET_MS||12000));
  const current=(await missions()).find(m=>m.id===id);assert.equal(current.status,'paused');assert.equal(current.round,state.revokeSnapshot.round);
  assert.deepEqual(await workerIds(id),state.revokeSnapshot.workerIds);assert.deepEqual(state.regrantSnapshot.workerIds,state.revokeSnapshot.workerIds);
  assert.equal(state.regrantSnapshot.round,state.revokeSnapshot.round);assert.equal(state.regrantSnapshot.missionStatus,'paused');
  assert((await tasks()).filter(t=>t.parentTaskId===id).every(t=>!['queued','running','pending'].includes(t.status)));
  await assertPrimaryUnchanged();state.permissionRevokeVerified=true;save();await shot('regrant-no-resurrection');await closeMarket();
  step('Active UI revocation persisted across restart; UI regrant did not revive the paused mission or create a worker');
}
async function verifyPhase() {
  assert(state.completeVerified && state.reviewRecoveryVerified && state.stopVerified && state.permissionRevokeVerified, 'All real acceptance scenarios must run first');
  const list = await missions();
  for (const kind of ['complete','review-recovery']) verifyResults(list.find(m => m.id === state.missions[kind]));
  assert.equal(list.find(m => m.id === state.missions.stop)?.status, 'paused');
  assert.deepEqual(await workerIds(state.missions.stop), state.stopSnapshot.workerIds);
  assert.equal(list.find(m=>m.id===state.missions.revoke)?.status,'paused');
  assert.deepEqual(await workerIds(state.missions.revoke),state.revokeSnapshot.workerIds);
  await assertPrimaryUnchanged();assert.equal((await permission()).enabled,true);
  writeEvidence('final-missions.json', list);
  await market('installed');
  await page.locator('#ob-market .ob-market-row').filter({hasText:'任务监督 BOT'}).first().click();
  await until(() => page.locator('.ob-market-mission').count().then(n => n >= 4), 'four real market mission cards');
  await shot('final-market-statuses');
  for (const kind of ['complete','review-recovery','stop','revoke']) {
    const heading=page.locator(`.ob-market-mission[data-mission-id="${state.missions[kind]}"] .ob-market-mission-head`);
    await heading.scrollIntoViewIfNeeded(); await shot('final-market-'+kind);
  }
  const card=page.locator(`.ob-market-mission[data-mission-id="${state.missions.complete}"]`);
  await card.locator('details').first().locator(':scope > summary').click();
  const receipt=card.locator('.ob-market-check-receipt').filter({hasText:'acceptance.test.cjs'}).first();
  await receipt.locator(':scope > summary').click();
  await receipt.scrollIntoViewIfNeeded();
  assert.match(await receipt.textContent(), /退出码：0|Exit code: 0/);
  await shot('final-market-node-receipt');
  step('All four real product scenarios verified with market statuses and expanded Node receipt');
}
(async () => {
  if (state.pendingSubmission) throw new Error('Prior UI submission outcome is uncertain. Inspect existing mission/chat before resuming; automatic resubmission is blocked.');
  await launch();
  if (phase === 'setup' || phase === 'all') await setup();
  if (phase === 'complete' || phase === 'all') await completionPhase();
  if (phase === 'review-recovery' || phase === 'all') await reviewRecovery();
  if (phase === 'stop' || phase === 'all') await stopPhase();
  if (phase === 'revoke' || phase === 'all') await revokePhase();
  if (phase === 'verify' || phase === 'all') await verifyPhase();
  await quit();
})().catch(error => { failure = redact(error?.message || error); console.error(failure); }).finally(async () => {
  // Keep all private data/evidence on failure. No force-kill or canonical operations.
  if (app) try { await quit(); } catch (error) { failure = (failure || '') + '; cleanup: ' + redact(error.message); }
  writeEvidence(`receipt-${phase}-${Date.now()}.json`, { ok: !failure, phase, error: failure || null, artifact: state.artifact || { sourceRoot: root }, runtime: state.runtime,
    scenarios: { completeAndRepair: !!state.completeVerified, readOnlyReviewRecovery: !!state.reviewRecoveryVerified, uiStopPersists: !!state.stopVerified, permissionRevokePersists: !!state.permissionRevokeVerified },
    authority:{contract:state.authorityContract||null,permissionGrant:state.permissionGrant||null,supervisorManageBots:state.supervisorManageBots,revokeSnapshot:state.revokeSnapshot||null,regrantSnapshot:state.regrantSnapshot||null},
    presetStagedDelivery: true, stagedDeliveryNote: 'First mission explicitly stages positive core then boundary validation; this is real multi-round delivery, not claimed natural rework.',
    noFixtures: true, noCatalogueOverrides: true, privateUserData: state.home, note: 'Real public market/API/Codex only. Source and packaged runs are distinct; execute final acceptance against frozen actual candidate. Screenshots require independent visual review.' });
  fs.unlinkSync(lock);
  if (failure) process.exitCode = 1;
});
