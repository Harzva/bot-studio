'use strict';

// Fixed, private host records. Never fall back to .bak: old ownership or a
// reset request must not be revived by a corrupt current record.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readBoundedJson } = require('./meta-profile-host');
const LIMIT = 32 * 1024 * 1024;
const clone = value => JSON.parse(JSON.stringify(value));
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function safe(file, directory = false) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid() || (stat.mode & 0o077)) fail('WORKSPACE_PLAN_UNSAFE', '空间方案记录必须是本人拥有的私有文件。');
  return true;
}
function sync(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function read(file, fallback, maxBytes = LIMIT) {
  if (!safe(file)) return clone(fallback);
  return readBoundedJson(file, maxBytes);
}
function write(file, value, maxBytes = LIMIT) {
  safe(path.dirname(file), true); safe(file);
  const bytes = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > maxBytes) fail('WORKSPACE_PLAN_LIMIT', '空间方案记录超过容量限制。');
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temp, file); sync(path.dirname(file)); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  if (hash(read(file, null, maxBytes)) !== hash(value)) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间方案写入无法确认，请重启核查。');
}
function lifecycleRoot(home) {
  const dir = home + '.workspace-plan-lifecycle';
  if (!safe(dir, true)) fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
module.exports = { clone, hash, fail, safe, sync, read, write, lifecycleRoot };
