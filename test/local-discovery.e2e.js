'use strict';
const fullHarness = require('./full-integration-candidate-helper');
// Real isolated Electron -> preload -> main -> DSH -> owned loopback model.
// Only native picker results are shimmed. Screenshots require separate Luna QA.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { fingerprint } = require('../src/build-fingerprint');
const { gracefulClose } = require('./org-chart-fixtures');
const { appAction, more } = require('./ui-helpers');
const root = path.resolve(__dirname, '..');
const selectedApp = process.argv[2];
const selectionScenario = process.env.OPENBOT_IMPORT_SELECTION_SCENARIO;
if (selectedApp) {
  const actual = fs.realpathSync(selectedApp);
  for (const canonical of [path.join(os.homedir(), 'Applications', 'OpenBot.app'),'/Applications/OpenBot.app']) {
    const resolved = fs.existsSync(canonical) ? fs.realpathSync(canonical) : canonical;
    assert(actual !== resolved && !actual.startsWith(resolved + path.sep), 'Never launch canonical App for this fixture');
  }
}
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
const output = path.resolve(process.env.OPENBOT_DISCOVERY_EVIDENCE || require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/meta-profile-20261022/implementation/e2e-source"));
fullHarness.validateFullIntegrationOutput(output);
const candidateIdentity=selectedApp?fullHarness.validateFullIntegrationCandidate(selectedApp,output,root):null;
if(selectedApp)assert(candidateIdentity,'Only the exact verified candidate may run');
fs.mkdirSync(output, { recursive: true });
const {owned,profile,env}=fullHarness.createIsolatedUiHome('openbot-discovery-e2e-');
const fixtures=path.join(owned,'fixtures'),codex=env.CODEX_HOME;
fs.mkdirSync(fixtures,{mode:0o700});
const fixtureProject = path.join(fixtures, 'travel-project'); fs.mkdirSync(fixtureProject);
fs.writeFileSync(path.join(fixtureProject, 'package.json'), '{"name":"宁夏文旅 E2E 项目","scripts":{"start":"MUST_NOT_EXECUTE"}}');
fs.writeFileSync(path.join(fixtureProject, 'AGENTS.md'), 'PRIVATE_DISCOVERY_RULE_BODY_DO_NOT_READ');
fs.writeFileSync(path.join(fixtureProject, '.env'), 'PRIVATE_DISCOVERY_SECRET_DO_NOT_READ');
const exportPath = path.join(output, 'exported-meta-profile.json');
// Owned Codex SQLite + rollout source; never the account's actual history.
fs.mkdirSync(path.join(codex, 'sessions'));
const rolloutPath = path.join(codex, 'sessions', 'rollout-owned.jsonl');
fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: 'owned-original' } }) + '\n', { mode: 0o600 });
const codexState = new DatabaseSync(path.join(codex, 'state_5.sqlite'));
codexState.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
  CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
  CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
  CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
  INSERT INTO projects VALUES('owned-source-project','只读 Codex 资料',0);`);
codexState.prepare('INSERT INTO project_roots VALUES(?,?,?)').run('owned-source-project',0,fixtureProject);
codexState.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('owned-original',rolloutPath,'owned-source-project','原始文旅对话','原始文旅对话',1,2,'source-model','source-provider',fixtureProject,'cli','paginated',0);
codexState.close();
const codexHistory = new DatabaseSync(path.join(codex,'thread_history_1.sqlite'));
codexHistory.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
  CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
  CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
for (const [index,type,body] of [[1,'userMessage',{content:[{type:'text',text:'HISTORY_CONFIRMATION_MARKER 用户已决定只讨论文旅需求。'}]}],[2,'agentMessage',{text:'HISTORY_PRIOR_ASSISTANT 之前建议先确认验收条件。'}]]) {
  codexHistory.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run('owned-original','owned-turn','source-'+index,index,1700000000000+index,JSON.stringify({type,...body}),type,index);
}
codexHistory.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run('owned-original',fs.statSync(rolloutPath).size,3); codexHistory.close();
function historySnapshot() {
  const files = ['state_5.sqlite','thread_history_1.sqlite','sessions/rollout-owned.jsonl'];
  return Object.fromEntries(files.map(file => [file,crypto.createHash('sha256').update(fs.readFileSync(path.join(codex,file))).digest('hex')]));
}
const agentFixtures = ['workbuddy','kimi'].map(runtime => require('./agent-history-fixtures').makeAgentFixture(owned,runtime,fixtureProject));
const agentHashes = () => Object.fromEntries(agentFixtures.map(f=>[f.source.runtime,crypto.createHash('sha256').update(fs.readFileSync(f.file)).digest('hex')]));
const originalAgentHashes = agentHashes();
const originalHistoryHashes = historySnapshot();
const token = 'OWNED_DISCOVERY_LOOPBACK_KEY';
const reply = 'OWNED_PROJECT_DISCUSSION_REPLY';
const originalBot = { id: 'discovery_existing', name: '已有伙伴', avatar: 'orbit', color: '#336699', model: 'deepseek-flash', providerId: 'owned_discovery', harness: 'dsh', agent: null,
  // Seed the normal renderer defaults so initialization is compared against a stable existing Bot, not its first-load migration.
  toolsEnabled: false, containerEnabled: false, supervisionEnabled: false, desktopEnabled: false, permissionRevision: 0, settingsRevision: 0, roleLabelOverrides: {},
  executionLocation: 'local', temperature: 0.1, persona: 'Existing private fixture persona', files: [], skills: [], channels: { telegram: { connected: false, token: '' } },
  messages: [{ id: 'old-human', role: 'user', text: '保留已有消息 PRIVATE_EXISTING_CHAT', ts: 1700000000000 }, { id: 'old-answer', role: 'bot', text: '旧回复', ts: 1700000001000 }], memory: { profile: 'PRIVATE_EXISTING_MEMORY', journal: [] } };
const checks = [], requests = [], pageErrors = [], screenshots = [], stderr = [], appearanceEvidence = [];
const report = { ok: false, evidenceType: selectedApp ? 'packaged-electron' : 'source-electron', sourceRoot: root, selectedApp: selectedApp || null, checks, requests, pageErrors, screenshots, appearanceEvidence,
  profile, fixtureRoot: fixtures, sourceStart: fingerprint(root).sourceSha256, limitation: 'Loopback protocol fixture, not a real DeepSeek account. Screenshot visual acceptance belongs to CX Luna.' };
let app, page, origin, failure, originalSavedBot, serverMode = 'normal';
const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'bots.json'), 'utf8'));
const discovery = () => JSON.parse(fs.readFileSync(path.join(profile, 'local-discovery', 'discovery.json'), 'utf8'));
const check = (name, condition) => { assert.ok(condition, name); checks.push(name); console.log('PASS ' + name); };
async function until(fn, label, timeout = 45000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('Timeout: ' + label); }
async function shot(name) {
  const appearance = await page.evaluate(() => ({mediaDark:matchMedia('(prefers-color-scheme: dark)').matches,lang:document.documentElement.lang,
    rootBg:getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),bodyBackground:getComputedStyle(document.body).backgroundColor,
    pageBackground:document.querySelector('.ouw-page:not([hidden])')?getComputedStyle(document.querySelector('.ouw-page:not([hidden])')).backgroundColor:null}));
  appearanceEvidence.push({name,...appearance});
  if(name.includes('-dark-')) assert.equal(appearance.mediaDark,true,'dark screenshot must use actual saved native appearance');
  if(name.includes('-light-')) assert.equal(appearance.mediaDark,false,'light screenshot must use actual saved native appearance');
  if(name.includes('-en')) assert.equal(appearance.lang,'en','English screenshot must follow a real language restart');
  await page.screenshot({ path: path.join(output, name + '.png'), animations: 'disabled' }); screenshots.push(name + '.png'); }
const server = http.createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let raw = ''; for await (const chunk of req) { raw += chunk; assert(raw.length < 2 * 1024 * 1024); }
    const body = JSON.parse(raw), prompt = JSON.stringify(body.messages);
    const analysis = prompt.includes('openbot.discovery-recommendations/1');
    assert.equal(body.model, 'deepseek-flash'); assert.equal(body.tools?.length || 0, 0);
    for (const secret of ['PRIVATE_DISCOVERY_RULE_BODY_DO_NOT_READ','PRIVATE_DISCOVERY_SECRET_DO_NOT_READ','PRIVATE_EXISTING_CHAT','PRIVATE_EXISTING_MEMORY']) assert(!prompt.includes(secret), 'Private source body must not enter model request');
    let content = reply;
    if (analysis) {
      const inventory = discovery().inventory, project = inventory.projects[0], evidenceRefs = project.evidenceRefs;
      assert(prompt.includes(project.id), 'DSH analysis prompt carries scanned opaque IDs');
      const common = { evidenceRefs, reason: '本轮自有项目目录的清单证据' };
      content = JSON.stringify({ schemaVersion: 'openbot.discovery-recommendations/1',
        workspaces: [{ id: 'draft_workspace', name: '文旅工作空间', projectIds: [project.id], botIds: ['draft_bot'], ...common }],
        bots: [{ id: 'draft_bot', action: 'create', name: '文旅讨论伙伴', role: '仅讨论当前项目资料并说明未知信息。', projectIds: [project.id], skillIds: [], ...common }], skills: [], continuity: [] });
    } else if (prompt.includes('HISTORY_QUESTION_ONLY')) {
      assert(prompt.includes('HISTORY_CONFIRMATION_MARKER') && prompt.includes('HISTORY_PRIOR_ASSISTANT'), 'Continuation request includes original decision and correctly attributed assistant context');
    } else assert(prompt.includes('DISCUSSION_QUESTION_ONLY'), 'Chat reaches selected Thread context');
    requests.push({ kind: analysis ? 'analysis' : prompt.includes('HISTORY_QUESTION_ONLY') ? 'history-chat' : 'chat', model: body.model, stream: body.stream === true, toolCount: body.tools?.length || 0, fixtureMode: serverMode });
    if (analysis && serverMode === 'invalid-schema') content = '{"bad":"not-a-proposal"}';
    if (analysis && serverMode === 'hold-analysis') {
      await new Promise(resolve => res.once('close', resolve));
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'owned-model-response', model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } })); }
  } catch (error) { requests.push({ fixtureError: error.message }); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Owned model fixture rejected request' } })); }
});
async function action(name) { await page.locator('[data-owld-action="' + name + '"]').click(); }
async function waitDiscoveryTerminal(status) {
  const backend = discovery();
  assert.equal(backend.status,status,'backend must reach the requested terminal state');
  const lang = await page.evaluate(()=>document.documentElement.lang);
  const labels = {scanned:['扫描完成','Scan complete'],ready:['建议已就绪','Recommendations ready'],applied:['组织空间方案已应用','Organization plan applied'],cancelled:['已停止','Stopped'],failed:['失败','Failed']};
  const expected = backend.error?.message || labels[status][lang === 'en' ? 1 : 0];
  await page.waitForFunction(expected => {
    const dialog = document.querySelector('[role="dialog"][aria-labelledby="owld-title"]');
    const close = dialog?.querySelector('[data-owld-action="close"]');
    return dialog?.querySelector('.owld-status-label')?.textContent.trim() === expected &&
      close && !close.disabled && !dialog.querySelector('[data-owld-action="stop"]');
  },expected);
  (report.terminalUiEvidence ||= []).push({status,backendErrorCode:backend.error?.code || null,visibleText:await page.locator('.owld-status-label').innerText(),closeEnabled:await page.locator('[data-owld-action="close"]').isEnabled(),stopCount:await page.locator('[data-owld-action="stop"]').count()});
}
async function setAppearance(theme, language) {
  await appAction(page, '#btn-settings');
  await page.locator('#set-theme').selectOption(theme);
  await page.waitForFunction(theme => !document.querySelector('#set-theme').disabled && matchMedia('(prefers-color-scheme: dark)').matches === (theme === 'dark'),theme);
  await until(()=>JSON.parse(fs.readFileSync(path.join(profile,'ui-appearance.json'))).theme===theme,'native theme preference committed');
  await page.locator('#set-language').selectOption(language);
  await page.waitForFunction(()=>!document.querySelector('#set-language').disabled);
  await page.locator('#set-close').click();
}
async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  const config = new Config(profile);
  assert.equal(config.upsertProfile({ id: 'owned_discovery', name: 'Owned DeepSeek loopback', apiKey: token, baseUrl: origin + '/v1', model: 'deepseek-flash' }).ok, true);
  assert.equal(config.selectProfile('owned_discovery').ok, true);
  assert.equal(new Store(profile).save({ bots: [originalBot], primaryBotId: originalBot.id, activeId: originalBot.id, orgMinimal: false, configOpen: false, view: 'chat', shared: { files: [], skills: [] } }).ok, true);
  originalSavedBot = structuredClone(saved().bots.find(bot => bot.id === originalBot.id));
  fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));
  if(selectedApp)assert.deepEqual(fullHarness.validateFullIntegrationCandidate(selectedApp,output,root),candidateIdentity);
  let discoveryHomes = [{runtime:'codex',path:codex},...agentFixtures.map(f=>f.source)];
  if(selectionScenario === 'codex-only') discoveryHomes = discoveryHomes.slice(0,1);
  if(selectionScenario === 'empty') discoveryHomes = [];
  if(selectionScenario === 'five') for(const runtime of ['claude','gemini']) {const agentHome=path.join(owned,runtime);fs.mkdirSync(agentHome,{recursive:true});discoveryHomes.push({runtime,path:agentHome});}
  Object.assign(env, { OPENBOT_USERDATA: profile, OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify([codex]), OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{runtime:'codex',path:codex},...agentFixtures.map(f=>f.source)]), OPENBOT_DISCOVERY_AGENT_HOMES_JSON: JSON.stringify(discoveryHomes), CODEX_HOME: codex });
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 45000 });
  app.process().stderr.on('data', chunk => { if (stderr.join('').length < 200000) stderr.push(String(chunk)); });
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  await page.emulateMedia({colorScheme:null,reducedMotion:'reduce'});
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.locator('#chat-input').waitFor({state:'attached'});
  await page.waitForFunction(() => !document.querySelector('#set-theme').disabled);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 980));
  originalSavedBot = structuredClone(saved().bots.find(bot => bot.id === originalBot.id));
  report.identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion() }));
  assert.equal(report.identity.userData, profile); assert.equal(report.identity.packaged, Boolean(selectedApp));
  const info = await page.evaluate(()=>window.grokbot.info());
  report.runtimeBuild = info.runtime?.build;
  assert.equal(report.runtimeBuild?.sourceSha256,report.sourceStart,'actual runtime must match the frozen source');
  assert.equal(report.identity.appPath,selectedApp?path.join(selectedApp,'Contents/Resources/app.asar'):root);
  assert.equal(report.runtimeBuild.status,selectedApp?'manifest-recorded':'source-snapshot');
  // Native file dialogs alone return fixture-owned paths; every IPC/model handler stays real.
  await app.evaluate(({ dialog }, input) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.fixtures] }); dialog.showSaveDialog = async () => ({ canceled: false, filePath: input.exportPath }); }, { fixtures, exportPath });
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.locator('[data-ouw-action="scan-local"]').click();
  await page.locator('[role="dialog"][aria-labelledby="owld-title"]').waitFor();
  await action('choose-roots'); await until(() => page.locator('.owld-root-row').count(), 'native-selected fixture root');
  if(selectionScenario) {
    const expected=selectionScenario==='empty'?0:selectionScenario==='codex-only'?1:5;
    check('Exactly '+expected+' local sources are selectable',await page.locator('[data-owld-agent]:not(:disabled)').count()===expected);
    check('Absent agents have unchecked disabled inputs',await page.locator('[data-owld-agent="copilot"]').isDisabled()&&!await page.locator('[data-owld-agent="copilot"]').isChecked());
    await shot('selection-'+selectionScenario+'-light-zh-1440');
    await action('close'); await setAppearance('dark','zh-CN');
    await (await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    await page.locator('[data-ouw-action="scan-local"]').click();
    await page.locator('[data-owld-agent="codex"]').waitFor();
    if(selectionScenario==='five') {
      await page.locator('[data-owld-agent="codex"]').uncheck();
      await page.waitForFunction(()=>!document.querySelector('[data-owld-agent="codex"]')?.checked&&!document.querySelector('[data-owld-agent="codex"]')?.disabled);
      await page.locator('[data-owld-agent="kimi"]').focus();await page.keyboard.press('Space');
      await page.waitForFunction(()=>document.querySelector('[data-owld-agent="kimi"]')?.checked&&!document.querySelector('[data-owld-agent="kimi"]')?.disabled);
      check('Keyboard selects only Kimi out of five detected agents',JSON.stringify(discovery().selectedAgentIds)==='["kimi"]');
    }
    check('Modal keeps footer inside the window',await page.locator('.owld-footer').evaluate(node=>node.getBoundingClientRect().bottom<=innerHeight));
    await shot('selection-'+selectionScenario+'-dark-zh-980');
    await action('scan');await until(()=>discovery().status==='scanned','selection-only scan');await waitDiscoveryTerminal('scanned');
    const runtimes=discovery().inventory.agentSources.map(source=>source.runtime);
    check('Only checked sources are inventoried without a model call',requests.length===0&&(selectionScenario==='empty'?runtimes.length===0:runtimes.every(runtime=>runtime===(selectionScenario==='five'?'kimi':'codex'))));
    await page.keyboard.press('Escape');await page.locator('.owld-overlay').waitFor({state:'detached'});
    check('Keyboard Escape closes the import dialog',await page.locator('.owld-overlay').count()===0);
    return;
  }
  check('Detected Codex defaults checked; missing Claude is disabled and Kimi is optional',await page.locator('[data-owld-agent="codex"]').isChecked() && await page.locator('[data-owld-agent="claude"]').isDisabled() && !await page.locator('[data-owld-agent="kimi"]').isChecked());
  await shot('agent-selection-light-zh');
  await page.locator('[data-owld-agent="kimi"]').check();
  await page.waitForFunction(()=>document.querySelector('[data-owld-agent="kimi"]')?.checked && !document.querySelector('[data-owld-agent="kimi"]')?.disabled);
  check('Checkbox selection is persisted by the real host',discovery().selectedAgentIds.includes('kimi'));
  await page.locator('[data-owld-agent="kimi"]').uncheck();
  await page.waitForFunction(()=>!document.querySelector('[data-owld-agent="kimi"]')?.checked && !document.querySelector('[data-owld-agent="kimi"]')?.disabled);
  await action('scan'); await until(() => fs.existsSync(path.join(profile,'local-discovery','discovery.json')) && discovery().status === 'scanned', 'scan finishes');
  const scanned = discovery();
  check('Native-selected root scans owned project metadata without reading bodies or making a model request', scanned.inventory.projects.length === 1 && requests.length === 0 && !JSON.stringify(scanned.inventory).includes('PRIVATE_DISCOVERY_'));
  await waitDiscoveryTerminal('scanned'); await shot('scan-light-zh');
  await action('analyze'); await until(() => discovery().status === 'ready' || discovery().status === 'failed', 'actual DSH analysis finishes', 90000);
  check('DSH and loopback model produce a validated editable schema', discovery().status === 'ready' && requests.filter(r => r.kind === 'analysis').length === 1 && discovery().generation.harness === 'dsh');
  const proposal = discovery().proposal;
  await page.locator('[data-owld-workspace-name="' + proposal.workspaces[0].id + '"]').fill('文旅工作空间（已编辑）');
  await waitDiscoveryTerminal('ready'); await shot('proposal-light-zh');
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(980,860));await shot('proposal-light-zh-980');
  await page.locator('.owld-content').evaluate(node=>node.scrollTop=node.scrollHeight);await shot('proposal-bottom-light-zh-980');
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1440,980));
  await action('export'); await until(() => fs.existsSync(exportPath), 'native JSON export');
  const exported = JSON.parse(fs.readFileSync(exportPath));
  check('Export uses native destination and contains valid Meta Profile JSON', exported.schemaVersion === 'openbot.meta-profile-export/1' && exported.inventory.projects.length === 1 && exported.proposal.workspaces[0].name === '文旅工作空间（已编辑）' && !JSON.stringify(exported).includes(token));
  await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});dialog.showMessageBox=async()=>({response:0});},exportPath);
  await action('import');await until(()=>discovery().status==='ready','native file import verified');await waitDiscoveryTerminal('ready');
  check('Native file import restores edited proposal through host validation without another model call',discovery().proposal.workspaces[0].name==='文旅工作空间（已编辑）'&&requests.filter(r=>r.kind==='analysis').length===1);
  await shot('import-ready-light-zh');
  await action('apply'); await until(() => ['applied','failed'].includes(discovery().status), 'workspace initialization');
  check('Edited plan creates workspace, project, disabled-tools DSH bot and root binding', discovery().status === 'applied' && discovery().application.entities.workspaces[0].name === '文旅工作空间（已编辑）' && discovery().application.entities.projects.length === 1 && discovery().application.entities.roots.length === 1);
  const applied = discovery().application; report.mapping = applied.mapping;
  const newBot = saved().bots.find(bot => bot.id === Object.values(applied.mapping.bots)[0]);
  assert.deepEqual(saved().bots.find(bot => bot.id === originalBot.id), originalSavedBot, 'Initializer must preserve every existing Bot field, message and memory');
  check('Initializer binds DeepSeek provider while existing Bot and messages remain intact', newBot.model === 'deepseek-flash' && newBot.providerId === 'owned_discovery' && newBot.toolsEnabled === false);
  await waitDiscoveryTerminal('applied'); await shot('applied-light-zh');
  const beforeImportAgain=JSON.stringify(discovery().application),botCountBeforeImport=saved().bots.length;
  await action('import');await until(()=>discovery().status==='applied','applied import replay');await waitDiscoveryTerminal('applied');
  check('Reimport returns the same complete mapping and does not create duplicate bots or spaces',JSON.stringify(discovery().application)===beforeImportAgain&&saved().bots.length===botCountBeforeImport);
  await shot('import-applied-light-zh');await action('close');
  const spaceId = Object.values(applied.mapping.workspaces)[0], projectId = applied.entities.projects[0].id;
  await more(page, '#btn-space-mode');
  await page.locator('[data-space-mode-select="' + spaceId + '"]').click();
  await page.locator('#org-workspaces-inline').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.body.dataset.botMode === 'space' && document.querySelector('#space-mode-trigger')?.textContent.includes('文旅工作空间（已编辑）'));
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.locator('.ouw-project-group[data-ouw-project-id="' + projectId + '"] .ouw-project-title').click();
  await page.locator('[data-ouw-action="project-chat"]').click();
  await page.locator('.ouw-composer-input').waitFor({ state: 'visible' });
  await page.locator('.ouw-composer-input').fill('DISCUSSION_QUESTION_ONLY 请只讨论需求，不执行任何文件操作。');
  await page.locator('.ouw-composer').getByRole('button', { name: '发送', exact: true }).click();
  await until(() => page.locator('.ouw-page:not([hidden])').innerText().then(text => text.includes(reply)), 'current project Thread reply', 90000);
  const projectState = await page.evaluate(spaceId => window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision: 1 }), spaceId);
  check('Project discussion sends through real DSH and creates no WorkTask', requests.filter(r => r.kind === 'chat').length === 1 && projectState.tasks.length === 0 && projectState.threads.some(thread => thread.kind === 'chat' && thread.primaryProjectId === projectId));
  await shot('chat-light-zh');
  await setAppearance('dark','zh-CN'); await shot('chat-dark-zh');
  await setAppearance('light','en');
  await until(() => JSON.parse(fs.readFileSync(path.join(profile,'ui-appearance.json'))).language === 'en','language preference committed');
  report.restartQuit = await gracefulClose(app,output,{timeoutMs:45000}); app = null;
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,output,root,process.argv[2]);
  app = await _electron.launch({executablePath:executable || require('electron'),args:executable?[]:[root],cwd:root,env,timeout:45000});
  app.process().stderr.on('data',chunk => { if(stderr.join('').length < 200000) stderr.push(String(chunk)); });
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  await page.emulateMedia({colorScheme:null,reducedMotion:'reduce'});
  page.on('pageerror',error => pageErrors.push(error.message));
  await page.locator('#chat-input').waitFor({state:'attached'});
  await page.waitForFunction(() => document.documentElement.lang === 'en' && !document.querySelector('#set-theme').disabled);
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440,980));
  await app.evaluate(({dialog},input) => { dialog.showOpenDialog=async()=>({canceled:false,filePaths:[input.fixtures]});dialog.showSaveDialog=async()=>({canceled:false,filePath:input.exportPath}); },{fixtures,exportPath});
  if(await page.locator('#org-workspaces-inline').isHidden()) {
    await more(page,'#btn-space-mode'); await page.locator('[data-space-mode-select="'+spaceId+'"]').click();
    await page.locator('#org-workspaces-inline').waitFor({state:'visible'});
  }
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.locator('.ouw-project-group[data-ouw-project-id="'+projectId+'"] .ouw-thread-row').first().click();
  await until(()=>page.locator('.ouw-page:not([hidden])').innerText().then(text=>text.includes(reply)),'same project Thread survives restart');
  check('Language applies after normal restart and the same project Thread retains its reply',await page.evaluate(()=>document.documentElement.lang === 'en'));
  await shot('chat-light-en');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 860)); await shot('chat-light-en-980');
  await setAppearance('dark','en'); await shot('chat-dark-en-980');
  // Exercise visible failure/retry and cancellation through the same real UI.
  await page.locator('#space-mode-trigger').click();
  await page.locator('[data-space-mode-all]').click();
  await page.waitForFunction(() => document.body.dataset.botMode === 'all');
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  // User chooses a personal project and a read-only Codex source explicitly.
  await page.getByRole('button', { name: 'Project +', exact: true }).click();
  const personalForm = page.locator('.ouw-inline-form');
  await personalForm.locator('input').first().fill('个人历史接续项目');
  await personalForm.locator('textarea').first().fill('Explicit personal continuation fixture.');
  await personalForm.locator('.ouw-primary-action').click();
  await page.waitForFunction(() => document.querySelector('[data-ouw-title]')?.textContent === '个人历史接续项目');
  const personalProject = await page.evaluate(async () => (await window.grokbot.unifiedWorkspaceState({ spaceId:'personal',scopeRevision:1 })).projects.find(p => p.name === '个人历史接续项目'));
  await page.getByRole('button', { name: 'Connect agent histories', exact:true }).click();
  await page.locator('.ouw-codex-project-open').first().click();
  await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').filter({ hasText:'原始文旅对话' }).click();
  await page.locator('.ouw-page:not([hidden]) .ouw-codex-message').first().waitFor();
  check('Codex source opens as visibly read-only with original roles and no native resume', (await page.locator('.ouw-page:not([hidden])').innerText()).includes('Read-only history') && await page.locator('.ouw-composer-host').isHidden());
  await shot('codex-source-dark-en-980');
  async function revealHistoryContinuation() {
    const continuation = page.locator('.ouw-page:not([hidden]) .ouw-codex-continuation');
    if (!(await continuation.evaluate(node => node.open))) await continuation.locator('summary').click();
  }
  await revealHistoryContinuation();
  await page.locator('.ouw-page:not([hidden]) [data-ouw-codex-continuation-project]').selectOption(personalProject.id);
  await page.locator('.ouw-page:not([hidden]) [data-ouw-action="continue-codex"]').click();
  await page.locator('.ouw-composer-input').waitFor({ state:'visible' });
  const historyState = await page.evaluate(async () => window.grokbot.unifiedWorkspaceState({ spaceId:'personal',scopeRevision:1 }));
  const continued = historyState.threads.find(thread => thread.historyHandoff);
  check('Explicit selection creates a personal OpenBot handoff Thread with coverage and boundary', historyState.tasks.length === 0 && continued?.primaryProjectId === personalProject.id && continued.historyHandoff.nativeResume === false && continued.historyHandoff.status === 'ready' && continued.historyHandoff.handoffBoundary.sourceLastMessageRef.messageId === 'source-2');
  await page.locator('.ouw-composer-input').fill('HISTORY_QUESTION_ONLY 根据历史里已经确认的决定，我们应先讨论什么？');
  await page.locator('.ouw-composer').getByRole('button',{name:'Send',exact:true}).click();
  await until(() => page.locator('.ouw-page:not([hidden])').innerText().then(text => text.includes(reply)), 'DSH continuation reply',90000);
  const detail = await page.evaluate(threadId => window.grokbot.unifiedWorkspaceDetail({spaceId:'personal',scopeRevision:1,ref:{type:'Thread',id:threadId}}),continued.id);
  const handoff = detail.messages.find(message => message.kind === 'history-handoff');
  check('DSH consumes bounded untrusted history with original roles; original SQLite/JSONL remain byte-identical', requests.filter(r => r.kind === 'history-chat').length === 1 && handoff.untrusted === true && JSON.stringify(handoff.sourceMessages.map(m => m.role)) === JSON.stringify(['user','assistant']) && JSON.stringify(historySnapshot()) === JSON.stringify(originalHistoryHashes));
  report.historyContinuation = { threadId:continued.id, nativeResume:false, sourceHashes:originalHistoryHashes, coverage:continued.historyHandoff.readCoverage };
  await shot('codex-handoff-dark-en-980');
  const beforeReplayRequests = requests.length;
  await page.locator('.ouw-codex-project-open').first().click();
  await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').filter({hasText:'原始文旅对话'}).click();
  await revealHistoryContinuation();
  await page.locator('.ouw-page:not([hidden]) [data-ouw-codex-continuation-project]').selectOption(personalProject.id);
  await page.locator('.ouw-page:not([hidden]) [data-ouw-action="continue-codex"]').click();
  await page.locator('.ouw-composer-input').waitFor({state:'visible'});
  const replayState = await page.evaluate(async threadId => ({state:await window.grokbot.unifiedWorkspaceState({spaceId:'personal',scopeRevision:1}),detail:await window.grokbot.unifiedWorkspaceDetail({spaceId:'personal',scopeRevision:1,ref:{type:'Thread',id:threadId}})}),continued.id);
  check('Repeated Continue opens the same handoff Thread without another message or model request', replayState.state.threads.filter(thread=>thread.historyHandoff).length === 1 && replayState.detail.messages.length === detail.messages.length && requests.length === beforeReplayRequests);
  // Native WorkBuddy/Kimi records follow the same real UI and DSH boundary.
  report.agentHistoryContinuations = [];
  for (const runtime of ['workbuddy','kimi']) {
    const sources = await page.evaluate(() => window.grokbot.unifiedWorkspaceAgentHistory({spaceId:'personal',scopeRevision:1,action:'sources'}));
    const source = sources.sources.find(s=>s.sourceType===runtime);
    assert(source && source.capabilities.handoff);
    const sourceGroup = page.locator('[data-ouw-codex-source="'+source.id+'"]');
    await sourceGroup.locator('.ouw-codex-project-open').first().click();
    await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').first().click();
    await page.locator('.ouw-page:not([hidden]) .ouw-codex-message').first().waitFor();
    const sourceText = await page.locator('.ouw-page:not([hidden])').innerText();
    check(runtime+' native history displays original visible roles without reasoning',sourceText.includes('HISTORY_CONFIRMATION_MARKER') && sourceText.includes('HISTORY_PRIOR_ASSISTANT') && !sourceText.includes('DO_NOT_EXPORT_REASONING_OR_AUTH'));
    await shot(runtime+'-source-dark-en-980');
    await revealHistoryContinuation();
    await page.locator('.ouw-page:not([hidden]) [data-ouw-codex-continuation-project]').selectOption(personalProject.id);
    await page.locator('.ouw-page:not([hidden]) [data-ouw-action="continue-codex"]').click();
    await page.locator('.ouw-composer-input').waitFor({state:'visible'});
    const state = await page.evaluate(()=>window.grokbot.unifiedWorkspaceState({spaceId:'personal',scopeRevision:1}));
    const target = state.threads.find(t=>t.historyHandoff?.sourceRuntime===runtime);
    assert.equal(target?.historyHandoff.status,'ready');
    await page.locator('.ouw-composer-input').fill('HISTORY_QUESTION_ONLY 请接着 '+runtime+' 原对话讨论。');
    await page.locator('.ouw-composer').getByRole('button',{name:'Send',exact:true}).click();
    await until(()=>page.locator('.ouw-page:not([hidden])').innerText().then(t=>t.includes(reply)),runtime+' DSH continuation reply',90000);
    const detail = await page.evaluate(id=>window.grokbot.unifiedWorkspaceDetail({spaceId:'personal',scopeRevision:1,ref:{type:'Thread',id}}),target.id);
    const handoff = detail.messages.find(m=>m.kind==='history-handoff');
    check(runtime+' continues through DSH with attributed history and unchanged native source',handoff.historyHandoff.sourceRuntime===runtime && handoff.sourceMessages.every(m=>m.sourceMessageRef.sourceRuntime===runtime) && JSON.stringify(agentHashes())===JSON.stringify(originalAgentHashes));
    report.agentHistoryContinuations.push({runtime,threadId:target.id,coverage:target.historyHandoff.readCoverage,nativeResume:false});
    await shot(runtime+'-handoff-dark-en-980');
  }
  await page.locator('[data-ouw-action="scan-local"]').click();
  await page.locator('[role="dialog"][aria-labelledby="owld-title"]').waitFor();
  await action('scan'); await until(() => discovery().status === 'scanned', 'repeat scan finishes');
  serverMode = 'invalid-schema';
  await action('analyze'); await until(() => discovery().status === 'failed', 'invalid model recommendation is rejected', 90000);
  check('Invalid model schema shows a failed state without creating additional objects', discovery().error.code === 'DISCOVERY_MODEL_INVALID' && saved().bots.length === 2);
  await page.locator('[data-owld-action="retry"]').waitFor({ state: 'visible' }); await waitDiscoveryTerminal('failed'); await shot('analysis-error-dark-en-980');
  check('Failed analysis offers one retry action without a duplicate Analyze control',await page.locator('[data-owld-action="retry"]').count()===1&&await page.locator('[data-owld-action="analyze"]').count()===0);
  serverMode = 'normal';
  await action('retry'); await until(() => discovery().status === 'ready', 'UI retry generates valid proposal', 90000);
  check('Visible Retry recovers analysis through actual DSH', discovery().status === 'ready');
  serverMode = 'hold-analysis'; const beforeHold = requests.length;
  await action('analyze'); await until(() => requests.length > beforeHold && discovery().status === 'analyzing', 'held DSH request starts');
  await page.locator('[data-owld-action="stop"]').waitFor({state:'visible'});await shot('analysis-running-dark-en-980');
  await action('stop'); await until(() => discovery().status === 'cancelled', 'UI Stop cancels actual DSH analysis', 90000);
  check('Stop visibly cancels analysis and retains earlier applied objects without another initialization', discovery().status === 'cancelled' && saved().bots.length === 2 && requests.filter(item => item.kind === 'chat').length === 1);
  await waitDiscoveryTerminal('cancelled'); await shot('analysis-cancelled-dark-en-980');
  assert.equal((await page.evaluate(() => window.grokbot.profileUpsert({id:'owned_discovery',clearKey:true}))).ok,true);
  serverMode = 'normal'; const callsBeforeMissing = requests.length;
  await action('analyze'); await until(() => discovery().status === 'failed','missing DeepSeek configuration error');
  check('Missing Flash configuration is visible and never calls a fallback provider', discovery().error.code === 'DISCOVERY_MODEL_REQUIRED' && requests.length === callsBeforeMissing);
  await waitDiscoveryTerminal('failed'); await shot('analysis-missing-flash-dark-en-980'); await action('close');
  check('No renderer errors, tool schemas or unexpected fixture model failures', pageErrors.length === 0 && requests.every(item => item.toolCount === 0 && !item.fixtureError));
  report.profileState = { botCount: saved().bots.length, taskCount: projectState.tasks.length, threadCount: projectState.threads.length };
}
(async () => {
  try { await run(); } catch (error) { failure = error; console.error(error.stack); if(page) report.failureDom = await page.locator('body').innerText().catch(() => 'unavailable'); if(page) await shot('failure').catch(() => {}); }
  finally {
    fs.writeFileSync(path.join(output,'local-discovery-lifecycle.json'),JSON.stringify({owned,profile,error:failure?.stack},null,2));
    if(app) { try { const pid=app.process().pid;report.quit = await gracefulClose(app, output, { timeoutMs: 45000 });app=null;page=null;report.profileArchive=await require('./unified-ui-archive-helper').preserveProfileArchive({home:profile,output,pid}); } catch(error) { failure ||= error; report.quit = error.quitProof || { error: error.message }; } }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    report.sourceEnd = fingerprint(root).sourceSha256;
    if(report.sourceEnd!==report.sourceStart) failure ||= new Error('Source changed during acceptance');
    report.ok = !failure; report.failure = failure?.message || null;
    report.stderr = stderr.join('').slice(-30000); report.at = new Date().toISOString();
    // Retain a failing private fixture for diagnosis; successful private data is disposable.
    if(!failure&&report.quit?.graceful&&report.profileArchive?.ok) {
      try { fullHarness.removeOwnedUiHome(owned); }
      catch(error) { failure=error;report.ok=false;report.failure=error.message; }
    }
    report.temporaryProfileRemoved = !fs.existsSync(owned);
    fs.writeFileSync(path.join(output, 'local-discovery-verification.json'), JSON.stringify(report,null,2) + '\n');
    if(failure) process.exitCode = 1;
  }
})();
