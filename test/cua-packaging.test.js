'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const {
  OFFICIAL_FILES,
  collectSigningPlan,
  signMacPreservingCua,
  isMachO,
  loadLocalSigningConfig,
  pinnedDesignatedRequirement,
} = require('../scripts/sign-mac-preserving-cua');
const ROOT = process.env.CUA_TEST_TMPDIR || process.env.TMPDIR;
if (!ROOT) throw new Error('CUA_TEST_TMPDIR or TMPDIR must identify verified external task scratch');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(ROOT, 'cs-'));
  const app = path.join(dir, 'OpenBot.app'), sourceRoot = path.join(dir, 'source');
  const unpacked = path.join(app, 'Contents/Resources/app.asar.unpacked');
  function file(name, bytes = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])) {
    fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, bytes, { mode: 0o755 }); return name;
  }
  const officialFiles = OFFICIAL_FILES.map((record, i) => {
    const bytes = Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from(`signed official ${i}`)]);
    file(path.join(sourceRoot, record.relative), bytes); file(path.join(unpacked, record.relative), bytes);
    return { relative: record.relative, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
  const own = file(path.join(app, 'Contents/MacOS/OpenBot'));
  const helper = path.join(app, 'Contents/Frameworks/OpenBot Helper.app');
  const helperExe = file(path.join(helper, 'Contents/MacOS/OpenBot Helper'));
  const framework = path.join(app, 'Contents/Frameworks/Electron Framework.framework');
  const frameworkExe = file(path.join(framework, 'Versions/A/Electron Framework'));
  fs.symlinkSync('A', path.join(framework, 'Versions/Current'));
  fs.symlinkSync('Versions/Current/Electron Framework', path.join(framework, 'Electron Framework'));
  const javaClass = file(path.join(unpacked, 'x.class'), Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61]));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  function run(args) {
    calls.push(args);
    if (args[0] === '--display') return 'TeamIdentifier=YCK386LBJ7\nAuthority=Developer ID Application: Cua AI, Inc. (YCK386LBJ7)\n';
    return '';
  }
  return { app, sourceRoot, unpacked, file, own, helper, helperExe, framework, frameworkExe, javaClass, officialFiles, calls, run };
}
test('explicit planner preserves official bytes, orders native files before containing bundles, outer last', t => {
  const f = fixture(t), protectedFiles = f.officialFiles.map(record => path.join(f.unpacked, record.relative));
  const plan = collectSigningPlan(f.app, protectedFiles);
  assert.deepEqual(plan.preserved, protectedFiles.sort());
  assert.deepEqual(new Set(plan.nativeFiles), new Set([f.own, f.helperExe, f.frameworkExe]));
  assert.equal(plan.nestedBundles.length, 2); assert.equal(plan.outerBundle, f.app);
  assert.equal(isMachO(f.javaClass), false);
  const result = signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run: f.run, officialFiles: f.officialFiles } });
  assert.equal(result.verified, true);
  const signs = f.calls.filter(args => args[0] === '--force');
  assert.equal(signs.length, 6); assert.equal(signs.at(-1).at(-1), f.app);
  assert(signs.every(args => !args.includes('--deep')));
  for (const vendor of protectedFiles) assert(!signs.some(args => args.at(-1) === vendor));
  assert(signs.findIndex(args => args.at(-1) === f.helperExe) < signs.findIndex(args => args.at(-1) === f.helper));
  assert(signs.findIndex(args => args.at(-1) === f.frameworkExe) < signs.findIndex(args => args.at(-1) === f.framework));
  assert.deepEqual(f.calls.at(-1), ['--verify', '--deep', '--strict', f.app]);
});
test('missing, altered source, altered packaged, foreign signature, and linked official files refuse all mutation', t => {
  for (const kind of ['missing', 'source', 'packaged', 'signature', 'symlink']) {
    const f = fixture(t), relative = f.officialFiles[0].relative, target = path.join(f.unpacked, relative);
    if (kind === 'missing') fs.unlinkSync(target);
    if (kind === 'source') fs.appendFileSync(path.join(f.sourceRoot, relative), 'tampered');
    if (kind === 'packaged') fs.appendFileSync(target, 'tampered');
    if (kind === 'symlink') { fs.unlinkSync(target); fs.symlinkSync(path.join(f.sourceRoot, relative), target); }
    const run = kind === 'signature' ? args => { f.calls.push(args); return 'TeamIdentifier=FOREIGN\n'; } : f.run;
    assert.throws(() => signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run, officialFiles: f.officialFiles } }));
    assert(!f.calls.some(args => args[0] === '--force'), kind);
  }
});
test('outer signature mutation of an official executable is detected after signing', t => {
  const f = fixture(t), vendor = path.join(f.unpacked, f.officialFiles[0].relative);
  const run = args => { const result = f.run(args); if (args[0] === '--force' && args.at(-1) === f.app) fs.appendFileSync(vendor, 'mutated'); return result; };
  assert.throws(() => signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run, officialFiles: f.officialFiles } }), /digest/);
  assert(!f.calls.some(args => args.includes('--deep')), 'Never report final deep verification after vendor preservation failed');
});
test('unsigned nonvendor native code is signed without asking to preserve unavailable entitlements', t => {
  const f = fixture(t);
  const run = args => { if (args[0] === '--display' && args.at(-1) === f.own) { f.calls.push(args); throw new Error('unsigned'); } return f.run(args); };
  signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run, officialFiles: f.officialFiles } });
  const native = f.calls.find(args => args[0] === '--force' && args.at(-1) === f.own);
  assert.deepEqual(native, ['--force', '--sign', '-', f.own]);
});

