'use strict';

// The desktop main process owns one instance. This journal grants no authority
// to launch a task; the caller must verify the exact completed stream first.
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./unified-thread-store');

const SCHEMA = 'openbot.desktop-followups/1';
const MAX_PER_BOT = 6;
const MAX_TOTAL = 100;
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_JOURNAL_BYTES = MAX_TOTAL * (MAX_TEXT_BYTES * 6 + 2048);
const clone = value => structuredClone(value);
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(value);
const validText = value => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const input = (condition, message) => { if (!condition) fail('FOLLOWUP_INVALID', message); };

function readPrivate(file) {
  let before;
  try { before = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      (process.getuid && before.uid !== process.getuid()) || before.mode & 0o077 || before.size > MAX_JOURNAL_BYTES) {
    fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal is not a bounded private regular file');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd), current = fs.lstatSync(file);
    if (opened.dev !== before.dev || opened.ino !== before.ino || current.dev !== before.dev ||
        current.ino !== before.ino || current.isSymbolicLink() || after.size !== before.size ||
        bytes.length !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal changed during read');
    }
    const raw = bytes.toString('utf8');
    if (!Buffer.from(raw, 'utf8').equals(bytes)) fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal has invalid UTF-8');
    return raw;
  } finally { fs.closeSync(fd); }
}

function validate(data) {
  if (!data || data.schema !== SCHEMA || !Array.isArray(data.rows) || data.rows.length > MAX_TOTAL) return false;
  const ids = new Set(), counts = new Map(), starting = new Set();
  for (const row of data.rows) {
    if (!row || !identifier(row.botId) || !identifier(row.id) || !identifier(row.afterStreamId) ||
        !validText(row.text) || !['waiting', 'starting', 'review'].includes(row.status) ||
        !Number.isSafeInteger(row.createdAt) || row.createdAt < 0) return false;
    const key = JSON.stringify([row.botId, row.id]);
    if (ids.has(key)) return false;
    ids.add(key);
    counts.set(row.botId, (counts.get(row.botId) || 0) + 1);
    if (counts.get(row.botId) > MAX_PER_BOT) return false;
    if (row.status === 'starting') {
      if (starting.has(row.botId)) return false;
      starting.add(row.botId);
    }
  }
  return true;
}

function createDesktopFollowupQueue(file) {
  input(typeof file === 'string' && path.isAbsolute(file), 'An absolute host journal path is required');
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink() || (process.getuid && parent.uid !== process.getuid())) {
    fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up directory must be owned by the host');
  }
  let expected = readPrivate(file), data;
  try { data = expected === null ? { schema: SCHEMA, rows: [] } : JSON.parse(expected); }
  catch (_) { fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal is damaged; preserve it for review'); }
  if (!validate(data)) fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal is invalid; preserve it for review');
  let sealed = false;
  function current() {
    if (sealed) fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up storage needs reopening and review');
    try {
      if (readPrivate(file) !== expected) fail('FOLLOWUP_RECOVERY_REQUIRED', 'Follow-up journal changed outside this owner');
    } catch (error) { sealed = true; throw error; }
  }
  function commit(next) {
    current();
    try { atomicWrite(file, next); }
    catch (cause) {
      sealed = true;
      throw Object.assign(new Error('Follow-up write could not be confirmed; reopen before continuing'), { code: 'FOLLOWUP_RECOVERY_REQUIRED', cause });
    }
    data = next;
    expected = JSON.stringify(next);
  }
  // A durable claim may already have launched a task before the host crashed.
  // Persist review before returning an instance; never restore it to waiting.
  if (data.rows.some(row => row.status === 'starting')) {
    const next = clone(data);
    for (const row of next.rows) if (row.status === 'starting') row.status = 'review';
    commit(next);
  }
  function scoped(botId, id) {
    input(identifier(botId) && (id === undefined || identifier(id)), 'Exact bot and queue identities are required');
    current();
  }
  function change(botId, id, action) {
    input(identifier(id), 'An exact queue identity is required');
    scoped(botId, id);
    const next = clone(data), index = next.rows.findIndex(row => row.botId === botId && row.id === id);
    if (index < 0) return null;
    const result = action(next, next.rows[index], index);
    commit(next);
    return clone(result);
  }
  return Object.freeze({
    list(botId) { scoped(botId); return clone(data.rows.filter(row => row.botId === botId)); },
    enqueue(botId, value) {
      scoped(botId);
      input(value && identifier(value.id) && identifier(value.afterStreamId) && validText(value.text), 'A stable id, parent stream and bounded nonempty text are required');
      const old = data.rows.find(row => row.botId === botId && row.id === value.id);
      if (old) {
        if (old.text !== value.text || old.afterStreamId !== value.afterStreamId) fail('FOLLOWUP_CONFLICT', 'Queue id already belongs to different content');
        return clone(old);
      }
      if (data.rows.length >= MAX_TOTAL || data.rows.filter(row => row.botId === botId).length >= MAX_PER_BOT) fail('FOLLOWUP_LIMIT', 'Follow-up queue is full');
      const row = { id: value.id, botId, text: value.text, afterStreamId: value.afterStreamId, status: 'waiting', createdAt: Date.now() };
      commit({ schema: SCHEMA, rows: [...data.rows, row] });
      return clone(row);
    },
    edit(botId, id, text) {
      input(validText(text), 'Follow-up text must be nonempty and at most 16 KiB');
      return change(botId, id, (_, row) => {
        if (row.status === 'starting') fail('FOLLOWUP_STATE', 'A starting follow-up cannot be edited');
        row.text = text;
        return row;
      });
    },
    remove(botId, id) {
      return change(botId, id, (next, row, index) => {
        if (row.status === 'starting') fail('FOLLOWUP_STATE', 'A starting follow-up cannot be removed');
        next.rows.splice(index, 1);
        return row;
      });
    },
    claim(botId, afterStreamId) {
      scoped(botId);
      input(identifier(afterStreamId), 'An exact parent stream is required');
      if (data.rows.some(row => row.botId === botId && row.status === 'starting')) return null;
      const row = data.rows.find(row => row.botId === botId && row.status === 'waiting' && row.afterStreamId === afterStreamId);
      if (!row) return null;
      return change(botId, row.id, (_, candidate) => { candidate.status = 'starting'; return candidate; });
    },
    finish(botId, id, nextStreamId) {
      input(identifier(nextStreamId), 'An exact next stream is required');
      return change(botId, id, (next, row, index) => {
        if (row.status !== 'starting') fail('FOLLOWUP_STATE', 'Only a starting follow-up can finish');
        next.rows.splice(index, 1);
        for (const tail of next.rows) if (tail.botId === botId && tail.afterStreamId === row.afterStreamId) tail.afterStreamId = nextStreamId;
        return row;
      });
    },
    hold(botId, id) {
      return change(botId, id, (_, row) => {
        if (row.status !== 'starting') fail('FOLLOWUP_STATE', 'Only a starting follow-up can be held');
        row.status = 'review';
        return row;
      });
    },
    rebase(botId, oldStreamId, newStreamId) {
      scoped(botId);
      input(identifier(oldStreamId) && identifier(newStreamId), 'Exact correction stream identities are required');
      const next = clone(data);
      let count = 0;
      for (const row of next.rows) if (row.botId === botId && row.status === 'waiting' && row.afterStreamId === oldStreamId) { row.afterStreamId = newStreamId; count += 1; }
      if (count) commit(next);
      return count;
    },
  });
}

module.exports = { createDesktopFollowupQueue };
