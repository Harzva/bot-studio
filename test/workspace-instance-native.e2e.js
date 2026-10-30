'use strict';
// Real Electron -> preload -> main -> organization storage, using
// one owned profile with no credentials. Canonical App and user data are excluded.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const root = path.resolve(__dirname, '..');
const candidate = process.env.OPENBOT_INSTANCE_CANDIDATE_APP;
let packageIdentity = null;
if (candidate) {
  assert.match(candidate, /^\/Volumes\/T7\/OpenBot\/build-runs\/build\.[^/]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/);
  assert.equal(fs.realpathSync(candidate), candidate, 'candidate must be the actual managed output');
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = require('../package.json');
  const source = require('../src/build-fingerprint').fingerprint(root);
  assert.equal(build.sourceSha256, source.sourceSha256, 'candidate must match the tested source');
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root));
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  packageIdentity = { app: candidate, version: pkg.version, sourceSha256: source.sourceSha256,
    asarSha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex') };
}
const out = process.env.OPENBOT_UI_EVIDENCE;
if (!out || !path.isAbsolute(out)) throw new Error('Set an owned absolute OPENBOT_UI_EVIDENCE path');
fs.mkdirSync(out, { recursive: true });
const owned = createIsolatedUiHome('instance-native-');
const results = [], shots = [], exits = [], errors = [];
let app, page, failure;
const record = name => { results.push(name); console.log('PASS ' + name); };
const bot = (id, name) => ({ id, name, persona: 'CLASS_DEFAULT_PERSONA', model: '', harness: 'dsh', agent: null,
  executionLocation: 'local', avatar: 'pal-peek', color: '#7aa2f7', toolsEnabled: false, containerEnabled: false,
  messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 });
const state = { bots: [bot('brain', '协调员'), bot('analyst', '分析师')], activeId: 'analyst', primaryBotId: 'brain',
  hiddenBotIds: [], view: 'chat', configOpen: false, orgMinimal: false, shared: { files: [], skills: [] } };
