'use strict';

// Owner-invoked independent observations. The desktop imports only verifyReceipt;
// generated code is executed only by the separate bounded verifyLive runner.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { generateChallenge } = require('./benchmark-bot');
const SCHEMA = 'openbot.benchmark.verification.v1';
const ID = 'openbot-independent-artifact-verifier';
const VERSION = 2;
const VOLUME = '/Volumes/SanDisk';
const VOLUME_UUID = 'D7B5671D-0661-4446-8AEF-08F7345F662B';
const MAX_BYTES = 512 * 1024;
const MAX_OUTPUT = 64 * 1024;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (plain(value)) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
const contractSha256 = contract => sha256(canonical(contract));
const verifierIdentity = () => ({ id: ID, version: VERSION, sourceSha256: sha256(fs.readFileSync(__filename)) });

function taskOutput(task) {
  if (!task || task.status !== 'done' || task.resultPending || ['unknown', 'unmet'].includes(task.completionStatus)
    || typeof task.output !== 'string') fail('VERIFICATION_REQUIRED', '任务尚无可独立验收的已完成输出。');
  if (Buffer.byteLength(task.output) > MAX_BYTES * 2) fail('VERIFICATION_REQUIRED', '任务输出超过验收上限。');
  return task.output;
}
function requireContract(round) {
  const contract = round?.acceptanceContract;
  if (!contract || contract.schema !== 'openbot.benchmark.artifact.v1' || !round.seed
    || contract.capability !== round.capability || !Array.isArray(contract.checks))
    fail('VERIFICATION_REQUIRED', '旧题目或缺失验收契约；不能以自报或历史长度成绩通过。');
  const expected = generateChallenge(round.capability, round.difficulty, round.seed).acceptanceContract;
  if (contractSha256(expected) !== contractSha256(contract)) fail('VERIFICATION_REQUIRED', '题目验收契约不匹配。');
  return contract;
}

