/**
 * 凭据网关测试。
 * 关注点：主口令错了必须解不开、磁盘上看不到明文、作用域令牌只能拿自己那份。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { KeyStore, encrypt, decrypt, deriveKey } = require('../src/keys');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-keys-'));
}

async function run() {
  await check('加密 → 解密：原文回来，密文里没有明文', async () => {
    const key = deriveKey('correct horse', Buffer.from('0123456789abcdef'));
    const payload = encrypt(key, 'sk-live-abcdefg');
    const text = JSON.stringify(payload);
    assert.ok(text.indexOf('sk-live') === -1, '密文里出现了明文');
    assert.strictEqual(decrypt(key, payload), 'sk-live-abcdefg');
  });

  await check('主口令错：解不开，且不会返回垃圾', async () => {
    const salt = Buffer.from('0123456789abcdef');
    const payload = encrypt(deriveKey('right', salt), 'secret');
    assert.throws(() => decrypt(deriveKey('wrong', salt), payload), /主口令不对/);
  });

  await check('存一条凭据：list 只给名字，get 才给值', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    assert.strictEqual(store.set('github', 'ghp_xxx', '个人令牌').ok, true);
    const list = store.list();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].name, 'github');
    assert.strictEqual(JSON.stringify(list).indexOf('ghp_xxx'), -1);
    const got = store.get('github');
    assert.strictEqual(got.ok, true);
    assert.strictEqual(got.value, 'ghp_xxx');
  });

  await check('磁盘文件里看不到明文凭据', async () => {
    const dir = tmp();
    const store = new KeyStore({ dir, passphrase: 'master-pass' });
    store.set('openai', 'sk-proj-VERYSECRET', '模型 Key');
    const raw = fs.readFileSync(path.join(dir, 'keys.json'), 'utf8');
    assert.ok(raw.indexOf('sk-proj-VERYSECRET') === -1);
    const mode = fs.statSync(path.join(dir, 'keys.json')).mode & 0o777;
    assert.strictEqual(mode, 0o600);
  });

  await check('换一个进程用同一个主口令，能解开已有凭据', async () => {
    const dir = tmp();
    new KeyStore({ dir, passphrase: 'master-pass' }).set('github', 'ghp_xxx');
    const again = new KeyStore({ dir, passphrase: 'master-pass' });
    const got = again.get('github');
    assert.strictEqual(got.ok, true);
    assert.strictEqual(got.value, 'ghp_xxx');
  });

  await check('主口令不对：unlock 失败，get 不会返回任何东西', async () => {
    const dir = tmp();
    new KeyStore({ dir, passphrase: 'master-pass' }).set('github', 'ghp_xxx');
    const bad = new KeyStore({ dir, passphrase: 'wrong-pass' });
    const got = bad.get('github');
    assert.strictEqual(got.ok, false);
    assert.ok(/主口令/.test(got.message));
  });

  await check('没配主口令：明确告诉用户网关是关的，不假装能用', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: '' });
    const u = store.unlock();
    assert.strictEqual(u.ok, false);
    assert.ok(/OPENBOT_KEYS_PASSPHRASE/.test(u.message));
    assert.strictEqual(store.set('a', 'b').ok, false);
  });

  await check('作用域令牌：只能读 allow 里的名字，读别的被拒', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    store.set('github', 'ghp_xxx');
    store.set('openai', 'sk-yyy');
    const made = store.createAgent('调研 agent', ['github']);
    assert.strictEqual(made.ok, true);
    assert.ok(made.token.startsWith('obk_'));
    assert.strictEqual(store.authorize(made.token, 'github'), true);
    assert.strictEqual(store.authorize(made.token, 'openai'), false);
    assert.strictEqual(store.agentLabel(made.token), '调研 agent');
  });

  await check('作用域令牌可以用 * 表示全部（创建时明确选择）', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    store.set('a', '1');
    store.set('b', '2');
    const made = store.createAgent('全能 agent', ['*']);
    assert.strictEqual(store.authorize(made.token, 'a'), true);
    assert.strictEqual(store.authorize(made.token, 'b'), true);
    assert.strictEqual(store.authorize('obk_forged', 'a'), false);
    assert.strictEqual(store.authorize('', 'a'), false);
  });

  await check('令牌只存摘要：文件里没有令牌原文', async () => {
    const dir = tmp();
    const store = new KeyStore({ dir, passphrase: 'master-pass' });
    const made = store.createAgent('x', ['*']);
    const raw = fs.readFileSync(path.join(dir, 'keys.json'), 'utf8');
    assert.ok(raw.indexOf(made.token) === -1, '令牌原文被写进磁盘了');
    assert.ok(raw.indexOf('agents') > -1);
  });

  await check('吊销令牌：立刻失效', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    const made = store.createAgent('临时', ['*']);
    const id = store.listAgents()[0].id;
    assert.strictEqual(store.removeAgent(id).ok, true);
    assert.strictEqual(store.authorize(made.token, 'a'), false);
    assert.strictEqual(store.listAgents().length, 0);
  });

  await check('名字校验：路径字符与危险键名被拒绝', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    ['../etc/passwd', '__proto__', 'a b', ''].forEach((name) => {
      assert.strictEqual(store.set(name, 'v').ok, false, '应当拒绝：' + name);
    });
    assert.strictEqual(store.set('ok.name-1', 'v').ok, true);
  });

  await check('删除凭据后读不到', async () => {
    const store = new KeyStore({ dir: tmp(), passphrase: 'master-pass' });
    store.set('a', '1');
    assert.strictEqual(store.remove('a').ok, true);
    assert.strictEqual(store.get('a').ok, false);
    assert.strictEqual(store.list().length, 0);
  });

  return results.concat(await require('./keys-persistence.test').run());
}

module.exports = { run };
