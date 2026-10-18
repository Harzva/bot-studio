/**
 * 只读核对（ScreenManager.inspect）测试。
 *
 * 这块是「这单成没成」的证据来源，所以盯三件事：
 *   1. 真的把地址/标题/文字/元素状态读回来了，选择器按约定收敛；
 *   2. 读不到就说读不到（后端不支持 / 脚本报错 / 页面没内容），不返回空证据冒充「没有」；
 *   3. 只读就是只读：不截图、不动输入版本、不发输入。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScreenManager } = require('../src/screen');

function fakeImage(opts) {
  const o = opts || {};
  const w = o.width || 1280;
  const h = o.height || 820;
  return {
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    toPNG: () => Buffer.from('PNGDATA'),
    resize: () => fakeImage({ width: 900, height: 576 })
  };
}

function sessionStub() {
  return {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
    on() {}, removeListener() {}
  };
}

/** 假窗口：executeJavaScript 返回给定的页面快照，并记下被注入的脚本 */
function fakeWindow(opts) {
  const o = opts || {};
  const state = { url: o.url || 'https://shop.test/cart', title: o.title || '购物车', scripts: [] };
  const wc = {
    on() {}, emit() {},
    capturePage: async () => fakeImage(),
    invalidate() {},
    sendInputEvent() {},
    insertText() {},
    getURL: () => state.url,
    getTitle: () => state.title,
    stop() {},
    setWindowOpenHandler() {},
    session: sessionStub(),
    executeJavaScript: async (script) => {
      state.scripts.push(script);
      if (o.noScript) return undefined;
      if (o.throwScript) throw new Error(o.throwScript);
      return o.page || { url: state.url, title: state.title, text: '购物车 3 件商品', truncated: false, elements: [] };
    }
  };
  return {
    state, webContents: wc,
    loadURL: async (url) => { state.url = url; return {}; },
    isDestroyed: () => false, on() {}, show() {}, hide() {}, isVisible: () => false, destroy() {}
  };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' → ' + (e && e.message)); }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-inspect-'));

  await check('核对：读回地址、标题、可见文字', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i1', 'https://shop.test/cart');
    const page = await mgr.inspect('bot_i1', { actor: 'agent' });
    assert.strictEqual(page.ok, true, page.message);
    assert.strictEqual(page.title, '购物车');
    assert.strictEqual(page.text, '购物车 3 件商品');
    assert.strictEqual(page.truncated, false);
    assert.deepStrictEqual(page.elements, []);
    mgr.closeAll();
  });

  await check('核对：选择器去重、跳过空与超长、最多 6 个，并按 JSON 传参', async () => {
    const win = fakeWindow({ page: { url: 'https://shop.test/cart', title: '购物车', text: '', truncated: false, elements: [] } });
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i2', 'https://shop.test/cart');
    await mgr.inspect('bot_i2', { actor: 'agent', selectors: ['#a', '#a', '', '   ', 'x'.repeat(300), '#b', '#c', '#d', '#e', '#f', '#g'] });
    const script = win.state.scripts.at(-1);
    assert.ok(script, '应该真的注入了脚本');
    const args = JSON.parse(script.slice(script.indexOf(')(', script.indexOf('function')) + 2, script.lastIndexOf(')')));
    assert.deepStrictEqual(args.selectors, ['#a', '#b', '#c', '#d', '#e', '#f'], '去重 + 跳过无效 + 截到 6 个');
    assert.strictEqual(args.maxText, 20000);
    mgr.closeAll();
  });

  await check('核对：选择器里带引号也只是一段字符串，不会拼坏脚本', async () => {
    const evil = '"); throw new Error("注入"); //';
    const win = fakeWindow({ page: { url: 'https://shop.test/', title: 'x', text: '', truncated: false, elements: [{ selector: evil, exists: true, visible: true, text: 'ok' }] } });
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i3', 'https://shop.test/');
    const page = await mgr.inspect('bot_i3', { actor: 'agent', selectors: [evil] });
    assert.strictEqual(page.ok, true);
    const script = win.state.scripts.at(-1);
    assert.doesNotThrow(() => new Function('return ' + script), '注入的脚本本身必须是合法 JS');
    assert.ok(!script.includes('throw new Error("注入"); //') || script.includes(JSON.stringify(evil)), '只出现在 JSON 字符串里');
    assert.deepStrictEqual(page.elements[0].selector, evil);
    mgr.closeAll();
  });

  await check('核对：text 关掉就不返回整页文字（只查元素时不多读）', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i4', 'https://shop.test/cart');
    const page = await mgr.inspect('bot_i4', { actor: 'agent', text: false });
    assert.strictEqual(page.ok, true);
    assert.strictEqual(page.text, undefined);
    mgr.closeAll();
  });

  await check('核对：后端读不了页面就明说（不返回空文字冒充空白页）', async () => {
    const win = fakeWindow({ noScript: true });
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i5', 'https://shop.test/cart');
    const page = await mgr.inspect('bot_i5', { actor: 'agent' });
    assert.strictEqual(page.ok, false);
    assert.strictEqual(page.code, 'INSPECT_FAILED');
    assert.ok(page.message.includes('没有可读内容'), '要区分「页面还没渲染出来」和「页面上没有这句话」');
    mgr.closeAll();
  });

  await check('核对：脚本在页面上报错时带原因，不吞掉', async () => {
    const win = fakeWindow({ throwScript: '页面已卸载' });
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i6', 'https://shop.test/cart');
    const page = await mgr.inspect('bot_i6', { actor: 'agent' });
    assert.strictEqual(page.ok, false);
    assert.strictEqual(page.code, 'INSPECT_FAILED');
    assert.ok(page.message.includes('页面已卸载'));
    mgr.closeAll();
  });

  await check('核对：屏幕没开就不假装读过', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    const page = await mgr.inspect('bot_i7', { actor: 'agent' });
    assert.strictEqual(page.ok, false);
    assert.strictEqual(page.code, 'SCREEN_NOT_RUNNING');
    assert.strictEqual((await mgr.inspect('BAD ID', { actor: 'agent' })).code, 'BAD_BOT_ID');
  });

  await check('核对：只读不动输入版本，也不产生截图', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i8', 'https://shop.test/cart');
    await mgr.capture('bot_i8');
    const before = mgr.status('bot_i8');
    await mgr.inspect('bot_i8', { actor: 'agent', selectors: ['#a'] });
    const after = mgr.status('bot_i8');
    assert.strictEqual(after.inputRevision, before.inputRevision, '核对不能改变输入版本');
    assert.strictEqual(after.shots, before.shots, '核对不该多拍一张');
    assert.strictEqual(after.generation, before.generation);
    mgr.closeAll();
  });

  await check('核对：人接管屏幕时不给读（控制权不在 agent 手上）', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_i9', 'https://shop.test/cart');
    assert.ok(mgr.control('bot_i9', 'takeover', { create: true }).ok);
    const page = await mgr.inspect('bot_i9', { actor: 'agent' });
    assert.strictEqual(page.ok, false);
    assert.strictEqual(page.code, 'SCREEN_TAKEN_OVER');
    mgr.closeAll();
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => {
    console.log(r.join('\n'));
    const fails = r.filter((x) => x.startsWith('FAIL'));
    console.log('\n' + (r.length - fails.length) + '/' + r.length + ' passed');
    if (fails.length) process.exit(1);
  }).catch((e) => { console.error(e); process.exit(2); });
}