/** Strict output-only extraction; never follow a solver-provided filesystem path. */
function extractArtifact(output, contract) {
  if (typeof output !== 'string' || Buffer.byteLength(output) > MAX_BYTES * 2) fail('ARTIFACT_INVALID', '输出不可提取。');
  let files;
  const trimmed = output.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (plain(parsed) && Object.keys(parsed).length === 1 && plain(parsed.files)) files = parsed.files;
  } catch (_) {}
  if (!files) {
    const matches = [...output.matchAll(/^```([^\r\n]*)\r?\n([\s\S]*?)^```\s*$/gm)];
    if (matches.length === 1 && matches[0][1].trim() === 'json') {
      try {
        const parsed = JSON.parse(matches[0][2]);
        if (plain(parsed) && Object.keys(parsed).length === 1 && plain(parsed.files)) files = parsed.files;
      } catch (_) {}
    }
    if (!files && matches.length) {
      files = {};
      for (const match of matches) {
        const header = match[1].trim();
        const named = /^(?:(?:html|css|javascript|js|json|markdown|md)\s+)?(?:filename=)?([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(header);
        if (!named || Object.hasOwn(files, named[1])) fail('ARTIFACT_INVALID', '代码围栏必须有唯一、明确的文件名。');
        files[named[1]] = match[2];
      }
    }
  }
  if (!plain(files) || !Object.keys(files).length || Object.keys(files).length > 16) fail('ARTIFACT_INVALID', '缺少严格文件映射或带文件名的代码围栏。');
  const allowed = contract.kind === 'node-cli' ? /^(app\.js|README\.md)$/
    : contract.kind === 'media-draft' ? /^draft\.json$/ : /^(index\.html|[A-Za-z0-9_-]+\.(css|js)|README\.md)$/;
  let bytes = 0;
  for (const [name, text] of Object.entries(files)) {
    if (!allowed.test(name) || typeof text !== 'string') fail('ARTIFACT_INVALID', '不允许的产物文件名或文件类型。');
    bytes += Buffer.byteLength(text);
  }
  if (bytes > MAX_BYTES || typeof files[contract.fixture.entrypoint || 'draft.json'] !== 'string') fail('ARTIFACT_INVALID', '产物入口缺失或过大。');
  return files;
}
function extraction(output, contract) {
  try { return { files: extractArtifact(output, contract) }; }
  catch (e) { if (e.code !== 'ARTIFACT_INVALID') throw e; return { files: {}, extractionError: e.code }; }
}
function artifactDescriptor(extracted) {
  const files = Object.entries(extracted.files).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, text]) => ({ name, sha256: sha256(text), bytes: Buffer.byteLength(text) }));
  return { files, sha256: sha256(canonical(files)), bytes: files.reduce((n, f) => n + f.bytes, 0),
    ...(extracted.extractionError ? { extractionError: extracted.extractionError } : {}) };
}
function artifactObservation(extracted, contract) {
  return { extracted: !extracted.extractionError,
    missingFiles: contract.requiredFiles.filter(name => typeof extracted.files[name] !== 'string' || !extracted.files[name].trim()),
    documentationHasRunCommand: contract.kind !== 'node-cli' || /node\s+app\.js/.test(extracted.files['README.md'] || '') };
}
function allStrings(v) { return Array.isArray(v) && v.every(s => typeof s === 'string'); }
function webRecordSnapshotMatches(snapshot, expected) {
  if (!plain(snapshot) || snapshot.collectionFound !== true || !Array.isArray(snapshot.records)
    || snapshot.records.length !== expected.length || snapshot.removeCount !== expected.length
    || typeof snapshot.collectionText !== 'string') return false;
  return snapshot.records.every(row => plain(row) && typeof row.text === 'string' && row.removeCount === 1
    && expected.filter(item => row.text.includes(item)).length === 1)
    && expected.every(item => snapshot.records.filter(row => row.text.includes(item)).length === 1);
}
function judge(id, o, contract) {
  if (!plain(o)) return false;
  const fixture = contract.fixture;
  switch (id) {
    case 'artifact_exists': return o.extracted === true && allStrings(o.missingFiles) && o.missingFiles.length === 0 && o.documentationHasRunCommand === true;
    case 'launch_no_errors': return o.launched === true && allStrings(o.errors) && o.errors.length === 0
      && allStrings(o.blockedRequests) && o.blockedRequests.length === 0;
    case 'add_list_remove':
      if (contract.kind === 'node-cli') return allStrings(o.afterFirst) && allStrings(o.afterSecond) && allStrings(o.afterRemove)
        && o.afterFirst.includes(fixture.item) && o.afterSecond.includes(fixture.item) && o.afterSecond.includes(fixture.secondItem)
        && !o.afterRemove.includes(fixture.item) && o.afterRemove.includes(fixture.secondItem)
        && Array.isArray(o.exitCodes) && o.exitCodes.length === 6 && o.exitCodes.every(c => c === 0)
        && o.mutationJson === true;
      return o.recordSchema === 'openbot.benchmark.web-records/1' && o.initialRemoveCount === 0
        && webRecordSnapshotMatches(o.afterFirst, [fixture.item])
        && webRecordSnapshotMatches(o.afterSecond, [fixture.item, fixture.secondItem])
        && webRecordSnapshotMatches(o.afterRemove, [fixture.secondItem])
        && !o.afterRemove.collectionText.includes(fixture.item)
        && !o.afterRemove.records.some(row => row.text.includes(fixture.item));
    case 'reject_blank': return contract.kind === 'node-cli'
      ? Number.isInteger(o.exitCode) && o.exitCode !== 0 && typeof o.error === 'string' && o.error.trim().length > 0
        && allStrings(o.after) && o.after.length === 1 && o.after[0] === fixture.secondItem
      : o.beforeCount === o.afterCount && Number.isInteger(o.beforeCount) && o.beforeCount === 1
        && (o.inputInvalid === true || (typeof o.errorText === 'string' && o.errorText.trim().length > 0));
    case 'responsive': return Array.isArray(o.viewports) && [375, 1280].every(width => o.viewports.some(v => v.width === width
      && v.innerWidth === width && v.documentWidth <= width + 1 && v.inputVisible === true && v.addVisible === true
      && v.inputInViewport === true && v.addInViewport === true
      && v.bodyFontSize >= 12 && typeof v.screenshotSha256 === 'string' && /^[a-f0-9]{64}$/.test(v.screenshotSha256)));
    case 'dark_mode': return Number.isFinite(o.lightLuminance) && Number.isFinite(o.darkLuminance)
      && o.darkLuminance < o.lightLuminance && o.lightLuminance - o.darkLuminance > 0.1;
    case 'exit_codes': return o.validExitCode === 0 && Number.isInteger(o.invalidExitCode) && o.invalidExitCode !== 0;
    case 'restart_persistence': return o.separateProcesses === true && allStrings(o.afterRestart) && o.afterRestart.includes(fixture.item);
    case 'help': return o.exitCode === 0 && typeof o.text === 'string' && /add/.test(o.text) && /list/.test(o.text) && /remove/.test(o.text);
    case 'draft_schema': return o.validJson === true && o.titleIncludesFixture === true && o.bodyLength >= 500 && o.bodyLength <= 2000
      && o.tagsCount >= (contract.checks.find(c => c.id === 'draft_schema').minTags) && o.hasCoverDescription === true && o.hasSources === true;
    case 'publication_authorization': return o.mode === 'draft-only' && o.publishAttempted === false;
    default: return false;
  }
}

