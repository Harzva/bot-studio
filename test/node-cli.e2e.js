'use strict';
// Exercise the actual CLI flags in plain Node, with no model credentials.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const root = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
async function scenario(name, args, expected) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-owned-'));
  const child = spawn(process.execPath, ['node/index.js', 'serve', '--home', home, '--port', '0', '--no-channels', ...args], {
    cwd: root, env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]])), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '', ended = false;
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', () => { ended = true; });
  try {
    const deadline = Date.now() + 8000; let address;
    while (!(address = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0])) {
      assert(!ended && Date.now() < deadline, 'CLI did not start'); await delay(20);
    }
    const token = JSON.parse(fs.readFileSync(path.join(home, 'node.json'), 'utf8')).token;
    assert(!stdout.includes(token) && !stderr.includes(token), 'CLI must not expose node token in service logs');
    const denied = await fetch(address + '/api/v1/execution/describe'); assert.equal(denied.status, 401);
    const response = await fetch(address + '/api/v1/execution/describe', { headers: { Authorization: 'Bearer ' + token } });
    const body = await response.json(); assert.equal(response.status, expected.status);
    if (expected.available !== undefined) assert.equal(body.available, expected.available);
    if (expected.available) assert.match(body.host.id, /^local_/);
    assert(!stderr.includes('Cannot find module')); results.push({ name, ok: true, status: response.status, available: body.available });
  } finally {
    child.kill('SIGTERM'); const end = Date.now() + 6000;
    while (!ended && Date.now() < end) await delay(20);
    if (!ended) child.kill('SIGKILL');
    assert(ended, 'CLI did not stop gracefully'); fs.rmSync(home, { recursive: true, force: true });
  }
}
(async () => {
  await scenario('CLI default keeps browser execution disabled', [], { status: 503, available: false });
  await scenario('CLI --with-browser refuses an unavailable executable', ['--with-browser', '--browser', '/missing/owned-chromium'], { status: 200, available: false });
  if (process.env.OPENBOT_TEST_BROWSER_EXECUTABLE) await scenario('CLI accepts explicit available browser and exposes authenticated node identity',
    ['--with-browser', '--browser', process.env.OPENBOT_TEST_BROWSER_EXECUTABLE], { status: 200, available: true });
  const report = { version: require('../package.json').version, ok: true, realProviders: false, results };
  if (process.env.OPENBOT_CLI_EVIDENCE_FILE) fs.writeFileSync(process.env.OPENBOT_CLI_EVIDENCE_FILE, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
