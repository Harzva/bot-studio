'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store, safeName } = require('../src/store');
const viewer = require('../src/file-viewer');

test('sniffKind：扩展名 → 种类与 MIME', () => {
  assert.deepStrictEqual(
    viewer.sniffKind('需求.md'),
    { kind: 'markdown', ext: 'md', mime: 'text/markdown; charset=utf-8' }
  );
  assert.strictEqual(viewer.sniffKind('page.HTML').kind, 'html');
  assert.strictEqual(viewer.sniffKind('page.html').mime, 'text/html; charset=utf-8');
  assert.strictEqual(viewer.sniffKind('clip.mp4').mime, 'video/mp4');
  assert.strictEqual(viewer.sniffKind('clip.mov').mime, 'video/quicktime');
  assert.strictEqual(viewer.sniffKind('note.mp3').mime, 'audio/mpeg');
  assert.strictEqual(viewer.sniffKind('图标.SVG').mime, 'image/svg+xml');
  assert.strictEqual(viewer.sniffKind('a.pdf').mime, 'application/pdf');
  assert.strictEqual(viewer.sniffKind('main.py').kind, 'text');
  assert.strictEqual(viewer.sniffKind('main.py').mime, 'text/plain; charset=utf-8');
  assert.strictEqual(viewer.sniffKind('.gitignore').kind, 'text');
  assert.strictEqual(viewer.sniffKind('.env').kind, 'text');
  assert.strictEqual(viewer.sniffKind('virus.exe').kind, 'unknown');
  assert.strictEqual(viewer.sniffKind('virus.exe').mime, 'application/octet-stream');
  assert.strictEqual(viewer.sniffKind('无扩展名').kind, 'unknown');
});

test('importKindForFile：space:import 三分类', () => {
  assert.strictEqual(viewer.importKindForFile('a.md'), 'text');
  assert.strictEqual(viewer.importKindForFile('a.ts'), 'text');
  assert.strictEqual(viewer.importKindForFile('a.mp4'), 'media');
  assert.strictEqual(viewer.importKindForFile('a.jpg'), 'media');
  assert.strictEqual(viewer.importKindForFile('a.pdf'), 'media');
  assert.strictEqual(viewer.importKindForFile('a.exe'), 'rejected');
  assert.strictEqual(viewer.importKindForFile('a.sh'), 'rejected');
});

test('令牌表：签发/解析/吊销与上限', () => {
  const tokens = viewer.createTokenStore();
  const a = tokens.issue({ filePath: '/tmp/a' });
  const b = tokens.issue({ filePath: '/tmp/b' });
  assert.notStrictEqual(a, b);
  assert.strictEqual(tokens.resolve(a).filePath, '/tmp/a');
  assert.strictEqual(tokens.resolve(b).filePath, '/tmp/b');
  tokens.revokeAll();
  assert.strictEqual(tokens.resolve(a), null);
  for (let i = 0; i < 20; i++) tokens.issue({ filePath: '/tmp/x' });
  assert.ok(tokens.size <= 8, '令牌表应有上限');
});

test('令牌解析：形状不对的一律 null', () => {
  const tokens = viewer.createTokenStore();
  assert.strictEqual(tokens.resolve('../etc/passwd'), null);
  assert.strictEqual(tokens.resolve(''), null);
  assert.strictEqual(tokens.resolve(null), null);
  assert.strictEqual(tokens.resolve('a'.repeat(200)), null);
});

test('协议 URL：构造与反解，大小写保真', () => {
  const tokens = viewer.createTokenStore();
  const token = tokens.issue({ filePath: '/tmp/视频.mp4' });
  const url = viewer.buildViewUrl(token, '视频.mp4');
  assert.ok(url.startsWith('openbot-view://view/'), url);
  const parsed = viewer.parseViewUrl(url);
  assert.ok(parsed);
  assert.strictEqual(parsed.token, token);
  assert.strictEqual(parsed.name, '视频.mp4');
  // 大写令牌走完整 roundtrip，不能被任何大小写折叠吃掉
  const upper = 'ABCDEFGHijklmnopNOPQRSTuvwxYZ0123';
  assert.strictEqual(viewer.parseViewUrl(viewer.buildViewUrl(upper, 'x.txt')).token, upper);
});

test('协议 URL：垃圾输入返回 null', () => {
  assert.strictEqual(viewer.parseViewUrl(''), null);
  assert.strictEqual(viewer.parseViewUrl('not a url'), null);
  assert.strictEqual(viewer.parseViewUrl('https://view/abc/def'), null);
  assert.strictEqual(viewer.parseViewUrl('openbot-view://view/short/def'), null);
  assert.strictEqual(viewer.parseViewUrl('openbot-view://view/' + 'a'.repeat(200) + '/def'), null);
  assert.strictEqual(viewer.parseViewUrl('openbot-view://other/' + 'a'.repeat(24) + '/def'), null);
});

