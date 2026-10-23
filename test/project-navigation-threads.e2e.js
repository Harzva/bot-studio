#!/usr/bin/env node
'use strict';
// Owned packaged Electron acceptance. No installed application or account is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');
const { gracefulClose } = require('./org-chart-fixtures');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const root = path.resolve(__dirname, '..');
const evidenceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/project-navigation-20261022");
const externalEvidenceRoot = "/Volumes/OpenBotProjectNav1022/evidence";
const metaImportEvidenceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/meta-profile-20261022/formal-import");
const metaImportBuildRoot = '/Volumes/酷狼/构建产物/OpenBot/runs/20261022-metaprofile-ec893fdf';
const isEvidencePath = file => [evidenceRoot,externalEvidenceRoot,metaImportEvidenceRoot,metaImportBuildRoot].some(base => file.startsWith(base + "/"));
const nonce = new Date().toISOString().replace(/\W/g, '') + '-' + crypto.randomBytes(6).toString('hex');
const output = process.env.OPENBOT_PROJECT_E2E_OUT || path.join(evidenceRoot, nonce);
const candidate = process.env.OPENBOT_PROJECT_E2E_APP;
const identityPath = process.env.OPENBOT_PROJECT_E2E_IDENTITY;
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function safePath(file, directory) {
  assert(path.isAbsolute(file) && path.normalize(file) === file, 'Absolute normalized paths required');
  let cursor = path.parse(file).root;
  for (const part of file.slice(cursor.length).split(path.sep)) {
    cursor = path.join(cursor, part);
    const s = fs.lstatSync(cursor);
    assert(!s.isSymbolicLink() && fs.realpathSync(cursor) === cursor, 'No symlinks/aliases: ' + cursor);
  }
  const s = fs.statSync(file);
  assert.equal(s.uid, process.getuid(), 'Must own ' + file);
  assert(directory ? s.isDirectory() : s.isFile(), 'Unexpected path type ' + file);
  return s;
}
function verifyCandidate() {
  assert(candidate && identityPath, 'Set OPENBOT_PROJECT_E2E_APP and OPENBOT_PROJECT_E2E_IDENTITY to the frozen candidate');
  assert(isEvidencePath(candidate) && candidate.endsWith('/OpenBot.app'), 'Candidate must belong to this task evidence tree');
  assert(isEvidencePath(identityPath), 'Identity must belong to this task evidence tree');
  safePath(candidate, true); const identityStat = safePath(identityPath, false);
  assert.equal(identityStat.nlink, 1); assert.equal(identityStat.mode & 0o777, 0o600);
  const identity = JSON.parse(fs.readFileSync(identityPath));
  assert.equal(identity.candidateApp, candidate); assert.equal(identity.sourceRoot, root);
  const source = fingerprint(root, 'desktop', { rejectSymlinks: true });
  assert.equal(identity.sourceSha256, source.sourceSha256);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  safePath(archive, false); safePath(executable, false); fs.accessSync(executable, fs.constants.X_OK);
  assert.equal(digest(archive), identity.asarSha256);
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  assert.equal(build.sourceSha256, source.sourceSha256); assert.deepEqual(build.files, source.files);
  assert.deepEqual(build.uiBaseline, checkUiBaseline(root));
  assert.equal(identity.uiProtectedSha256, build.uiBaseline.protectedSha256);
  const pkg = require('../package.json'); assert.equal(identity.version, pkg.version);
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  return { source, executable, identity };
}
assert(path.isAbsolute(output) && path.normalize(output) === output && isEvidencePath(output));
assert(!fs.existsSync(output), 'Run output must be fresh');
const sourceMode = process.argv.includes('--source');
assert(!sourceMode || (!candidate && !identityPath), 'Source mode cannot silently ignore candidate parameters');
const frozen = sourceMode ? { source:fingerprint(root), executable:require('electron'), identity:null } : verifyCandidate();
const verifyFrozen = () => { if (sourceMode) assert.equal(fingerprint(root).sourceSha256, frozen.source.sourceSha256, 'Source changed during run'); else verifyCandidate(); };
if (process.argv.includes('--preflight')) { console.log(JSON.stringify({ candidate, identityPath, output, sourceSha256: frozen.source.sourceSha256 })); process.exit(0); }
fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 }); safePath(path.dirname(output), true);
fs.mkdirSync(output, { mode: 0o700 });
const profileRoot = process.env.OPENBOT_PROJECT_E2E_PROFILE_ROOT || output;
if (profileRoot !== output) {
  assert(path.isAbsolute(profileRoot) && path.normalize(profileRoot) === profileRoot);
  assert(profileRoot.startsWith('/Volumes/OpenBotProjectNav1022/runs/'), 'External profile stays in owned task runs');
  assert(!fs.existsSync(profileRoot),'External profile run must be fresh');
  fs.mkdirSync(path.dirname(profileRoot),{recursive:true,mode:0o700}); safePath(path.dirname(profileRoot),true);
  fs.mkdirSync(profileRoot,{mode:0o700}); safePath(profileRoot,true);
}
const owned = Object.fromEntries(['home','profile','bin','tmp','config','data','cache','state','project-a','project-b'].map(key => [key, path.join(profileRoot, key)]));
for (const dir of Object.values(owned)) fs.mkdirSync(dir, { mode: 0o700 });
fs.writeFileSync(path.join(owned['project-a'], 'acceptance.txt'), 'PROJECT_A_' + nonce);
fs.writeFileSync(path.join(owned['project-b'], 'acceptance.txt'), 'PROJECT_B_' + nonce);
const report = { ok: false, sourceFingerprint:{start:frozen.source.sourceSha256,end:null,stable:null}, candidate, identity: frozen.identity, output, profileRoot, checks: [], screenshots: [], runtime: [], calls: [], errors: [], exits: [], archives: [] };
const save = () => fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
save();
const pass = title => { report.checks.push(title); save(); console.log('PASS ' + title); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, title, timeout = 30000) { const end = Date.now() + timeout; while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(80); } throw new Error('Timeout: ' + title); }
const sockets = new Set();
const server = http.createServer(async (req, res) => {
  try {
    assert(req.url.endsWith('/chat/completions'), 'Only owned chat API endpoint');
    const parts = []; for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts)); report.calls.push(body); save();
    const user = [...body.messages].reverse().find(item => item.role === 'user');
    const text = typeof user.content === 'string' ? user.content : JSON.stringify(user.content);
    if (text.includes('OWNED_SLOW')) return;
    if(body.stream) {
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      res.write('data: ' + JSON.stringify({id:'owned-' + report.calls.length,model:body.model,choices:[{index:0,delta:{role:'assistant',content:'OWNED_REPLY ' + text},finish_reason:null}]}) + '\n\n');
      res.write('data: ' + JSON.stringify({id:'owned-' + report.calls.length,model:body.model,choices:[{index:0,delta:{},finish_reason:'stop'}]}) + '\n\n');
      res.end('data: [DONE]\n\n'); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'owned-' + report.calls.length, model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OWNED_REPLY ' + text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  } catch (error) { report.errors.push(error.message); res.writeHead(500); res.end(); }
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
let app, page, exitPromise;
async function launch() {
  verifyFrozen();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/OPENBOT|GROKBOT|API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|MOONSHOT|KIMI|CLAUDE|CODEX_HOME/.test(key) || ['NODE_OPTIONS','ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  Object.assign(env, { HOME: owned.home, OPENBOT_USERDATA: owned.profile, CODEX_HOME: path.join(owned.home,'.codex'), CLAUDE_CONFIG_DIR: path.join(owned.home,'.claude'), KIMI_HOME: path.join(owned.home,'.kimi'), XDG_CONFIG_HOME: owned.config, XDG_DATA_HOME: owned.data, XDG_CACHE_HOME: owned.cache, XDG_STATE_HOME: owned.state, TMPDIR: owned.tmp, PATH: owned.bin + ':/usr/bin:/bin', OPENBOT_CODEX_HISTORY_SOURCES: '[]', FAKE_AGENT_FAST:'1', FAKE_AGENT_REPLY:'OWNED_KIMI_REPLY', FAKE_AGENT_ACP_CONFIG:'1', FAKE_AGENT_LOG:path.join(output,'kimi-protocol.jsonl') });
  app = await _electron.launch({ executablePath: frozen.executable, args: sourceMode ? [root] : [], cwd: owned.home, env, timeout: 45000 });
  exitPromise = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({code, signal})));
  app.process().stderr?.on('data', bytes => fs.appendFileSync(path.join(output,'stderr.log'), bytes));
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  await page.emulateMedia({colorScheme:null,reducedMotion:'reduce'});
  // Enforce loopback for Electron requests; inherited credentials and provider configuration are absent.
  await app.evaluate(({session}, port) => session.defaultSession.webRequest.onBeforeRequest({ urls:['http://*/*','https://*/*'] }, (details, cb) => { const u = new URL(details.url); cb({cancel: !(u.hostname === '127.0.0.1' && u.port === String(port))}); }), server.address().port);
  page.on('pageerror', error => { report.errors.push(error.message); save(); });
  await page.locator('#chat-input').waitFor();
  const runtime = await app.evaluate(({app}) => ({userData:app.getPath('userData'),home:process.env.HOME,platformHome:app.getPath('home'),nodeHome:process.getBuiltinModule('node:os').homedir(),executable:process.execPath,packaged:app.isPackaged}));
  assert.equal(runtime.userData, owned.profile); assert.equal(runtime.home, owned.home); assert.equal(runtime.nodeHome,owned.home); assert.equal(fs.realpathSync(runtime.executable), fs.realpathSync(frozen.executable)); assert.equal(runtime.packaged,!sourceMode);
  const info = await page.evaluate(() => window.grokbot.info()); assert.equal(info.runtime.build.sourceSha256, frozen.source.sourceSha256);
  report.runtime.push(runtime); save();
}
async function close() {
  if (!app) return;
  const proof = await gracefulClose(app, output); app = null; page = null;
  const exit = await exitPromise; assert.deepEqual(exit, { code:0, signal:null }); assert(proof.graceful);
  report.exits.push({ ...exit, proof });
  const archive = await waitForProfileArchive({ home:owned.profile, archiveRoot:owned.profile + '.unified-recovery', timeoutMs:120000 });
  assert.equal(archive.status,'complete'); report.archives.push(archive); save();
}
const state = () => page.evaluate(() => window.grokbot.loadState());
async function capture(name) { await page.screenshot({path:path.join(output,name + '.png'),animations:'disabled'}); report.screenshots.push(name + '.png'); save(); }
const workspace = () => page.evaluate(() => window.grokbot.unifiedWorkspaceState({spaceId:'personal',scopeRevision:1}));
async function command(action, payload) {
  const result = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {spaceId:'personal',scopeRevision:1,operationId:'project-e2e:' + crypto.randomUUID(),action,...payload});
  assert.equal(result.ok,true,JSON.stringify(result)); return result;
}
const threadDetail = id => page.evaluate(id=>window.grokbot.unifiedWorkspaceDetail({spaceId:'personal',scopeRevision:1,ref:{type:'Thread',id}}),id);
const currentPage = () => page.locator('.ouw-page:not([hidden])');
let project, rootId, lastThread;
async function openProject() {
  await page.locator('.ouw-switcher [data-ouw-view="projects"]').click();
  await page.locator('[data-ouw-project-id="' + project.id + '"] .ouw-project-title').click();
}
async function menu(action) {
  await page.locator('[data-ouw-project-id="' + project.id + '"]').click({button:'right'});
  await page.locator('[data-ouw-project-action="' + action + '"]').click();
}
async function assertThreadGrouping(thread) {
  const projectRows=page.locator('[data-ouw-project-id="' + project.id + '"] .ouw-thread-row').filter({hasText:thread.title});
  await projectRows.waitFor({state:'visible'});
  assert.equal(await projectRows.count(),1,'independent thread appears in owning Project group');
  const allRows=page.locator('.ouw-sidebar-list .ouw-thread-row').filter({hasText:thread.title});
  assert.equal(await allRows.count(),1,'thread has no duplicate in Unassigned or another Project');
  report.threadGrouping=report.threadGrouping||[]; report.threadGrouping.push({threadId:thread.id,title:thread.title,projectId:project.id,owningGroupCount:1,totalSidebarCount:1,primaryTaskId:thread.primaryTaskId||null});
}
async function createThread(title, choice) {
  await openProject();
  await currentPage().getByRole('button',{name:'新建任务会话',exact:true}).click();
  await page.locator('[data-ouw-thread-title]').fill(title);
  if(choice) await page.locator('[data-ouw-thread-executor-choice]').selectOption(choice);
  else assert.equal(await page.locator('[data-ouw-thread-executor-choice]').inputValue(),'default');
  assert.equal(await page.locator('[data-ouw-thread-project-choice]').inputValue(),project.id);
  await page.locator('[data-ouw-thread-root-choice]').selectOption(rootId);
  await page.locator('[data-ouw-thread-create]').click();
  const thread = await until(async () => (await workspace()).threads.find(t => t.title === title),'created thread');
  assert.equal(thread.primaryProjectId,project.id); assert.equal(thread.rootId,rootId);
  await page.locator('.ouw-composer-input').waitFor({state:'visible'});
  assert.equal(thread.primaryTaskId,null,'independent project Thread needs no WorkTask');
  await assertThreadGrouping(thread);
  lastThread = thread; return thread;
}
async function sendThread(text) {
  const before = report.calls.length;
  await page.locator('.ouw-composer-input').fill(text);
  await page.locator('.ouw-composer-actions').getByRole('button',{name:'发送',exact:true}).click();
  await until(() => report.calls.length > before,'loopback received turn');
  await until(async () => (await currentPage().innerText()).includes('OWNED_REPLY ' + text),'real response rendered');
}
async function acceptance() {
  const initial = await workspace(); assert.equal(initial.ok,true);
  const owner = initial.bots.find(b => b.sourceRef?.nativeId === 'project-navigation-owner') || initial.bots[0]; assert(owner);
  project = (await command('createProject',{name:'真实工程 ' + nonce,description:'Owned test project'})).entity;
  await app.evaluate(({dialog},directory) => { dialog.showOpenDialog = async () => ({canceled:false,filePaths:[directory]}); },owned['project-a']);
  await page.reload(); await page.locator('#chat-input').waitFor();
  await openProject();
  const keyboardMenu = page.locator('[data-ouw-project-menu-id="' + project.id + '"]');
  await keyboardMenu.focus(); await keyboardMenu.press('Enter');
  assert.equal(await keyboardMenu.getAttribute('aria-expanded'),'true');
  await page.keyboard.press('ArrowDown'); await capture('project-menu-keyboard'); await page.keyboard.press('Escape');
  assert.equal(await keyboardMenu.getAttribute('aria-expanded'),'false');
  pass('Project menu supports keyboard open, focus navigation and Escape');
  await menu('pinProject');
  await until(async () => (await workspace()).preferences.pinnedProjectIds.includes(project.id),'pin persisted');
  let snapshot = await workspace(); rootId = snapshot.navigation.projectRoots[project.id][0]; assert(rootId);
  assert.equal(snapshot.roots.find(r => r.id === rootId).pinned,true);
  await command('relate',{subjectRef:{type:'BotInstanceRef',id:owner.id},predicate:'bot_owns_project',objectRef:{type:'Project',id:project.id}});
  await command('relate',{subjectRef:{type:'BotInstanceRef',id:owner.id},predicate:'bot_owns_root',objectRef:{type:'RootBinding',id:rootId}});
  // The menu correctly offers unpin after pin. Repeat the production IPC explicitly to test idempotence.
  const duplicatePin = await page.evaluate(input => window.grokbot.unifiedWorkspaceProjectNavigation(input),{spaceId:'personal',scopeRevision:1,operationId:'project-e2e:repeat:' + crypto.randomUUID(),action:'pinProject',projectId:project.id});
  assert.equal(duplicatePin.ok,true,JSON.stringify(duplicatePin)); snapshot = await workspace();
  assert.equal(snapshot.preferences.pinnedProjectIds.filter(id => id === project.id).length,1);
  assert.equal(snapshot.navigation.projectRoots[project.id].length,1); pass('Real right click pin; repeated production IPC pin deduplicates roots and preference');
  await menu('unpinProject'); await until(async () => !(await workspace()).preferences.pinnedProjectIds.includes(project.id),'unpin persisted');
  await menu('pinProject'); await menu('openProjectFiles');
  await wait(1000); report.navigationText=await page.locator('body').innerText(); await capture('project-files-navigation');
  await until(async () => (await currentPage().innerText()).includes(owned['project-a']),'Project root file navigation');
  pass('Right click unpin, repin and associated real directory navigation'); await capture('pinned-project-files');
  await page.locator('.ouw-switcher [data-ouw-view="bots"]').click();
  await page.locator('[data-ouw-bot-relations-menu-id="project-navigation-owner"]').click();
  await page.locator('[data-ouw-bot-relations="project-navigation-owner"]').click();
  await currentPage().locator('[data-ouw-bot-open-files]').waitFor();
  await require('./ui-helpers').appAction(page,'#btn-settings');
  await page.locator('#set-sidebar-view-projects').uncheck();
  await page.locator('#set-sidebar-view-files').uncheck();
  await until(async () => JSON.stringify((await state()).sidebarViews) === '["bots"]','hidden sidebar preferences');
  await page.locator('#set-close').click();
  const assertHiddenTabs = async () => {
    assert.equal(await page.locator('.ouw-switcher [data-ouw-view="projects"]').count(),0);
    assert.equal(await page.locator('.ouw-switcher [data-ouw-view="files"]').count(),0);
  };
  await assertHiddenTabs();
  await currentPage().locator('[data-ouw-bot-open-files]').click();
  await until(async () => (await currentPage().innerText()).includes(owned['project-a']),'Bot direct root with sidebar hidden');
  await assertHiddenTabs(); await capture('hidden-tabs-bot-root');
  const centralTree=page.locator('[data-ouw-central-root-tree="' + rootId + '"]');
  await centralTree.waitFor({state:'visible'});
  await centralTree.locator('[data-ouw-tree-item-kind="file"][data-ouw-tree-item-root="' + rootId + '"]').filter({hasText:'acceptance.txt'}).click();
  await until(async ()=>(await currentPage().innerText()).includes('PROJECT_A_' + nonce),'real central tree file preview contents');
  await assertHiddenTabs(); await capture('hidden-central-file-preview');
  await page.locator('[data-ouw-back]').click();
  await centralTree.waitFor({state:'visible'});
  await assertHiddenTabs(); pass('Hidden Files view central tree opens actual FileRef preview and returns to directory');
  await page.locator('[data-ouw-back]').click();
  await currentPage().locator('[data-ouw-relation-predicate="bot_owns_project"]').click();
  await until(async () => (await page.locator('[data-ouw-title]').innerText()).includes(project.name),'Bot direct project with sidebar hidden');
  await assertHiddenTabs(); pass('Bot project and root associations open main area while hidden sidebar entries remain absent');
  await require('./ui-helpers').appAction(page,'#btn-settings');
  await page.locator('#set-sidebar-view-projects').check(); await page.locator('#set-sidebar-view-files').check();
  await page.locator('#set-close').click();
  const catalog = await page.evaluate(() => window.grokbot.unifiedWorkspaceThreadExecutors({spaceId:'personal',scopeRevision:1}));
  assert.equal(catalog.defaultChoiceId,'default'); report.catalog = catalog;
  const alt = catalog.choices.find(c => c.model === 'owned-alt-model' && c.available);
  const kimi = catalog.choices.find(c => /kimi/i.test(c.id) && c.available); assert(alt,'owned API profile listed'); assert(kimi,'owned Kimi ACP listed');
  const first = await createThread('独立会话 A ' + nonce); assert.equal(first.executionBinding.executorId,'dsh');
  await sendThread('CONTEXT_A_' + nonce); await capture('dsh-default-thread'); assert.equal(report.calls.at(-1).model,'owned-default');
  const second = await createThread('独立会话 B ' + nonce,alt.id); assert.equal(second.executionBinding.model,'owned-alt-model');
  await sendThread('CONTEXT_B_' + nonce); await capture('dsh-alt-thread'); assert.equal(report.calls.at(-1).model,'owned-alt-model');
  assert(!JSON.stringify(report.calls.at(-1).messages).includes('CONTEXT_A_' + nonce),'new session independent context');
  pass('Default DSH and configured alternate API model have project, directory and independent contexts');
  const before = report.calls.length;
  await page.locator('.ouw-composer-input').fill('OWNED_SLOW_' + nonce);
  await page.locator('.ouw-composer-actions').getByRole('button',{name:'发送',exact:true}).click();
  await until(() => report.calls.length > before,'slow request actually received');
  await currentPage().getByRole('button',{name:'停止运行',exact:true}).click();
  await until(async () => !(await currentPage().getByRole('button',{name:'停止运行',exact:true}).isVisible()),'stopped run'); pass('Real API request stops');
  await until(async () => (await threadDetail(second.id)).runs.some(r => r.threadId === second.id && r.status === 'canceled'),'durable canceled Run');
  report.stoppedThreadId=second.id; report.callsBeforeNative=report.calls.length;
  const native = await createThread('原生 Kimi 会话 ' + nonce,kimi.id);
  await page.locator('.ouw-composer-input').fill('KIMI_CONTEXT_' + nonce);
  await page.locator('.ouw-composer-actions').getByRole('button',{name:'发送',exact:true}).click();
  const events = () => fs.existsSync(path.join(output,'kimi-protocol.jsonl')) ? fs.readFileSync(path.join(output,'kimi-protocol.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  await until(() => events().some(e => e.method === 'session/prompt'),'native ACP prompt');
  assert(events().some(e => e.method === 'session/new' && e.params.cwd === owned['project-a']),'native directory');
  await until(async () => (await threadDetail(native.id)).runs.some(r=>r.status==='done'),'native durable completed Run');
  const nativeDetail=await threadDetail(native.id); report.nativeDetail=nativeDetail;
  assert(nativeDetail.messages.some(m=>m.role==='bot'),'native response persisted');
  report.threadMessages={};
  for(const thread of [first,second,native]) report.threadMessages[thread.id]=(await threadDetail(thread.id)).messages;
  assert(!(await threadDetail(second.id)).messages.some(m=>m.role==='bot' && String(m.text).includes('OWNED_SLOW')),'canceled turn has no late success');
  report.threadIds = [first.id,second.id,native.id]; pass('Native Kimi uses real subprocess ACP fixture and authorized project directory');
  await capture('native-thread');
  for(const variant of [{width:1440,theme:'light'},{width:980,theme:'dark'}]) {
    await page.setViewportSize({width:variant.width,height:900});
    const appearance = await page.evaluate(theme=>window.grokbot.setAppearance(theme),variant.theme); assert.equal(appearance.ok,true);
    await page.waitForFunction(dark=>window.matchMedia('(prefers-color-scheme: dark)').matches===dark,variant.theme==='dark');
    report.visualThemes=report.visualThemes||[]; report.visualThemes.push(await page.evaluate(()=>({dark:window.matchMedia('(prefers-color-scheme: dark)').matches,background:getComputedStyle(document.querySelector('.ouw-content')).backgroundColor})));
    await wait(250); await capture('native-' + variant.width + '-' + variant.theme);
  }
  await page.locator('.ouw-page-host').hover(); await page.mouse.wheel(0,5000); await wait(250);
  report.scrollProof=await page.evaluate(()=>{const host=document.querySelector('.ouw-page-host'),composer=document.querySelector('.ouw-composer-host');return{input:'hover+mouse.wheel',scrollTop:host.scrollTop,clientHeight:host.clientHeight,scrollHeight:host.scrollHeight,hostBottom:host.getBoundingClientRect().bottom,composerTop:composer.getBoundingClientRect().top,lastText:document.querySelector('.ouw-page:not([hidden])').innerText.slice(-1200)}});
  assert(report.scrollProof.scrollTop+report.scrollProof.clientHeight>=report.scrollProof.scrollHeight-2,'real wheel reaches bottom');
  assert(report.scrollProof.hostBottom<=report.scrollProof.composerTop+1,'composer does not overlap scroll area');
  await capture('native-980-dark-scrolled');
  if(process.env.OPENBOT_PROJECT_E2E_VISUAL_PAUSE==='1') {
    fs.writeFileSync(path.join(output,'visual-ready.json'),JSON.stringify({pid:app.process().pid,output,release:path.join(output,'visual-release')}));
    await until(()=>fs.existsSync(path.join(output,'visual-release')),'bounded native visual review',180000);
    await capture('native-980-dark-scrolled');
  }
}

(async () => {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  fs.writeFileSync(path.join(owned.profile,'config.json'), JSON.stringify({apiKey:'OWNED_LOCAL_FIXTURE',baseUrl:'http://127.0.0.1:' + server.address().port + '/v1',model:'owned-default',profiles:[{id:'owned-alt',name:'Owned alternate API',apiKey:'OWNED_LOCAL_FIXTURE',baseUrl:'http://127.0.0.1:' + server.address().port + '/v1',model:'owned-alt-model'}]}));
  const bot = {id:'project-navigation-owner',name:'工程验收 Bot',avatar:'orbit',model:'owned-default',harness:'dsh',toolsEnabled:false,containerEnabled:false,persona:'Owned fixture',messages:[{id:'legacy-message',role:'user',text:'LEGACY_MESSAGE_' + nonce,legacyExtra:{keep:true}}],files:[],skills:[],channels:{},memory:{profile:'OWNED_MEMORY',journal:[]},legacyExtra:{keep:true}};
  assert(new Store(owned.profile).save({bots:[bot],activeId:bot.id,primaryBotId:bot.id,view:'chat',configOpen:false,sidebarViews:['bots','projects','files'],shared:{files:[],skills:[]}}).ok);
  fs.writeFileSync(path.join(owned.profile,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
  fs.writeFileSync(path.join(owned.bin,'kimi'),'#!' + process.execPath + '\nrequire(' + JSON.stringify(path.join(root,'test/fake-agent.js')) + ');\n',{mode:0o700});
  await launch(); await acceptance(); await close(); await launch();
  await page.locator('.ouw-switcher [data-ouw-view="projects"]').click();
  await page.locator('.ouw-thread-row').filter({hasText:lastThread.title}).click();
  await until(async () => (await page.locator('[data-ouw-title]').innerText()).includes(lastThread.title),'user reopens persisted thread');
  const persisted = (await state()).bots.find(b => b.id === bot.id);
  assert.deepEqual(persisted.legacyExtra,bot.legacyExtra); assert.deepEqual(persisted.messages.find(m => m.id === 'legacy-message'),bot.messages[0]);
  const reopened = await workspace();
  assert((await threadDetail(report.stoppedThreadId)).runs.some(r=>r.threadId===report.stoppedThreadId && r.status==='canceled'));
  assert.equal(report.calls.length,report.callsBeforeNative,'native and reopen never resend stopped API request');
  assert(reopened.preferences.pinnedProjectIds.includes(project.id),'pin survives normal reopen');
  for (const id of report.threadIds) { assert(reopened.threads.some(t => t.id === id),'thread survives reopen: ' + id); assert.deepEqual((await threadDetail(id)).messages,report.threadMessages[id],'messages survive reopen'); }
  for(const id of report.threadIds) await assertThreadGrouping(reopened.threads.find(t=>t.id===id));
  const reopenedThread = reopened.threads.find(t => t.id === lastThread.id);
  assert.deepEqual(reopenedThread.executionBinding,lastThread.executionBinding,'executor choice survives reopen');
  assert.equal(reopenedThread.primaryProjectId,project.id); assert.equal(reopenedThread.rootId,rootId);
  await capture('reopened'); await close(); verifyFrozen();
  assert.equal(report.errors.length,0,'No page or fixture errors');
  pass('Normal reopen preserves legacy Bot and message fields'); report.ok = true;
})().catch(async error => { report.errors.push(error.stack); process.exitCode = 1; if(page) { try { report.failureText=await page.locator('body').innerText(); await capture('failure'); } catch (_) {} } }).finally(async () => {
  try { await close(); } catch(error) { report.errors.push(error.stack); process.exitCode = 1; }
  report.sourceFingerprint.end=fingerprint(root).sourceSha256; report.sourceFingerprint.stable=report.sourceFingerprint.start===report.sourceFingerprint.end;
  for (const socket of sockets) socket.destroy(); server.close(); save();
});
