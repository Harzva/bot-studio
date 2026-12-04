#!/usr/bin/env node

// This verifier is repository-owned. Published JavaScript is read only as bytes.
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CURRENT_VERSION = '0.1.21';
const PREFIX = 'bot-studio/';
const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const MANIFEST_KEYS = ['artifactSha256', 'bytes', 'files', 'sourceCommit', 'version'];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sitePath(manifestPath) {
  assert(typeof manifestPath === 'string' && manifestPath.startsWith(PREFIX),
    `Manifest path must start with ${PREFIX}: ${manifestPath}`);
  const relative = manifestPath.slice(PREFIX.length);
  assert(relative.length > 0 && !/[\\\u0000-\u001f\u007f]/u.test(relative),
    `Unsafe manifest path: ${manifestPath}`);
  assert(relative.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
    `Unsafe manifest path: ${manifestPath}`);
  return relative;
}

async function listSiteFiles(root, relative = '') {
  const directory = join(root, relative);
  const stat = await lstat(directory);
  assert(!stat.isSymbolicLink() && stat.isDirectory(),
    `Published site directory must be a real directory: ${relative || '.'}`);
  const files = [];
  for (const name of (await readdir(directory)).sort()) {
    const child = relative ? `${relative}/${name}` : name;
    sitePath(`${PREFIX}${child}`);
    const childStat = await lstat(join(root, child));
    assert(!childStat.isSymbolicLink(), `Published site contains a symlink: ${child}`);
    if (childStat.isDirectory()) files.push(...await listSiteFiles(root, child));
    else {
      assert(childStat.isFile(), `Published site contains a non-file entry: ${child}`);
      files.push(child);
    }
  }
  return files.sort();
}

export async function verifyPublishedSite({ siteRoot, manifestPath, manifestSha256 }) {
  assert(typeof manifestSha256 === 'string' && SHA256.test(manifestSha256),
    'PUBLISHED_SITE_MANIFEST_SHA256 must pin the frozen manifest SHA-256');
  const manifestStat = await lstat(manifestPath);
  assert(!manifestStat.isSymbolicLink() && manifestStat.isFile(),
    'Published site manifest must be a regular file');
  const manifestBytes = await readFile(manifestPath);
  assert(sha256(manifestBytes) === manifestSha256, 'Published site manifest SHA-256 mismatch');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert(isObject(manifest), 'Published site manifest must be an object');
  assert(JSON.stringify(Object.keys(manifest).sort()) === JSON.stringify(MANIFEST_KEYS),
    'Published site manifest has unexpected or missing fields');
  assert(manifest.version === CURRENT_VERSION,
    `Published site version must be ${CURRENT_VERSION}`);
  assert(typeof manifest.sourceCommit === 'string' && COMMIT.test(manifest.sourceCommit),
    'Published site sourceCommit must be a lowercase Git commit SHA');
  assert(typeof manifest.artifactSha256 === 'string' && SHA256.test(manifest.artifactSha256),
    'Published site artifactSha256 must be a lowercase SHA-256');
  assert(Number.isSafeInteger(manifest.bytes) && manifest.bytes > 0,
    'Published site bytes must be a positive safe integer');
  assert(isObject(manifest.files), 'Published site files must be a path-to-SHA-256 object');

  const paths = Object.keys(manifest.files);
  const sortedPaths = [...paths].sort();
  assert(paths.length > 0 && JSON.stringify(paths) === JSON.stringify(sortedPaths),
    'Published site manifest file paths must be non-empty and sorted');
  assert(Object.hasOwn(manifest.files, `${PREFIX}index.html`),
    'Published site manifest must contain the deployment-root index.html');
  const sortedFiles = Object.create(null);
  for (const path of sortedPaths) {
    sitePath(path);
    assert(typeof manifest.files[path] === 'string' && SHA256.test(manifest.files[path]),
      `Invalid file SHA-256: ${path}`);
    sortedFiles[path] = manifest.files[path];
  }
  assert(sha256(JSON.stringify(sortedFiles)) === manifest.artifactSha256,
    'Published site artifact map SHA-256 mismatch');

  const actualFiles = await listSiteFiles(siteRoot);
  const expectedFiles = sortedPaths.map(sitePath);
  assert(JSON.stringify(actualFiles) === JSON.stringify(expectedFiles),
    'Published site file set differs from the manifest');
  let bytes = 0;
  for (const relative of actualFiles) {
    const contents = await readFile(join(siteRoot, relative));
    bytes += contents.byteLength;
    assert(Number.isSafeInteger(bytes), 'Published site byte count exceeds the safe integer range');
    assert(sha256(contents) === manifest.files[`${PREFIX}${relative}`],
      `Published site file SHA-256 mismatch: ${relative}`);
  }
  assert(bytes === manifest.bytes, 'Published site total byte count mismatch');
  return {
    version: manifest.version,
    sourceCommit: manifest.sourceCommit,
    artifactSha256: manifest.artifactSha256,
    manifestSha256,
    files: actualFiles.length,
    bytes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const verified = await verifyPublishedSite({
      siteRoot: join(repositoryRoot, 'site-published'),
      manifestPath: join(repositoryRoot, 'site-published-manifest.json'),
      manifestSha256: process.env.PUBLISHED_SITE_MANIFEST_SHA256,
    });
    console.log(`Verified published site: ${JSON.stringify(verified)}`);
  } catch (error) {
    console.error(`Published site verification failed: ${error.message}`);
    process.exitCode = 1;
  }
}
