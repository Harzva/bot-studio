'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSuperterminalHost } = require('../src/superterminal-host');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await delay(25); }
  throw new Error(message || 'Timed out waiting for selected Home PTY');
}
async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'codex-pty-')));
  const home = path.join(root, 'application'); fs.mkdirSync(home, { mode: 0o700 });
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map((id, i) => {
    const target = path.join(root, 'account-' + i); fs.mkdirSync(target, { mode: 0o700 }); const stat = fs.statSync(target);
    return { id, path: target, identity: `${stat.dev}:${stat.ino}`, ...(i === 0 ? { credentialStore: 'file' } : {}) };
  });
  const bin = path.join(root, 'fixture-codex');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'process.stdout.write("CODEX_FRAME "+JSON.stringify({pid:process.pid,home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,terminalHome:process.env.HOME,args:process.argv.slice(2),key:process.env.OPENAI_API_KEY})+"\\n");\n' +
    'process.stdin.on("data", data=>{if(data.toString().includes("finish-fixture"))process.exit(7)});\n', { mode: 0o700 });
  const acquired = [], released = []; let selectedOverride, binaryOverride;
  const host = createSuperterminalHost({ home,
    resolveCodexHomeForBot: async botId => {
      const descriptor = selectedOverride || homes[botId === 'bot-a' ? 0 : 1];
      const leaseId = acquired.length; acquired.push({ leaseId, botId });
      return { ...descriptor, release: () => { released.push(leaseId); } };
    }, resolveCodexBinary: () => binaryOverride === undefined ? bin : binaryOverride });
  t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await host.install(); await host.enable();
  const scope = id => ({ botId: id, cwd: root });
  const frame = async (botId, terminalId) => until(async () => {
    const result = await host.invoke(scope(botId), 'read', { terminalId, offset: 0 });
    const text = result.data.match(/CODEX_FRAME (\{[^\r\n]+\})/); return text ? JSON.parse(text[1]) : false;
  });
  const close = async (botId, terminalId) => {
    const writer = await host.invoke(scope(botId), 'claim', { terminalId, viewerId: 'fixture-close' });
    await host.invoke(scope(botId), 'close', { terminalId, lease: writer.lease });
  };
  return { root, home, homes, host, acquired, released, scope, frame, close,
    selected: value => { selectedOverride = value; }, binary: value => { binaryOverride = value; } };
}

test('real PTYs use selected independent Homes and correct created/imported credential-store flags', { timeout: 15000 }, async t => {
  const previousKey = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'fixture-ambient-must-not-enter';
  t.after(() => { if (previousKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previousKey; });
  const x = await fixture(t);
  const [a, b] = await Promise.all(['bot-a', 'bot-b'].map(bot => x.host.invoke(x.scope(bot), 'open', { requestId: 'selected-' + bot, launcher: 'codex' })));
  const [fa, fb] = await Promise.all([x.frame('bot-a', a.id), x.frame('bot-b', b.id)]);
  assert.notEqual(fa.pid, fb.pid);
  for (const [frame, selected] of [[fa, x.homes[0]], [fb, x.homes[1]]]) {
    assert.equal(frame.home, selected.path); assert.equal(frame.sqlite, selected.path); assert.notEqual(frame.terminalHome, selected.path);
    assert(frame.terminalHome.startsWith(path.join(x.home, 'plugins/dsh-superterminal/bot-homes')));
    assert.equal(frame.key, undefined);
  }
  assert.deepEqual(fa.args, ['-c', 'cli_auth_credentials_store="file"']); assert.deepEqual(fb.args, []);
  assert.equal(x.acquired.length, 2); assert.deepEqual(x.released, []);
  await x.close('bot-a', a.id); await until(() => x.released.length === 1);
  assert.equal((await x.host.status()).activeTerminals, 1);
  assert.doesNotThrow(() => process.kill(fb.pid, 0));
  await x.close('bot-b', b.id); await until(() => x.released.length === 2);
  assert.equal(new Set(x.released).size, 2); assert.equal(x.host.isBusy(), false);
});

test('selected Home lease survives until natural process exit and is released exactly once', { timeout: 15000 }, async t => {
  const x = await fixture(t), scope = x.scope('bot-a');
  const entry = await x.host.invoke(scope, 'open', { requestId: 'natural-exit', launcher: 'codex' }); await x.frame('bot-a', entry.id);
  assert.deepEqual(x.released, []);
  const writer = await x.host.invoke(scope, 'claim', { terminalId: entry.id, viewerId: 'fixture-input' });
  await x.host.invoke(scope, 'write', { terminalId: entry.id, lease: writer.lease, sequence: 0, data: 'finish-fixture\r' });
  const outcome = await until(async () => { const row = await x.host.invoke(scope, 'read', { terminalId: entry.id, offset: 0 }); return row.state === 'exited' ? row : false; });
  assert.equal(outcome.exitCode, 7); await until(() => x.released.length === 1);
  await x.host.disposeBot('bot-a'); assert.deepEqual(x.released, [0]); assert.equal(x.host.isBusy(), false);
});

test('failed selected Home validation and missing launcher release acquired lease without PTY allocation', { timeout: 15000 }, async t => {
  const x = await fixture(t);
  x.selected({ ...x.homes[0], identity: '0:0' });
  await assert.rejects(x.host.invoke(x.scope('bot-a'), 'open', { requestId: 'stale-selected', launcher: 'codex' }), { code: 'CODEX_HOME_CHANGED' });
  assert.deepEqual(x.released, [0]); assert.equal((await x.host.status()).activeTerminals, 0);
  x.selected(x.homes[0]); x.binary(null);
  await assert.rejects(x.host.invoke(x.scope('bot-a'), 'open', { requestId: 'missing-selected-binary', launcher: 'codex' }), { code: 'LAUNCHER_MISSING' });
  assert.deepEqual(x.released, [0, 1]); assert.equal(x.host.isBusy(), false);
});

test('a revoked selected Home lease guard rejects allocation and releases only its own lease', { timeout: 15000 }, async t => {
  const x = await fixture(t);
  const b = await x.host.invoke(x.scope('bot-b'), 'open', { requestId: 'unrelated-live', launcher: 'codex' }); const live = await x.frame('bot-b', b.id);
  x.selected({ ...x.homes[0], guard: () => { throw Object.assign(new Error('lease revoked'), { code: 'CODEX_HOME_LEASE_REVOKED' }); } });
  await assert.rejects(x.host.invoke(x.scope('bot-a'), 'open', { requestId: 'revoked-selected', launcher: 'codex' }), { code: 'CODEX_HOME_LEASE_REVOKED' });
  assert.deepEqual(x.released, [1]); assert.doesNotThrow(() => process.kill(live.pid, 0));
  await x.close('bot-b', b.id); await until(() => x.released.length === 2); assert.equal(new Set(x.released).size, 2);
});
