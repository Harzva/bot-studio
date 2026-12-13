'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { runImmediateTransaction } = require('./persistence');

const AUTOMATION_STATE = path.join('proactive-automation', 'state.sqlite');
const STORE_LIMIT = 32 * 1024 * 1024;
const SCHEMA = 1;
const empty = () => ({ rules: [], runs: [] });

function fail(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function safePath(file, directory, required = true) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && !required) return null;
  if (!stat || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) ||
      (directory ? !stat.isDirectory() || (stat.mode & 0o077) : !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600)) {
    throw fail('AUTOMATION_STORAGE_UNSAFE', '自动化账本路径不是当前用户的私有位置。');
  }
  return stat;
}

function createAutomationStore(userData, validate) {
  if (typeof userData !== 'string' || !path.isAbsolute(userData)) {
    throw fail('AUTOMATION_STORAGE_UNSAFE', '需要有效的应用资料目录。');
  }
  const home = fs.realpathSync(userData);
  const file = path.join(home, AUTOMATION_STATE);
  const directory = path.dirname(file);
  let db, fileIdentity, directoryIdentity;
  let sealed = false;
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

  function use(write) {
    if (sealed) throw fail('AUTOMATION_STORAGE_UNSAFE', '自动化账本状态无法确认。');
    try {
      if (db) {
        if (!same(fileIdentity, safePath(file, false)) || !same(directoryIdentity, safePath(directory, true))) {
          throw fail('AUTOMATION_STORAGE_UNSAFE', '自动化账本位置已改变。');
        }
        return db;
      }
      if (!safePath(directory, true, false)) {
        if (!write) return null;
        try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        safePath(directory, true);
      }
      if (!safePath(file, false, false)) {
        if (!write) return null;
        try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        safePath(file, false);
      }
      fileIdentity = safePath(file, false);
      directoryIdentity = safePath(directory, true);
      for (const extension of ['-journal', '-wal', '-shm']) safePath(file + extension, false, false);
      db = new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version === 0) {
        if (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' LIMIT 1").get()) {
          throw fail('AUTOMATION_STORAGE_UNSAFE', '账本存在不受支持的未版本化内容。');
        }
        if (!write) {
          db.close();
          db = undefined;
          return null;
        }
        runImmediateTransaction(db, () => {
          db.exec('CREATE TABLE IF NOT EXISTS automation_state (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)');
          db.prepare('INSERT OR IGNORE INTO automation_state VALUES (1, ?)').run(JSON.stringify(empty()));
          db.exec('PRAGMA user_version = ' + SCHEMA);
        });
      } else if (version !== SCHEMA) {
        throw fail('AUTOMATION_STORAGE_UNSAFE', '不支持此自动化账本版本。');
      }
      return db;
    } catch (error) {
      sealed = true;
      try { db?.close(); } catch { /* the ledger remains sealed */ }
      db = undefined;
      throw fail('AUTOMATION_STORAGE_UNSAFE', '无法打开自动化账本，已暂停发单。', error);
    }
  }

  function snapshot(connection) {
    const row = connection.prepare('SELECT body FROM automation_state WHERE id = 1').get();
    if (!row || Buffer.byteLength(row.body) > STORE_LIMIT) throw fail('AUTOMATION_STORAGE_UNSAFE', '自动化账本缺失或超过容量。');
    try {
      const doc = JSON.parse(row.body);
      validate(doc);
      return { doc, body: row.body };
    } catch (error) {
      sealed = true;
      throw fail('AUTOMATION_STORAGE_UNSAFE', '自动化账本内容无法确认，已暂停发单。', error);
    }
  }

  return {
    read() {
      const connection = use(false);
      return connection ? snapshot(connection).doc : empty();
    },
    update(mutator) {
      const connection = use(true);
      return runImmediateTransaction(connection, () => {
        const { doc, body } = snapshot(connection);
        const result = mutator(doc);
        const next = JSON.stringify(doc);
        if (next !== body) {
          if (Buffer.byteLength(next) > STORE_LIMIT) throw fail('AUTOMATION_LEDGER_LIMIT', '自动化账本已达容量。');
          connection.prepare('UPDATE automation_state SET body = ? WHERE id = 1').run(next);
        }
        return result;
      });
    },
    close() {
      db?.close();
      db = undefined;
    },
  };
}

module.exports = { AUTOMATION_STATE, createAutomationStore };
