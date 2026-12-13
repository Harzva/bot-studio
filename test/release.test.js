/** OpenBot 0.1.0 预览版 regression checks. All files and services are temporary fixtures. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, writeJson, validBotId } = require('../src/persistence');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { Secrets } = require('../src/secrets');
const { selectDataDirectory } = require('../src/migration');
const { mergeTaskResults } = require('../src/state');
const { TaskBoard, newTask } = require('../src/tasks');
const { productionFingerprint, hash } = require('../scripts/build-manifest');
const { verifyPackagedApp } = require('../scripts/release-check');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
async function waitFor(fn, label) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (fn()) return;
    await tick(10);
  }
  throw new Error('等待超时：' + label);
}
async function temporary(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-release-'));
  try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function collideWithDirectory(file) {
  if (fs.existsSync(file)) fs.unlinkSync(file);
  fs.mkdirSync(file);
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('打包：保留快照中的 TeamAI 锁文件，拒绝变更和已有目标', async () => temporary(async (dir) => {
    const { preserveTeamLock } = await import('../scripts/package-mac.mjs');
    const name = 'integrations/teamai/package-lock.json', bytes = '{"lockfileVersion":3}';
    const snapshot = path.join(dir, 'snapshot'), packed = path.join(dir, 'packed');
    for (const root of [snapshot, packed]) fs.mkdirSync(path.join(root, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(snapshot, name), bytes);
    fs.writeFileSync(path.join(snapshot, 'build-info.json'), JSON.stringify({ files: { [name]: hash(bytes) } }));
    const hook = preserveTeamLock(snapshot);
    await hook({ buildPath: packed });
    assert.strictEqual(fs.readFileSync(path.join(packed, name), 'utf8'), bytes);
    await assert.rejects(hook({ buildPath: packed }), /EEXIST/);
    fs.unlinkSync(path.join(packed, name));
    fs.writeFileSync(path.join(snapshot, name), 'modified');
    await assert.rejects(hook({ buildPath: packed }), /Frozen TeamAI lock changed/);
    assert.ok(!fs.existsSync(path.join(packed, name)));
  }));

  await check('生产依赖：锁定完整闭包、忽略开发依赖并检测缺失、换版或字节修改', async () => temporary(async (dir) => {
    const packages = { '': {}, 'node_modules/runtime': { version: '1.0.0', integrity: 'sha512-runtime' },
      'node_modules/runtime/node_modules/nested': { version: '2.0.0', integrity: 'sha512-nested' },
      'node_modules/developer': { version: '3.0.0', dev: true } };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages }));
    for (const [name, item] of Object.entries(packages)) {
      if (!name) continue;
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify({ version: item.version }));
      fs.writeFileSync(path.join(dir, name, 'index.js'), 'original');
    }
    const dependencyLocks = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];
    const packager = await import('../node_modules/@electron/packager/dist/copy-filter.js');
    const ignored = packager.populateIgnoredPaths({}).ignore;
    for (const name of dependencyLocks) {
      const relative = '/node_modules/runtime/' + name;
      assert.ok(ignored.some(pattern => new RegExp(pattern).test(relative)), 'metadata exclusion matches the installed packager');
      fs.writeFileSync(path.join(dir, relative), 'unused dependency installation metadata');
    }
    const first = productionFingerprint(dir);
    for (const name of dependencyLocks) assert.ok(!first.productionFiles['node_modules/runtime/' + name]);
    assert.ok(first.productionFiles['node_modules/runtime/package.json']);
    fs.writeFileSync(path.join(dir, 'node_modules/runtime/yarn.lock'), 'metadata-only change');
    assert.strictEqual(productionFingerprint(dir).productionSha256, first.productionSha256);
    assert.deepStrictEqual(Object.keys(first.productionDependencies), ['node_modules/runtime', 'node_modules/runtime/node_modules/nested']);
    assert.ok(!Object.keys(first.productionFiles).some((name) => name.includes('developer')));
    fs.writeFileSync(path.join(dir, 'node_modules/developer/index.js'), 'development change');
    assert.strictEqual(productionFingerprint(dir).productionSha256, first.productionSha256);
    fs.writeFileSync(path.join(dir, 'node_modules/runtime/node_modules/nested/index.js'), 'runtime change');
    assert.notStrictEqual(productionFingerprint(dir).productionSha256, first.productionSha256);
    fs.writeFileSync(path.join(dir, 'node_modules/runtime/package.json'), '{"version":"9.0.0"}');
    assert.throws(() => productionFingerprint(dir), /version mismatch/);
    fs.unlinkSync(path.join(dir, 'node_modules/runtime/package.json'));
    assert.throws(() => productionFingerprint(dir), /Missing production dependency/);
  }));

  await check('发布归档：Pi 入口与依赖逐字节校验，拒绝漏包、篡改、开发包和本地凭据', async () => {
    const pkg = { name: 'openbot', version: '0.0.3', main: 'main.js', dependencies: {
      '@earendil-works/pi-agent-core': '1.3.0', '@earendil-works/pi-ai': '1.3.0' } };
    const files = { 'package.json': JSON.stringify(pkg), 'THIRD_PARTY_LICENSES.txt': 'retained upstream notice' };
    const lock = { packages: {} }, productionDependencies = {}, productionFiles = {};
    for (const name of Object.keys(pkg.dependencies)) {
      const base = 'node_modules/' + name;
      lock.packages[base] = { version: '1.3.0', integrity: 'sha512-fixture' };
      productionDependencies[base] = { ...lock.packages[base] };
      files[base + '/package.json'] = JSON.stringify({ name, version: '1.3.0' });
      files[base + '/dist/index.js'] = 'export const runtime = true;';
    }
    for (const [name, bytes] of Object.entries(files)) if (name.startsWith('node_modules/')) productionFiles[name] = hash(bytes);
    const build = { sourceSha256: 'source-fixture', files: { 'THIRD_PARTY_LICENSES.txt': hash(files['THIRD_PARTY_LICENSES.txt']) },
      productionDependencies, productionFiles, productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) };
    files['build-info.json'] = JSON.stringify(build);
    const asar = { extractFile: (_archive, name) => {
      if (!(name in files)) throw new Error('Missing archive file: ' + name);
      return Buffer.from(files[name]);
    }, listPackage: () => Object.keys(files).map((name) => '/' + name) };
    assert.strictEqual(verifyPackagedApp(asar, 'fixture', build, pkg, lock).dependencyCount, 2);
    await temporary(async dir => {
      const archive = path.join(dir, 'app.asar'), helper = 'native/browser-ocr', source = helper + '.swift';
      files[source] = 'reviewed Swift source'; files[helper] = 'native executable';
      build.files[source] = hash(files[source]); build.nativeHelpers = { [helper]: hash(files[helper]) };
      files['build-info.json'] = JSON.stringify(build);
      fs.mkdirSync(path.join(archive + '.unpacked', 'native'), { recursive: true });
      const physical = path.join(archive + '.unpacked', helper);
      fs.writeFileSync(physical, files[helper], { mode: 0o755 });
      let unpacked = true; asar.statFile = () => ({ unpacked });
      assert.strictEqual(verifyPackagedApp(asar, archive, build, pkg, lock).dependencyCount, 2);
      unpacked = false;
      assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /OCR helper/);
      unpacked = true; files[helper] = 'tampered';
      assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /OCR helper/);
      files[helper] = 'native executable'; fs.chmodSync(physical, 0o644);
      assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /EACCES/);
      delete build.nativeHelpers;
      files['build-info.json'] = JSON.stringify(build);
      assert.throws(() => verifyPackagedApp(asar, archive, build, pkg, lock), /OCR helper/);
      delete build.files[source]; delete files[source]; delete files[helper]; delete asar.statFile;
      files['build-info.json'] = JSON.stringify(build);
    });
    build.uiBaseline = { id: 'approved-native-fixture' };
    files['build-info.json'] = JSON.stringify(build);
    assert.strictEqual(verifyPackagedApp(asar, 'fixture', build, pkg, lock).dependencyCount, 2);
    files['build-info.json'] = JSON.stringify({ ...build, uiBaseline: { id: 'older-ui-fixture' } });
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /UI baseline record/);
    files['build-info.json'] = JSON.stringify({ ...build, uiBaseline: undefined });
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /UI baseline record/);
    delete build.uiBaseline;
    files['build-info.json'] = JSON.stringify(build);
    const entry = 'node_modules/@earendil-works/pi-ai/dist/index.js', original = files[entry];
    delete files[entry];
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /Missing archive file/);
    files[entry] = 'tampered runtime';
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /dependency digest mismatch/);
    files[entry] = original;
    files['node_modules/electron/package.json'] = '{"version":"44.0.0"}';
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /Unexpected dependency/);
    delete files['node_modules/electron/package.json'];
    files['.env'] = 'API_KEY=must-not-be-packaged';
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /credentials or user data/);
    delete files['.env'];
    files['THIRD_PARTY_LICENSES.txt'] = 'removed attribution';
    assert.throws(() => verifyPackagedApp(asar, 'fixture', build, pkg, lock), /source digest mismatch/);
  });

  await check('原子存储：新文件、覆盖文件及备份均为 0600，成功后无临时文件', async () => temporary(async (dir) => {
    const file = path.join(dir, 'nested', 'state.json');
    writeJson(file, { generation: 1 });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    writeJson(file, { generation: 2 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { generation: 2 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), { generation: 1 });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(file + '.bak').mode & 0o777, 0o600);
    assert.ok(!fs.readdirSync(path.dirname(file)).some((p) => p.endsWith('.tmp')));
  }));

  await check('损坏恢复：使用有效备份，保留损坏原文且不破坏备份', async () => temporary(async (dir) => {
    const file = path.join(dir, 'state.json');
    writeJson(file, { bots: [{ id: 'original' }] });
    writeJson(file, { bots: [{ id: 'latest' }] });
    const corrupt = '{ incomplete json';
    fs.writeFileSync(file, corrupt);
    const recovered = readJson(file, { bots: [] }, (v) => Array.isArray(v.bots));
    assert.strictEqual(recovered.value.bots[0].id, 'original');
    assert.ok(recovered.warning.includes('备份'));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), corrupt);
    writeJson(file, { bots: [{ id: 'repaired' }] });
    const preserved = fs.readdirSync(dir).find((p) => p.startsWith('state.json.corrupt-'));
    assert.ok(preserved, '损坏原文应保留为恢复文件');
    assert.strictEqual(fs.readFileSync(path.join(dir, preserved), 'utf8'), corrupt);
    assert.strictEqual(fs.statSync(path.join(dir, preserved)).mode & 0o777, 0o600);
    assert.strictEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')).bots[0].id, 'original');
  }));

  await check('损坏恢复：主文件与备份都不符合结构时返回安全默认并提示', async () => temporary(async (dir) => {
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, JSON.stringify({ wrong: true }));
    fs.writeFileSync(file + '.bak', 'broken');
    const fallback = { bots: [] };
    const r = readJson(file, fallback, (v) => Array.isArray(v.bots));
    assert.deepStrictEqual(r.value, fallback);
    assert.ok(r.warning.includes('保留'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { wrong: true });
  }));

  await check('原子存储：写入失败抛错、清理临时文件并保留原目标', async () => temporary(async (dir) => {
    const file = path.join(dir, 'state.json');
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'keep'), 'untouched');
    assert.throws(() => writeJson(file, { value: 'must fail' }));
    assert.strictEqual(fs.readFileSync(path.join(file, 'keep'), 'utf8'), 'untouched');
    assert.ok(!fs.readdirSync(dir).some((p) => p.endsWith('.tmp')));
  }));

  await check('配置：保存失败报告失败，内存配置回滚且现有 Key 不丢失', async () => temporary(async (dir) => {
    const config = new Config(dir);
    assert.strictEqual(config.set({ apiKey: 'release-old-key', baseUrl: 'http://127.0.0.1:8765/v1' }).ok, true);
    collideWithDirectory(config.file);
    const r = config.set({ apiKey: 'release-new-key', baseUrl: 'http://127.0.0.1:8766/v1' });
    assert.strictEqual(r.ok, false);
    assert.ok(r.message.includes('保存失败'));
    assert.strictEqual(config.effective().apiKey, 'release-old-key');
    assert.strictEqual(config.effective().baseUrl, 'http://127.0.0.1:8765/v1');
  }));

  await check('凭据：保存/移除失败均回滚，凭据不会假装保存成功', async () => temporary(async (dir) => {
    const secrets = new Secrets(dir);
    assert.strictEqual(secrets.set('bot_safe', 'telegram', 'local-fixture-token'), true);
    collideWithDirectory(secrets.file);
    assert.strictEqual(secrets.set('bot_safe', 'telegram', 'replacement-token'), false);
    assert.strictEqual(secrets.get('bot_safe', 'telegram'), 'local-fixture-token');
    assert.strictEqual(secrets.remove('bot_safe', 'telegram'), false);
    assert.strictEqual(secrets.get('bot_safe', 'telegram'), 'local-fixture-token');
  }));

  await check('节点凭据：测试新 origin 不发送旧令牌，同 origin 保留，显式新令牌优先', async () => temporary(async (dir) => {
    const config = new Config(dir);
    assert.strictEqual(config.setNode({ url: 'https://old.example/openbot', token: 'private-old-token' }).ok, true);
    assert.strictEqual(config.nodeConfig({ url: 'https://new.example', token: '' }).token, '');
    assert.strictEqual(config.nodeConfig({ url: 'http://old.example/openbot' }).token, '');
    assert.strictEqual(config.nodeConfig({ url: 'https://old.example:8443' }).token, '');
    assert.strictEqual(config.nodeConfig({ url: 'https://old.example/another', token: '' }).token, 'private-old-token');
    assert.strictEqual(config.nodeConfig({ url: 'https://new.example', token: 'new-token' }).token, 'new-token');
    assert.strictEqual(config.nodeConfig().token, 'private-old-token');
    assert.ok(!JSON.stringify(config.nodeView()).includes('private-old-token'));
  }));

  await check('节点凭据：更换/清空 origin 清除旧令牌，失败回滚不丢失旧配置', async () => temporary(async (dir) => {
    const config = new Config(dir);
    config.setNode({ url: 'https://old.example', token: 'old-node-token' });
    assert.strictEqual(config.setNode({ url: 'https://new.example', token: '' }).hasToken, false);
    config.setNode({ url: 'https://new.example', token: 'new-node-token' });
    assert.strictEqual(config.setNode({ url: '' }).hasToken, false);
    config.setNode({ url: 'https://old.example', token: 'old-node-token' });
    collideWithDirectory(config.file);
    assert.strictEqual(config.setNode({ url: 'https://new.example' }).ok, false);
    assert.strictEqual(config.nodeConfig().token, 'old-node-token');
    assert.strictEqual(config.nodeConfig().url, 'https://old.example');
    assert.strictEqual(config.setNode({ url: 'https://new.example?token=bad' }).ok, false);
  }));

  await check('机器人存储：保存失败明确返回 false，不声称写入成功', async () => temporary(async (dir) => {
    const store = new Store(dir);
    assert.strictEqual(store.save({ bots: [{ id: 'bot_safe' }] }).ok, true);
    collideWithDirectory(store.file);
    const r = store.save({ bots: [{ id: 'bot_other' }] });
    assert.strictEqual(r.ok, false);
    assert.ok(r.message);
  }));

  await check('机器人 ID：拒绝目录穿越、绝对路径、保留对象键及重复 ID', async () => temporary(async (dir) => {
    const store = new Store(dir);
    for (const id of ['../escape', '..', '/tmp/escape', 'a/b', 'a\\b', '', '__proto__', 'constructor', 'prototype', 'x'.repeat(81)]) {
      assert.strictEqual(validBotId(id), false, id);
      assert.strictEqual(store.save({ bots: [{ id }] }).ok, false, id);
      assert.throws(() => store.ensureWork(id), /ID/, id);
    }
    assert.strictEqual(store.save({ bots: [{ id: 'bot_safe' }, { id: 'bot_safe' }] }).ok, false);
    assert.strictEqual(validBotId('bot_Safe-123'), true);
    assert.ok(!fs.existsSync(path.join(dir, 'bots.json')));
  }));

  await check('文件空间：拒绝目录和文件符号链接，外部内容保持原样', async () => temporary(async (dir) => {
    const store = new Store(path.join(dir, 'data'));
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
    fs.mkdirSync(store.spacesDir, { recursive: true });
    fs.symlinkSync(outside, path.join(store.spacesDir, 'bot_link'));
    assert.throws(() => store.ensureWork('bot_link'), /符号链接/);
    const files = store.ensureSpace('bot_safe');
    fs.symlinkSync(path.join(outside, 'private.txt'), path.join(files, 'link.txt'));
    assert.strictEqual(store.readFile('bot_safe', 'link.txt'), '');
    assert.strictEqual(store.writeFile('bot_safe', 'link.txt', 'must not overwrite').ok, false);
    assert.strictEqual(fs.readFileSync(path.join(outside, 'private.txt'), 'utf8'), 'private');
  }));

  await check('文件空间：悬空符号链接也必须拒绝，不能创建空间外文件', async () => temporary(async (dir) => {
    const store = new Store(path.join(dir, 'data'));
    const files = store.ensureSpace('bot_safe');
    const outsideFile = path.join(dir, 'never-created.txt');
    fs.symlinkSync(outsideFile, path.join(files, 'dangling.txt'));
    assert.strictEqual(store.writeFile('bot_safe', 'dangling.txt', 'escaped').ok, false);
    assert.strictEqual(fs.existsSync(outsideFile), false);
    fs.symlinkSync(path.join(dir, 'missing-work'), path.join(store.spacesDir, 'bot_safe', 'work'));
    assert.throws(() => store.ensureWork('bot_safe'), /符号链接/);
  }));

  await check('迁移：复制完整旧数据、工作空间和分区，原目录字节不变', async () => temporary(async (dir) => {
    const legacy = path.join(dir, 'grok-bot-desktop');
    fs.mkdirSync(path.join(legacy, 'spaces', 'bot_old', 'files'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'Partitions', 'bot_old'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'vault', 'files'), { recursive: true });
    fs.mkdirSync(path.join(legacy, 'exports'), { recursive: true });
    for (const file of ['bots.json', 'config.json', 'secrets.json', 'channels.json', 'tasks.json', 'agent-sessions.json']) {
      fs.writeFileSync(path.join(legacy, file), JSON.stringify({ source: file }));
    }
    fs.writeFileSync(path.join(legacy, 'spaces', 'bot_old', 'files', 'note.txt'), 'retained file');
    fs.writeFileSync(path.join(legacy, 'Partitions', 'bot_old', 'Cookies'), 'retained partition');
    fs.writeFileSync(path.join(legacy, 'vault', 'files', 'shared.txt'), 'retained shared file');
    fs.writeFileSync(path.join(legacy, 'exports', 'fleet.json'), '{"retained":true}');
    const selected = selectDataDirectory(dir, {});
    assert.strictEqual(selected.dir, path.join(dir, 'openbot'));
    assert.strictEqual(selected.warning, '');
    for (const file of ['bots.json', 'config.json', 'secrets.json', 'channels.json', 'tasks.json', 'agent-sessions.json', 'spaces/bot_old/files/note.txt', 'Partitions/bot_old/Cookies', 'vault/files/shared.txt', 'exports/fleet.json']) {
      assert.deepStrictEqual(fs.readFileSync(path.join(selected.dir, file)), fs.readFileSync(path.join(legacy, file)), file);
      assert.strictEqual(fs.statSync(path.join(selected.dir, file)).mode & 0o777, 0o600, file);
    }
  }));

  await check('迁移：已存在的 OpenBot 目录优先，绝不覆盖新数据', async () => temporary(async (dir) => {
    for (const name of ['openbot', 'grok-bot-desktop']) fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'openbot', 'bots.json'), 'new data');
    fs.writeFileSync(path.join(dir, 'grok-bot-desktop', 'bots.json'), 'legacy data');
    const selected = selectDataDirectory(dir, {});
    assert.strictEqual(selected.dir, path.join(dir, 'openbot'));
    assert.strictEqual(fs.readFileSync(path.join(selected.dir, 'bots.json'), 'utf8'), 'new data');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'grok-bot-desktop', 'bots.json'), 'utf8'), 'legacy data');
  }));

  await check('迁移：遇符号链接失败时回退旧目录，原数据与部分迁移保留', async () => temporary(async (dir) => {
    const legacy = path.join(dir, 'grok-bot-desktop');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'bots.json'), 'original bots');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep'), 'private outside');
    fs.symlinkSync(outside, path.join(legacy, 'spaces'));
    const selected = selectDataDirectory(dir, {});
    assert.strictEqual(selected.dir, legacy);
    assert.ok(selected.warning.includes('迁移未完成'));
    assert.ok(selected.warning.includes('符号链接'));
    assert.strictEqual(fs.readFileSync(path.join(legacy, 'bots.json'), 'utf8'), 'original bots');
    assert.strictEqual(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'private outside');
    assert.ok(!fs.existsSync(path.join(dir, 'openbot')));
    const partial = fs.readdirSync(dir).find((p) => p.startsWith('openbot.migration-'));
    assert.ok(partial);
    assert.ok(!fs.existsSync(path.join(dir, partial, 'spaces')));
  }));

  await check('迁移：显式数据目录优先，兼容旧环境变量且不触及其它目录', async () => temporary(async (dir) => {
    const override = path.join(dir, 'custom-openbot');
    const old = path.join(dir, 'custom-legacy');
    assert.strictEqual(selectDataDirectory(dir, { OPENBOT_USERDATA: override, GROKBOT_USERDATA: old }).dir, override);
    assert.strictEqual(selectDataDirectory(dir, { GROKBOT_USERDATA: old }).dir, old);
    assert.strictEqual(fs.existsSync(override), false);
    assert.strictEqual(fs.existsSync(old), false);
    assert.strictEqual(selectDataDirectory(dir, {}).dir, path.join(dir, 'openbot'));
  }));

  await check('状态合并：陈旧界面保存保留任务消息、产物与记忆，不复活已删除机器人', async () => {
    const incoming = { activeId: 'bot_keep', bots: [{ id: 'bot_keep', name: '用户改名', messages: [{ id: 'm_ui', text: '界面消息' }], files: [{ id: 'f_ui' }], memory: { profile: '新画像', journal: [{ ts: 1, text: '界面记录' }] } }] };
    const current = { bots: [{ id: 'bot_keep', name: '旧名字', messages: [{ id: 'm_old', kind: 'chat' }, { id: 'm_task', kind: 'task', text: '任务结果' }], files: [{ id: 'f_old' }, { id: 'f_task_t1', name: 'result.md' }], memory: { journal: [{ ts: 2, text: '完成结果', taskId: 't1' }] } }, { id: 'bot_deleted', messages: [{ id: 'deleted_task', kind: 'task' }] }] };
    const merged = mergeTaskResults(incoming, current);
    assert.strictEqual(merged.bots.length, 1);
    assert.strictEqual(merged.bots[0].name, '用户改名');
    assert.strictEqual(merged.bots[0].memory.profile, '新画像');
    assert.deepStrictEqual(merged.bots[0].messages.map((m) => m.id), ['m_ui', 'm_task']);
    assert.deepStrictEqual(merged.bots[0].files.map((f) => f.id), ['f_ui', 'f_task_t1']);
    assert.deepStrictEqual(merged.bots[0].memory.journal.map((j) => j.text), ['界面记录', '完成结果']);
    assert.strictEqual(incoming.bots[0].messages.length, 1, '不能改变传入快照');
    const twice = mergeTaskResults(merged, current);
    assert.deepStrictEqual(twice, merged, '连续合并不重复添加');
  });

  await check('任务取消：运行器释放前占用同一空间，释放后队列继续且终态只通知一次', async () => {
    const gates = { A: deferred(), B: deferred() }, started = [], final = [], signals = {};
    const board = new TaskBoard({ limits: { parallel: 1 }, runner: (t, ctx) => { started.push(t.title); signals[t.title] = ctx.signal; return gates[t.title].promise; }, notify: (t, e) => { if (e && e.final) final.push({ id: t.id, status: t.status }); } });
    const a = newTask({ botId: 'bot_1', title: 'A', createdAt: 1 });
    const b = newTask({ botId: 'bot_1', title: 'B', createdAt: 2 });
    board.enqueue(a); board.enqueue(b);
    await waitFor(() => started.length === 1, 'A 开始');
    assert.strictEqual(board.cancel(a.id).ok, true);
    assert.strictEqual(signals.A.aborted, true);
    await tick(30);
    assert.deepStrictEqual(started, ['A']);
    assert.strictEqual(board.get(b.id).status, 'queued');
    gates.A.reject(new Error('canceled process exited'));
    await waitFor(() => started.length === 2, '释放后 B 开始');
    assert.strictEqual(board.get(a.id).status, 'canceled');
    gates.B.resolve({ text: 'B 完成' });
    await waitFor(() => board.get(b.id).status === 'done', 'B 完成');
    assert.deepStrictEqual(final, [{ id: a.id, status: 'canceled' }, { id: b.id, status: 'done' }]);
  });

  await check('任务并发：取消未退出的运行器仍计入全局上限', async () => {
    const gates = { A: deferred(), B: deferred(), C: deferred() }, started = [];
    const board = new TaskBoard({ limits: { parallel: 2 }, runner: (t) => { started.push(t.title); return gates[t.title].promise; } });
    const tasks = ['A', 'B', 'C'].map((title, i) => newTask({ botId: 'bot_' + i, title, createdAt: i + 1 }));
    tasks.forEach((t) => board.enqueue(t));
    await waitFor(() => started.length === 2, '前两个执行');
    board.cancel(tasks[0].id);
    board.pump();
    await tick(25);
    assert.deepStrictEqual(started, ['A', 'B']);
    assert.strictEqual(board.live.size, 2);
    gates.A.resolve({ text: '迟到的 A 结果' });
    await waitFor(() => started.length === 3, '空出名额后 C 执行');
    assert.strictEqual(board.live.size, 2);
    gates.B.resolve({ text: 'B 完成' }); gates.C.resolve({ text: 'C 完成' });
    await waitFor(() => board.live.size === 0, '所有运行器释放');
    assert.strictEqual(board.get(tasks[0].id).status, 'canceled');
  });

  await check('任务入队：持久化抛错或返回失败时回滚队列，不启动运行器', async () => {
    for (const fail of [() => { throw new Error('disk full'); }, () => false, () => ({ ok: false, message: 'disk full' })]) {
      let calls = 0;
      const board = new TaskBoard({ persist: fail, runner: async () => { calls++; return { text: 'should not run' }; } });
      const task = newTask({ botId: 'bot_safe', title: 'not persisted' });
      assert.throws(() => board.enqueue(task), /保存|disk|persist/i);
      await tick();
      assert.strictEqual(calls, 0);
      assert.strictEqual(board.get(task.id), null);
      assert.strictEqual(board.live.size, 0);
    }
  });

  await check('任务启动：running 状态保存失败不得启动运行器，终态只通知一次', async () => {
    let writes = 0, calls = 0;
    const final = [];
    const board = new TaskBoard({ persist: () => ++writes === 1 ? true : false, runner: async () => { calls++; return { text: 'should not run' }; }, notify: (t, e) => { if (e && e.final) final.push(t); } });
    const task = newTask({ botId: 'bot_safe', title: 'running save fails' });
    board.enqueue(task);
    await tick(20);
    assert.strictEqual(calls, 0);
    assert.strictEqual(board.get(task.id).status, 'failed');
    assert.ok(board.get(task.id).error.includes('未启动'));
    assert.strictEqual(board.live.size, 0);
    assert.strictEqual(final.length, 1);
  });

  await check('任务结果：记录保存失败单独标记待保存，保留真实执行结论与输出', async () => {
    let writes = 0;
    const final = [];
    const board = new TaskBoard({ persist: () => ++writes <= 2, runner: async () => ({ text: '可恢复的任务输出' }), notify: (t, e) => { if (e && e.final) final.push(t); } });
    const task = newTask({ botId: 'bot_safe', title: 'result save fails' });
    board.enqueue(task);
    await waitFor(() => final.length > 0, '结果保存失败通知');
    assert.strictEqual(board.get(task.id).status, 'done');
    assert.strictEqual(final[0].status, 'done');
    assert.strictEqual(final[0].resultPending, true);
    assert.ok(final[0].resultError.includes('任务记录保存失败'));
    assert.strictEqual(board.get(task.id).error, '');
    assert.strictEqual(board.get(task.id).output, '可恢复的任务输出');
    assert.strictEqual(final.length, 1);
  });

  return results;
}

module.exports = { run };
