#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { verifyLive } = require('../src/benchmark-verifier');
function readMetadata(file) {
  if (!path.isAbsolute(file || '') || !file.startsWith('/Volumes/SanDisk/OpenBot/'))
    throw Object.assign(new Error('输入 JSON 必须位于受管 SanDisk OpenBot 目录。'), { code: 'VERIFICATION_ENVIRONMENT' });
  let current = path.parse(file).root;
  for (const part of file.slice(current.length).split(path.sep)) {
    if (!part || part === '.' || part === '..') throw Object.assign(new Error('输入路径无效。'), { code: 'VERIFICATION_ENVIRONMENT' });
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw Object.assign(new Error('输入路径不得经过符号链接。'), { code: 'VERIFICATION_ENVIRONMENT' });
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Object.assign(new Error('输入 JSON 无效或过大。'), { code: 'VERIFICATION_ENVIRONMENT' });
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
async function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--round', '--task', '--out', '--chromium'].includes(key) || !argv[i + 1] || Object.hasOwn(args, key))
      throw Object.assign(new Error('用法：benchmark-live --round <JSON文件> --task <JSON文件> --out <全新绝对目录> [--chromium <Chrome>]'), { code: 'INVALID_ARGUMENT' });
    args[key] = argv[i + 1];
  }
  if (!args['--round'] || !args['--task'] || !path.isAbsolute(args['--out'] || '')) throw Object.assign(new Error('缺少 round/task/out。'), { code: 'INVALID_ARGUMENT' });
  // Read metadata only; verification never executes generated code in this process.
  const round = readMetadata(args['--round']);
  const task = readMetadata(args['--task']);
  await verifyLive(round, task, { outDir: args['--out'], chromiumExecutable: args['--chromium'] });
  process.stdout.write(path.join(args['--out'], 'receipt.json') + '\n');
}
main(process.argv.slice(2)).catch(e => { process.stderr.write(JSON.stringify({ code: e.code || 'VERIFICATION_ENVIRONMENT', message: String(e.message || e) }) + '\n'); process.exitCode = 1; });
