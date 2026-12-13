'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { executorVersionInventory, openCodeVersion } = require('../src/executor-version-inventory');

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'executor-versions-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const create = (relative, body) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n' + body, { mode: 0o700 });
    return file;
  };
  return { dir, create };
}

test('version listing probes the real Codex entry points separately and exposes only bounded evidence', async t => {
  const { dir, create } = fixture(t);
  const specIds = ['codex', 'claude', 'opencode', 'workbuddy', 'goose', 'amp'];
  const specs = agents.CATALOG.filter(spec => specIds.includes(spec.id));
  const observed = [];
  const runtime = { CATALOG: specs, getSpec: id => specs.find(spec => spec.id === id),
    async detectAgents(options) { observed.push(options); return agents.detectAgents(options); } };
  const env = { PATH: dir, HOME: dir, PRIVATE_API_KEY: 'credential-that-must-not-cross',
    OPENBOT_CODEX_BIN: create('cli', 'test "$1" = --version && printf "codex-cli 0.170.1\\n"\n'),
    OPENBOT_CODEX_APP_SERVER_BIN: create('server', 'test "$1" = --version && printf "codex-cli 0.171.2\\n"\n'),
    OPENBOT_WORKBUDDY_APP: path.join(dir, 'missing-WorkBuddy.app') };
  create('claude', 'test -z "$PRIVATE_API_KEY" && test "$1" = --version && printf "claude 1.2.3\\n"\n');
  create('opencode', 'test "$OPENCODE_DISABLE_AUTOUPDATE" = 1 && test "$1" = --version && printf "1.19.4\\n"\n');
  create('amp', 'printf "amp 9.9.9\\n"\nexit 4\n');
  const catalog = new ExecutorCatalog({ runtime, env, listAguiConnections: () =>
    [{ id: '0123456789abcdef', revision: 1, name: 'Remote fixture', enabled: true }] });
  const rows = await executorVersionInventory({ runtime, catalog, env });
  const subset = id => {
    const { source, installed, version } = rows.find(row => row.id === id);
    return { source, installed, version };
  };
  assert.deepEqual(subset('agent:codex'), { source: 'explicit', installed: true, version: '0.170.1' });
  assert.deepEqual(subset('agent:codex-appserver'), { source: 'explicit', installed: true, version: '0.171.2' });
  assert.deepEqual(subset('agent:claude'), { source: 'system', installed: true, version: '1.2.3' });
  assert.deepEqual(subset('agent:opencode'), { source: 'system', installed: true, version: '1.19.4' });
  assert.deepEqual(subset('agent:goose'), { source: 'system', installed: false, version: null });
  assert.deepEqual(subset('agent:amp'), { source: 'system', installed: true, version: null });
  assert.deepEqual(subset('agent:workbuddy'), { source: 'desktop', installed: false, version: null });
  assert.deepEqual(subset('agui:0123456789abcdef'), { source: 'remote', installed: null, version: null });
  assert.match(subset('dsh').version, /^\d+\.\d+/);
  assert.equal(subset('pi').source, 'bundled');
  assert.equal(subset('legacy').source, 'bundled');
  assert.equal(observed.length, 7);
  assert.ok(observed.every(call => call.catalog.length === 1 && call.env.PRIVATE_API_KEY === undefined));
  assert.ok(!JSON.stringify(rows).includes(dir));
  assert.ok(!JSON.stringify(rows).includes(env.PRIVATE_API_KEY));
});

test('Codex desktop wrapper and raw server are classified from their actual resolver selections', async t => {
  const { dir, create } = fixture(t);
  const root = 'Apps/ChatGPT.app/Contents/Resources/codex-cli/';
  create(root + 'bin/codex', 'printf "codex-cli 0.172.1\\n"\n');
  create(root + 'CodexCLI.app/Contents/MacOS/codex', 'printf "codex-cli 0.172.2\\n"\n');
  create(root + 'bin/codex-code-mode-host', 'exit 0\n');
  const spec = agents.getSpec('codex');
  const runtime = { CATALOG: [spec], getSpec: id => id === 'codex' ? spec : null,
    detectAgents: agents.detectAgents };
  const env = { PATH: dir, HOME: dir };
  const catalog = new ExecutorCatalog({ runtime, env });
  const rows = await executorVersionInventory({ runtime, catalog, env, codexOptions:
    { platform: 'darwin', applicationDirs: [path.join(dir, 'Apps')] } });
  assert.deepEqual(rows.filter(row => row.kind === 'native').map(({ id, version, source }) => ({ id, version, source })), [
    { id: 'agent:codex', version: '0.172.1', source: 'desktop' },
    { id: 'agent:codex-appserver', version: '0.172.2', source: 'desktop' },
  ]);
});

test('managed OpenCode is reported from verified activation and never silently falls back if it drifts', async () => {
  const runtime = { getSpec() { assert.fail('must not probe PATH for active managed OpenCode'); } };
  const managed = { activeExecutable: () => '/owned/current/opencode', status: () => ({ activeVersion: '2.3.0' }) };
  const current = await openCodeVersion({ runtime, managed });
  assert.equal(current.version, '2.3.0');
  assert.equal(current.source, 'managed');
  assert.equal(current.installed, true);
  assert.ok(!JSON.stringify(current).includes('/owned'));
  const drift = await openCodeVersion({ runtime, managed: { activeExecutable() { throw Error('checksum changed /private/path'); } } });
  assert.deepEqual(drift, { ...current, installed: null, version: null });
});

test('a broken or unreadable native version does not hide other rows or leak raw output', async () => {
  const specs = agents.CATALOG.filter(spec => ['claude', 'opencode', 'goose'].includes(spec.id));
  const runtime = { CATALOG: specs, getSpec: id => specs.find(spec => spec.id === id),
    async detectAgents({ catalog: [spec] }) {
      if (spec.id === 'claude') throw Error('broken /private/path');
      return [{ id: spec.id, installed: true, path: '/private/bin', version: spec.id === 'goose' ? '2.0.0' : 'untrusted /private/data' }];
    } };
  const catalog = new ExecutorCatalog({ runtime, env: {} });
  const rows = await executorVersionInventory({ runtime, catalog, env: {} });
  assert.deepEqual(rows.filter(row => row.kind === 'native').map(({ id, version, installed }) => [id, version, installed]), [
    ['agent:claude', null, null], ['agent:opencode', null, true], ['agent:goose', '2.0.0', true],
  ]);
  assert.ok(!JSON.stringify(rows).includes('/private'));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(executorVersionInventory({ runtime, catalog, signal: controller.signal }), { name: 'AbortError' });
});
