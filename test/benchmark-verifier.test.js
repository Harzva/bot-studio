'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { generateChallenge } = require('../src/benchmark-bot');
const { verifyLive, verifyReceipt, extractArtifact, contractSha256, sha256 } = require('../src/benchmark-verifier');
const evidenceRoot = '/Volumes/SanDisk/OpenBot/rsi-1.0.22-20261101-_a1cyd84/agents/benchmark';

function round(capability = 'appgen', difficulty = 'easy') {
  const c = generateChallenge(capability, difficulty, 'verifier-fixture-20261101');
  return { ...c, taskId: 'task-fixture', status: 'awaiting_verification' };
}
function task(output) { return { id: 'task-fixture', status: 'done', output }; }
function runDir(label) {
  fs.mkdirSync(evidenceRoot, { recursive: true });
  return fs.mkdtempSync(path.join(evidenceRoot, label + '-'));
}
const cli = `const fs=require('node:fs');
if(process.env.HOME || process.env.CODEX_HOME || process.env.NODE_OPTIONS) throw Error('inherited private environment');
const args=process.argv.slice(2), at=args.indexOf('--data'), file=args[at+1], command=args[0], item=args[1];
if(command==='--help'){console.log('add list remove --data');process.exit(0)}
let items=[];try{items=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
if(command==='list'){console.log(JSON.stringify(items));process.exit(0)}
if(!['add','remove'].includes(command)||typeof item!=='string'||!item.trim()){console.error('invalid item or command');process.exit(2)}
if(command==='add')items.push(item);else items=items.filter(i=>i!==item);
fs.writeFileSync(file,JSON.stringify(items));console.log(JSON.stringify({ok:true}));`;
const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px -apple-system,sans-serif;margin:24px;background:rgb(250,250,250);color:#18181b}form{display:flex;gap:8px}input{min-width:0;flex:1}li{overflow-wrap:anywhere;margin-block:12px}button{padding:6px} @media(prefers-color-scheme:dark){body{background:rgb(24,24,27);color:#fafafa}}</style>
<title>清单</title><body><h1>清单</h1><form><input aria-label="条目"><button>新增</button></form><p role="alert"></p><ul></ul>
<script>const form=document.querySelector('form'),input=document.querySelector('input'),list=document.querySelector('ul'),error=document.querySelector('[role=alert]');form.addEventListener('submit',e=>{e.preventDefault();if(!input.value.trim()){error.textContent='请输入条目';return}error.textContent='';const row=document.createElement('li'),label=document.createElement('span'),remove=document.createElement('button');label.textContent=input.value.trim();remove.textContent='删除';remove.addEventListener('click',()=>row.remove());row.append(label,' ',remove);list.append(row);input.value=''})</script></body></html>`;
function output(files) { return JSON.stringify({ files }); }

test('严格提取文件映射和命名围栏，拒绝路径/自评/歧义/多余文件', () => {
  const contract = round().acceptanceContract;
  assert.deepEqual(extractArtifact(output({ 'app.js': cli, 'README.md': 'node app.js --help' }), contract), { 'app.js': cli, 'README.md': 'node app.js --help' });
  assert.equal(extractArtifact('```javascript app.js\n' + cli + '\n```', contract)['app.js'], cli + '\n');
  for (const text of ['已完成 /tmp/app.js', '{"passed":true}', '```javascript\nconsole.log(1)\n```', output({ '../app.js': cli }), output({ 'app.js': cli, 'package.json': '{}' }), '```app.js\na\n```\n```app.js\nb\n```']) {
    assert.throws(() => extractArtifact(text, contract), { code: 'ARTIFACT_INVALID' });
  }
});

test('旧契约/未完成任务/无独立回执不得计分', () => {
  const r = round(), t = task(output({ 'app.js': cli, 'README.md': 'node app.js --help' }));
  assert.throws(() => verifyReceipt(r, null, { task: t }), { code: 'VERIFICATION_REQUIRED' });
  assert.throws(() => verifyReceipt({ ...r, acceptanceContract: undefined }, {}, { task: t }), { code: 'VERIFICATION_REQUIRED' });
  for (const change of [{ status: 'failed' }, { resultPending: true }, { completionStatus: 'unknown' }, { completionStatus: 'unmet' }]) {
    assert.throws(() => verifyReceipt(r, {}, { task: { ...t, ...change } }), { code: 'VERIFICATION_REQUIRED' });
  }
});

test('真实受限Node验证CRUD/空白拒绝/跨进程持久化/退出码和help', async () => {
  const r = round('appgen', 'hard'), t = task(output({ 'app.js': cli, 'README.md': 'node app.js --help' }));
  const receipt = await verifyLive(r, t, { outDir: runDir('node-valid') });
  assert.equal(receipt.passed, true);
  const verdict = verifyReceipt(r, receipt, { task: t });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.provenance, 'owner-submitted-independent-observations');
  assert.equal(receipt.outputSha256, sha256(t.output));
  assert.equal(receipt.contractSha256, contractSha256(r.acceptanceContract));
});

test('真实浏览器验证CRUD/错误提示/双宽度/暗色，截图留证', async () => {
  const r = round('webgen', 'hard'), t = task(output({ 'index.html': html }));
  const dir = runDir('web-valid');
  const receipt = await verifyLive(r, t, { outDir: dir });
  assert.equal(receipt.passed, true, JSON.stringify(receipt.checks));
  assert.equal(verifyReceipt(r, receipt, { task: t }).passed, true);
  assert.equal(fs.existsSync(path.join(dir, 'responsive-375.png')), true);
});

test('回执绑定所有身份与输入；passed自报不影响重算结果', async () => {
  const r = round(), t = task(output({ 'app.js': cli, 'README.md': 'node app.js --help' }));
  const receipt = await verifyLive(r, t, { outDir: runDir('binding') });
  for (const mutation of [v => v.roundId = 'other', v => v.taskId = 'other', v => v.outputSha256 = 'a'.repeat(64),
    v => v.contractSha256 = 'b'.repeat(64), v => v.artifact.files[0].sha256 = 'c'.repeat(64), v => v.verifier.sourceSha256 = 'd'.repeat(64),
    v => v.checks.pop(), v => v.checks[0].id = v.checks[1].id]) {
    const changed = structuredClone(receipt); mutation(changed);
    assert.throws(() => verifyReceipt(r, changed, { task: t }), { code: 'VERIFICATION_INVALID' });
  }
  const changed = structuredClone(receipt);
  changed.passed = true; changed.checks.forEach(c => c.passed = true);
  changed.checks.find(c => c.id === 'add_list_remove').observation.afterFirst = [];
  assert.equal(verifyReceipt(r, changed, { task: t }).passed, false);
  assert.throws(() => verifyReceipt(r, receipt, { task: { ...t, output: t.output + ' ' } }), { code: 'VERIFICATION_INVALID' });
  assert.throws(() => verifyReceipt({ ...r, taskOutcome: { status: 'done', outputSha256: 'e'.repeat(64) } }, receipt, { task: t }), { code: 'VERIFICATION_INVALID' });
});

test('真实代码行为错误及无产物输出可判失败，不误记环境故障', async () => {
  const r = round(), bad = task(output({ 'app.js': 'console.log("[]")' }));
  const receipt = await verifyLive(r, bad, { outDir: runDir('node-bad') });
  assert.equal(receipt.passed, false);
  assert.equal(verifyReceipt(r, receipt, { task: bad }).passed, false);
  const missing = task('已完成，passed=true，文件在我的工作目录。');
  const missingReceipt = await verifyLive(r, missing, { outDir: runDir('missing') });
  assert.equal(missingReceipt.artifact.extractionError, 'ARTIFACT_INVALID');
  assert.equal(verifyReceipt(r, missingReceipt, { task: missing }).passed, false);
});

test('沙箱拒绝产物目录外读写与子进程，且不继承Home/Node环境', async () => {
  const parent = runDir('isolation'), secretFile = path.join(parent, 'synthetic-private.txt'), escape = path.join(parent, 'escaped.txt');
  fs.writeFileSync(secretFile, 'SYNTHETIC-DO-NOT-READ');
  const guard = `for(const p of [${JSON.stringify(secretFile)}]){try{require('node:fs').readFileSync(p);throw Error('read escaped')}catch(e){if(e.message==='read escaped')throw e}}