test('unsigned fingerprinted resource payloads and bundle metadata stay byte-for-byte intact', t => {
  const f = fixture(t), addon = f.file(path.join(f.unpacked, 'node_modules/other/native.node'));
  const bundle = path.join(f.unpacked, 'vendor/Legacy.bundle');
  const resourceExe = f.file(path.join(bundle, 'Contents/MacOS/Legacy'));
  const plist = f.file(path.join(bundle, 'Contents/Info.plist'), Buffer.from('<plist>legacy metadata</plist>'));
  const seal = f.file(path.join(bundle, 'Contents/_CodeSignature/CodeResources'), Buffer.from('original seal'));
  const before = new Map([addon, resourceExe, plist, seal].map(file => [file, fs.readFileSync(file)]));
  const run = args => {
    if (['--display', '--verify'].includes(args[0]) && [addon, bundle, resourceExe].includes(args.at(-1))) throw new Error('unsigned unrelated resource');
    return f.run(args);
  };
  const result = signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run, officialFiles: f.officialFiles } });
  assert(result.preservedRuntimeResources.some(record => record.path === addon));
  assert.deepEqual(result.preservedResourceBundles, [bundle]);
  for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes);
  assert(!f.calls.some(args => args[0] === '--force' && args.at(-1).startsWith(path.join(f.app, 'Contents/Resources') + path.sep)));
  assert.deepEqual(f.calls.at(-1), ['--verify', '--deep', '--strict', f.app]);
});
test('resource bundle metadata mutation is detected and nested Electron helper precedes its framework', t => {
  const f = fixture(t), nested = path.join(f.framework, 'Versions/A/Helpers/Nested.app');
  const nestedExe = f.file(path.join(nested, 'Contents/MacOS/Nested'));
  const bundle = path.join(f.unpacked, 'vendor/Legacy.bundle');
  f.file(path.join(bundle, 'Contents/MacOS/Legacy'));
  const plist = f.file(path.join(bundle, 'Contents/Info.plist'), Buffer.from('original metadata'));
  const run = args => { const result = f.run(args); if (args[0] === '--force' && args.at(-1) === f.app) fs.appendFileSync(plist, 'changed'); return result; };
  assert.throws(() => signMacPreservingCua(f.app, { sourceRoot: f.sourceRoot, testHooks: { run, officialFiles: f.officialFiles } }), /resource bundle changed/);
  const signs = f.calls.filter(args => args[0] === '--force').map(args => args.at(-1));
  assert(signs.indexOf(nestedExe) < signs.indexOf(nested));
  assert(signs.indexOf(nested) < signs.indexOf(f.framework));
  assert.equal(signs.at(-1), f.app);
});

