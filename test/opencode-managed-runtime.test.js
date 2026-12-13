'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { OpenCodeManagedRuntime } = require('../src/opencode-managed-runtime');

const registry = 'https://registry.npmjs.org';
const targetPath = 'package/bin/opencode';
function artifact(entries) {
  const result = [];
  for (const [name, body, type = '0'] of entries) {
    const contents = Buffer.from(body), h = Buffer.alloc(512);
    h.write(name);
    h.write(contents.length.toString(8).padStart(11, '0'), 124);
    h.fill(32, 148, 156); h.write(type, 156); h.write('ustar', 257);
    h.write(h.reduce((a,b) => a+b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    result.push(h, contents, Buffer.alloc((-contents.length % 512 + 512) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...result, Buffer.alloc(1024)]));
}
const executable = v => Buffer.from(`#!${process.execPath}
if (process.argv[2] === '--version') console.log('opencode v${v}');
else if (process.argv[2] === 'acp') {
  if (process.env.OPENCODE_DISABLE_AUTOUPDATE !== '1' || process.env.OPENAI_API_KEY ||
      !process.env.XDG_DATA_HOME.endsWith('/probe/data') || !process.env.HOME.endsWith('/probe/home')) process.exit(2);
  require('node:readline').createInterface({input: process.stdin}).on('line', function(line) {
    const request = JSON.parse(line);
    if (request.method !== 'initialize') process.exit(3);
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }));
  });
} else process.exit(1);
`);
function fixture(t, injections = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-managed-'));
  const dir = path.join(tmp, 'runtime');
  let v = '2.3.0', type = 'good', downloads = 0, latest = [], gate;
  const options = { dir, platform: 'darwin', arch: 'arm64', ...injections };
  const fakeFetch = async (url, fetchOptions) => {
    assert.equal(fetchOptions.redirect, 'error');
    assert.equal(fetchOptions.credentials, 'omit');
    const legacy = url.includes('opencode-ai/') || url.includes('opencode-darwin-arm64/');
    const name = legacy ? 'opencode-ai' : '@opencode/cli';
    const target = legacy ? 'opencode-darwin-arm64' : '@opencode/cli-darwin-arm64';
    const tarball = registry + '/' + target + '/-/' + target.split('/').pop() + '-' + v + '.tgz';
    const bin = executable(type === 'bad-probe' ? '0.0.1' : v);
    const entries = [[targetPath, bin]];
    if (type === 'duplicate') entries.push([targetPath, bin]);
    if (type === 'traversal') entries.push(['package/../../wrong', 'no']);
    if (type === 'link') entries[0][2] = '2';
    const bytes = artifact(entries);
    if (url === registry + '/' + encodeURIComponent(name) + '/latest') {
      latest.push(name); return Response.json({ name, version: v, optionalDependencies: { [target]: v } });
    }
    if (url === registry + '/' + encodeURIComponent(target) + '/' + v) {
      const digest = crypto.createHash('sha512').update(type === 'bad-hash' ? 'different' : bytes).digest('base64');
      return Response.json({ name: target, version: v, dist: { tarball, integrity: 'sha512-' + digest } });
    }
    if (url === tarball) {
      downloads++; if (gate) await gate;
      return new Response(bytes);
    }
    return new Response(null, { status: 404 });
  };
  options.fetch ||= fakeFetch;
  const service = new OpenCodeManagedRuntime(options);
  t.after(async () => { await service.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  return { dir, service, options, set: (newV, newType = 'good') => { v = newV; type = newType; },
    downloads: () => downloads, calls: () => latest, hold: g => { gate = g; } };
}

test('check only offers; explicit update validates real fixture ACP and installs; rollback restores original system selection', async t => {
  const f = fixture(t), service = f.service;
  assert.equal((await service.check({ currentVersion: '2.2.5' })).availableVersion, '2.3.0');
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(f.downloads(), 0);
  await assert.rejects(service.update({ version: '2.3.0', currentVersion: '2.2.6' }), { code: 'OPENCODE_OFFER_STALE' });
  assert.equal(f.downloads(), 0);
  const status = await service.update({ version: '2.3.0', currentVersion: '2.2.5' });
  assert.equal(status.activeVersion, '2.3.0');
  assert.equal(status.previousVersion, '2.2.5');
  assert.equal(status.previousSource, 'external');
  assert.equal(status.canRollback, true);
  assert.equal(status.availableVersion, null);
  const binary = service.activeExecutable(), inode = fs.statSync(binary).ino;
  assert.equal(f.downloads(), 1);
  const reopen = new OpenCodeManagedRuntime(f.options);
  t.after(() => reopen.close());
  assert.equal(reopen.activeExecutable(), binary);
  assert.equal(reopen.versionForExecutable(binary), '2.3.0');
  assert.equal(reopen.isManagedExecutable('/usr/local/bin/opencode'), false);
  await assert.rejects(reopen.rollback({ verifyExternal(version) {
    assert.equal(version, '2.2.5');
    throw Object.assign(new Error('original system version disappeared'), { code: 'OPENCODE_PREVIOUS_UNAVAILABLE' });
  } }), { code: 'OPENCODE_PREVIOUS_UNAVAILABLE' });
  assert.equal(reopen.activeExecutable(), binary);
  assert.equal((await reopen.rollback({ verifyExternal: version => assert.equal(version, '2.2.5') })).activeVersion, null);
  assert.equal(reopen.activeExecutable(), null);
  assert.equal(reopen.installedExecutable('2.3.0'), binary);
  assert.equal(fs.statSync(binary).ino, inode);
});

test('same-major stable tracks are separate and blocked when system version is unknown', async t => {
  const f = fixture(t);
  f.set('1.19.5');
  assert.equal((await f.service.check({ currentVersion: '1.19.4' })).availableVersion, '1.19.5');
  assert.deepEqual(f.calls(), ['opencode-ai']);
  assert.equal((await f.service.check({ currentVersion: '1.19.5' })).availableVersion, null);
  f.set('2.3.0');
  assert.equal((await f.service.check({ currentVersion: '1.19.4' })).availableVersion, null);
  assert.equal((await f.service.check({ currentVersion: 'unknown' })).error, 'OPENCODE_VERSION_UNKNOWN');
  assert.equal(f.calls().length, 3);
  assert.equal(f.downloads(), 0);
});

test('failed integrity, archive or activation never switches the active executable; success retains it; rollback is durable', async t => {
  const f = fixture(t), s = f.service;
  await s.check({ currentVersion: '2.2.5' });
  await s.update({ version: '2.3.0' });
  const active = s.activeExecutable(), inode = fs.statSync(active).ino;
  for (const mode of ['bad-hash', 'duplicate', 'traversal', 'link', 'bad-probe']) {
    f.set('2.3.1', mode);
    await s.check();
    await assert.rejects(s.update({ version: '2.3.1' }),
      { code: mode === 'bad-probe' ? 'OPENCODE_PROBE_FAILED' : 'OPENCODE_RUNTIME_INTEGRITY' });
    assert.equal(s.activeExecutable(), active);
    assert.equal(s.installedExecutable('2.3.1'), null);
    assert.equal(fs.statSync(active).ino, inode);
  }
  f.set('2.3.1');
  await s.check();
  await s.update({ version: '2.3.1' });
  assert.notEqual(s.activeExecutable(), active);
  assert.equal(s.installedExecutable('2.3.0'), active);
  assert.equal(fs.statSync(active).ino, inode);
  assert.equal((await s.rollback()).activeVersion, '2.3.0');
  assert.equal(s.activeExecutable(), active);
  assert.equal(new OpenCodeManagedRuntime(f.options).activeExecutable(), active);
});

test('repeated update is serialized across instances and expiry prevents download', async t => {
  let time = 0;
  const f = fixture(t, { now: () => time });
  const s2 = new OpenCodeManagedRuntime(f.options);
  t.after(() => s2.close());
  await f.service.check();
  await s2.check();
  let release;
  f.hold(new Promise(resolve => { release = resolve; }));
  const first = f.service.update({ version: '2.3.0' });
  await assert.rejects(f.service.update({ version: '2.3.0' }), { code: 'OPENCODE_RUNTIME_BUSY' });
  for (let i = 0; !f.downloads() && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.downloads(), 1);
  try { await assert.rejects(s2.update({ version: '2.3.0' }), { code: 'OPENCODE_RUNTIME_BUSY' }); }
  finally { release(); }
  await first;
  f.set('2.3.1');
  await f.service.check();
  time = 2 * 60 * 60 * 1000;
  await assert.rejects(f.service.update({ version: '2.3.1' }), { code: 'OPENCODE_OFFER_STALE' });
  assert.equal(f.downloads(), 1);
});

test('tampered managed files fail closed but an explicit system rollback remains available', async t => {
  const f = fixture(t), s = f.service;
  await s.check({ currentVersion: '2.2.5' });
  await s.update({ version: '2.3.0' });
  const bin = s.activeExecutable();
  fs.chmodSync(bin, 0o700); fs.appendFileSync(bin, 'drift'); fs.chmodSync(bin, 0o500);
  assert.throws(() => s.activeExecutable(), { code: 'OPENCODE_RUNTIME_INTEGRITY' });
  assert.equal(s.status().error, 'OPENCODE_RUNTIME_INTEGRITY');
  assert.equal(s.status().canRollback, true);
  assert.throws(() => s.isManagedExecutable(bin), { code: 'OPENCODE_RUNTIME_INTEGRITY' });
  assert.equal((await s.rollback()).activeVersion, null);
  await s.check();
  fs.writeFileSync(path.join(f.dir, 'state.json'), 'invalid');
  await assert.rejects(s.update({ version: '2.3.0' }), { code: 'OPENCODE_RUNTIME_INTEGRITY' });
  assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'), 'invalid');
});
