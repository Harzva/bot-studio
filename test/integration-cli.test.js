'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const run = promisify(execFile);

test('binding CLI uses the running Node and writes private credentials without printing tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-integration-cli-'));
  const runtime = new NodeRuntime({ home: path.join(dir, 'node'), startChannels: false });
  runtime.replaceState({ bots: [{ id: 'brain', name: '主 Bot' }], primaryBotId: 'brain', shared: { files: [], skills: [] } });
  runtime.enableIntegrations({ executor: { execute: async () => ({ text: 'fixture' }), close() {} } });
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  const url = 'http://127.0.0.1:' + bound.port;
  const env = { ...process.env, OPENBOT_NODE_URL: url, OPENBOT_NODE_TOKEN: runtime.token };
  const cli = path.resolve(__dirname, '../node/integration-cli.js');
  const credential = path.join(dir, 'credentials.json');
  try {
    const created = await run(process.execPath, [cli, 'create', '--id', 'codex-owner', '--channel', 'mcp', '--out', credential], { env });
    const saved = JSON.parse(fs.readFileSync(credential, 'utf8'));
    assert(saved.token.startsWith('obi_'));
    assert.equal(saved.userId, 'owner');
    assert.equal(fs.statSync(credential).mode & 0o077, 0);
    assert(!created.stdout.includes(saved.token)); assert(!created.stdout.includes(runtime.token));
    assert(!created.stderr.includes(saved.token));
    const identity = await fetch(url + '/api/v1/integrations/identity', { headers: { Authorization: 'Bearer ' + saved.token } }).then(r => r.json());
    assert.equal(identity.bot.id, 'brain'); assert.equal(identity.integration.target.mode, 'primary');
    assert.equal(identity.integration.allowTextDelegation, false);
    assert.equal(identity.integration.allowBrowserDelegation, false);
    const browserCredential = path.join(dir, 'browser-credentials.json');
    await run(process.execPath, [cli, 'create', '--id', 'browser-owner', '--channel', 'mcp', '--out', browserCredential,
      '--allow-browser-delegation'], { env });
    const browserBinding = runtime.integrations.bindings().find(binding => binding.id === 'browser-owner');
    assert.equal(browserBinding.allowBrowserDelegation, true);
    assert.equal(browserBinding.allowTextDelegation, false, 'browser permission must not imply text permission');
    const listed = await run(process.execPath, [cli, 'list'], { env });
    assert(!listed.stdout.includes(saved.token)); assert(!listed.stdout.includes('tokenHash'));
    await run(process.execPath, [cli, 'revoke', '--id', saved.integrationId], { env });
    const denied = await fetch(url + '/api/v1/integrations/identity', { headers: { Authorization: 'Bearer ' + saved.token } });
    assert.equal(denied.status, 401);
    await assert.rejects(run(process.execPath, [cli, 'create', '--id', 'again', '--channel', 'mcp', '--out', credential], { env }));
    assert.equal(runtime.integrations.bindings().length, 2, 'existing output must fail before creating a new binding');
  } finally { await node.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