test('externalized CUA release skips absent official CUA files during signing and fails closed if any appear', t => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'cs-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'OpenBot.app');
  const sourceRoot = path.join(dir, 'source');
  const unpacked = path.join(app, 'Contents/Resources/app.asar.unpacked');
  const file = (name, bytes = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, bytes, { mode: 0o755 });
    return name;
  };
  file(path.join(app, 'Contents/MacOS/OpenBot'));
  fs.mkdirSync(unpacked, { recursive: true });
  file(path.join(sourceRoot, 'src/optional-runtime-packs-release.json'), Buffer.from('{"schema":1}\n'));
  const calls = [];
  const run = args => {
    calls.push(args);
    return '';
  };
  const res = signMacPreservingCua(app, { sourceRoot, testHooks: { run } });
  assert.equal(res.verified, true);
  assert.deepEqual(res.officialFiles, []);
  assert.deepEqual(calls.at(-1), ['--verify', '--deep', '--strict', app]);

  // If even one official CUA file unexpectedly remains in unpacked, signing MUST fail closed.
  file(path.join(unpacked, OFFICIAL_FILES[0].relative), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3, 4]));
  assert.throws(() => signMacPreservingCua(app, { sourceRoot, testHooks: { run } }), /digest|mismatch|ENOENT/);
});

test('loadLocalSigningConfig validates pinned leaf cert, file safety, schema, and fail-closed digests', t => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'ls-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(loadLocalSigningConfig(path.join(dir, 'absent.json')), null);

  const keyPath = path.join(dir, 'leaf.key');
  const certPath = path.join(dir, 'leaf.pem');
  execFileSync('/usr/bin/openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-subj', '/CN=BotStudioTestLeaf', '-days', '1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const certDer = new crypto.X509Certificate(fs.readFileSync(certPath, 'utf8')).raw;
  const sha1 = crypto.createHash('sha1').update(certDer).digest('hex').toUpperCase();
  const sha256Hex = crypto.createHash('sha256').update(certDer).digest('hex').toLowerCase();

  const cfgPath = path.join(dir, 'local-signing.json');
  const validConfig = {
    schemaVersion: 1,
    name: 'BotStudioTestLeaf',
    bundleIdentifiers: ['app.openbot.desktop'],
    certificateSha1: sha1,
    certificateSha256: sha256Hex,
    certificatePath: certPath,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(validConfig), { mode: 0o600 });
  const loaded = loadLocalSigningConfig(cfgPath);
  assert.equal(loaded.name, 'BotStudioTestLeaf');
  assert.equal(loaded.certificateSha1, sha1);
  assert.equal(
    pinnedDesignatedRequirement(loaded),
    `identifier "app.openbot.desktop" and certificate leaf = H"${sha1.toLowerCase()}"`
  );

  const symlinkPath = path.join(dir, 'link.json');
  fs.symlinkSync(cfgPath, symlinkPath);
  assert.throws(() => loadLocalSigningConfig(symlinkPath), /not a regular file/);

  fs.chmodSync(cfgPath, 0o664);
  assert.throws(() => loadLocalSigningConfig(cfgPath), /unsafe ownership or permissions/);
  fs.chmodSync(cfgPath, 0o600);

  const wrongBundleCfg = path.join(dir, 'wrong-bundle.json');
  fs.writeFileSync(wrongBundleCfg, JSON.stringify({ ...validConfig, bundleIdentifiers: ['app.other.desktop'] }), { mode: 0o600 });
  assert.throws(() => loadLocalSigningConfig(wrongBundleCfg), /schema validation/);

  const injectBundleCfg = path.join(dir, 'inject-bundle.json');
  fs.writeFileSync(injectBundleCfg, JSON.stringify({ ...validConfig, bundleIdentifiers: ['app.openbot.desktop', 'bad"quote'] }), { mode: 0o600 });
  assert.throws(() => loadLocalSigningConfig(injectBundleCfg), /schema validation/);
  assert.throws(() => pinnedDesignatedRequirement(validConfig, 'bad"quote'), /Invalid bundle identifier/);

  const badDigestCfg = path.join(dir, 'bad-digest.json');
  fs.writeFileSync(badDigestCfg, JSON.stringify({ ...validConfig, certificateSha1: '0'.repeat(40) }), { mode: 0o600 });
  assert.throws(() => loadLocalSigningConfig(badDigestCfg), /digest mismatch/);
});

