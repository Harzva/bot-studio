'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const cli = path.resolve(__dirname, '../bin/openbot');
function run(args, home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OPENBOT_USER_DATA: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
    child.once('error', reject); child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-benchmark-'));
  const calls = [];
  const round = { id: 'round-1', taskId: 'task-1', status: 'awaiting_verification', capability: 'appgen', difficulty: 'hard' };
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const b of req) raw += b;
    calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    const body = raw ? JSON.parse(raw) : {};
    const payload = req.method === 'GET' ? { bot: { id: 'resolved-bot' } }
      : body.action === 'status' ? { summary: { currentDifficulty: 'hard', totalRounds: 4, totalPassed: 0, totalFailed: 0,
        statusCounts: { awaiting_verification: 1, blocked: 1, execution_failed: 1, dispatch_unknown: 1 }, byCapability: {} } }
        : { round: body.action === 'score' ? { ...round, status: 'failed' } : round, task: { id: 'task-1', status: 'done', output: '{"passed":true}' } };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.mkdirSync(path.join(home, 'cli-bridge'));
  fs.writeFileSync(path.join(home, 'cli-bridge', 'endpoint.json'), JSON.stringify({ version: 1, port: server.address().port }));
  fs.writeFileSync(path.join(home, 'cli-bridge', 'token'), 'fixture-token');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, calls };
}
test('benchmark help and syntax errors work before bridge discovery', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-no-bridge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const help = await run(['benchmark', '--help'], home);
  assert.equal(help.code, 0); assert.match(help.stdout, /--receipt-file/); assert.match(help.stdout, /--seed/);
  for (const args of [ ['run', '--mystery'], ['run', '--seed'], ['run', '--seed', '--mystery'], ['run', '--capability', 'nope'],
    ['run', '--difficulty', 'impossible'], ['run', '-b'], ['run', '--seed', ' '], ['run', '--seed', 'a', '--seed', 'b'],
    ['get'], ['get', 'one', 'two'], ['score', 'round-1'], ['score', 'round-1', '--receipt-file', 'relative.json'], ['status', '--seed', 'x'],
    ['run', '--seed', 'x'.repeat(129)], ['run', '-b', 'one', '--bot', 'two'], ['status', '--home', '--json'], ['status', '--home', home, '--home', home] ]) {
    const r = await run(['benchmark', ...args], home); assert.equal(r.code, 2, JSON.stringify({ args, ...r }));
  }
});
test('benchmark run resolves Bot references and preserves run options', async t => {
  const { home, calls } = await fixture(t);
  const seed = ' 中文 /?#+ holdout-1 ';
  const r = await run(['--home', home, '--json', 'benchmark', 'run', '-b', '测试 Bot', '--capability', 'appgen', '--difficulty', 'hard', '--seed', seed], '/missing');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(calls[0].url, '/v1/bots/' + encodeURIComponent('测试 Bot'));
  assert.deepEqual(calls[1].body, { action: 'run', solverBotId: 'resolved-bot', capability: 'appgen', difficulty: 'hard', seed });
  calls.length = 0;
  const primary = await run(['benchmark', 'run', '--json'], home); assert.equal(primary.code, 0, primary.stderr);
  assert.deepEqual(calls[0].body, { action: 'run' });
});
test('benchmark get preserves actual task status and score submits only receipt file', async t => {
  const { home, calls } = await fixture(t);
  const roundId = 'round /?#中文';
  const got = await run(['benchmark', 'get', roundId, '--json'], home); assert.equal(got.code, 0, got.stderr);
  assert.deepEqual(calls[0].body, { action: 'get', roundId });
  assert.equal(JSON.parse(got.stdout).task.status, 'done');
  const readable = await run(['benchmark', 'get', roundId], home);
  assert.equal(readable.code, 0, readable.stderr);
  assert.match(readable.stdout, /\{"passed":true\}/);
  calls.pop();
  const receipt = { schema: 'fixture-observation', passed: false, checks: [] };
  const file = path.join(home, 'receipt.json'); fs.writeFileSync(file, JSON.stringify(receipt));
  const scored = await run(['benchmark', 'score', 'round-1', '--receipt-file', file, '--json'], home);
  assert.equal(scored.code, 0, scored.stderr);
  assert.deepEqual(calls[1].body, { action: 'score', roundId: 'round-1', artifact: receipt });
  assert.equal(JSON.parse(scored.stdout).round.status, 'failed');
  const failed = await run(['benchmark', 'score', 'round-1', '--receipt-file', file], home);
  assert.equal(failed.code, 0, failed.stderr); assert.match(failed.stdout, /state: failed/);
});
test('benchmark rejects unreadable, malformed and non-object receipts before HTTP', async t => {
  const { home, calls } = await fixture(t);
  const file = path.join(home, 'receipt.json');
  for (const content of [undefined, '{', '', 'null', 'true', '[]']) {
    if (content !== undefined) fs.writeFileSync(file, content);
    const r = await run(['benchmark', 'score', 'round-1', '--receipt-file', file], home);
    assert.equal(r.code, 2, JSON.stringify(r)); assert.equal(calls.length, 0);
  }
});
test('benchmark status exposes pending, blocked, failed-execution and unknown counts', async t => {
  const { home } = await fixture(t);
  const r = await run(['benchmark', 'status'], home); assert.equal(r.code, 0, r.stderr);
  for (const state of ['awaiting_verification', 'blocked', 'execution_failed', 'dispatch_unknown']) assert.match(r.stdout, new RegExp(state + '=1'));
  assert.match(r.stdout, /pass 0 \/ fail 0/);
});
