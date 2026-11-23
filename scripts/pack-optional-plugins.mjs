#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  OPTIONAL_PACK_IDS,
  OPTIONAL_RUNTIME_PACKS,
  listOptionalUiPluginPacks,
  validateOptionalPackManifest,
  verifyInstalledOptionalPack,
} = require('../src/optional-runtime-packs.js');

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function toMb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function sha256File(filePath) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Expected physical regular file: ${filePath}`);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      hash.update(buf.subarray(0, n));
    }
    return { bytes: total, sha256: hash.digest('hex'), mode: st.mode };
  } finally {
    fs.closeSync(fd);
  }
}

function measurePaths(rootDir, relativePaths) {
  const seenFiles = new Set();
  let bytes = 0;
  let fileCount = 0;
  let presentPaths = 0;

  function walk(target) {
    let st;
    try {
      st = fs.lstatSync(target);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      const real = fs.realpathSync(target);
      if (seenFiles.has(real)) return;
      seenFiles.add(real);
      bytes += st.size;
      fileCount++;
      return;
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(target)) {
        walk(path.join(target, entry));
      }
    }
  }

  for (const rel of relativePaths) {
    const abs = path.resolve(rootDir, rel);
    if (!abs.startsWith(rootDir + path.sep) && abs !== rootDir) continue;
    if (fs.existsSync(abs)) {
      presentPaths++;
      walk(abs);
    }
  }

  return { bytes, mb: toMb(bytes), fileCount, presentPaths };
}

export function verifyAndMeasureOptionalPacks({ rootDir = DEFAULT_ROOT, outDir = null, check = true } = {}) {
  const resolvedRoot = fs.realpathSync(path.resolve(rootDir));
  const runtimePacks = [];
  let allValid = true;

  for (const packId of OPTIONAL_PACK_IDS) {
    const registrySpec = OPTIONAL_RUNTIME_PACKS[packId];
    const manifestRel = registrySpec.manifestRelativePath;
    const manifestAbs = path.join(resolvedRoot, manifestRel);
    const errors = [];
    const pinResults = [];
    let manifest = null;
    let measured = { bytes: 0, mb: 0, fileCount: 0, presentPaths: 0 };

    try {
      const st = fs.lstatSync(manifestAbs);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Manifest must be a physical regular file: ${manifestRel}`);
      }
      const raw = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
      manifest = validateOptionalPackManifest(raw, packId);

      const roots = Array.isArray(manifest.sourceRoots) && manifest.sourceRoots.length
        ? manifest.sourceRoots
        : registrySpec.deduplicates;
      measured = measurePaths(resolvedRoot, roots);

      for (const fileEntry of manifest.files) {
        if (!fileEntry.sourcePath) continue;
        const srcAbs = path.resolve(resolvedRoot, fileEntry.sourcePath);
        if (!srcAbs.startsWith(resolvedRoot + path.sep)) {
          errors.push(`Source path escapes root: ${fileEntry.sourcePath}`);
          continue;
        }
        if (!fs.existsSync(srcAbs)) {
          pinResults.push({
            path: fileEntry.path,
            sourcePath: fileEntry.sourcePath,
            present: false,
            matched: null,
          });
          continue;
        }
        const actual = sha256File(srcAbs);
        const bytesMatch = actual.bytes === fileEntry.bytes;
        const shaMatch = actual.sha256 === fileEntry.sha256;
        const execMatch = !fileEntry.executable || Boolean(actual.mode & 0o100);
        const matched = bytesMatch && shaMatch && execMatch;
        if (!matched) {
          errors.push(`Pin mismatch for ${fileEntry.sourcePath} (bytes=${actual.bytes}/${fileEntry.bytes}, sha=${actual.sha256}/${fileEntry.sha256})`);
        }
        pinResults.push({
          path: fileEntry.path,
          sourcePath: fileEntry.sourcePath,
          present: true,
          matched,
          bytes: actual.bytes,
          sha256: actual.sha256,
        });
      }
    } catch (error) {
      errors.push(error.message);
    }

    const valid = errors.length === 0;
    if (!valid) allValid = false;

    const record = {
      id: packId,
      name: manifest?.name || registrySpec.name,
      version: manifest?.version || registrySpec.version,
      manifestPath: manifestRel,
      valid,
      errors,
      estimatedSavingsBytes: manifest?.estimatedSavingsBytes ?? registrySpec.estimatedSavingsBytes,
      estimatedSavingsMb: toMb(manifest?.estimatedSavingsBytes ?? registrySpec.estimatedSavingsBytes),
      measuredFootprintBytes: measured.bytes,
      measuredFootprintMb: measured.mb,
      measuredFileCount: measured.fileCount,
      deduplicates: manifest?.deduplicates || registrySpec.deduplicates,
      modules: Object.keys(manifest?.modules || {}),
      pinsChecked: pinResults.length,
      pinsVerifiedOnDisk: pinResults.filter(p => p.present && p.matched).length,
      pinResults,
    };
    runtimePacks.push(record);
  }

  const uiPluginPacks = listOptionalUiPluginPacks().map(pack => {
    const assetPaths = [
      ...(pack.kind === 'desktop-plugin-assets' ? [`plugins/${pack.id}`] : []),
      ...(pack.surfaces.rendererAssets || []),
      ...(pack.surfaces.hostModules || []),
    ];
    const measured = measurePaths(resolvedRoot, assetPaths);
    return {
      id: pack.id,
      name: pack.name,
      kind: pack.kind,
      lazyLoadStrategy: pack.lazyLoadStrategy,
      estimatedSavingsBytes: pack.estimatedSavingsBytes,
      estimatedSavingsMb: pack.estimatedSavingsMb,
      measuredFootprintBytes: measured.bytes,
      measuredFootprintMb: measured.mb,
      measuredFileCount: measured.fileCount,
      runtimePackDependencies: pack.runtimePackDependencies,
      surfaces: pack.surfaces,
    };
  });

  const runtimeEstBytes = runtimePacks.reduce((acc, p) => acc + p.estimatedSavingsBytes, 0);
  const runtimeMeasBytes = runtimePacks.reduce((acc, p) => acc + p.measuredFootprintBytes, 0);
  const uiEstBytes = uiPluginPacks.reduce((acc, p) => acc + p.estimatedSavingsBytes, 0);
  const uiMeasBytes = uiPluginPacks.reduce((acc, p) => acc + p.measuredFootprintBytes, 0);

  const report = {
    schema: 'openbot.optional-packs-report/1',
    generatedAt: new Date().toISOString(),
    checkMode: Boolean(check),
    sourceRoot: resolvedRoot,
    allValid,
    runtimePacks,
    runtimeTotals: {
      packCount: runtimePacks.length,
      estimatedSavingsBytes: runtimeEstBytes,
      estimatedSavingsMb: toMb(runtimeEstBytes),
      measuredFootprintBytes: runtimeMeasBytes,
      measuredFootprintMb: toMb(runtimeMeasBytes),
    },
    uiPluginPacks,
    uiTotals: {
      packCount: uiPluginPacks.length,
      estimatedSavingsBytes: uiEstBytes,
      estimatedSavingsMb: toMb(uiEstBytes),
      measuredFootprintBytes: uiMeasBytes,
      measuredFootprintMb: toMb(uiMeasBytes),
    },
    combinedTotals: {
      estimatedSavingsBytes: runtimeEstBytes + uiEstBytes,
      estimatedSavingsMb: toMb(runtimeEstBytes + uiEstBytes),
      measuredFootprintBytes: runtimeMeasBytes + uiMeasBytes,
      measuredFootprintMb: toMb(runtimeMeasBytes + uiMeasBytes),
    },
  };

  if (outDir) {
    const resolvedOut = path.resolve(outDir);
    fs.mkdirSync(resolvedOut, { recursive: true });
    fs.writeFileSync(
      path.join(resolvedOut, 'optional-packs-report.json'),
      JSON.stringify(report, null, 2) + '\n',
      'utf8',
    );
    for (const pack of runtimePacks) {
      fs.writeFileSync(
        path.join(resolvedOut, `${pack.id}-manifest-check.json`),
        JSON.stringify(pack, null, 2) + '\n',
        'utf8',
      );
    }
  }

  return report;
}

