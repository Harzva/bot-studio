'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { KeyStore } = require('../src/keys');

async function run() {
  const results = [];
  const dirs = [];
  async function check(name, fn) {
    try { await fn(); results.push('ok keys persistence: ' + name); }
    catch (e) { results.push('FAIL keys persistence: ' + name + ' :: ' + e.stack); }
  }
  function tmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obk-'));
    dirs.push(dir);
    return dir;
  }
  const open = (dir, passphrase = 'fixture-master') => new KeyStore({ dir, passphrase });
  function fixture() {
    const dir = tmp();
    const store = open(dir);
    assert.strictEqual(store.set('github', 'synthetic-secret').ok, true);
    assert.strictEqual(store.set('second', 'synthetic-second').ok, true);
    const made = store.createAgent('existing', ['github']);
    assert.strictEqual(made.ok, true);
    return { dir, store, token: made.token, id: store.listAgents()[0].id };
  }
  function denied(store, token) {
    assert.strictEqual(store.unlock().ok, false);
    assert.strictEqual(store.ready, false);
    assert.strictEqual(store._key, null);
    assert.strictEqual(store.authorize(token, 'github'), false);
    assert.strictEqual(store.get('github').ok, false);
    assert.strictEqual(store.set('retry', 'blocked').ok, false);
    assert.strictEqual(store.remove('github').ok, false);
    assert.strictEqual(store.createAgent('retry', ['*']).ok, false);
    assert.strictEqual(store.removeAgent('a').ok, false);
    assert.strictEqual(store.agentLabel(token), '');
  }
  // Patch actual filesystem boundaries, rather than replacing _persist(), so
  // every test exercises transaction markers, the real writer and restart.
  function fault(file, phase, fn) {
    const originals = {};
    let fired = false;
    const patch = (method, handler) => {
      originals[method] = fs[method];
      fs[method] = handler(originals[method]);
    };
    if (phase === 'before-write' || phase === 'after-chmod') {
      const primaryFds = new Set();
      patch('openSync', (original) => function (name, ...args) {
        const fd = original.call(fs, name, ...args);
        if (String(name).startsWith(file + '.') && String(name).endsWith('.tmp')) primaryFds.add(fd);
        return fd;
      });
      patch('writeFileSync', (original) => function (name, ...args) {
        if (phase === 'before-write' && !fired && primaryFds.has(name)) { fired = true; throw new Error('injected before primary write'); }
        return original.call(fs, name, ...args);
      });
      // writeJson applies mode 0600 to the unpublished descriptor.
      if (phase === 'after-chmod') patch('fchmodSync', original => function (fd, mode) {
        const value = original.call(fs, fd, mode);
        if (!fired && primaryFds.has(fd)) {
          assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
          fired = true;
          throw new Error('injected after private file chmod');
        }
        return value;
      });
    } else if (phase === 'after-rename') {
      patch('renameSync', (original) => function (from, to) {
        const value = original.call(fs, from, to);
        if (!fired && to === file) { fired = true; throw new Error('injected lost rename acknowledgement'); }
        return value;
      });
    } else if (phase === 'lost-ack') {
      patch('unlinkSync', (original) => function (name) {
        const value = original.call(fs, name);
        if (!fired && name === file + '.pending') { fired = true; throw new Error('injected lost marker removal acknowledgement'); }
        return value;
      });
    } else throw new Error('unknown phase');
    try { return fn(); } finally {
      for (const [method, original] of Object.entries(originals)) fs[method] = original;
      assert.strictEqual(fired, true, 'fault injection must hit the selected boundary');
    }
  }

  try {
    for (const phase of ['before-write', 'after-rename', 'after-chmod', 'lost-ack']) {
      for (const operation of ['new-entry', 'overwrite-entry', 'delete-entry', 'issue-token', 'revoke-token']) {
        await check(operation + ' / ' + phase + ' fails closed now and after process restart', () => {
          const { dir, store, token, id } = fixture();
          const beforeData = JSON.parse(JSON.stringify(store.data));
          const beforeDisk = fs.readFileSync(store.file, 'utf8');
          const randomBytes = crypto.randomBytes;
          // The guessed token is synthetic; a failed issuance must neither return
          // it nor leave its digest authorized, even if primary replacement landed.
          const guessedToken = 'obk_' + Buffer.alloc(24, 0x36).toString('base64url');
          crypto.randomBytes = (size) => size === 24 ? Buffer.alloc(24, 0x36) : randomBytes(size);
          let response;
          try {
            response = fault(store.file, phase, () => {
              if (operation === 'new-entry') return store.set('new', 'synthetic-new');
              if (operation === 'overwrite-entry') return store.set('github', 'synthetic-replacement');
              if (operation === 'delete-entry') return store.remove('github');
              if (operation === 'issue-token') return store.createAgent('new', ['github']);
              return store.removeAgent(id);
            });
          } finally { crypto.randomBytes = randomBytes; }
          assert.strictEqual(response.ok, false);
          assert.strictEqual(response.token, undefined);
          assert.deepStrictEqual(store.data, beforeData, 'failed transaction rolls back memory');
          assert.ok(fs.existsSync(store.file + '.pending'));
          assert.strictEqual(fs.statSync(store.file + '.pending').mode & 0o777, 0o600);
          if (phase === 'before-write' || phase === 'after-chmod') assert.strictEqual(fs.readFileSync(store.file, 'utf8'), beforeDisk);
          else assert.notStrictEqual(fs.readFileSync(store.file, 'utf8'), beforeDisk, 'failure follows actual primary change');
          denied(store, token);
          assert.strictEqual(store.authorize(guessedToken, 'github'), false);
          const restarted = open(dir);
          denied(restarted, token);
          assert.strictEqual(restarted.authorize(guessedToken, 'github'), false);
          const child = spawnSync(process.execPath, ['-e', `
            const { KeyStore } = require('./src/keys');
            const s = new KeyStore({ dir: process.argv[1], passphrase: 'fixture-master' });
            if (s.unlock().ok || s.authorize(process.argv[2], 'github') || s.get('github').ok) process.exit(2);
          `, dir, token], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
          assert.strictEqual(child.status, 0, child.stderr);
        });
      }
    }

    for (const phase of ['before-write', 'after-rename']) {
      await check('first unlock / ' + phase + ' never retries initialization or overwrites evidence', () => {
        const dir = tmp();
        const store = open(dir);
        assert.strictEqual(fault(store.file, phase, () => store.unlock()).ok, false);
        const raw = fs.existsSync(store.file) ? fs.readFileSync(store.file, 'utf8') : null;
        denied(store, 'obk_unused');
        denied(open(dir), 'obk_unused');
        assert.strictEqual(fs.existsSync(store.file) ? fs.readFileSync(store.file, 'utf8') : null, raw);
        assert.strictEqual(store.data.salt, '');
      });
    }

    for (const damage of ['corrupt', 'missing', 'invalid-schema', 'unreadable']) {
      await check(damage + ' primary never restores a revoked token from stale backup', () => {
        const { dir, store, token, id } = fixture();
        assert.strictEqual(store.removeAgent(id).ok, true);
        const backup = fs.readFileSync(store.file + '.bak', 'utf8');
        assert.ok(Object.keys(JSON.parse(backup).agents).length > 0);
        if (damage === 'corrupt') fs.writeFileSync(store.file, '{invalid');
        if (damage === 'missing') fs.unlinkSync(store.file);
        if (damage === 'invalid-schema') fs.writeFileSync(store.file, JSON.stringify({ version: 1, entries: {}, agents: {} }));
        if (damage === 'unreadable') { fs.unlinkSync(store.file); fs.mkdirSync(store.file); }
        const afterDamage = damage === 'missing' || damage === 'unreadable' ? null : fs.readFileSync(store.file, 'utf8');
        denied(open(dir), token);
        assert.strictEqual(fs.readFileSync(store.file + '.bak', 'utf8'), backup);
        if (afterDamage !== null) assert.strictEqual(fs.readFileSync(store.file, 'utf8'), afterDamage);
        if (damage === 'missing') assert.strictEqual(fs.existsSync(store.file), false);
      });
    }

    await check('writer process exits immediately after rename and restart refuses persisted unacknowledged issuance', () => {
      const { dir, store, token } = fixture();
      const before = fs.readFileSync(store.file, 'utf8');
      const child = spawnSync(process.execPath, ['-e', `
        const fs = require('fs');
        const { KeyStore } = require('./src/keys');
        const s = new KeyStore({ dir: process.argv[1], passphrase: 'fixture-master' });
        if (!s.unlock().ok) process.exit(72);
        const rename = fs.renameSync;
        fs.renameSync = function (from, to) {
          const result = rename.call(fs, from, to);
          if (to === s.file) process.exit(71);
          return result;
        };
        s.createAgent('interrupted-child', ['github']);
        process.exit(73);
      `, dir], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
      assert.strictEqual(child.status, 71, child.stderr);
      assert.notStrictEqual(fs.readFileSync(store.file, 'utf8'), before);
      assert.strictEqual(Object.keys(JSON.parse(fs.readFileSync(store.file, 'utf8')).agents).length, 2);
      assert.ok(fs.existsSync(store.file + '.pending'));
      denied(open(dir), token);
      denied(store, token);
    });

    await check('valid primary dominates stale backup after successful revoke and restart', () => {
      const { dir, store, token, id } = fixture();
      assert.strictEqual(store.removeAgent(id).ok, true);
      const restarted = open(dir);
      assert.strictEqual(restarted.unlock().ok, true);
      assert.strictEqual(restarted.authorize(token, 'github'), false);
      assert.strictEqual(restarted.get('github').value, 'synthetic-secret');
      assert.strictEqual(fs.existsSync(store.file + '.pending'), false);
      assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(store.file, 'utf8'))).sort(), ['agents', 'check', 'entries', 'salt', 'version']);
    });

    await check('issuance requires unlock, empty passphrase cannot grant or revoke', () => {
      const { dir, store, token, id } = fixture();
      const raw = fs.readFileSync(store.file, 'utf8');
      for (const passphrase of ['', 'wrong']) {
        const bad = open(dir, passphrase);
        assert.strictEqual(bad.createAgent('blocked', ['*']).ok, false);
        assert.strictEqual(bad.removeAgent(id).ok, false);
        assert.strictEqual(bad.remove('github').ok, false);
        assert.strictEqual(bad.authorize(token, 'github'), false);
        assert.strictEqual(bad._key, null);
      }
      assert.strictEqual(fs.readFileSync(store.file, 'utf8'), raw);
    });

    await check('stale live instance cannot use or rewrite permissions changed by another instance', () => {
      const { dir, store, token, id } = fixture();
      const stale = open(dir);
      assert.strictEqual(stale.authorize(token, 'github'), true);
      assert.strictEqual(store.removeAgent(id).ok, true);
      const raw = fs.readFileSync(store.file, 'utf8');
      denied(stale, token);
      assert.strictEqual(stale.set('new', 'blocked').ok, false);
      assert.strictEqual(fs.readFileSync(store.file, 'utf8'), raw);
    });

    await check('preexisting marker is never removed by unlock or authorization', () => {
      const { dir, store, token } = fixture();
      fs.writeFileSync(store.file + '.pending', 'interrupted write', { mode: 0o600 });
      denied(open(dir), token);
      denied(store, token);
      assert.strictEqual(fs.readFileSync(store.file + '.pending', 'utf8'), 'interrupted write');
    });

    await check('pending directory-sync failure never enters primary writer', () => {
      const { dir, store, token } = fixture();
      const raw = fs.readFileSync(store.file, 'utf8');
      const original = fs.fsyncSync;
      let calls = 0;
      fs.fsyncSync = function (fd) {
        if (++calls === 2) throw new Error('injected pending directory fsync failure');
        return original.call(fs, fd);
      };
      try { assert.strictEqual(store.remove('github').ok, false); }
      finally { fs.fsyncSync = original; }
      assert.strictEqual(fs.readFileSync(store.file, 'utf8'), raw);
      denied(open(dir), token);
    });

    await check('final directory-sync failure restores persistent deny fence after actual marker unlink', () => {
      const { dir, store, token } = fixture();
      const original = fs.fsyncSync;
      let calls = 0;
      fs.fsyncSync = function (fd) {
        // pending file, pending dir, primary temp, primary dir, final dir.
        if (++calls === 5) throw new Error('injected final directory fsync failure');
        return original.call(fs, fd);
      };
      try { assert.strictEqual(store.remove('github').ok, false); }
      finally { fs.fsyncSync = original; }
      assert.ok(calls >= 5, 'fault boundary reached');
      assert.ok(fs.existsSync(store.file + '.pending'));
      assert.strictEqual(JSON.parse(fs.readFileSync(store.file, 'utf8')).entries.github, undefined);
      denied(open(dir), token);
    });

    await check('empty revocation prefix cannot remove an arbitrary token', () => {
      const { store } = fixture();
      assert.strictEqual(store.createAgent('other', ['github']).ok, true);
      assert.strictEqual(store.removeAgent('').ok, false);
      assert.strictEqual(store.listAgents().length, 2);
    });
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

module.exports = { run };
