#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  OPTIONAL_PACK_IDS,
  OPTIONAL_RUNTIME_PACKS,
  listOptionalUiPluginPacks,
  validateOptionalPackManifest,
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

function parseArgs(argv) {
  let check = false;
  let outDir = null;
  let rootDir = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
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
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, outDir, rootDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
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
  } catch (error) {
    process.stderr.write(`pack-optional-plugins failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
