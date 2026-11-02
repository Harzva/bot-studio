/**
 * 共享仓库测试。
 * 关注点：同名冲突必须两份都在、别的设备放进来的文件能被发现、路径穿越要被挡。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Vault, conflictName, safeName, MAX_BYTES } = require('../src/vault');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-vault-'));
}

async function run() {
    await check('写入 → 列表 → 读回：内容与 sha256 对得上', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      const w = v.write('竞品定价.md', 'A 199, B 299');
      assert.strictEqual(w.ok, true);
      assert.strictEqual(w.action, 'created');
      const list = v.list();
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0].name, '竞品定价.md');
      assert.strictEqual(list[0].sha256, w.entry.sha256);
      const got = v.read('竞品定价.md');
      assert.strictEqual(got.content, 'A 199, B 299');
      assert.strictEqual(got.sha256, w.entry.sha256);
    });

    await check('内容没变就是 unchanged，不产生第二份', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('a.md', 'same');
      const again = v.write('a.md', 'same');
      assert.strictEqual(again.action, 'unchanged');
      assert.strictEqual(v.list().length, 1);
    });

    await check('同名不同内容：不覆盖，另存为冲突名，两份都保留', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('方案.md', '本机的版本');
      const w = v.write('方案.md', '另一台设备的版本', { device: 'office-pc' });
      assert.strictEqual(w.action, 'conflict');
      assert.notStrictEqual(w.name, '方案.md');
      assert.ok(/来自 office-pc/.test(w.name), w.name);
      const all = v.list();
      assert.strictEqual(all.length, 2);
      assert.strictEqual(v.read('方案.md').content, '本机的版本');
      assert.strictEqual(v.read(w.name).content, '另一台设备的版本');
    });

    await check('显式 overwrite 才覆盖同名文件', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('a.md', '1');
      const w = v.write('a.md', '2', { overwrite: true });
      assert.strictEqual(w.action, 'updated');
      assert.strictEqual(v.read('a.md').content, '2');
      assert.strictEqual(v.list().length, 1);
    });

    await check('别的设备通过网盘放进来的文件，scan 能发现并登记', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('mine.md', 'x');
      // 模拟网盘同步：磁盘上多了一个文件，manifest 里没有
      fs.writeFileSync(path.join(dir, 'files', 'from-nas.md'), '来自 NAS');
      const list = v.list();
      assert.strictEqual(list.length, 2);
      assert.ok(list.some((f) => f.name === 'from-nas.md'));
      assert.ok(list.some((f) => f.name === 'from-nas.md' && f.sha256));
    });

    await check('用户在文件管理器里删掉文件，scan 会从清单移除', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('gone.md', 'x');
      fs.unlinkSync(path.join(dir, 'files', 'gone.md'));
      const list = v.list();
      assert.strictEqual(list.length, 0);
    });

    await check('磁盘上被改过的文件：读的时候以磁盘为准并修正 sha', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      const w = v.write('edit.md', 'old');
      fs.writeFileSync(path.join(dir, 'files', 'edit.md'), 'new content');
      const got = v.read('edit.md');
      assert.strictEqual(got.content, 'new content');
      assert.notStrictEqual(got.sha256, w.entry.sha256);
      assert.strictEqual(v.stat('edit.md').sha256, got.sha256);
    });

    await check('大小写不同的同名算同一个文件（APFS / SMB 上不会裂成两份）', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('Readme.md', 'x');
      const w = v.write('readme.md', 'x');
      assert.strictEqual(w.action, 'unchanged');
      assert.strictEqual(v.list().length, 1);
    });

    await check('路径穿越与奇怪文件名被拒绝', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      ['../escape.md', 'a/b.md', 'a\\b.md', '', '.', '..'].forEach((name) => {
        const w = v.write(name, 'x');
        assert.strictEqual(w.ok, false, '应当拒绝：' + name);
      });
      assert.strictEqual(fs.existsSync(path.join(dir, '..', 'escape.md')), false);
    });

    await check('超过 4MB 的共享文件被拒绝（共享仓库不是网盘备份）', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      const w = v.write('big.bin', Buffer.alloc(MAX_BYTES + 1, 1));
      assert.strictEqual(w.ok, false);
      assert.ok(/4MB/.test(w.message));
    });

    await check('删除：文件与清单都消失', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('a.md', 'x');
      const r = v.remove('a.md');
      assert.strictEqual(r.ok, true);
      assert.strictEqual(v.list().length, 0);
      assert.strictEqual(fs.existsSync(path.join(dir, 'files', 'a.md')), false);
      assert.strictEqual(v.remove('a.md').ok, false);
    });

    await check('清单权限 0600（别人看不到共享了什么）', async () => {
      const dir = tmp();
      const v = new Vault({ dir, device: 'macbook' });
      v.write('a.md', 'x');
      const mode = fs.statSync(path.join(dir, 'manifest.json')).mode & 0o777;
      assert.strictEqual(mode, 0o600);
    });

    await check('冲突名保留扩展名，且不会重复', async () => {
      const name = conflictName('报告.final.pdf', 'mac book', Date.now());
      assert.ok(name.endsWith('.pdf'), name);
      assert.ok(name.indexOf('报告.final') === 0, name);
      assert.ok(name.indexOf('macbook') > -1, name);
      assert.throws(() => safeName('a/b'), /路径分隔符/);
    });

    await check('空仓库也能列目录（目录还不存在时）', async () => {
      const dir = path.join(tmp(), 'not-created-yet');
      const v = new Vault({ dir, device: 'macbook' });
      assert.deepStrictEqual(v.list(), []);
    });

    await check('不可信 manifest 的路径穿越条目不能读写或删除仓库外文件', async () => {
      const root = tmp(); const dir = path.join(root, 'vault'); fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
      const outside = path.join(root, 'config.json'); fs.writeFileSync(outside, 'PRIVATE_SENTINEL');
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ files: [
        { name: '../../config.json', size: 16 }, { name: 'safe.md', size: 2 }, { name: 'safe.md', size: 99 }
      ] }));
      fs.writeFileSync(path.join(dir, 'files', 'safe.md'), 'ok');
      const v = new Vault({ dir });
      assert.deepStrictEqual(v.list({ scan: false }).map((f) => f.name), ['safe.md']);
      assert.strictEqual(v.read('../../config.json'), null); assert.strictEqual(v.remove('../../config.json').ok, false);
      assert.strictEqual(v.write('../../config.json', 'replaced', { overwrite: true }).ok, false);
      // Even callers mutating the cached manifest cannot bypass path checks.
      v.data.files.push({ name: '../../config.json' });
      assert.strictEqual(v.read('../../config.json'), null); assert.strictEqual(v.remove('../../config.json').ok, false);
      assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'PRIVATE_SENTINEL');
    });

    await check('真实及 dangling 符号链接均拒绝，不能读写删除链接或外部目标', async () => {
      const root = tmp(); const dir = path.join(root, 'vault'); fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
      const outside = path.join(root, 'external.txt'); const missing = path.join(root, 'must-not-create.txt');
      fs.writeFileSync(outside, 'private');
      for (const [name, target] of [['linked.md', outside], ['dangling.md', missing]]) fs.symlinkSync(target, path.join(dir, 'files', name));
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ files: [{ name: 'linked.md' }, { name: 'dangling.md' }] }));
      const v = new Vault({ dir });
      assert.deepStrictEqual(v.list(), []);
      for (const name of ['linked.md', 'dangling.md']) {
        v.data.files.push({ name });
        assert.strictEqual(v.read(name), null); assert.strictEqual(v.remove(name).ok, false);
        assert.strictEqual(v.write(name, 'overwrite', { overwrite: true }).ok, false);
        assert.ok(fs.lstatSync(path.join(dir, 'files', name)).isSymbolicLink());
      }
      assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'private'); assert.strictEqual(fs.existsSync(missing), false);
    });

    await check('files 目录和 manifest/备份不能通过符号链接越过边界', async () => {
      const root = tmp(); const outside = path.join(root, 'external'); fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret.md'), 'private');
      const dir = path.join(root, 'vault'); fs.mkdirSync(dir); fs.symlinkSync(outside, path.join(dir, 'files'));
      const v = new Vault({ dir });
      assert.deepStrictEqual(v.list(), []); assert.strictEqual(v.write('secret.md', 'replace', { overwrite: true }).ok, false);
      assert.strictEqual(v.read('secret.md'), null); assert.strictEqual(v.remove('secret.md').ok, false);
      assert.strictEqual(fs.readFileSync(path.join(outside, 'secret.md'), 'utf8'), 'private');
      const safeDir = path.join(root, 'safe'); fs.mkdirSync(safeDir);
      const config = path.join(root, 'config.json'); fs.writeFileSync(config, JSON.stringify({ files: [], private: 'untouched' }));
      fs.symlinkSync(config, path.join(safeDir, 'manifest.json'));
      const linked = new Vault({ dir: safeDir }); assert.ok(linked.lastError.includes('符号链接'));
      assert.strictEqual(linked.write('x.md', 'x').ok, false);
      assert.strictEqual(fs.existsSync(path.join(safeDir, 'files', 'x.md')), false);
      assert.strictEqual(JSON.parse(fs.readFileSync(config, 'utf8')).private, 'untouched');
      fs.unlinkSync(path.join(safeDir, 'manifest.json')); fs.symlinkSync(config, path.join(safeDir, 'manifest.json.bak'));
      assert.strictEqual(new Vault({ dir: safeDir }).write('y.md', 'y').ok, false);
      assert.strictEqual(JSON.parse(fs.readFileSync(config, 'utf8')).private, 'untouched');
    });

  return results;
}

module.exports = { run, check, results };
