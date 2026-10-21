'use strict';
// Host lifecycle acceptance, with actual Electron and isolated persistent
// browser data. No model, visual assertion or canonical installation access.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const root = path.resolve(__dirname, '..'), target = process.argv[2] && path.resolve(process.argv[2]);
const evidence = process.env.OPENBOT_UNIFIED_LIFECYCLE_EVIDENCE;
if (!evidence || fs.existsSync(evidence)) throw new Error('Fresh explicit lifecycle evidence directory required');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const profile = path.join(evidence, 'owned-profile');
new Store(profile).save({ bots: [{ id: 'lifecycle', name: 'Lifecycle', avatar: 'orbit', model: 'no-provider', harness: 'legacy', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }], activeId: 'lifecycle', primaryBotId: 'lifecycle', view: 'chat' });
fs.writeFileSync(path.join(profile, 'config.json'), '{}');
const env = { ...process.env, OPENBOT_USERDATA: profile };
delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
const report = { ok: false, profile, target: target || null, errors: [], stdio: [], exits: [], stages: [] };
const save = () => fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
let app, exit;
(async () => {
 try {
  app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'), args: target ? [] : [root], cwd: root, env, timeout: 45000 });
  report.pid = app.process().pid;
  exit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  for (const channel of ['stdout','stderr']) app.process()[channel]?.on('data', data => { report.stdio.push({ channel, text: String(data).slice(0, 8192) }); save(); });
  const page = await app.firstWindow(); await page.locator('#chat-input').waitFor();
  await app.evaluate(({ app, dialog }, evidence) => {
    const fs = process.getBuiltinModule('fs'), path = process.getBuiltinModule('path');
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/main.js');
    globalThis.__uwLifecycle = [];
    const record = value => { globalThis.__uwLifecycle.push({ at: Date.now(), ...value }); fs.writeFileSync(path.join(evidence, 'main-stages.json'), JSON.stringify(globalThis.__uwLifecycle), { mode: 0o600 }); };
    const original = dialog.showMessageBox;
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (/暂未退出|归档未完成/.test(options?.title || '')) { record({ dialog: options }); return { response: 0 }; }
      return original.apply(dialog, args);
    };
    for (const [relative, exported, method] of [['src/unified-workspace-service.js','UnifiedWorkspaceService','close'],['src/unified-file-service.js','UnifiedFileService','close'],['src/agent-runtime.js','AgentRuntime','closeAll']]) {
      const prototype = load(path.join(app.getAppPath(), relative))[exported].prototype;
      const close = prototype[method];
      prototype[method] = async function (...args) { record({ method: relative + ':' + method, stage: 'begin' }); try { const result = await close.apply(this, args); record({ method: relative + ':' + method, stage: 'done' }); return result; } catch (error) { record({ method: relative + ':' + method, stage: 'error', code: error.code, message: error.message }); throw error; } };
    }
  }, evidence);
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  assert((await page.evaluate(input => window.grokbot.unifiedWorkspaceState(input), scope)).ok);
  assert((await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), { ...scope, action: 'createProject', operationId: 'lifecycle-project', name: 'Lifecycle' })).ok);
  report.ready = true; save();
  let timer;
  try { await Promise.race([app.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Normal close timed out; owned process retained for diagnosis')), 25000); })]); }
  finally { clearTimeout(timer); }
  report.exits.push(await exit); app = null;
  assert.deepEqual(report.exits, [{ code: 0, signal: null }]);
  report.helper = await waitForProfileArchive({ home: profile });
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json')));
  assert(marker.lastPostUpgradeArchive);
  const manifest = JSON.parse(fs.readFileSync(path.join(marker.lastPostUpgradeArchive, 'manifest.json')));
  assert(manifest.files.some(file => file.path.includes('Local Storage/')));
  report.archive = marker.lastPostUpgradeArchive; report.archiveFiles = manifest.files.length; report.ok = true;
 } catch (error) { report.errors.push(error.stack); process.exitCode = 1; }
 finally { save(); console.log(JSON.stringify({ ok: report.ok, pid: report.pid, errors: report.errors, evidence })); }
})();
