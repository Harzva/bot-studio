'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { validBotId } = require('./persistence');
const { normalizePersonalMemory } = require('./personal-memory');
const { guardMemoryOutput, validateOutputFences, LIMITS } = require('./memory-output-guard');

const MAX_BYTES = 1024 * 1024;
const SNAPSHOT_FIELDS = ['schemaVersion', 'botId', 'records', 'outputGuard', 'checksum'];
const RECORD_FIELDS = ['id', 'version', 'deleted', 'ownerBotId'];

function unavailable() {
  return Object.assign(new Error('无法验证已移除审阅 Bot 的记忆输出保护。'), { code: 'MEMORY_OUTPUT_GUARD_UNAVAILABLE' });
}

function exactFields(value, fields) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function checksum(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function checkSnapshot(snapshot, botId) {
  if (!exactFields(snapshot, SNAPSHOT_FIELDS) || snapshot.schemaVersion !== 1 ||
      snapshot.botId !== botId || !Array.isArray(snapshot.records) || snapshot.records.length > LIMITS.records) throw unavailable();
  const { checksum: savedChecksum, ...payload } = snapshot;
  if (checksum(payload) !== savedChecksum) throw unavailable();
  const ids = new Set();
  for (const row of snapshot.records) {
    if (!exactFields(row, RECORD_FIELDS) || !validBotId(row.id) || ids.has(row.id) ||
        !Number.isSafeInteger(row.version) || row.version < 1 || row.deleted !== true || row.ownerBotId !== botId) throw unavailable();
    ids.add(row.id);
  }
  validateOutputFences(snapshot.outputGuard === null ? undefined : snapshot.outputGuard, snapshot.records, botId);
  return snapshot;
}

function snapshotFor(bot) {
  const botId = bot?.id;
  if (!validBotId(botId)) throw unavailable();
  const data = bot.memory && Object.hasOwn(bot.memory, '_personal')
    ? normalizePersonalMemory(bot.memory, botId)._personal : null;
  const records = (data?.state.records || []).filter(row => row.deleted)
    .map(({ id, version, deleted, ownerBotId }) => ({ id, version, deleted, ownerBotId }));
  const payload = { schemaVersion: 1, botId, records, outputGuard: data?.outputGuard ?? null };
  return checkSnapshot({ ...payload, checksum: checksum(payload) }, botId);
}

function assertPrivate(stat, directory) {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) ||
      (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw unavailable();
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function writeSnapshot(file, snapshot) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(snapshot) + '\n');
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function retainsPreviousFences(previous, next) {
  const guard = previous.outputGuard;
  if (!guard?.fences.length) return true;
  if (next.outputGuard?.salt !== guard.salt) return false;
  const updated = new Map(next.outputGuard.fences.map(fence => [fence.recordId, JSON.stringify(fence)]));
  return guard.fences.every(fence => updated.get(fence.recordId) === JSON.stringify(fence));
}

function createDeletedPageReviewerGuard(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new TypeError('An absolute review storage home is required.');
  const root = path.join(home, 'a2page-deleted-reviewer-guards');

  function fileFor(botId) {
    if (!validBotId(botId)) throw unavailable();
    return path.join(root, Buffer.from(botId).toString('hex') + '.json');
  }

  function readSnapshot(file, botId) {
    let fd;
    try {
      const stat = fs.lstatSync(file);
      assertPrivate(stat, false);
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      assertPrivate(fs.fstatSync(fd), false);
      return checkSnapshot(JSON.parse(fs.readFileSync(fd, 'utf8')), botId);
    } finally {
      fs.closeSync(fd);
    }
  }

  function preserve(removedBots) {
    if (!Array.isArray(removedBots)) throw unavailable();
    if (!removedBots.length) return;
    try {
      const snapshots = removedBots.map(snapshotFor);
      try { fs.mkdirSync(root, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      assertPrivate(fs.lstatSync(root), true);
      for (const snapshot of snapshots) {
        const file = fileFor(snapshot.botId);
        const previous = readSnapshot(file, snapshot.botId);
        if (previous?.checksum === snapshot.checksum) continue;
        // A retried removal may include newer forget operations. Never erase
        // previously archived fences if a Bot ID was reused or restored.
        if (previous && !retainsPreviousFences(previous, snapshot)) throw unavailable();
        writeSnapshot(file, snapshot);
      }
      // Publish the archive durably before Store can replace bots.json.
      syncDirectory(root);
      syncDirectory(home);
    } catch {
      throw unavailable();
    }
  }

  function assert(botId, comment) {
    let result;
    try {
      const file = fileFor(botId);
      assertPrivate(fs.lstatSync(root), true);
      const snapshot = readSnapshot(file, botId);
      if (!snapshot) throw unavailable();
      result = guardMemoryOutput({ outputGuard: snapshot.outputGuard ?? undefined, state: { records: snapshot.records } }, botId, comment);
    } catch {
      throw unavailable();
    }
    if (result.blocked) throw Object.assign(new Error('审阅内容未通过记忆输出保护检查。'), { code: 'PAGE_OUTPUT_BLOCKED' });
    return true;
  }

  return { preserve, assert };
}

module.exports = { createDeletedPageReviewerGuard };