test('signMacPreservingCua pins leaf cert, enforces designated requirement, and rejects drift/bundle mismatch', t => {
  const f = fixture(t);
  const sha1 = '9F364EDB7C19A1D53D7F7BCFA913AB67E24A7E60';
  const localSigningConfig = {
    schemaVersion: 1,
    name: 'Bot Studio Leaf Code Signing 20261114',
    bundleIdentifiers: ['app.openbot.desktop'],
    certificateSha1: sha1,
    certificateSha256: '3f2e7cb1e2b184af4e2932e36c985b3cd3fa0d6da8cc833a716171e8e2f8580d',
    certificatePath: '/tmp/unused.pem',
  };
  const pinnedReq = pinnedDesignatedRequirement(localSigningConfig, 'app.openbot.desktop');
  const calls = [];
  let reqResponse = `Executable=${f.app}/Contents/MacOS/OpenBot\ndesignated => ${pinnedReq}\n`;
  function run(args) {
    calls.push(args);
    if (args[0] === '--display') return 'TeamIdentifier=YCK386LBJ7\nAuthority=Developer ID Application: Cua AI, Inc. (YCK386LBJ7)\n';
    if (args[0] === '-d' && args[1] === '-r-') return reqResponse;
    return '';
  }

  const res = signMacPreservingCua(f.app, {
    sourceRoot: f.sourceRoot,
    localSigningConfig,
    testHooks: { run, officialFiles: f.officialFiles, bundleId: 'app.openbot.desktop' },
  });
  assert.equal(res.verified, true);
  assert.equal(res.signing.mode, 'local-leaf-certificate');
  assert.equal(res.signing.certificateSha1, sha1);
  assert.equal(res.signing.designatedRequirement, pinnedReq);

  const signCalls = calls.filter(args => args[0] === '--force');
  assert.equal(signCalls.length, 6);
  for (const args of signCalls) {
    assert(args.includes('--timestamp=none'));
    assert.equal(args[args.indexOf('--sign') + 1], sha1);
  }
  const outerSign = signCalls.at(-1);
  assert.equal(outerSign.at(-1), f.app);
  assert.equal(outerSign[outerSign.indexOf('--requirements') + 1], '=designated => ' + pinnedReq);
  assert(calls.some(args => args[0] === '--verify' && args.includes('--test-requirement') && args.includes('=' + pinnedReq)));
  assert(calls.some(args => args[0] === '-d' && args[1] === '-r-' && args[2] === f.app));

  assert.throws(
    () => signMacPreservingCua(f.app, {
      sourceRoot: f.sourceRoot,
      localSigningConfig,
      testHooks: { run, officialFiles: f.officialFiles, bundleId: 'app.other.bundle' },
    }),
    /refusing app\.other\.bundle/
  );

  reqResponse = 'designated => cdhash H"deadbeef"\n';
  assert.throws(
    () => signMacPreservingCua(f.app, {
      sourceRoot: f.sourceRoot,
      localSigningConfig,
      testHooks: { run, officialFiles: f.officialFiles, bundleId: 'app.openbot.desktop' },
    }),
    /explicit pinned designated requirement/
  );
});
