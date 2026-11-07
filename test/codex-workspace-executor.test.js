'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
const { createNativeAndroidPhoneTools } = require('../src/android-device-tools');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-phone-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'work'), bin = path.join(root, 'codex');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const fake = path.join(__dirname, 'fixtures/codex-app-server.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(fake)});\n`, { mode: 0o700 });
  const stat = fs.statSync(home);
  return { bin, cwd, prompt: 'synthetic protocol fixture',
    codexHome: { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' },
    env: { PATH: '/usr/bin:/bin' }, beforeExecute: () => {} };
}
async function phone(t, botId = 'owned-bot') {
  const bridge = await createNativeAndroidPhoneTools({ botId, runId: 'owned-run', guard: () => {},
    nodePath: process.execPath, turn: { invoke: () => assert.fail('no phone operation in identity test'), close: async () => {} } });
  t.after(() => bridge.close());
  return bridge;
}
const bridgeOptions = b => ({ mcpServers: b.mcpServers, androidPhoneSessionIdentity: b.sessionIdentity });
const link = r => ({ nativeSessionId: r.sessionId, nativeEnvironmentIdentity: r.environmentIdentity });

test('rotated live phone lease resumes same Codex thread with stable owned scope', async t => {
  const options = fixture(t), firstBridge = await phone(t);
  const first = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(firstBridge) });
  await firstBridge.close();
  const secondBridge = await phone(t);
  assert.notDeepEqual(secondBridge.mcpServers, firstBridge.mcpServers);
  const second = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(secondBridge), previousLink: link(first) });
  assert.equal(second.resumed, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.environmentIdentity, first.environmentIdentity);
});

test('phone authority binds exact transport, revocation and Bot; raw configurations stay fingerprinted', async t => {
  const options = fixture(t), bridge = await phone(t);
  const first = await runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge) });
  const altered = structuredClone(bridge.mcpServers);
  altered[0].env.find(x => x.name === 'OPENBOT_COMPUTER_BRIDGE_KEY').value = 'forged-transport';
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge), mcpServers: altered, previousLink: link(first) }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  const otherBot = await phone(t, 'other-bot');
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(otherBot), previousLink: link(first) }), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  await bridge.close();
  await assert.rejects(runCodexWorkspaceTurn({ ...options, ...bridgeOptions(bridge), previousLink: link(first) }), { code: 'PHONE_AUTHORITY_REQUIRED' });
  // Without a host token, configuration is NOT replaced by stable Bot scope.
  const raw = await runCodexWorkspaceTurn({ ...options, mcpServers: otherBot.mcpServers });
  await assert.rejects(runCodexWorkspaceTurn({ ...options, mcpServers: altered, previousLink: link(raw) }), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
});