test('resolveSpaceFile：空间内文件可解析，越界与缺失被拒', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-'));
  try {
    const store = new Store(dir);
    const written = store.writeFile('bot_a', '报告.md', '# 你好');
    assert.ok(written.ok, written.message);
    const resolved = viewer.resolveSpaceFile(store, 'bot_a', '报告.md');
    assert.strictEqual(resolved.name, '报告.md');
    assert.strictEqual(resolved.kind, 'markdown');
    assert.ok(resolved.size > 0);
    assert.ok(resolved.filePath.startsWith(store.spaceDir('bot_a') + path.sep));

    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', '不存在.md'), /ENOENT/);
    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', ''), /文件名无效/);
    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', '.'), /文件名无效/);
    // safeName 归一后落到不存在文件 → ENOENT，而不是逃出空间
    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', '../../bots.json'), /ENOENT|无效/);
    assert.throws(() => viewer.resolveSpaceFile(store, '../bad', 'a.md'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSpaceFile：拒绝目录与符号链接逃逸', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-'));
  try {
    const store = new Store(dir);
    store.ensureSpace('bot_a');
    fs.mkdirSync(path.join(store.spaceDir('bot_a'), '子目录'));
    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', '子目录'), /不是普通文件/);
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(store.spaceDir('bot_a'), '链接.md'));
    assert.throws(() => viewer.resolveSpaceFile(store, 'bot_a', safeName('链接.md')), /符号链接|ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openSpaceFile：签发后替换文件或父目录为符号链接，读取前再次拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-swap-'));
  try {
    const store = new Store(dir);
    store.writeFile('bot_a', '笔记.txt', 'owned original');
    const issued = viewer.resolveSpaceFile(store, 'bot_a', '笔记.txt');
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'outside fixture must not be served');
    fs.unlinkSync(issued.filePath);
    fs.symlinkSync(outside, issued.filePath);
    assert.throws(() => viewer.openSpaceFile(store, issued.botId, issued.name), /符号链接/);

    const files = store.spaceDir('bot_a');
    fs.unlinkSync(issued.filePath);
    fs.renameSync(files, files + '-original');
    const remote = path.join(dir, 'outside-files');
    fs.mkdirSync(remote);
    fs.writeFileSync(path.join(remote, '笔记.txt'), 'outside directory fixture');
    fs.symlinkSync(remote, files);
    assert.throws(() => viewer.openSpaceFile(store, issued.botId, issued.name), /符号链接/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openSpaceFile：流使用已校验描述符，不因随后换路径而改读另一文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-fd-'));
  let opened;
  try {
    const store = new Store(dir);
    store.writeFile('bot_a', '笔记.txt', 'owned original');
    opened = viewer.openSpaceFile(store, 'bot_a', '笔记.txt');
    assert.equal(opened.size, Buffer.byteLength('owned original'));
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'outside fixture');
    fs.unlinkSync(opened.filePath);
    fs.symlinkSync(outside, opened.filePath);
    assert.equal(fs.readFileSync(opened.fd, 'utf8'), 'owned original');
    assert.throws(() => viewer.openSpaceFile(store, 'bot_a', '笔记.txt'), /符号链接/);
  } finally {
    if (opened) fs.closeSync(opened.fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('统一令牌门面：issueViewerHandle 签发单一令牌供 openbot-view:// 与 openbot-file:// 共享并支持流式校验', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-viewer-unified-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new Store(tmpDir);
  const botId = 'bot_viewer';
  store.ensureSpace(botId);
  store.writeFile(botId, 'demo.md', '# Unified Viewer\nhello');

  const broker = viewer.createOpaqueFileBroker({
    store,
    botExists: (id) => id === botId,
  });
  const handle = viewer.issueViewerHandle(broker, {
    viewId: 'file-viewer',
    botId,
    name: 'demo.md',
    writable: true,
  });

  assert.strictEqual(broker.size(), 1);
  assert.strictEqual(broker.parseUri(handle.uri).token, viewer.parseViewUrl(handle.viewUrl).token);

  const opened = viewer.resolveViewerStream(broker, handle.viewUrl);
  try {
    assert.ok(opened && opened.fd > 0);
    assert.strictEqual(fs.readFileSync(opened.fd, 'utf8'), '# Unified Viewer\nhello');
  } finally {
    if (opened && opened.fd) fs.closeSync(opened.fd);
  }

  broker.revokeView('file-viewer');
  assert.strictEqual(viewer.resolveViewerStream(broker, handle.viewUrl), null);
});
