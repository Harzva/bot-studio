'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const {
  OPTIONAL_PACK_SCHEMA,
  OPTIONAL_PACK_IDS,
  OPTIONAL_RUNTIME_PACKS,
  resolveOptionalPackModule,
} = require('../src/optional-runtime-packs');
const {
  ALLOWED_PACK_ORIGINS,
  createOptionalRuntimePackManager,
} = require('../src/optional-runtime-pack-manager');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function makeScratchDir(t, prefix = 'optional-pack-mgr-') {
  const base = fs.realpathSync(process.env.TMPDIR || os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildTarHeader({ name, size = 0, mode = 0o644, typeFlag = '0', linkName = '' }) {
  const header = Buffer.alloc(512, 0);
  const writeStr = (off, len, val) => {
    const buf = Buffer.from(val, 'utf8');
    buf.copy(header, off, 0, Math.min(len, buf.length));
  };
  writeStr(0, 100, name);
  writeStr(100, 8, mode.toString(8).padStart(7, '0') + '\0');
  writeStr(108, 8, '0000000\0');
  writeStr(116, 8, '0000000\0');
  writeStr(124, 12, size.toString(8).padStart(11, '0') + '\0');
  writeStr(136, 12, '00000000000\0');
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  if (linkName) writeStr(157, 100, linkName);
  writeStr(257, 6, 'ustar\0');
  writeStr(263, 2, '00');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  writeStr(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return header;
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const body = entry.typeFlag === '5' || entry.typeFlag === '2'
      ? Buffer.alloc(0)
      : (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8'));
    chunks.push(buildTarHeader({
      name: entry.name,
      size: body.length,
      mode: entry.mode ?? (entry.typeFlag === '5' ? 0o755 : 0o644),
      typeFlag: entry.typeFlag || '0',
      linkName: entry.linkName || '',
    }));
    if (body.length > 0) {
      chunks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function makePackArchiveFixture(packId, {
  version = '1.0.0',
  entryPath = 'node_modules/playwright-core/index.js',
  entryContent = 'module.exports = { ok: true, pack: "fixture" };\n',
  moduleName = 'playwright-core',
  extraTarEntries = [],
} = {}) {
  const modBuf = Buffer.from(entryContent, 'utf8');
  const modSha = sha256(modBuf);
  const manifest = {
    schema: OPTIONAL_PACK_SCHEMA,
    id: packId,
    name: OPTIONAL_RUNTIME_PACKS[packId].name,
    version,
    hostApi: '^1.1.0',
    platforms: [process.platform],
    architectures: [process.arch],
    minimumOS: {},
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: packId === 'cua' || packId === 'local-voice' },
    estimatedSavingsBytes: OPTIONAL_RUNTIME_PACKS[packId].estimatedSavingsBytes,
    modules: {
      [moduleName]: {
        entry: entryPath,
        format: 'cjs',
        bytes: modBuf.length,
        sha256: modSha,
      },
    },
    files: [
      {
        path: entryPath,
        bytes: modBuf.length,
        sha256: modSha,
      },
    ],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const archive = buildTarGz([
    { name: 'pack/', typeFlag: '5' },
    { name: `pack/${entryPath}`, content: modBuf },
    { name: 'pack/pack-manifest.json', content: manifestBuf },
    ...extraTarEntries,
  ]);
  const release = {
    schema: 1,
    packs: {
      [packId]: {
        id: packId,
        version,
        url: `https://github.com/Harzva/bot-studio-plugins/releases/download/test/${packId}.tgz`,
        archiveBytes: archive.length,
        archiveSha256: sha256(archive),
        manifestSha256: sha256(manifestBuf),
        unpackedBytes: modBuf.length + manifestBuf.length,
      },
    },
  };
  return { archive, manifest, manifestBuf, release };
}

function bufferResponse(buf, { status = 200, headers = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-length': String(buf.length), ...headers }),
    body: new ReadableStream({
      start(controller) {
        if (buf.length > 0) controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    }),
  };
}

test('optional runtime pack manager lists enriched status, installs from network & local source, verifies, and uninstalls atomically', async t => {
  const userDataDir = makeScratchDir(t, 'opm-ud-');
  const fx = makePackArchiveFixture('browser-automation', { version: '1.62.1' });
  let changedCount = 0;

  const fetchImpl = async (url, opts) => {
    assert.equal(opts.redirect, 'manual');
    if (url.startsWith('https://github.com/')) {
      return {
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://objects.githubusercontent.com/packs/browser-automation.tgz' }),
        body: { cancel: async () => {} },
      };
    }
    assert.equal(url, 'https://objects.githubusercontent.com/packs/browser-automation.tgz');
    return bufferResponse(fx.archive);
  };

  const mgr = createOptionalRuntimePackManager({
    userDataDir,
    release: fx.release,
    fetchImpl,
    onChanged: () => { changedCount += 1; },
  });
  t.after(() => mgr.close());

  const initial = mgr.status();
  assert.equal(initial.length, OPTIONAL_PACK_IDS.length);
  const browserInit = initial.find(p => p.packId === 'browser-automation');
  assert.equal(browserInit.id, 'browser-automation');
  assert.equal(browserInit.installed, false);
  assert.equal(browserInit.downloadAvailable, true);
  assert.equal(browserInit.archiveBytes, fx.archive.length);
  assert.equal(browserInit.description, OPTIONAL_RUNTIME_PACKS['browser-automation'].description);

  const installed = await mgr.install('browser-automation');
  assert.equal(installed.installed, true);
  assert.equal(installed.verified, true);
  assert.equal(installed.version, '1.62.1');
  assert(changedCount >= 2);

  const loaded = resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir });
  assert.deepEqual(loaded, { ok: true, pack: 'fixture' });

  const afterUninstall = await mgr.uninstall('browser-automation');
  assert.equal(afterUninstall.installed, false);
  assert.equal(afterUninstall.verified, false);
  assert.throws(
    () => resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir }),
    err => err.code === 'OPTIONAL_PACK_NOT_INSTALLED',
  );
});

test('optional runtime pack manager rejects untrusted origins, unsafe redirects, size/digest mismatches, and adversarial tar entries', async t => {
  assert(ALLOWED_PACK_ORIGINS.includes('https://github.com'));
  assert(ALLOWED_PACK_ORIGINS.includes('https://release-assets.githubusercontent.com'));
  assert(ALLOWED_PACK_ORIGINS.includes('https://objects.githubusercontent.com'));

  // 1. Untrusted origin & untrusted redirect
  {
    const userDataDir = makeScratchDir(t, 'opm-untrusted-');
    const fx = makePackArchiveFixture('browser-automation');
    fx.release.packs['browser-automation'].url = 'http://example.com/evil.tgz';
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: fx.release,
      fetchImpl: async () => assert.fail('must not fetch untrusted URL'),
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_UNTRUSTED');
  }
  {
    const userDataDir = makeScratchDir(t, 'opm-redir-');
    const fx = makePackArchiveFixture('browser-automation');
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: fx.release,
      fetchImpl: async () => ({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://evil.example.net/payload.tgz' }),
        body: { cancel: async () => {} },
      }),
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_UNTRUSTED');
  }

  // 2. Archive SHA-256 mismatch & manifest SHA-256 mismatch
  {
    const userDataDir = makeScratchDir(t, 'opm-hash-');
    const fx = makePackArchiveFixture('browser-automation');
    const badRelease = structuredClone(fx.release);
    badRelease.packs['browser-automation'].archiveSha256 = '0'.repeat(64);
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: badRelease,
      fetchImpl: async () => bufferResponse(fx.archive),
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_INTEGRITY');
    assert.equal(mgr.status('browser-automation').installed, false);
  }
  {
    const userDataDir = makeScratchDir(t, 'opm-manifest-');
    const fx = makePackArchiveFixture('browser-automation');
    const badRelease = structuredClone(fx.release);
    badRelease.packs['browser-automation'].manifestSha256 = 'f'.repeat(64);
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: badRelease,
      fetchImpl: async () => bufferResponse(fx.archive),
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_INTEGRITY');
    assert.equal(mgr.status('browser-automation').installed, false);
  }

  // 3. Adversarial tar entries: symlink, path traversal, case-folded collision
  for (const extraTarEntries of [
    [{ name: 'pack/evil-link', typeFlag: '2', linkName: '/etc/passwd' }],
    [{ name: 'pack/../escape.js', content: 'console.log(1)\n' }],
    [
      { name: 'pack/node_modules/playwright-core/Dup.js', content: '1' },
      { name: 'pack/node_modules/playwright-core/dup.js', content: '2' },
    ],
  ]) {
    const userDataDir = makeScratchDir(t, 'opm-tar-');
    const fx = makePackArchiveFixture('browser-automation', { extraTarEntries });
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: fx.release,
      fetchImpl: async () => bufferResponse(fx.archive),
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_INTEGRITY');
    assert.equal(mgr.status('browser-automation').installed, false);
  }
});

test('optional runtime pack manager enforces CUA codesign check, busy/cancel/close guards, and local smoke archive when staged', async t => {
  // 1. CUA codesign rejection prevents publishing
  {
    const userDataDir = makeScratchDir(t, 'opm-cua-');
    const fx = makePackArchiveFixture('cua', {
      version: '0.38.0',
      moduleName: '@trycua/cua-driver',
      entryPath: 'node_modules/@trycua/cua-driver/dist/index.js',
      entryContent: 'module.exports = {};\n',
    });
    // Include cua-driver binary entry required by OPTIONAL_RUNTIME_PACKS.cua.modules
    const driverBuf = Buffer.from('#!/bin/sh\necho cua\n');
    const modBuf = Buffer.from('module.exports = {};\n');
    const manifest = {
      schema: OPTIONAL_PACK_SCHEMA,
      id: 'cua',
      name: OPTIONAL_RUNTIME_PACKS.cua.name,
      version: '0.38.0',
      hostApi: '^1.1.0',
      platforms: [process.platform],
      architectures: [process.arch],
      minimumOS: {},
      runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: true },
      estimatedSavingsBytes: OPTIONAL_RUNTIME_PACKS.cua.estimatedSavingsBytes,
      modules: {
        '@trycua/cua-driver': {
          entry: 'node_modules/@trycua/cua-driver/dist/index.js',
          format: 'cjs',
          bytes: modBuf.length,
          sha256: sha256(modBuf),
        },
        'cua-driver': {
          entry: 'bin/cua-driver',
          format: 'binary',
          bytes: driverBuf.length,
          sha256: sha256(driverBuf),
        },
      },
      files: [
        { path: 'node_modules/@trycua/cua-driver/dist/index.js', bytes: modBuf.length, sha256: sha256(modBuf) },
        { path: 'bin/cua-driver', bytes: driverBuf.length, sha256: sha256(driverBuf), executable: true },
      ],
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const archive = buildTarGz([
      { name: 'pack/node_modules/@trycua/cua-driver/dist/index.js', content: modBuf },
      { name: 'pack/bin/cua-driver', content: driverBuf, mode: 0o755 },
      { name: 'pack/pack-manifest.json', content: manifestBuf },
    ]);
    const release = {
      schema: 1,
      packs: {
        cua: {
          id: 'cua',
          version: '0.38.0',
          url: fx.release.packs.cua.url,
          archiveBytes: archive.length,
          archiveSha256: sha256(archive),
          manifestSha256: sha256(manifestBuf),
          unpackedBytes: driverBuf.length + modBuf.length + manifestBuf.length,
        },
      },
    };
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release,
      fetchImpl: async () => bufferResponse(archive),
      verifyCuaCodesign: async () => {
        throw new Error('Developer ID check failed in test');
      },
    });
    t.after(() => mgr.close());
    await assert.rejects(() => mgr.install('cua'), /Developer ID check failed/);
    assert.equal(mgr.status('cua').installed, false);
  }

  // 2. Concurrent busy guard, cancel, and close guard
  {
    const userDataDir = makeScratchDir(t, 'opm-cancel-');
    const fx = makePackArchiveFixture('browser-automation');
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      release: fx.release,
      fetchImpl: async (_url, { signal }) => await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      }),
    });
    const pending = mgr.install('browser-automation');
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_BUSY');
    assert.deepEqual(mgr.cancel('browser-automation'), { canceled: true });
    await assert.rejects(pending, err => err.code === 'OPTIONAL_PACK_CANCELLED');
    assert.equal(mgr.status('browser-automation').installed, false);
    await mgr.close();
    await assert.rejects(() => mgr.install('browser-automation'), err => err.code === 'OPTIONAL_PACK_UNAVAILABLE');
  }

  // 3. Real staged archive smoke test if present on SanDisk
  const stagedArchive = '/Volumes/SanDisk/OpenBot/botstudio-slimming-protocols-20261123/release-assets-20261123/openbot-pack-browser-automation-1.62.1.tgz';
  if (fs.existsSync(stagedArchive)) {
    const userDataDir = makeScratchDir(t, 'opm-real-');
    const mgr = createOptionalRuntimePackManager({
      userDataDir,
      fetchImpl: async () => assert.fail('local sourcePath must not hit network'),
    });
    t.after(() => mgr.close());
    const st = await mgr.install('browser-automation', { sourcePath: stagedArchive });
    assert.equal(st.installed, true);
    assert.equal(st.verified, true);
    assert.equal(st.version, '1.62.1');
    const pw = resolveOptionalPackModule('browser-automation', 'playwright-core', { userDataDir });
    assert(pw && (pw.chromium || pw.default?.chromium));
    const cleared = await mgr.uninstall('browser-automation');
    assert.equal(cleared.installed, false);
  }
});
