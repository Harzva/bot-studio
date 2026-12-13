#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { componentRootForProfile, explicitOrDefaultRoot } = require('../src/office-runtime-paths');
const { configureOfficeRuntime, resolveEnginePackage } = require('../src/office-runtime-resolver.cjs');
const { defaultRelease } = require('../src/office-runtime-integrity');

function main() {
  const args = process.argv.slice(2);
  let root;
  if (args[0] === '--profile') {
    if (!args[1] || !path.isAbsolute(args[1])) throw new Error('--profile requires an absolute Bot Studio profile directory.');
    root = componentRootForProfile(args[1]); args.splice(0, 2);
  } else root = explicitOrDefaultRoot();
  configureOfficeRuntime(root);
  if (!args.length || ['--help', '-h', 'help'].includes(args[0])) {
    console.log('Usage: node openbot-office.cjs [--profile /absolute/BotStudio/profile] <capabilities|convert|render|recalculate> [options]\nInstall or import the Office component in Bot Studio Settings → Apps → Office documents before using it.');
    return;
  }
  resolveEnginePackage(defaultRelease.name);
  if (process.versions.electron) throw new Error('Run this entry using Bot Studio’s standalone Node executable.');
  const cli = path.join(path.dirname(require.resolve('@deepseek-ai/libreoffice-kit/package.json')), 'lib', 'cli.js');
  const env = { ...process.env, OPENBOT_OFFICE_RUNTIME_HOME: root };
  delete env.NODE_OPTIONS; delete env.NODE_PATH; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: 'inherit' });
  const sigint = () => child.kill('SIGINT'), sigterm = () => child.kill('SIGTERM');
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm);
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('close', (code, signal) => {
    process.removeListener('SIGINT', sigint); process.removeListener('SIGTERM', sigterm);
    process.exitCode = code === null ? (signal === 'SIGINT' ? 130 : 143) : code;
  });
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