assert.equal(new Store(owned.profile).save(state).ok, true);
async function invoke(method, input) { return page.evaluate(({method, input}) => window.grokbot[method](input), {method, input}); }
async function launch() {
  app = await _electron.launch({ executablePath: candidate ? path.join(candidate, 'Contents/MacOS/OpenBot') : require('electron'), args: candidate ? [] : [root], cwd: root, env: owned.env, timeout: 30000 });
  page = await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#chat-input').waitFor();
  const identity = await app.evaluate(({app}) => ({ path: app.getAppPath(), data: app.getPath('userData'), packaged: app.isPackaged }));
  assert.equal(identity.path, candidate ? path.join(candidate, 'Contents/Resources/app.asar') : root);
  assert.equal(identity.data, owned.profile); assert.equal(identity.packaged, !!candidate);
  assert.equal((await invoke('getConfig')).hasKey, false);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 900));
}
async function openEditor(scope) {
  await page.evaluate(scope => window.OpenBotOrgWorkspaces.openAssetsFor(scope), scope);
  await page.locator('#org-workspaces-assets-tab-instance').click();
  await page.locator('#org-workspaces-instance-name').waitFor();
}
async function capture(name) { const file = path.join(out, name + '.png'); await page.screenshot({ path: file }); shots.push(file); }
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const done = new Promise(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve({code:child.exitCode,signal:child.signalCode}); else child.once('exit',(code,signal)=>resolve({code,signal})); });
  const impl = closing._connection?.toImpl?.(closing);
  const nodeSocket = impl?._nodeConnection?._transport?._ws;
  const browserSocket = impl?._browserContext?._browser?._connection?._transport?._ws;
  assert.equal(require('playwright-core/package.json').version, '1.62.1');
  assert.equal(typeof nodeSocket?.terminate, 'function'); assert.equal(typeof browserSocket?.terminate, 'function');
  const marker = path.join(out, 'quit-' + child.pid + '.txt');
  await closing.evaluate(({app}, marker) => {
    const fs = process.getBuiltinModule('fs');
    app.once('quit', () => fs.writeFileSync(marker, 'quit'));
    setTimeout(() => { process.getBuiltinModule('inspector').close(); app.quit(); }, 500);
  }, marker);
  nodeSocket.terminate();
  const deadline = Date.now() + 45000;
  while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  assert(fs.existsSync(marker), 'owned Electron must emit normal quit');
  browserSocket.terminate();
  let timer;
  const result = await Promise.race([done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('owned Electron exit timeout')),10000);})]);
  clearTimeout(timer); exits.push({pid:child.pid,...result,normalQuit:true});
  assert.equal(result.code,0); assert.equal(result.signal,null);
}
(async () => {
  try {
    await launch(); record('isolated native App starts with no model key');
    const before = await invoke('loadState');
    await page.locator('#btn-more').click();
    await page.locator('#toggle-config').click();
    assert.match(await page.locator('#config-panel .inspector-heading').innerText(), /Bot 类设置|Bot class settings/);
    await capture('native-class-settings');
    record('personal inspector clearly labels class settings and their scope');
    const aState = await invoke('orgWorkspaceCreate', {name:'财务研究',leaderBotId:'brain',memberBotIds:['brain','analyst']});
    const a = {spaceId:aState.spaces.at(-1).id,botId:'analyst'};
    const bState = await invoke('orgWorkspaceCreate', {name:'市场研究',leaderBotId:'brain',memberBotIds:['brain','analyst']});
    const b = {spaceId:bState.spaces.at(-1).id,botId:'analyst'};
    const firstA = await invoke('orgWorkspaceInstanceRead',a), firstB = await invoke('orgWorkspaceInstanceRead',b);
    assert.notEqual(firstA.instance.instanceId,firstB.instance.instanceId);
    await openEditor(a);
    await page.locator('#org-workspaces-instance-name').fill('财务分析师');
    await page.locator('#org-workspaces-instance-persona').fill('A_SPACE_PERSONA: 核对财务口径和证据。');
    await page.locator('#org-workspaces-instance-save').click();
    await page.waitForFunction(() => document.querySelector('#org-workspaces-instance-status')?.textContent.includes('保存内容已核对'));
    const savedA=await invoke('orgWorkspaceInstanceRead',a);
    assert.equal(savedA.instance.profile.name,'财务分析师');
    assert.equal(savedA.instance.revision,firstA.instance.revision+1);
    assert.deepEqual((await invoke('orgWorkspaceInstanceRead',b)).instance,firstB.instance);
    assert.deepEqual((await invoke('loadState')).bots,before.bots);
    record('real DOM save persists A instance, preserving B and the class');
    await capture('native-instance-saved');
    await openEditor(b);
    assert.equal(await page.locator('#org-workspaces-instance-name').inputValue(),firstB.instance.profile.name);
    assert.equal(await page.locator('#org-workspaces-instance-persona').inputValue(),firstB.instance.profile.persona);
    record('switching to B reads its own independent properties');
    const rejected=await invoke('orgWorkspaceInstanceSave',{...a,expectedRevision:firstA.instance.revision,patch:{name:'stale'}});
    assert.equal(rejected.ok,false);assert.equal(rejected.code,'STALE_REVISION');
    const invalid=await invoke('orgWorkspaceInstanceSave',{...a,expectedRevision:savedA.instance.revision,patch:{toolsEnabled:true}});
    assert.equal(invalid.ok,false);
    assert.equal((await invoke('orgWorkspaceInstanceRead',a)).instance.revision,savedA.instance.revision);
    record('real preload/main rejects stale writes and permission fields');
    await close(); await launch();
    assert.deepEqual((await invoke('orgWorkspaceInstanceRead',a)).instance,savedA.instance);
    assert.deepEqual((await invoke('orgWorkspaceInstanceRead',b)).instance,firstB.instance);
    await openEditor(a);
    assert.equal(await page.locator('#org-workspaces-instance-name').inputValue(),'财务分析师');
    await capture('native-instance-reopened');
    record('normal quit and reopen preserve stable instance identity and saved properties');
    assert.deepEqual(errors, [], 'no renderer errors');
  } catch(error) { failure=error; console.error(error); }
  finally { try {await close();} catch(error) {failure ||= error; console.error(error);} }
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({source:root,packageIdentity,owned:owned.owned,profile:owned.profile,checks:results,shots,exits,errors,failure:failure?.stack||null},null,2));
  if(failure)process.exitCode=1;
})().catch(error=>{console.error(error);process.exitCode=1;});
