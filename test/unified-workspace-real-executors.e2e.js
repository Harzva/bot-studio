'use strict';
const { gracefulClose } = require('./org-chart-fixtures');

// Opt-in integration with the existing local executor logins. The application
// profile, task root and all OpenBot objects are owned by this test. There are
// exactly three bounded prompt submissions; no account changes or retries.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const sourceRoot = path.resolve(__dirname, '..');
const target = process.argv[2] && path.resolve(process.argv[2]);
if (process.env.OPENBOT_UNIFIED_REAL_EXECUTORS !== '1') throw new Error('Explicit real-executor test opt-in required');
if (target && fs.realpathSync(target) === path.join(os.homedir(), 'Applications', 'OpenBot.app')) throw new Error('This acceptance run must use its owned candidate, not the canonical installation');
const evidence = path.resolve(process.env.OPENBOT_UNIFIED_REAL_EVIDENCE || '');
if (!process.env.OPENBOT_UNIFIED_REAL_EVIDENCE || fs.existsSync(path.join(evidence, 'report.json'))) throw new Error('Fresh explicit evidence directory required');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const profile = fs.mkdtempSync(path.join(evidence, 'owned-profile-'));
const work = path.join(evidence, 'owned-project'); fs.mkdirSync(work, { mode: 0o700 });
const marker = 'OPENBOT_UNIFIED_REAL_' + crypto.randomBytes(8).toString('hex');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const source = fingerprint(sourceRoot);
const codexModel = process.env.OPENBOT_UNIFIED_CODEX_MODEL || null;
const report = { schemaVersion: 1, kind: target ? 'packaged-electron+real-executor' : 'source-electron+real-executor', ok: false,
  startedAt: new Date().toISOString(), source, target: target || null, profile, work, marker,
  budget: { maxSubmissions: 3, timeoutMsPerRun: 180000, executorInputs: 'test-owned prompt, generated README and verifier only', purchase: false },
  submissions: [], runs: [], checks: [], exits: [], pageErrors: [], cleanup: null };
