#!/usr/bin/env node
'use strict';

// Build-time only. Runtime never compiles native code or invokes a shell.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'darwin') {
  console.error('Apple Vision OCR can only be built on macOS');
  process.exit(1);
}
if (process.argv.length > 3) {
  console.error('Usage: node scripts/build-browser-ocr.js [output-path]');
  process.exit(1);
}
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'native', 'browser-ocr'));
const source = path.join(__dirname, '..', 'native', 'browser-ocr.swift');
const architecture = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
if (!architecture) {
  console.error('Unsupported macOS OCR build architecture');
  process.exit(1);
}
fs.mkdirSync(path.dirname(output), { recursive: true });
const moduleCache = process.env.CLANG_MODULE_CACHE_PATH || path.join(path.dirname(output), '.swift-module-cache');
fs.mkdirSync(moduleCache, { recursive: true });
const result = spawnSync('/usr/bin/xcrun', [
  'swiftc', '-O', '-target', `${architecture}-apple-macos12.0`,
  '-framework', 'Vision', '-framework', 'ImageIO', '-framework', 'PDFKit', source, '-o', output,
], { shell: false, stdio: 'inherit', timeout: 900000,
  env: { ...process.env, CLANG_MODULE_CACHE_PATH: moduleCache } });
if (result.error || result.status !== 0) {
  console.error('Apple Vision OCR helper compilation failed:', result.error?.message || result.signal || `exit ${result.status}`);
  process.exit(1);
}
fs.chmodSync(output, 0o755);
// Swift's linker signature changes on the App's later deep signing pass.
// Seal the helper first so its manifest hashes the final signed bytes.
const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', output],
  { shell: false, stdio: 'inherit', timeout: 30000 });
if (signed.error || signed.status !== 0) {
  console.error('Apple Vision OCR helper signing failed');
  process.exit(1);
}
console.log(`Built Apple Vision OCR helper: ${output}`);