const PACK_STRIP_DOC_RE = /^(?:README|CHANGELOG|HISTORY|CHANGES|CONTRIBUTING|AUTHORS|MIGRATION)(?:[._-].*)?\.(?:md|markdown|txt)$/i;
const PACK_LICENSE_RE = /^(?:.*[-_.])?(?:LICENSE|LICENCE|NOTICE|COPYING|THIRD_PARTY)(?:[._-].*)?$/i;
const PACK_DTS_RE = /\.d\.(?:ts|mts|cts)$/i;
const PACK_TS_RE = /\.(?:tsx?|mts|cts)$/i;
const PACK_REMOVABLE_DIR_RE = /^(?:__tests__|tests?|docs?)$/i;

function resolveTransitivePackageClosure(rootDir, seedPackages) {
  const seen = new Set();
  const queue = [...seedPackages];
  while (queue.length) {
    const pkgName = queue.shift();
    if (!pkgName || seen.has(pkgName)) continue;
    if (pkgName.startsWith('@types/') || pkgName === 'undici-types') continue;
    const pkgJsonAbs = path.join(rootDir, 'node_modules', pkgName, 'package.json');
    if (!fs.existsSync(pkgJsonAbs)) {
      throw new Error(`Missing required package in closure: ${pkgName}`);
    }
    const stat = fs.lstatSync(pkgJsonAbs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Package manifest must be a physical file: ${pkgJsonAbs}`);
    }
    seen.add(pkgName);
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonAbs, 'utf8'));
    for (const dep of Object.keys(pkgJson.dependencies || {})) {
      queue.push(dep);
    }
    for (const opt of Object.keys(pkgJson.optionalDependencies || {})) {
      const optAbs = path.join(rootDir, 'node_modules', opt, 'package.json');
      if (fs.existsSync(optAbs) && (opt.includes('darwin-arm64') || !/(?:linux|win32|x64|ia32)/.test(opt))) {
        queue.push(opt);
      }
    }
  }
  return [...seen].sort();
}

function collectEntryTargets(pkgJson) {
  const set = new Set(['package.json']);
  const add = val => {
    if (typeof val === 'string') {
      const clean = val.trim().replace(/^\.\//, '');
      if (clean) set.add(clean);
    }
  };
  const visit = v => {
    if (typeof v === 'string') add(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.values(v).forEach(visit);
  };
  add(pkgJson.main);
  add(pkgJson.module);
  if (typeof pkgJson.bin === 'string') add(pkgJson.bin);
  else if (pkgJson.bin && typeof pkgJson.bin === 'object') Object.values(pkgJson.bin).forEach(add);
  if (pkgJson.exports !== undefined) visit(pkgJson.exports);
  return set;
}

function copyDirectoryClean(srcDir, destDir, { stripNonRuntime = false } = {}) {
  const pkgJsonPath = path.join(srcDir, 'package.json');
  const pkgJson = fs.existsSync(pkgJsonPath) ? JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) : {};
  const protectedRel = collectEntryTargets(pkgJson);

  function walk(curSrc, curDest, relDir) {
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules') continue;
      const srcAbs = path.join(curSrc, entry.name);
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      const st = fs.lstatSync(srcAbs);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in optional pack source: ${srcAbs}`);
      }
      if (st.isDirectory()) {
        if (stripNonRuntime && PACK_REMOVABLE_DIR_RE.test(entry.name) && ![...protectedRel].some(p => p === rel || p.startsWith(rel + '/'))) {
          continue;
        }
        walk(srcAbs, path.join(curDest, entry.name), rel);
      } else if (st.isFile()) {
        if (stripNonRuntime && !protectedRel.has(rel) && !PACK_LICENSE_RE.test(entry.name)) {
          if (entry.name.endsWith('.map') || PACK_DTS_RE.test(entry.name) || PACK_STRIP_DOC_RE.test(entry.name) || PACK_TS_RE.test(entry.name)) {
            continue;
          }
        }
        fs.mkdirSync(curDest, { recursive: true, mode: 0o755 });
        const dstAbs = path.join(curDest, entry.name);
        fs.copyFileSync(srcAbs, dstAbs, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dstAbs, (st.mode & 0o100) ? 0o755 : 0o644);
      }
    }
  }

  walk(srcDir, destDir, '');
}

