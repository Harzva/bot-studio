#!/usr/bin/env node
'use strict';

// Build-time only. Runtime never compiles native code or invokes a shell.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'darwin') {
  console.error('App audio bridge can only be built on macOS');
  process.exit(1);
}
if (process.argv.length > 3) {
  console.error('Usage: node scripts/build-app-audio-bridge.js [output-path]');
  process.exit(1);
}
const output = path.resolve(process.argv[2] || path.join(__dirname, '..', 'native', 'app-audio-bridge'));
const source = path.join(__dirname, '..', 'native', 'app-audio-bridge.swift');
const architecture = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
if (!architecture) {
  console.error('Unsupported macOS audio bridge build architecture');
  process.exit(1);
}

const developer = process.env.DEVELOPER_DIR || '/Applications/Xcode.app/Contents/Developer';
const xcodeSdk = path.join(developer, 'Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk');
const xcodeCompiler = path.join(developer, 'Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc');
const useXcode = fs.existsSync(xcodeSdk) && fs.existsSync(xcodeCompiler);

fs.mkdirSync(path.dirname(output), { recursive: true });
const moduleCache = process.env.CLANG_MODULE_CACHE_PATH || path.join(os.tmpdir(), 'openbot-audio-bridge-swift-cache');
fs.mkdirSync(moduleCache, { recursive: true });

const swiftArgs = [
  ...(useXcode ? [] : ['swiftc']),
  '-parse-as-library', '-swift-version', '5', '-O',
  ...(useXcode ? ['-sdk', xcodeSdk] : []),
  '-target', `${architecture}-apple-macosx15.0`,
  '-module-cache-path', moduleCache,
  '-framework', 'Foundation', '-framework', 'AppKit', '-framework', 'ScreenCaptureKit',
  '-framework', 'AVFoundation', '-framework', 'CoreAudio', '-framework', 'AudioToolbox',
  '-framework', 'Speech', '-framework', 'Vision', '-framework', 'ApplicationServices',
  source, '-o', output,
];
const result = spawnSync(useXcode ? xcodeCompiler : '/usr/bin/xcrun', swiftArgs, {
  shell: false, stdio: 'inherit', timeout: 900000,
  env: { ...process.env, ...(useXcode ? { DEVELOPER_DIR: developer } : {}), CLANG_MODULE_CACHE_PATH: moduleCache }
});
if (result.error || result.status !== 0) {
  console.error('App audio bridge helper compilation failed:', result.error?.message || result.signal || `exit ${result.status}`);
  process.exit(1);
}
fs.chmodSync(output, 0o755);
const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', output],
  { shell: false, stdio: 'inherit', timeout: 30000 });
if (signed.error || signed.status !== 0) {
  console.error('App audio bridge helper signing failed');
  process.exit(1);
}
console.log(`Built App Audio Bridge helper: ${output}`);
