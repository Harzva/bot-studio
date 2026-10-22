'use strict';

// Framework-neutral evidence. File bytes stay in the Bot workspace; immutable
// manifests can be written before the single bots.json binding commit. An
// orphaned manifest after a failed commit grants no authority and is harmless.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId, writeJson } = require('./persistence');
const SCHEMA = 'openbot.executor-files/1';
const DEFAULT_LIMITS = Object.freeze({ entries: 20000, bytes: 512 * 1024 * 1024, depth: 48 });
const fail = (code, message) => Object.assign(new Error(message), { code });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const identity = s => [s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs].join(':');

async function scanExecutorFiles(root, { limits = DEFAULT_LIMITS, signal, guard = () => {} } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw fail('EXECUTOR_FILES_INVALID', '工作目录必须是宿主提供的绝对路径');
  for (const key of ['entries', 'bytes', 'depth']) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > DEFAULT_LIMITS[key]) throw fail('EXECUTOR_FILES_INVALID', '文件检查上限无效');
  }
  const check = () => { signal?.throwIfAborted(); guard(); };
  const base = path.resolve(root);
  check();
  if (await fsp.realpath(base) !== base) throw fail('EXECUTOR_FILES_LINK', '工作目录不能经过符号链接');
  const entries = [];
  let bytes = 0;
  const add = entry => {
    if (entries.length >= limits.entries) throw fail('EXECUTOR_FILES_LIMIT', '文件数量超过检查上限，未保存不完整的检查点');
    entries.push(entry);
  };
  const stable = async (file, before) => {
    const after = await fsp.lstat(file);
    if (identity(after) !== identity(before)) throw fail('EXECUTOR_FILES_CHANGED', '检查期间文件发生变化，请待文件稳定后重试');
  };
  async function walk(dir, relative, depth) {
    check();
    if (depth > limits.depth) throw fail('EXECUTOR_FILES_LIMIT', '目录层级超过检查上限');
    const before = await fsp.lstat(dir);
    if (!before.isDirectory() || before.isSymbolicLink()) throw fail('EXECUTOR_FILES_LINK', '目录在检查期间发生变化');
    // Resolve every directory immediately before reading; never follow links
    // into another Bot or credential home. Symlinks below are evidence only.
    if (await fsp.realpath(dir) !== dir) throw fail('EXECUTOR_FILES_LINK', '目录不能经过符号链接');
    const names = (await fsp.readdir(dir)).sort();
    for (const name of names) {
      check();
      const file = path.join(dir, name), rel = relative ? relative + '/' + name : name;
      const stat = await fsp.lstat(file);
      if (stat.isSymbolicLink()) {
        const target = await fsp.readlink(file);
        await stable(file, stat);
        // Retain only a digest; a link may name private paths outside this Bot.
        add({ path: rel, kind: 'symlink', targetSha256: sha(target) });
      } else if (stat.isDirectory()) {
        add({ path: rel, kind: 'directory' });
        await walk(file, rel, depth + 1);
      } else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > limits.bytes) throw fail('EXECUTOR_FILES_LIMIT', '文件总量超过检查上限，未保存不完整的检查点');
        const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || identity(opened) !== identity(stat)) throw fail('EXECUTOR_FILES_CHANGED', '文件在打开时发生变化');
          const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
          let offset = 0;
          while (true) {
            check();
            const read = await handle.read(buffer, 0, buffer.length, offset);
            if (!read.bytesRead) break;
            offset += read.bytesRead;
            if (offset > stat.size) throw fail('EXECUTOR_FILES_CHANGED', '文件在检查期间增大');
            hash.update(buffer.subarray(0, read.bytesRead));
          }
          if (offset !== stat.size || identity(await handle.stat()) !== identity(stat)) throw fail('EXECUTOR_FILES_CHANGED', '文件在检查期间发生变化');
          await stable(file, stat);
          add({ path: rel, kind: 'file', bytes: offset, sha256: hash.digest('hex') });
        } finally { await handle.close(); }
      } else throw fail('EXECUTOR_FILES_UNSUPPORTED', '工作目录含有不能安全检查的特殊文件');
    }
    await stable(dir, before);
    check();
  }
  await walk(base, '', 0);
  const manifest = { schema: SCHEMA, entries, bytes };
  return { ...manifest, sha256: sha(JSON.stringify(manifest)) };
}

function createExecutorCheckpoint({ store, dir, limits = DEFAULT_LIMITS }) {
  if (!store || typeof store.spaceRoot !== 'function' || typeof dir !== 'string' || !path.isAbsolute(dir)) throw fail('EXECUTOR_FILES_INVALID', '文件检查点需要宿主存储');
  return async (bot, options = {}) => {
    if (!validBotId(bot?.id)) throw fail('EXECUTOR_FILES_INVALID', 'Bot 标识无效');
    store.ensureSpace(bot.id);
    const manifest = await scanExecutorFiles(store.spaceRoot(bot.id), { ...options, limits });
    options.guard?.();
    const folder = path.join(dir, bot.id), file = path.join(folder, manifest.sha256 + '.json');
    // No cross-Bot lookup, no execution inputs and no credentials in manifests.
    if (fs.existsSync(file)) {
      const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (JSON.stringify(previous) !== JSON.stringify(manifest)) throw fail('EXECUTOR_CHECKPOINT_CORRUPT', '已有检查点内容无法核实');
    } else writeJson(file, manifest);
    return { schema: SCHEMA, botId: bot.id, sha256: manifest.sha256,
      entries: manifest.entries.length, bytes: manifest.bytes };
  };
}

module.exports = { scanExecutorFiles, createExecutorCheckpoint, DEFAULT_LIMITS, SCHEMA };
