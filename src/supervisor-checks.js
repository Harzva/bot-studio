'use strict';
// Host-owned, bounded Node verification. This controls invocation and receipts;
// JavaScript tests run as the user and are NOT an OS security sandbox.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { writeJson } = require('./persistence');
const { discoverPreparationNode } = require('./agent-plugin-manager');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw Object.assign(new Error(message), { code: 'SUPERVISION_CHECK_INVALID' }); };
const abort = signal => { if (signal?.aborted) throw Object.assign(new Error('验收已停止'), { code: 'ABORTED' }); };
const REPORTER = `module.exports = async function* (events) { for await (const e of events) {
 if (e.type === 'test:summary') yield JSON.stringify({type:'summary',data:e.data})+'\\n';
 else if (['test:stdout','test:stderr','test:fail'].includes(e.type)) yield JSON.stringify({type:e.type,data:e.data})+'\\n';
} };\n`;
function normalizeChecks(checks) {
  if (!Array.isArray(checks) || !checks.length || checks.length > 8) fail('需要1至8项产物检查');
  return checks.map(c => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) fail('验收检查格式无效');
    const kind = c.kind || 'file-contains', allowed = kind === 'file-contains' ? ['kind','file','contains'] : ['kind','file','timeoutMs'];
    if (!['file-contains','node-check','node-test'].includes(kind) || Object.keys(c).some(k => !allowed.includes(k))) fail('只支持文件内容、Node语法或Node测试检查');
    const file = c.file;
    if (typeof file !== 'string' || !file || file !== file.trim() || file.length > 180 || path.isAbsolute(file) || /[\x00-\x1f\\]/.test(file) || file.split('/').some(s => !s || s === '.' || s === '..')) fail('核验文件必须在执行者工作目录内');
    if (kind === 'file-contains') {
      if (typeof c.contains !== 'string' || !c.contains.trim() || c.contains.length > 1000) fail('文件内容检查需要有效contains');
      return { ...(c.kind ? { kind } : {}), file, contains: c.contains.trim() };
    }
    if (!/\.(?:cjs|mjs|js)$/.test(file)) fail('Node验收仅支持.js/.cjs/.mjs文件');
    const timeoutMs = c.timeoutMs === undefined ? 30000 : c.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) fail('验收超时须为100至120000毫秒');
    return { kind, file, timeoutMs };
  });
}
function regular(root, name) {
  const target = path.join(root, name), actual = fs.realpathSync(target);
  if (actual !== target || !actual.startsWith(root + path.sep)) fail('核验路径包含链接或越界');
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) fail('核验文件类型或大小无效');
    const bytes = fs.readFileSync(fd);
    if (bytes.length > 8 * 1024 * 1024) fail('核验文件过大');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function snapshot(root) {
  const rows = []; let bytes = 0, entries = 0;
  function visit(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!prefix && name === '.git') continue; // Repository metadata is not a project input.
      const rel = prefix ? prefix + '/' + name : name;
      if (++entries > 10000 || rel.split('/').length > 32) fail('验收目录超过10000条目或32层上限');
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isDirectory()) visit(path.join(dir, name), rel);
      else {
        if (!stat.isFile()) fail('验收输入含链接或特殊文件');
        if (rows.length >= 5000 || (bytes += stat.size) > 64 * 1024 * 1024) fail('验收项目超过5000文件或64MiB上限');
        rows.push([rel, hash(regular(root, rel))]);
      }
    }
  }
  visit(root, '');
  return { sha256: hash(JSON.stringify(rows)), files: rows.length, bytes, excluded: ['.git'] };
}
function directory(target) {
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(target).isDirectory() || fs.realpathSync(target) !== path.resolve(target)) fail('验收证据目录包含链接');
  fs.chmodSync(target, 0o700);
}
class SupervisorChecks {
  constructor({ home, discoverNode = discoverPreparationNode }) {
    this.root = path.join(fs.realpathSync(home), 'supervision-evidence');
    this.discoverNode = discoverNode;
  }
  nodeIdentity() {
    const node = fs.realpathSync(this.discoverNode());
    const info = fs.statSync(node);
    if (!info.isFile() || !(info.mode & 0o111) || info.mode & 0o022) fail('Node运行时身份无效');
    const version = execFileSync(node, ['--version'], { encoding: 'utf8', timeout: 2000, env: { PATH: path.dirname(node) + ':/usr/bin:/bin' }, stdio: ['ignore','pipe','ignore'] }).trim();
    if (!/^v(?:2[2-9]|[3-9]\d)\./.test(version)) fail('Node运行时版本不支持');
    return { path: node, version, sha256: hash(fs.readFileSync(node)) };
  }
  plan(checks, cwd) {
    const normalized = normalizeChecks(checks), root = fs.realpathSync(cwd);
    const node = normalized.some(c => c.kind?.startsWith('node-')) ? this.nodeIdentity() : null;
    // The private reporter is host-owned and its path is part of the approved argv.
    const reporter = path.join(this.root, 'node-test-reporter-' + hash(REPORTER).slice(0, 16) + '.cjs');
    const rootStat = fs.statSync(root);
    return { version: 1, cwd: root, directoryIdentity: { device: rootStat.dev, inode: rootStat.ino }, node, repeat: 'each-round-and-before-completion',
      checks: normalized.map(c => ({ ...c, ...(c.kind?.startsWith('node-') ? { argv: c.kind === 'node-check' ? ['--check', path.join(root, c.file)] : ['--test', '--test-reporter=' + reporter, path.join(root, c.file)] } : {}) })) };
  }
  fresh(m, results) {
    try {
      if (fs.realpathSync(m.cwd) !== m.cwd) return false;
      if (m.checkContract?.node && JSON.stringify(this.plan(m.checks, m.cwd)) !== JSON.stringify(m.checkContract)) return false;
      const inputs = results.some(r => r.inputs) ? snapshot(m.cwd) : null;
      return results.every(r => {
        if (r.sha256 !== hash(regular(m.cwd, r.file)) || r.inputs && r.inputs.sha256 !== inputs.sha256) return false;
        const expected = path.join(this.root, m.id, r.receiptId + '.json');
        if (r.receiptFile !== expected || fs.lstatSync(expected).isSymbolicLink()) return false;
        const receipt = JSON.parse(fs.readFileSync(expected, 'utf8'));
        return receipt.missionId === m.id && receipt.round === m.round && receipt.id === r.receiptId &&
          receipt.specSha256 === hash(JSON.stringify(m.checks)) && receipt.sha256 === r.sha256 && receipt.ok === r.ok;
      });
    } catch (_) { return false; }
  }
  async run(m, { signal, stage }) {
    abort(signal);
    if (!/^mission_[A-Za-z0-9_-]{1,100}$/.test(m.id)) fail('监督证据任务身份无效');
    if (fs.realpathSync(m.cwd) !== m.cwd) fail('执行目录身份已变化');
    const plan = this.plan(m.checks, m.cwd);
    if (plan.node && JSON.stringify(plan) !== JSON.stringify(m.checkContract)) fail('验收运行时、目录或已批准检查发生变化');
    directory(this.root);
    const reporter = path.join(this.root, 'node-test-reporter-' + hash(REPORTER).slice(0, 16) + '.cjs');
    if (fs.existsSync(reporter)) {
      if (fs.lstatSync(reporter).isSymbolicLink() || fs.readFileSync(reporter, 'utf8') !== REPORTER) fail('宿主验收报告器发生变化');
    } else fs.writeFileSync(reporter, REPORTER, { flag: 'wx', mode: 0o600 });
    const results = [];
    for (let index = 0; index < plan.checks.length; index++) {
      abort(signal);
      const check = plan.checks[index], id = crypto.randomUUID(), evidenceDir = path.join(this.root, m.id);
      directory(evidenceDir);
      const receipt = { version: 1, id, missionId: m.id, round: m.round, workerTaskId: m.id + '_' + m.round + '_worker', stage,
        index, check, specSha256: hash(JSON.stringify(m.checks)), node: plan.node, cwd: m.cwd, startedAt: Date.now(), ok: false };
      try {
        const input = regular(m.cwd, check.file);
        receipt.sha256 = hash(input);
        if (!check.kind || check.kind === 'file-contains') receipt.ok = input.length <= 262144 && input.toString('utf8').includes(check.contains);
        else {
          receipt.inputs = snapshot(m.cwd);
          const envHome = path.join(evidenceDir, id + '-home'); directory(envHome);
          Object.assign(receipt, await this.execute(plan.node.path, check.argv, { cwd: m.cwd, envHome, timeoutMs: check.timeoutMs, signal, test: check.kind === 'node-test' }));
          abort(signal);
          receipt.inputsAfter = snapshot(m.cwd);
          receipt.inputStable = receipt.inputs.sha256 === receipt.inputsAfter.sha256;
          receipt.ok = receipt.exitCode === 0 && !receipt.signal && !receipt.problem && receipt.inputStable &&
            (check.kind !== 'node-test' || receipt.summary && receipt.registeredSummary?.counts.passed > 0 && receipt.summary.counts.passed > 0 && receipt.summary.counts.failed === 0 && receipt.summary.counts.cancelled === 0);
        }
      } catch (error) {
        receipt.error = error.code || error.message; receipt.ok = false;
        if (signal?.aborted) { receipt.endedAt = Date.now(); writeJson(path.join(evidenceDir, id + '.json'), receipt); throw error; }
      }
      receipt.endedAt = Date.now();
      writeJson(path.join(evidenceDir, id + '.json'), receipt);
      results.push({ ...check, ok: !!receipt.ok, sha256: receipt.sha256 || null, inputs: receipt.inputs || null,
        receiptId: id, receiptFile: path.join(evidenceDir, id + '.json'), exitCode: receipt.exitCode ?? null,
        diagnostic: (receipt.stderr || receipt.stdout || '').slice(0, 800), error: receipt.error || receipt.problem || (!receipt.ok ? '检查未通过或输入发生变化' : ''),
        summary: receipt.summary?.counts || null, ambiguous: check.kind === 'node-test' && !!(receipt.signal || receipt.problem) });
    }
    return results;
  }
  execute(node, argv, { cwd, envHome, timeoutMs, signal, test }) {
    abort(signal);
    return new Promise((resolve, reject) => {
      let stdout = '', stderr = '', outBytes = 0, errBytes = 0, problem = '', timer, killTimer;
      const outHash = crypto.createHash('sha256'), errHash = crypto.createHash('sha256');
      const child = spawn(node, argv, { cwd, detached: process.platform !== 'win32',
        env: { PATH: path.dirname(node) + ':/usr/bin:/bin', HOME: envHome, TMPDIR: envHome, LANG: 'C.UTF-8' }, stdio: ['ignore','pipe','pipe'] });
      const kill = sig => { try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig); else child.kill(sig); } catch (_) {} };
      const stop = code => { problem ||= code; kill('SIGTERM'); killTimer ||= setTimeout(() => kill('SIGKILL'), 500); };
      const onAbort = () => stop('ABORTED');
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => stop('CHECK_TIMEOUT'), timeoutMs);
      child.stdout.on('data', data => { outBytes += data.length; outHash.update(data); if (Buffer.byteLength(stdout) < 32768) stdout += data.toString('utf8').slice(0, 32768 - Buffer.byteLength(stdout)); if (outBytes + errBytes > 1024 * 1024) stop('CHECK_OUTPUT_LIMIT'); });
      child.stderr.on('data', data => { errBytes += data.length; errHash.update(data); if (Buffer.byteLength(stderr) < 32768) stderr += data.toString('utf8').slice(0, 32768 - Buffer.byteLength(stderr)); if (outBytes + errBytes > 1024 * 1024) stop('CHECK_OUTPUT_LIMIT'); });
      child.once('error', error => { problem ||= error.code || error.message; });
      child.once('close', (exitCode, childSignal) => {
        // Also terminate descendants that released their stdio before the parent.
        kill('SIGKILL'); clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort);
        let summary = null, registeredSummary = null;
        if (test && outBytes <= 32768) for (const line of stdout.split('\n')) {
          try { const r = JSON.parse(line); if (r.type === 'summary' && r.data && r.data.counts) { if (r.data.file) registeredSummary = r.data; else summary = r.data; } } catch (_) {}
        }
        const result = { exitCode, signal: childSignal, problem, stdout, stderr, stdoutBytes: outBytes, stderrBytes: errBytes,
          stdoutSha256: outHash.digest('hex'), stderrSha256: errHash.digest('hex'), truncated: outBytes > 32768 || errBytes > 32768, summary, registeredSummary };
        resolve(result);
      });
      if (signal?.aborted) onAbort();
    });
  }
}
module.exports = { SupervisorChecks, normalizeChecks, snapshot };