const bot = (id, executor) => ({ id, name: id, avatar: 'orbit', color: '#075bff', harness: 'legacy',
  agent: { id: executor, transport: 'cli', ...(executor === 'codex' && codexModel ? { model: codexModel } : {}) }, toolsEnabled: false, containerEnabled: false, persona: 'Work only on the explicit synthetic acceptance task. Do not access unrelated data or send external messages.',
  messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
const bots = [bot('uw-real-owner', 'codex'), bot('uw-real-writer', 'codex'), bot('uw-real-reviewer', 'kimi')];
assert.equal(new Store(profile).save({ bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }), { mode: 0o600 });
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
env.OPENBOT_USERDATA = profile;
env.OPENBOT_CODEX_HISTORY_SOURCES = '[]'; // This scenario does not read the owner’s Codex history.
// Select an explicitly supplied installed Codex through normal PATH discovery.
// This only prepares test environment; catalog, execution arguments, models and auth stay real.
let explicitCliDirectory = null;
if (process.env.OPENBOT_UNIFIED_CODEX_BIN) {
  const supplied = process.env.OPENBOT_UNIFIED_CODEX_BIN;
  assert(path.isAbsolute(supplied), 'Explicit Codex executable must be absolute');
  const binary = fs.realpathSync(supplied);
  assert(fs.statSync(binary).isFile(), 'Explicit Codex executable must be a file');
  fs.accessSync(binary, fs.constants.X_OK);
  explicitCliDirectory = path.join(evidence, 'cli-bin');
  fs.mkdirSync(explicitCliDirectory, { mode: 0o700 });
  fs.symlinkSync(binary, path.join(explicitCliDirectory, 'codex'));
  report.executorEnvironment = { codex: {
    path: binary, sha256: sha(fs.readFileSync(binary)),
    version: require('node:child_process').execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim(),
    selection: 'explicit installed executable via normal PATH discovery',
  }, modelOverride: codexModel };
}
env.PATH = [explicitCliDirectory, '/Users/mac/.local/bin', '/Users/mac/.kimi-code/bin', env.PATH].filter(Boolean).join(path.delimiter);
let app, page, exit;
const scope = { spaceId: 'personal', scopeRevision: 1 };
const ref = entity => ({ type: entity.type, id: entity.id });
const save = () => fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
async function bridge(method, input) {
  const result = await page.evaluate(async ({ method, input }) => window.grokbot[method](input), { method, input: { ...scope, ...input } });
  assert.notEqual(result?.ok, false, JSON.stringify(result)); return result;
}
async function command(action, input) { return bridge('unifiedWorkspaceCommand', { action, operationId: action + ':' + crypto.randomUUID(), ...input }); }
async function detail(entity) { return bridge('unifiedWorkspaceDetail', { ref: ref(entity) }); }
async function execute(thread, text, rootId) {
  assert(report.submissions.length < 3);
  const started = await command('sendThread', { threadId: thread.id, text, rootId });
  report.submissions.push({ runId: started.runId, threadId: thread.id, inputDigest: sha(text), inputCharacters: text.length }); save();
  const deadline = Date.now() + 205000;
  let result;
  while (Date.now() < deadline) {
    result = await bridge('unifiedWorkspaceDetail', { ref: { type: 'Run', id: started.runId } });
    if (!['queued', 'running'].includes(result.entity.status)) break;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  report.runs.push(result); save();
  assert.equal(result.entity.status, 'done', JSON.stringify(result.entity.error));
  return result.entity;
}
(async () => {
  try {
    app = await _electron.launch({ executablePath: target ? path.join(target, 'Contents/MacOS/OpenBot') : require('electron'), args: target ? [] : [sourceRoot], cwd: sourceRoot, env, timeout: 45000 });
    exit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
    page = await app.firstWindow(); page.on('pageerror', error => report.pageErrors.push(error.message));
    await page.locator('#chat-input').waitFor({ timeout: 30000 });
    report.identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), data: app.getPath('userData'), packaged: app.isPackaged, version: app.getVersion() }));
    assert.equal(report.identity.data, profile); assert.equal(report.identity.packaged, Boolean(target));
    const info = await page.evaluate(() => window.grokbot.info()); report.runtime = info.runtime;
    assert.equal(info.runtime.build.sourceSha256, source.sourceSha256);
    // Only the directory picker result is supplied by this test. Execution,
    // authorization, assembly, dispatch, persistence and providers stay real.
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, work);
    const state = await bridge('unifiedWorkspaceState', {});
    const botRef = id => ref(state.bots.find(item => item.botId === id));
    const project = (await command('createProject', { name: 'Real executor delivery', description: 'Synthetic documentation and verification acceptance project' })).entity;
    const root = (await bridge('unifiedWorkspaceBindRoot', { operationId: 'real-root', projectId: project.id })).entity;
    const task = (await command('createTask', { ownerBotRef: botRef(bots[0].id), primaryProjectId: project.id,
      goal: 'Create a small verified documentation deliverable and summarize both executor results.', acceptanceCriteria: 'README.md contains the exact marker and verify.py checks it; separate executor reviews both.' })).entity;
    await command('relate', { subjectRef: botRef(bots[0].id), predicate: 'bot_owns_project', objectRef: ref(project) });
    await command('relate', { subjectRef: botRef(bots[0].id), predicate: 'bot_owns_root', objectRef: ref(root) });
    const writer = await command('delegateTask', { taskId: task.id, assigneeBotRef: botRef(bots[1].id), goal: 'Write the requested README and simple marker verification script.' });
    const writerRun = await execute(writer.thread, `In this test-owned current working directory, create exactly README.md and verify.py. README.md must contain the exact literal marker ${marker} and a short explanation of BOT / project / files navigation. verify.py must be exactly this Python code, with no additional code:\nfrom pathlib import Path\nmarker = ${JSON.stringify(marker)}\ntext = Path(__file__).with_name('README.md').read_text(encoding='utf-8')\nassert marker in text\nprint('VERIFIED ' + marker)\nDo not modify any other location, access credentials, use network, install packages, or send messages. Finish with a concise list of files written.`, root.id);
    const readme = fs.readFileSync(path.join(work, 'README.md'), 'utf8'), verifier = fs.readFileSync(path.join(work, 'verify.py'), 'utf8');
    assert(readme.includes(marker));
    const expectedVerifier = `from pathlib import Path\nmarker = ${JSON.stringify(marker)}\ntext = Path(__file__).with_name('README.md').read_text(encoding='utf-8')\nassert marker in text\nprint('VERIFIED ' + marker)`;
    assert.equal(verifier.trim(), expectedVerifier);
    report.artifacts = ['README.md', 'verify.py'].map(name => ({ path: path.join(work, name), sha256: sha(fs.readFileSync(path.join(work, name))) }));
    const verification = require('node:child_process').spawnSync('python3', ['-I', path.join(work, 'verify.py')], { cwd: work, encoding: 'utf8', timeout: 10000 });
    report.scriptVerification = { status: verification.status, stdout: verification.stdout, stderr: verification.stderr };
    assert.equal(verification.status, 0); assert.equal(verification.stdout.trim(), 'VERIFIED ' + marker);
    await bridge('unifiedWorkspaceReindex', { rootId: root.id });
    const found = await bridge('unifiedWorkspaceSearch', { rootIds: [root.id], queryId: 'real-files', query: marker, kind: 'content' });
    const readmeHit = found.items.find(item => item.relativePath === 'README.md'); assert(readmeHit);
    for (const name of ['README.md', 'verify.py']) {
      const hit = found.items.find(item => item.relativePath === name); assert(hit);
      await command('attachArtifact', { taskId: writer.entity.id, rootId: root.id, fileId: hit.fileId, revision: hit.revision, runId: writerRun.id });
    }
    const reviewer = await command('delegateTask', { taskId: task.id, returnThreadId: writer.returnThreadId, assigneeBotRef: botRef(bots[2].id),
      goal: 'Independently read the generated README and verifier and check the required marker.',
      contextRefs: [{ type: 'Thread', id: writer.thread.id, messageIds: [writerRun.outputMessageId] }, { type: 'FileRef', id: readmeHit.fileId, rootId: root.id, revision: readmeHit.revision, line: 1 }] });
    const reviewerRun = await execute(reviewer.thread, `Read README.md and verify.py in this explicitly authorized test directory. Check that README contains ${marker} and that the verifier checks that same literal. Do not write files, install packages, access credentials, use network, or inspect other locations. Return REVIEW_PASS and the two filenames only if both files are correct; otherwise explain the mismatch in at most 150 words.`, root.id);
    const reviewerDetail = await detail(reviewer.thread);
    assert(reviewerDetail.messages.some(message => message.role === 'bot' && message.text.includes('REVIEW_PASS')));
    assert(report.artifacts.every(item => sha(fs.readFileSync(item.path)) === item.sha256));
    const ownerThread = { type: 'Thread', id: writer.returnThreadId };
    const ownerBefore = await detail(ownerThread);
    assert.equal(ownerBefore.messages.filter(message => message.resultAvailable === true).length, 2);
    await execute(ownerThread, `Summarize the two delegated results already returned in this task's context in at most 150 words. Mention README.md, verify.py, ${marker}, and the independent review result. Do not use tools, write files, access any other data, or contact any external service beyond answering this prompt.`, root.id);
    report.project = await detail(project); report.task = await detail(task); report.owner = await detail(ownerThread);
    report.writer = await detail(writer.entity); report.reviewer = await detail(reviewer.entity);
    assert.equal(report.owner.runs.length, 1); assert.equal(report.task.entity.ownerBotRef.id, botRef(bots[0].id).id);
    assert(new Set(report.runs.map(item => item.entity.adapterId)).size >= 2);
    assert(report.runs.every(item => item.contextSnapshots.some(snapshot => snapshot.items.every(value => value.inclusion === 'submitted'))));
    assert(report.runs.filter(item => item.entity.adapterId === 'codex').every(item => typeof item.entity.nativeSessionId === 'string' && item.entity.nativeSessionId.length));
    assert(report.runs.every(item => item.entity.capabilities.resume.available === false));
    report.fileParticipation = await bridge('unifiedWorkspaceFileParticipation', { rootId: root.id, fileId: readmeHit.fileId, expectedRevision: readmeHit.revision });
    assert(report.fileParticipation.records.some(record => record.runRef?.id === reviewerRun.id && record.actorRef?.id === botRef(bots[2].id).id && record.adapterId === 'kimi' && record.action === 'context_submitted'));
    assert(report.fileParticipation.records.some(record => record.actorKind === 'human' && record.action === 'deliverable_confirmed'));
    assert(report.fileParticipation.participants.every(participant => participant.status === 'history'));
    assert(!report.fileParticipation.participants.some(participant => participant.actorRef.id === botRef(bots[1].id).id), 'Human-confirmed writer deliverable must not invent a file tool receipt');
    report.checks.push('Actual Kimi submitted-file participation and Human confirmation are distinct; finished runs are historical, not online');
    report.ui = await require('./unified-workspace-real-ui')({ page, evidence, marker,
      ids: { projectId: project.id, taskId: task.id, ownerThreadId: ownerThread.id, writerTaskId: writer.entity.id, reviewerTaskId: reviewer.entity.id, rootId: root.id } });
    assert.equal(report.pageErrors.length, 0);
    report.checks.push('Three actual submissions: Codex writer, Kimi reviewer, Codex owner summary; no automatic retries', 'Actual generated files, exact verifier code, independent execution and hashes', 'Real task delegation and two authorized result pointers returned to original owner', 'Local file keyword search and current revision file context', 'Requested/resolved/reported model evidence retained; actual Codex thread receipts retained; CLI resume unavailable');
    report.ok = true;
  } catch (error) { report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; }
  finally {
    if (app) {
      try {
        report.quitProof = await gracefulClose(app, evidence, { timeoutMs: 30000 });
        report.exits.push(await exit); app = null;
      } catch (error) { report.closeError = error.message; if (error.quitProof) report.quitProof = error.quitProof; report.ok = false; process.exitCode = 1; }
    }
    report.finishedAt = new Date().toISOString();
    if (report.exits.some(value => value.code !== 0 || value.signal !== null)) { report.ok = false; process.exitCode = 1; }
    // Successful archives preserve the task evidence while the live profile is
    // removed. Failed profiles stay private for repair, never installed.
    if (report.ok) try {
      report.archiveHelper = await require('../src/unified-workspace-profile').waitForProfileArchive({ home: profile, timeoutMs: 60000 });
      report.recoveryArchive = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8')).lastPostUpgradeArchive;
      fs.rmSync(profile, { recursive: true }); report.cleanup = { profileRemoved: !fs.existsSync(profile), normalExit: true, archiveRetained: profile + '.unified-recovery' };
    } catch (error) { report.archiveError = error.message; report.ok = false; process.exitCode = 1; }
    save();
    process.stdout.write(JSON.stringify({ ok: report.ok, submissions: report.submissions.length, report: path.join(evidence, 'report.json'), error: report.error?.message, exits: report.exits }) + '\n');
  }
})();