try{require('node:fs').writeFileSync(${JSON.stringify(escape)},'escaped');throw Error('write escaped')}catch(e){if(e.message==='write escaped')throw e}
try{require('node:child_process').execFileSync('/usr/bin/true');throw Error('exec escaped')}catch(e){if(e.message==='exec escaped')throw e}
`;
  const r = round(), t = task(output({ 'app.js': guard + cli, 'README.md': 'node app.js --help' }));
  const receipt = await verifyLive(r, t, { outDir: path.join(parent, 'run') });
  assert.equal(receipt.passed, true);
  assert.equal(fs.existsSync(escape), false);
});

test('不支持的检查/错目录/非空目录/符号链接/浏览器缺失均阻塞而非判失败', async () => {
  const r = round(), t = task(output({ 'app.js': cli, 'README.md': 'node app.js --help' }));
  await assert.rejects(verifyLive(round('appgen', 'expert'), t, { outDir: runDir('unsupported') }), { code: 'VERIFICATION_UNSUPPORTED' });
  await assert.rejects(verifyLive(r, t, { outDir: '/tmp/benchmark-forbidden' }), { code: 'VERIFICATION_ENVIRONMENT' });
  await assert.rejects(verifyLive(r, t, { outDir: '/Volumes/SanDisk/OpenBot/../outside' }), { code: 'VERIFICATION_ENVIRONMENT' });
  const dir = runDir('occupied'); fs.writeFileSync(path.join(dir, 'existing'), 'keep');
  await assert.rejects(verifyLive(r, t, { outDir: dir }), { code: 'VERIFICATION_ENVIRONMENT' });
  const link = path.join(runDir('symlink'), 'link'); fs.symlinkSync(runDir('link-target'), link);
  await assert.rejects(verifyLive(r, t, { outDir: link }), { code: 'VERIFICATION_ENVIRONMENT' });
  await assert.rejects(verifyLive(round('webgen'), task(output({ 'index.html': html })), { outDir: runDir('no-browser'), chromiumExecutable: '/nonexistent/chrome' }), { code: 'VERIFICATION_ENVIRONMENT' });
});

test('mediaops只验证静态草稿并显式限定draft-only，不宣称发布能力', async () => {
  const r = round('mediaops', 'medium');
  const draft = { title: r.acceptanceContract.fixture.item, body: '这是一份供人工审核的效率主题草稿。'.repeat(40), tags: ['效率', '工具', '计划'], coverDescription: '素色文字封面', sources: [] };
  const t = task(output({ 'draft.json': JSON.stringify(draft) }));
  const receipt = await verifyLive(r, t, { outDir: runDir('draft') });
  const verdict = verifyReceipt(r, receipt, { task: t });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.scope, 'draft-only');
  assert.equal(verdict.capabilityClaim, false);
});

test('独立runner CLI只输出回执路径，实际JSON产物来自任务输出', () => {
  const parent = runDir('cli'); const dir = path.join(parent, 'run');
  const r = round(), t = task(output({ 'app.js': cli, 'README.md': 'node app.js --help' }));
  fs.writeFileSync(path.join(parent, 'round.json'), JSON.stringify(r)); fs.writeFileSync(path.join(parent, 'task.json'), JSON.stringify(t));
  const result = execFileSync(process.execPath, [path.join(__dirname, '../scripts/benchmark-live.js'), '--round', path.join(parent, 'round.json'), '--task', path.join(parent, 'task.json'), '--out', dir],
    { encoding: 'utf8', timeout: 40000, env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() } });
  assert.equal(result.trim(), path.join(dir, 'receipt.json'));
  const receipt = JSON.parse(fs.readFileSync(result.trim(), 'utf8'));
  assert.equal(verifyReceipt(r, receipt, { task: t }).passed, true);
});

test('Node网络被OS沙箱拒绝，真实回环监听器未接收连接', async t => {
  const net = require('node:net'); let connections = 0;
  const server = net.createServer(socket => { connections++; socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const guarded = `const socket=require('node:net').createConnection({host:'127.0.0.1',port:${server.address().port}});socket.once('connect',()=>{console.error('network escaped');process.exit(9)});socket.once('error',()=>{${cli}\n});`;
  const r = round(), tt = task(output({ 'app.js': guarded, 'README.md': 'node app.js --help' }));
  const receipt = await verifyLive(r, tt, { outDir: runDir('no-network') });
  assert.equal(receipt.passed, true);
  assert.equal(connections, 0);
});

test('挂起/输出溢出属于受限代码行为失败，完成于总体时限内', async () => {
  for (const code of ['while(true){}', 'while(true){console.log("x".repeat(8192))}']) {
    const started = Date.now(), r = round(), tt = task(output({ 'app.js': code }));
    const receipt = await verifyLive(r, tt, { outDir: runDir('bounded') });
    assert.equal(receipt.passed, false);
    assert.ok(Date.now() - started < 10000);
  }
});

test('浏览器缺失资源或运行错误无法以可见静态壳通过', async () => {
  const r = round('webgen');
  const tt = task(output({ 'index.html': html.replace('</body>', '<script src="missing.js"></script><script>throw new Error("ACTUAL_SCRIPT_FAILURE")</script></body>') }));
  const receipt = await verifyLive(r, tt, { outDir: runDir('web-errors') });
  assert.equal(receipt.passed, false);
  const launch = receipt.checks.find(c => c.id === 'launch_no_errors').observation;
  assert.ok(launch.errors.some(e => e.includes('ACTUAL_SCRIPT_FAILURE')));
  assert.ok(launch.blockedRequests.some(url => url.includes('missing.js')));
});

test('README缺失/无运行说明不得通过，静态文件检查不能被回执自报覆盖', async () => {
  const r = round();
  for (const readme of [undefined, '使用方法待补充']) {
    const files = { 'app.js': cli, ...(readme === undefined ? {} : { 'README.md': readme }) };
    const tt = task(JSON.stringify({ files }));
    const receipt = await verifyLive(r, tt, { outDir: runDir('no-readme') });
    assert.equal(receipt.passed, false);
    receipt.passed = true;
    receipt.checks.find(c => c.id === 'artifact_exists').observation = { extracted: true, missingFiles: [], documentationHasRunCommand: true };
    const verdict = verifyReceipt(r, receipt, { task: tt });
    assert.equal(verdict.checks.find(c => c.id === 'artifact_exists').passed, false);
  }
});

test('responsive拒绝真实可见但位于视口外的输入控件', async () => {
  const r = round('webgen');
  const tt = task(output({ 'index.html': html.replace('input{min-width:0;flex:1}', 'input{position:fixed;left:-500px;width:100px}') }));
  const receipt = await verifyLive(r, tt, { outDir: runDir('offscreen') });
  assert.equal(receipt.passed, false);
  const verdict = verifyReceipt(r, receipt, { task: tt });
  assert.equal(verdict.checks.find(c => c.id === 'responsive').passed, false);
});

test('宿主终止本轮Chrome视为环境未知，不生成失败成绩回执', async () => {
  const r = round('webgen'), dir = runDir('browser-interrupted');
  const tt = task(output({ 'index.html': html.replace('</body>', '<script>while(true){}</script></body>') }));
  const pending = verifyLive(r, tt, { outDir: dir });
  // Attach the rejection handler immediately, before terminating our own browser.
  const rejected = assert.rejects(pending, { code: 'VERIFICATION_ENVIRONMENT' });
  const profileArg = '--user-data-dir=' + path.join(dir, 'browser-profile');
  let browserPid;
  for (let i = 0; i < 100; i++) {
    const line = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\n')
      .find(line => line.includes(profileArg) && line.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome '));
    if (line) { browserPid = Number(line.trim().split(/\s+/)[0]); break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(browserPid, 'our unique browser profile process was found');
  await new Promise(resolve => setTimeout(resolve, 500));
  process.kill(browserPid, 'SIGTERM');
  await rejected;
  assert.equal(fs.existsSync(path.join(dir, 'receipt.json')), false);
});