function inventoryPackFiles(packRoot) {
  const files = [];
  function walk(dir, relDir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!relDir && entry.name === 'pack-manifest.json') continue;
      const abs = path.join(dir, entry.name);
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error(`Symlink found in staged pack: ${abs}`);
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        const meta = sha256File(abs);
        const exec = Boolean(meta.mode & 0o100);
        const row = { path: rel, bytes: meta.bytes, sha256: meta.sha256 };
        if (exec) row.executable = true;
        files.push(row);
      }
    }
  }
  walk(packRoot, '');
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export function packOptionalRuntimePacks({
  rootDir = DEFAULT_ROOT,
  outDir,
  urlPrefix,
  tag = 'bot-studio-plugins-20261123.1',
  repository = 'Harzva/bot-studio-plugins',
} = {}) {
  if (!outDir) throw new Error('--out is required for --pack');
  if (!urlPrefix || !/^https:\/\/[^/]+/.test(urlPrefix)) throw new Error('A valid https:// --url-prefix is required for --pack');
  const resolvedRoot = fs.realpathSync(path.resolve(rootDir));
  fs.mkdirSync(path.resolve(outDir), { recursive: true, mode: 0o755 });
  const resolvedOut = fs.realpathSync(path.resolve(outDir));
  const cleanPrefix = urlPrefix.replace(/\/+$/, '');

  const PACK_PLANS = {
    cua: {
      archiveSuffix: '-darwin-arm64.tgz',
      seeds: ['@trycua/cua-driver'],
      stripNonRuntime: false,
      binaries: [{ from: 'vendor/cua-driver/cua-driver', to: 'bin/cua-driver' }],
    },
    'local-voice': {
      archiveSuffix: '-darwin-arm64.tgz',
      seeds: ['sherpa-onnx-node', 'opusscript'],
      stripNonRuntime: false,
      binaries: [],
    },
    'feishu-channel': {
      archiveSuffix: '.tgz',
      seeds: ['@larksuiteoapi/node-sdk'],
      stripNonRuntime: true,
      binaries: [],
    },
    'browser-automation': {
      archiveSuffix: '.tgz',
      seeds: ['playwright-core'],
      stripNonRuntime: true,
      binaries: [],
    },
  };

  const releasePacks = {};
  const checksumLines = [];

  for (const packId of OPTIONAL_PACK_IDS) {
    const registrySpec = OPTIONAL_RUNTIME_PACKS[packId];
    const baseManifest = JSON.parse(fs.readFileSync(path.join(resolvedRoot, registrySpec.manifestRelativePath), 'utf8'));
    const plan = PACK_PLANS[packId];
    const closure = resolveTransitivePackageClosure(resolvedRoot, plan.seeds);

    const stageUd = fs.mkdtempSync(path.join(resolvedOut, `.stage-pack-${packId}-`));
    fs.chmodSync(stageUd, 0o755);
    const packDir = path.join(stageUd, 'desktop-plugins-v1', 'packs', packId);
    try {
      fs.mkdirSync(packDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(path.join(stageUd, 'desktop-plugins-v1'), 0o755);
      fs.chmodSync(path.join(stageUd, 'desktop-plugins-v1', 'packs'), 0o755);

      for (const bin of plan.binaries) {
        const srcBin = path.join(resolvedRoot, bin.from);
        const dstBin = path.join(packDir, bin.to);
        const st = fs.lstatSync(srcBin);
        if (st.isSymbolicLink() || !st.isFile() || !(st.mode & 0o100)) {
          throw new Error(`Optional pack binary must be an executable regular file: ${bin.from}`);
        }
        fs.mkdirSync(path.dirname(dstBin), { recursive: true, mode: 0o755 });
        fs.copyFileSync(srcBin, dstBin, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dstBin, 0o755);
      }

      for (const pkgName of closure) {
        const srcPkg = path.join(resolvedRoot, 'node_modules', pkgName);
        const dstPkg = path.join(packDir, 'node_modules', pkgName);
        copyDirectoryClean(srcPkg, dstPkg, { stripNonRuntime: plan.stripNonRuntime });
      }

      const files = inventoryPackFiles(packDir);
      const fileByPath = new Map(files.map(f => [f.path, f]));
      const modules = {};
      for (const [modName, modSpec] of Object.entries(baseManifest.modules || {})) {
        const actual = fileByPath.get(modSpec.entry);
        if (!actual) throw new Error(`Module entry "${modSpec.entry}" missing from staged pack "${packId}"`);
        modules[modName] = {
          entry: modSpec.entry,
          format: modSpec.format,
          bytes: actual.bytes,
          sha256: actual.sha256,
        };
      }

      const manifest = {
        schema: baseManifest.schema,
        id: baseManifest.id,
        name: baseManifest.name,
        ...(baseManifest.description ? { description: baseManifest.description } : {}),
        version: baseManifest.version,
        hostApi: baseManifest.hostApi,
        platforms: baseManifest.platforms,
        architectures: baseManifest.architectures,
        minimumOS: baseManifest.minimumOS || {},
        runtime: baseManifest.runtime,
        estimatedSavingsBytes: baseManifest.estimatedSavingsBytes,
        ...(baseManifest.packages ? { packages: baseManifest.packages } : {}),
        ...(baseManifest.deduplicates ? { deduplicates: baseManifest.deduplicates } : {}),
        ...(baseManifest.pins ? { pins: baseManifest.pins } : {}),
        modules,
        files,
        ...(baseManifest.installHint ? { installHint: baseManifest.installHint } : {}),
      };

      const validated = validateOptionalPackManifest(manifest, packId);
      const manifestAbs = path.join(packDir, 'pack-manifest.json');
      fs.writeFileSync(manifestAbs, JSON.stringify(validated, null, 2) + '\n', { mode: 0o644 });
      const manifestInfo = sha256File(manifestAbs);

      const verified = verifyInstalledOptionalPack(packId, { userDataDir: stageUd, checkCompatibility: false });
      if (!verified.installed || !verified.verified) {
        throw new Error(`Staged optional pack failed self-verification: ${packId}`);
      }

      const stagePackParent = path.join(stageUd, '.tar-stage');
      fs.mkdirSync(stagePackParent, { mode: 0o755 });
      fs.renameSync(packDir, path.join(stagePackParent, 'pack'));

      const archiveName = `openbot-pack-${packId}-${validated.version}${plan.archiveSuffix}`;
      const archiveAbs = path.join(resolvedOut, archiveName);
      if (fs.existsSync(archiveAbs)) fs.unlinkSync(archiveAbs);
      execFileSync('/usr/bin/tar', ['--no-xattrs', '-czf', archiveAbs, '-C', stagePackParent, 'pack'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
        stdio: 'pipe',
      });

      const entries = execFileSync('/usr/bin/tar', ['-tzf', archiveAbs], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
      if (entries.some(e => /(?:^|\/)\._|\.DS_Store$/.test(e))) {
        throw new Error(`Unexpected macOS metadata inside archive: ${archiveName}`);
      }

      const archiveInfo = sha256File(archiveAbs);
      const unpackedBytes = files.reduce((sum, f) => sum + f.bytes, 0) + manifestInfo.bytes;

      releasePacks[packId] = {
        id: packId,
        name: validated.name,
        version: validated.version,
        archiveName,
        url: `${cleanPrefix}/${archiveName}`,
        archiveBytes: archiveInfo.bytes,
        archiveSha256: archiveInfo.sha256,
        unpackedBytes,
        fileCount: files.length,
        manifestSha256: manifestInfo.sha256,
        platforms: validated.platforms,
        architectures: validated.architectures,
        minimumOS: validated.minimumOS,
        runtime: validated.runtime,
        packagesIncluded: closure,
      };
      checksumLines.push(`${archiveInfo.sha256}  ${archiveName}`);
    } finally {
      fs.rmSync(stageUd, { recursive: true, force: true });
    }
  }

  const releaseManifest = {
    schema: 'openbot.optional-runtime-packs-release/1',
    repository,
    tag,
    generatedAt: new Date().toISOString(),
    packs: releasePacks,
  };
  const releaseOutPath = path.join(resolvedOut, 'optional-runtime-packs-release.json');
  fs.writeFileSync(releaseOutPath, JSON.stringify(releaseManifest, null, 2) + '\n', 'utf8');

  const catalogOutPath = path.join(resolvedOut, 'optional-runtime-packs-catalog.json');
  fs.writeFileSync(catalogOutPath, JSON.stringify({
    ...releaseManifest,
    uiPluginPacks: listOptionalUiPluginPacks(),
  }, null, 2) + '\n', 'utf8');

  const catalogInfo = sha256File(catalogOutPath);
  checksumLines.push(`${catalogInfo.sha256}  optional-runtime-packs-catalog.json`);
  fs.writeFileSync(path.join(resolvedOut, 'SHA256SUMS-packs.txt'), checksumLines.join('\n') + '\n', 'utf8');

  return releaseManifest;
}

function parseArgs(argv) {
  let check = false;
  let pack = false;
  let outDir = null;
  let rootDir = DEFAULT_ROOT;
  let urlPrefix = '';
  let tag = 'bot-studio-plugins-20261123.1';
  let repository = 'Harzva/bot-studio-plugins';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--pack') {
      pack = true;
    } else if (arg === '--out') {
      outDir = argv[++i];
      if (!outDir) throw new Error('--out requires a directory path');
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--root') {
      rootDir = argv[++i];
      if (!rootDir) throw new Error('--root requires a directory path');
    } else if (arg.startsWith('--root=')) {
      rootDir = arg.slice('--root='.length);
    } else if (arg === '--url-prefix') {
      urlPrefix = argv[++i] || '';
    } else if (arg.startsWith('--url-prefix=')) {
      urlPrefix = arg.slice('--url-prefix='.length);
    } else if (arg === '--tag') {
      tag = argv[++i] || tag;
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else if (arg === '--repository') {
      repository = argv[++i] || repository;
    } else if (arg.startsWith('--repository=')) {
      repository = arg.slice('--repository='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, pack, outDir, rootDir, urlPrefix, tag, repository };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.pack) {
      const result = packOptionalRuntimePacks(args);
      process.stdout.write(JSON.stringify({ ok: true, outDir: path.resolve(args.outDir), ...result }, null, 2) + '\n');
    } else {
      const report = verifyAndMeasureOptionalPacks(args);
      process.stdout.write(JSON.stringify({
        ok: report.allValid,
        runtimeTotals: report.runtimeTotals,
        uiTotals: report.uiTotals,
        combinedTotals: report.combinedTotals,
        packs: report.runtimePacks.map(p => ({
          id: p.id,
          version: p.version,
          valid: p.valid,
          estimatedSavingsMb: p.estimatedSavingsMb,
          measuredFootprintMb: p.measuredFootprintMb,
          pinsVerifiedOnDisk: p.pinsVerifiedOnDisk,
          pinsChecked: p.pinsChecked,
          errors: p.errors,
        })),
        ...(args.outDir ? { outDir: path.resolve(args.outDir) } : {}),
      }, null, 2) + '\n');
      if (args.check && !report.allValid) {
        process.exitCode = 1;
      }
    }
  } catch (error) {
    process.stderr.write(`pack-optional-plugins failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