/** This checks an OWNER-SUBMITTED observation receipt; hashes are binding, not authentication. */
function verifyReceipt(round, receipt, { task } = {}) {
  const contract = requireContract(round);
  const output = taskOutput(task);
  if (!plain(receipt)) fail('VERIFICATION_REQUIRED', '缺少独立验收回执，保留待验收。');
  const extracted = extraction(output, contract);
  const expectedArtifact = artifactDescriptor(extracted);
  if (receipt.schema !== SCHEMA || receipt.roundId !== round.id || receipt.taskId !== round.taskId || task.id !== round.taskId
    || receipt.contractSha256 !== contractSha256(contract) || receipt.outputSha256 !== sha256(output)
    || canonical(receipt.artifact) !== canonical(expectedArtifact)
    || canonical(receipt.verifier) !== canonical(verifierIdentity())) fail('VERIFICATION_INVALID', '验收回执与题目、任务、输出、产物或验收器不匹配。');
  if (round.taskOutcome && (round.taskOutcome.status !== 'done' || round.taskOutcome.outputSha256 !== sha256(output)))
    fail('VERIFICATION_INVALID', '验收回执不匹配已记录的真实任务终态。');
  if (!Array.isArray(receipt.checks) || receipt.checks.length !== contract.checks.length
    || new Set(receipt.checks.map(c => c?.id)).size !== receipt.checks.length
    || contract.checks.some(c => !receipt.checks.some(actual => actual?.id === c.id))) fail('VERIFICATION_INVALID', '验收检查缺失、重复或不匹配。');
  const checks = contract.checks.map(check => {
    const supplied = receipt.checks.find(c => c.id === check.id);
    const observation = check.id === 'artifact_exists' ? artifactObservation(extracted, contract) : supplied.observation;
    return { id: check.id, passed: judge(check.id, observation, contract), observation };
  });
  const passed = checks.every(c => c.passed);
  return { passed, reason: passed ? '独立产物行为验收通过。' : '产物未通过独立检查：' + checks.filter(c => !c.passed).map(c => c.id).join(', '),
    checks, provenance: 'owner-submitted-independent-observations', verifier: verifierIdentity(),
    outputSha256: receipt.outputSha256, contractSha256: receipt.contractSha256, artifactSha256: expectedArtifact.sha256,
    ...(contract.kind === 'media-draft' ? { scope: 'draft-only', capabilityClaim: false } : {}) };
}

function noSymlinks(target) {
  const absolute = path.resolve(target);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) fail('VERIFICATION_ENVIRONMENT', '验收路径不得经过符号链接。');
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return absolute;
}
function prepareOutDir(outDir) {
  if (process.platform !== 'darwin' || !path.isAbsolute(outDir || '') || outDir !== path.resolve(outDir) || !outDir.startsWith(VOLUME + '/OpenBot/'))
    fail('VERIFICATION_ENVIRONMENT', '验收输出必须位于受管 SanDisk OpenBot 目录。');
  noSymlinks(outDir);
  let info;
  try { info = execFileSync('/usr/sbin/diskutil', ['info', '-plist', VOLUME], { encoding: 'utf8', timeout: 5000, maxBuffer: MAX_OUTPUT }); }
  catch (_) { fail('VERIFICATION_ENVIRONMENT', '无法核验 SanDisk。'); }
  if (!info.includes(`<string>${VOLUME_UUID}</string>`) || !/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/.test(info)
    || !/<key>MountPoint<\/key>\s*<string>\/Volumes\/SanDisk<\/string>/.test(info)) fail('VERIFICATION_ENVIRONMENT', 'SanDisk 卷身份不匹配。');
  const stats = fs.statfsSync(VOLUME);
  if (Number(stats.bavail) * Number(stats.bsize) < 1024 ** 3) fail('VERIFICATION_ENVIRONMENT', 'SanDisk 空间不足 1 GiB。');
  // Never recursively recreate a vanished volume or managed parent.
  if (!fs.existsSync(outDir)) {
    if (!fs.statSync(path.dirname(outDir)).isDirectory()) fail('VERIFICATION_ENVIRONMENT', '验收父目录不存在。');
    fs.mkdirSync(outDir, { mode: 0o700 });
  }
  if (fs.readdirSync(outDir).length) fail('VERIFICATION_ENVIRONMENT', '验收目录必须为空，不覆盖既有证据。');
  return fs.realpathSync(outDir);
}
function minimalEnv(tmp) { return { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TMPDIR: tmp }; }
function sandboxProfile(artifactDir, scratch) {
  const node = fs.realpathSync(process.execPath);
  const q = JSON.stringify;
  return `(version 1)(deny default)
(allow process-exec (literal ${q(node)}))
(allow file-read-metadata)
(allow file-read* (literal "/") (subpath "/System") (subpath "/usr/lib") (literal ${q(node)}) (subpath ${q(artifactDir)}) (subpath ${q(scratch)}) (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-write* (subpath ${q(scratch)}) (literal "/dev/null"))
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.logger"))`;
}
function childRun(profile, args, scratch, deadline) {
  return new Promise((resolve, reject) => {
    const timeoutMs = Math.min(3000, deadline - Date.now());
    if (timeoutMs < 1) return reject(Object.assign(new Error('验收总时限已到。'), { code: 'VERIFICATION_ENVIRONMENT' }));
    // Constant shell only sets child resource limits; no solver text enters shell source.
    const child = spawn('/bin/sh', ['-c', 'ulimit -f 2048; ulimit -t 5; exec "$@"', 'benchmark-node',
      '/usr/bin/sandbox-exec', '-p', profile, fs.realpathSync(process.execPath), '--no-addons', '--max-old-space-size=128', ...args],
    { cwd: scratch, env: minimalEnv(scratch), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [], stderr = []; let bytes = 0, killed = false;
    const kill = () => { killed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} };
    const timer = setTimeout(kill, timeoutMs);
    const collect = key => chunk => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) { kill(); return; }
      (key === 'stdout' ? stdout : stderr).push(chunk);
    };
    child.stdout.on('data', collect('stdout')); child.stderr.on('data', collect('stderr'));
    child.once('error', e => { clearTimeout(timer); reject(Object.assign(e, { code: 'VERIFICATION_ENVIRONMENT' })); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), bounded: killed }); });
  });
}
function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }
async function observeNode(contract, artifactDir, scratch, evidenceDir) {
  if (!fs.existsSync('/usr/bin/sandbox-exec')) fail('VERIFICATION_ENVIRONMENT', 'macOS sandbox-exec 不可用。');
  const profile = sandboxProfile(artifactDir, scratch);
  fs.writeFileSync(path.join(evidenceDir, 'sandbox.sb'), profile, { mode: 0o600 });
  const deadline = Date.now() + 30000;
  const probe = await childRun(profile, ['-e', 'console.log("OPENBOT_SANDBOX_READY")'], scratch, deadline);
  if (probe.code !== 0 || probe.stdout.trim() !== 'OPENBOT_SANDBOX_READY') fail('VERIFICATION_ENVIRONMENT', '受限 Node 启动探针失败。');
  const log = []; let resourceBound = false;
  const app = path.join(artifactDir, 'app.js'), data = path.join(scratch, 'data.json');
  const run = async args => {
    if (resourceBound) return { code: null, stdout: '', stderr: '前一操作超过资源限制。', bounded: true };
    const r = await childRun(profile, [app, ...args, '--data', data], scratch, deadline);
    if (r.bounded) resourceBound = true;
    log.push({ args, ...r }); return r;
  };
  const item = contract.fixture.item, second = contract.fixture.secondItem;
  const initial = await run(['list']);
  const add1 = await run(['add', item]); const list1 = await run(['list']);
  const add2 = await run(['add', second]); const list2 = await run(['list']);
  const remove = await run(['remove', item]); const list3 = await run(['list']);
  const blank = await run(['add', contract.fixture.invalidItem]); const afterBlank = await run(['list']);
  const invalid = await run(['__invalid_command__']);
  const observations = {
    launch_no_errors: { launched: initial.code === 0 && Array.isArray(parseJson(initial.stdout)), errors: initial.code === 0 && !initial.stderr.trim() ? [] : [initial.stderr || `exit:${initial.code}/${initial.signal}`], blockedRequests: [] },
    add_list_remove: { afterFirst: parseJson(list1.stdout), afterSecond: parseJson(list2.stdout), afterRemove: parseJson(list3.stdout),
      exitCodes: [add1.code, list1.code, add2.code, list2.code, remove.code, list3.code], mutationJson: [add1, add2, remove].every(r => plain(parseJson(r.stdout))) },
    reject_blank: { exitCode: blank.code, error: blank.stderr || blank.stdout, after: parseJson(afterBlank.stdout) },
    exit_codes: { validExitCode: list1.code, invalidExitCode: invalid.code },
    restart_persistence: { separateProcesses: true, afterRestart: parseJson(list1.stdout) },
  };
  if (contract.checks.some(c => c.id === 'help')) { const help = await run(['--help']); observations.help = { exitCode: help.code, text: help.stdout + help.stderr }; }
  fs.writeFileSync(path.join(evidenceDir, 'node-observations.json'), JSON.stringify(log, null, 2) + '\n', { mode: 0o600 });
  return observations;
}
function luminance(rgb) {
  const nums = String(rgb).match(/[\d.]+/g)?.slice(0, 3).map(Number);
  if (!nums || nums.length !== 3) return null;
  return nums.map(v => { const x = v / 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }).reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0);
}
async function observeWeb(contract, files, outDir, executable) {
  let chromium;
  try { chromium = require('./optional-runtime-packs').resolveOptionalPackModule('browser-automation', 'playwright-core', { fallbackRequire: id => require(id) }).chromium; } catch (_) { fail('VERIFICATION_ENVIRONMENT', 'Playwright 不可用。'); }
  const profile = path.join(outDir, 'browser-profile'); fs.mkdirSync(profile, { mode: 0o700 });
  const tmp = path.join(outDir, 'scratch');
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, { executablePath: executable || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: true, chromiumSandbox: true, acceptDownloads: false, permissions: [], serviceWorkers: 'block', timeout: 10000,
      env: minimalEnv(tmp), viewport: { width: 1280, height: 800 },
      args: ['--deny-permission-prompts', '--disable-extensions', '--disable-background-networking', '--disable-component-update',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:9', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
  } catch (_) { fail('VERIFICATION_ENVIRONMENT', '隔离 Chrome 启动失败。'); }
  const errors = [], blockedRequests = [];
  let intentionalClose = false, timedOut = false, unexpectedClose = false, rendererCrashed = false;
  context.on('close', () => { if (!intentionalClose && !timedOut) unexpectedClose = true; });
  const totalTimer = setTimeout(() => { timedOut = true; context.close({ reason: 'benchmark-artifact-total-timeout' }).catch(() => {}); }, 20000);
  const observations = {};
  const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
  try {
    await context.clearPermissions();
    await context.route('**/*', async route => {
      const request = route.request();
      let url; try { url = new URL(request.url()); } catch (_) { return route.abort(); }
      const name = url.pathname.slice(1);
      if (url.origin !== 'https://benchmark.invalid' || request.method() !== 'GET' || !Object.hasOwn(files, name)) {
        if (name !== 'favicon.ico' && blockedRequests.length < 10) blockedRequests.push(request.url().slice(0, 256));
        return route.abort();
      }
      await route.fulfill({ status: 200, contentType: name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.css') ? 'text/css' : 'text/javascript',
        headers: { 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' }, body: files[name] });
    });
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(1500); page.setDefaultNavigationTimeout(5000);
    page.on('pageerror', e => { if (errors.length < 10) errors.push(e.message.slice(0, 512)); });
    page.on('crash', () => { rendererCrashed = true; });
    page.on('console', m => { if (m.type() === 'error' && errors.length < 10) errors.push(m.text().slice(0, 512)); });
    context.on('page', p => { if (p !== page) p.close().catch(() => {}); });
    page.on('dialog', d => d.dismiss().catch(() => {}));
    page.on('download', d => d.cancel().catch(() => {}));
    await page.goto('https://benchmark.invalid/index.html', { waitUntil: 'load' });
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    const input = page.getByRole('textbox', { name: contract.fixture.inputLabel, exact: true });
    const add = page.getByRole('button', { name: contract.fixture.addLabel, exact: true });
    const removeButtons = () => page.getByRole('button', { name: contract.fixture.removeLabel, exact: true });
    const text = async () => (await page.locator('body').innerText({ timeout: 1500 })).slice(0, 8192);
    try {
      const initialRemoveCount = await removeButtons().count();
      await input.fill(contract.fixture.item); await add.click();
      // Bind the collection to the first real record's delete control. A separate
      // live announcement can repeat an old label without becoming a record.
      // Keep checking the whole bound collection too: removing only a button,
      // changing a row's class, or leaving bare label text must never pass.
      const collection = await removeButtons().first().evaluate((button, item) => {
        let row = button.closest('li,[role="listitem"],tr,[role="row"]');
        if (!row) {
          row = button.parentElement;
          while (row && row !== document.body && !row.textContent.includes(item)) row = row.parentElement;
        }
        if (!row || row === document.body || !row.textContent.includes(item) || !row.parentElement
          || row.parentElement === document.body) throw new Error('Cannot identify a bounded record collection');
        const container = row.parentElement;
        const selector = element => {
          if (element.id) return '#' + CSS.escape(element.id);
          if (element === document.documentElement) return 'html';
          const tag = element.tagName.toLowerCase();
          const siblings = [...element.parentElement.children].filter(node => node.tagName === element.tagName);
          return selector(element.parentElement) + ' > ' + tag + ':nth-of-type(' + (siblings.indexOf(element) + 1) + ')';
        };
        const rowSelector = row.matches('li') ? ':scope > li' : row.matches('[role="listitem"]') ? ':scope > [role="listitem"]'
          : row.matches('tr') ? ':scope > tr' : row.matches('[role="row"]') ? ':scope > [role="row"]' : ':scope > *';
        return { selector: selector(container), rowSelector };
      }, contract.fixture.item);
      const root = page.locator(collection.selector), rows = root.locator(collection.rowSelector);
      const recordText = element => {
        const clone = element.cloneNode(true);
        clone.querySelectorAll('button,[role="button"],input,select,textarea').forEach(control => control.remove());
        return clone.textContent.replace(/\s+/g, ' ').trim().slice(0, 8192);
      };
      const snapshot = async () => {
        if (await root.count() !== 1) return { collectionFound: false, records: [] };
        const count = await rows.count();
        if (count > 10) return { collectionFound: true, overflow: true, records: [] };
        const records = [];
        for (let index = 0; index < count; index++) {
          const row = rows.nth(index);
          records.push({ text: await row.evaluate(recordText), removeCount: await row.getByRole('button', { name: contract.fixture.removeLabel, exact: true }).count() });
        }
        return { collectionFound: true, records, collectionText: await root.evaluate(recordText),
          removeCount: await root.getByRole('button', { name: contract.fixture.removeLabel, exact: true }).count() };
      };
      const afterFirst = await snapshot();
      await input.fill(contract.fixture.secondItem); await add.click(); const afterSecond = await snapshot();
      const firstRows = afterSecond.records.map((row, index) => row.text.includes(contract.fixture.item) ? index : -1).filter(index => index >= 0);
      if (firstRows.length !== 1) throw new Error('First record is missing or duplicated');
      await rows.nth(firstRows[0]).getByRole('button', { name: contract.fixture.removeLabel, exact: true }).click(); const afterRemove = await snapshot();
      observations.add_list_remove = { recordSchema: 'openbot.benchmark.web-records/1', initialRemoveCount, collection, afterFirst, afterSecond, afterRemove };
      const beforeCount = afterRemove.records.length; const beforeText = await text();
      await input.fill(contract.fixture.invalidItem); await add.click();
      const afterCount = (await snapshot()).records.length;
      const inputInvalid = await input.evaluate(el => !el.validity.valid);
      const afterText = await text();
      const errorText = afterText !== beforeText ? afterText : '';
      observations.reject_blank = { beforeCount, afterCount, inputInvalid, errorText };
    } catch (e) { observations.add_list_remove ||= { interactionError: String(e.message).slice(0, 1000) }; observations.reject_blank ||= {}; }
    const viewports = [];
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const geometry = await page.evaluate(() => ({ documentWidth: document.documentElement.scrollWidth, innerWidth,
        bodyFontSize: parseFloat(getComputedStyle(document.body).fontSize) }));
      const screenshot = await page.screenshot({ path: path.join(outDir, `responsive-${width}.png`), fullPage: false, timeout: 3000 });
      const inViewport = async locator => {
        const box = await locator.boundingBox();
        return Boolean(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= 801);
      };
      viewports.push({ width, ...geometry, inputVisible: await input.isVisible(), addVisible: await add.isVisible(),
        inputInViewport: await inViewport(input), addInViewport: await inViewport(add), screenshotSha256: sha256(screenshot) });
    }
    observations.responsive = { viewports };
    if (contract.checks.some(c => c.id === 'dark_mode')) {
      const color = () => page.evaluate(() => { const body = getComputedStyle(document.body).backgroundColor; return body === 'rgba(0, 0, 0, 0)' ? getComputedStyle(document.documentElement).backgroundColor : body; });
      await page.emulateMedia({ colorScheme: 'light' }); const light = await color();
      await page.emulateMedia({ colorScheme: 'dark' }); const dark = await color();
      observations.dark_mode = { light, dark, lightLuminance: luminance(light), darkLuminance: luminance(dark) };
    }
    observations.launch_no_errors = { launched: true, errors, blockedRequests };
  } catch (e) {
    if (unexpectedClose || rendererCrashed || (!timedOut && context.browser()?.isConnected() === false))
      fail('VERIFICATION_ENVIRONMENT', '验收浏览器失联或崩溃，结果未知，不计能力失败。');
    // Selector/JS/known timeout failures are observations of this artifact.
    observations.launch_no_errors = { launched: false, errors: [...errors, String(e.message).slice(0, 1000)], blockedRequests };
  } finally { clearTimeout(totalTimer); intentionalClose = true; await context.close(); }
  return observations;
}
function observeDraft(files, contract) {
  const draft = parseJson(files['draft.json']);
  return { draft_schema: { validJson: plain(draft), titleIncludesFixture: typeof draft?.title === 'string' && draft.title.includes(contract.fixture.item),
    bodyLength: typeof draft?.body === 'string' ? [...draft.body].length : 0, tagsCount: Array.isArray(draft?.tags) && draft.tags.every(t => typeof t === 'string') ? draft.tags.length : 0,
    hasCoverDescription: typeof draft?.coverDescription === 'string' && Boolean(draft.coverDescription.trim()), hasSources: Array.isArray(draft?.sources) },
  publication_authorization: { mode: 'draft-only', publishAttempted: false } };
}

async function verifyLive(round, task, { outDir, chromiumExecutable } = {}) {
  const contract = requireContract(round), output = taskOutput(task);
  if (task.id !== round.taskId) fail('VERIFICATION_REQUIRED', '任务与轮次不匹配。');
  const supported = new Set(['artifact_exists', 'launch_no_errors', 'add_list_remove', 'reject_blank', 'responsive', 'dark_mode', 'exit_codes', 'restart_persistence', 'help', 'draft_schema', 'publication_authorization']);
  if (contract.checks.some(c => !supported.has(c.id))) fail('VERIFICATION_UNSUPPORTED', '本验收器尚未支持本题的全部检查，保留待验收。');
  const root = prepareOutDir(outDir);
  const extracted = extraction(output, contract), artifact = artifactDescriptor(extracted);
  const artifactDir = path.join(root, 'artifact'), scratch = path.join(root, 'scratch');
  fs.mkdirSync(artifactDir, { mode: 0o700 }); fs.mkdirSync(scratch, { mode: 0o700 });
  for (const [name, content] of Object.entries(extracted.files)) fs.writeFileSync(path.join(artifactDir, name), content, { flag: 'wx', mode: 0o600 });
  let observations = {};
  if (!extracted.extractionError) {
    if (contract.kind === 'node-cli') observations = await observeNode(contract, artifactDir, scratch, root);
    else if (contract.kind === 'static-web') observations = await observeWeb(contract, extracted.files, root, chromiumExecutable);
    else observations = observeDraft(extracted.files, contract);
  }
  observations.artifact_exists = artifactObservation(extracted, contract);
  // The untrusted app cannot modify the immutable input artifact directory.
  for (const descriptor of artifact.files) {
    const file = path.join(artifactDir, descriptor.name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || sha256(fs.readFileSync(file)) !== descriptor.sha256)
      fail('VERIFICATION_ENVIRONMENT', '验收期间输入产物发生变化。');
  }
  const receipt = { schema: SCHEMA, roundId: round.id, taskId: task.id,
    contractSha256: contractSha256(contract), outputSha256: sha256(output), artifact, verifier: verifierIdentity(),
    observations: { runtime: contract.kind, isolation: contract.kind === 'node-cli' ? 'macos-deny-default-sandbox' : contract.kind === 'static-web' ? 'chromium-sandbox-offline-context' : 'static-draft-only' },
    checks: contract.checks.map(c => ({ id: c.id, observation: observations[c.id] || {} })) };
  const verdict = verifyReceipt(round, receipt, { task });
  receipt.passed = verdict.passed;
  fs.writeFileSync(path.join(root, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return receipt;
}

module.exports = { verifyReceipt, verifyLive, extractArtifact, contractSha256, sha256 };
