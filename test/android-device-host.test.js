'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAndroidDeviceHost } = require('../src/android-device-host');
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const screen = () => ({ dataUrl: 'data:image/png;base64,ZmFrZQ==', dimensions: { width: 1000, height: 1000 }, rotation: 0, foregroundPackage: 'com.sankuai.meituan', locked: false, overlay: false, elements: [
  { text: '搜索', description: '', resourceId: 'search', packageName: 'com.sankuai.meituan', className: 'android.widget.EditText', bounds: [10, 10, 300, 100], clickable: true, editable: true, enabled: true, password: false, parentIndex: null },
  { text: '浏览', description: '', resourceId: 'browse', packageName: 'com.sankuai.meituan', className: 'android.widget.TextView', bounds: [10, 200, 300, 300], clickable: true, enabled: true, password: false, parentIndex: null }
] });
async function setup(t) {
  const turns = []; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-host-')); t.after(async () => { for (const turn of turns) await turn.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let image = screen(), devices = [{ serial: 'private-serial', name: 'Phone', state: 'device' }, { serial: 'second-serial', name: 'Other', state: 'device' }];
  const actions = []; const driver = { discover: async () => devices, observe: async () => structuredClone(image), perform: async (...args) => { actions.push(args); } };
  const statePath = path.join(dir, 'state.json'), lockRoot = path.join(dir, 'locks'); const host = createAndroidDeviceHost({ statePath, lockRoot, driver });
  const list = await host.list(), id = list.devices[0].id, otherId = list.devices[1].id;
  assert.ok(!JSON.stringify(list).includes('serial'));
  const bind = (botId = 'a') => { const turn = host.bindTurn({ botId, runId: 'run-' + Math.random(), guard: () => true }); turns.push(turn); return turn; };
  await host.grant({ deviceId: id, botId: 'a', packages: ['com.sankuai.meituan'] });
  return { host, driver, statePath, lockRoot, id, otherId, actions, bind, setImage: o => { image = o; }, setDevices: d => { devices = d; } };
}
test('default deny, opaque IDs, bot scope, exact device lease and grants persist', async t => {
  const s = await setup(t); const b = s.bind('b'); assert.deepEqual(await b.invoke({ action: 'list' }), { devices: [] });
  await assert.rejects(b.invoke({ action: 'observe', deviceId: s.id }), { code: 'ANDROID_DENIED' });
  const a = s.bind(); const o = await a.invoke({ action: 'observe', deviceId: s.id }); assert.ok(o.observationId && o.elements[0].id);
  await assert.rejects(a.invoke({ action: 'observe', deviceId: s.otherId }), { code: 'ANDROID_OWNERSHIP' });
  const second = createAndroidDeviceHost({ statePath: s.statePath, lockRoot: s.lockRoot, driver: s.driver }); assert.equal((await second.list()).devices[0].grants[0].botId, 'a');
  const competing = second.bindTurn({ botId: 'a', runId: 'other-process', guard: () => true }); t.after(() => competing.close());
  await assert.rejects(competing.invoke({ action: 'observe', deviceId: s.id }), { code: 'ANDROID_BUSY' });
});
test('tap uses observed safe node; every mutation consumes observation, Unicode typing targets element', async t => {
  const s = await setup(t); const a = s.bind(); let o = await a.invoke({ action: 'observe', deviceId: s.id });
  await a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }); assert.equal(s.actions.length, 1);
  await assert.rejects(a.invoke({ action: 'back', deviceId: s.id, observationId: o.observationId }), { code: 'ANDROID_STALE' });
  o = await a.invoke({ action: 'observe', deviceId: s.id });
  await a.invoke({ action: 'type', deviceId: s.id, observationId: o.observationId, elementId: o.elements[0].id, text: '北京美食' });
  assert.equal(s.actions[1][2].text, '北京美食'); assert.equal(s.actions[1][2].elementIndex, 0);
});
test('changed digest, unknown coordinates, protected target and checkout never actuate', async t => {
  const s = await setup(t); const a = s.bind(); let o = await a.invoke({ action: 'observe', deviceId: s.id });
  const changed = screen(); changed.elements[1].text = 'changed'; s.setImage(changed);
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), { code: 'ANDROID_STALE' });
  s.setImage(screen()); o = await a.invoke({ action: 'observe', deviceId: s.id });
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, x: 800, y: 800 }), { code: 'ANDROID_UNSAFE' });
  const unsafe = screen(); unsafe.elements[1].text = '提交'; s.setImage(unsafe); o = await a.invoke({ action: 'observe', deviceId: s.id });
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), { code: 'ANDROID_UNSAFE' });
  unsafe.elements[1].text = '确认订单'; s.setImage(unsafe); o = await a.invoke({ action: 'observe', deviceId: s.id }); assert.ok(o.paused);
  await assert.rejects(a.invoke({ action: 'back', deviceId: s.id, observationId: o.observationId }), { code: 'ANDROID_UNSAFE' }); assert.equal(s.actions.length, 0);
});
test('stop during observation invalidates immediately, lock waits for physical drain, no late action', async t => {
  const s = await setup(t); const a = s.bind(); const entered = defer(), drained = defer();
  s.driver.observe = async () => { entered.resolve(); await drained.promise; return screen(); };
  const observing = a.invoke({ action: 'observe', deviceId: s.id }); await entered.promise;
  const stopped = await s.host.stop({ deviceId: s.id }); assert.equal(stopped.draining, true);
  const b = s.bind(); await assert.rejects(b.invoke({ action: 'observe', deviceId: s.id }), { code: 'ANDROID_BUSY' });
  drained.resolve(); await assert.rejects(observing, { code: 'ANDROID_STOPPED' });
  await assert.rejects(a.invoke({ action: 'home', deviceId: s.id }), { code: 'ANDROID_STOPPED' }); assert.equal(s.actions.length, 0);
  s.driver.observe = async () => screen(); await b.invoke({ action: 'observe', deviceId: s.id });
});
test('revocation at await boundary blocks next action including cross-host revision', async t => {
  const s = await setup(t); const a = s.bind(); const o = await a.invoke({ action: 'observe', deviceId: s.id });
  const second = createAndroidDeviceHost({ statePath: s.statePath, lockRoot: s.lockRoot, driver: s.driver });
  await second.grant({ deviceId: s.id, botId: 'a', enabled: false });
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[0].id }), { code: 'ANDROID_REVOKED' }); assert.equal(s.actions.length, 0);
});
test('disconnect and uncertain action never replay; operation abort fences the turn', async t => {
  const s = await setup(t); const a = s.bind(); let o = await a.invoke({ action: 'observe', deviceId: s.id });
  s.driver.perform = async (...args) => { s.actions.push(args); throw new Error('USB disconnected; action unknown'); };
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[0].id }), /disconnected/);
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[0].id }), { code: 'ANDROID_STALE' }); assert.equal(s.actions.length, 1);
  const abort = new AbortController(); abort.abort(); await assert.rejects(a.invoke({ action: 'home', deviceId: s.id }, { signal: abort.signal }), { code: 'ANDROID_STOPPED' });
});
test('lockscreen, unrelated overlay and ungranted launch pause safely', async t => {
  const s = await setup(t); const a = s.bind();
  await assert.rejects(a.invoke({ action: 'launch', deviceId: s.id, packageName: 'com.android.settings' }), { code: 'ANDROID_DENIED' });
  const locked = screen(); locked.locked = true; s.setImage(locked);
  await assert.rejects(a.invoke({ action: 'home', deviceId: s.id }), { code: 'ANDROID_PAUSED' });
  locked.locked = false; locked.overlay = true; s.setImage(locked);
  await assert.rejects(a.invoke({ action: 'launch', deviceId: s.id, packageName: 'com.sankuai.meituan' }), { code: 'ANDROID_PAUSED' }); assert.equal(s.actions.length, 0);
});
test('stop during uncertain mutation retains exclusive serial lock until action drains', async t => {
  const s = await setup(t); const a = s.bind(); const o = await a.invoke({ action: 'observe', deviceId: s.id });
  const entered = defer(), drained = defer(); s.driver.perform = async () => { entered.resolve(); await drained.promise; };
  const action = a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }); await entered.promise;
  assert.equal((await s.host.stop({ deviceId: s.id })).draining, true);
  const second = createAndroidDeviceHost({ statePath: path.join(path.dirname(s.statePath), 'other-profile.json'), lockRoot: s.lockRoot, driver: s.driver });
  const id = (await second.list()).devices[0].id; await second.grant({ deviceId: id, botId: 'a', packages: ['com.sankuai.meituan'] });
  const competing = second.bindTurn({ botId: 'a', runId: 'different-profile', guard: () => true }); t.after(() => competing.close());
  await assert.rejects(competing.invoke({ action: 'observe', deviceId: id }), { code: 'ANDROID_BUSY' });
  drained.resolve(); await assert.rejects(action, { code: 'ANDROID_STOPPED' }); await competing.close();
});
test('unknown physical timeout quarantines device even after turn close', async t => {
  const s = await setup(t); const a = s.bind(); const o = await a.invoke({ action: 'observe', deviceId: s.id });
  s.driver.perform = async () => { throw Object.assign(new Error('timed out; action unknown'), { unknownPhysicalState: true }); };
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), /unknown/);
  await a.close(); const b = s.bind(); await assert.rejects(b.invoke({ action: 'observe', deviceId: s.id }), { code: 'ANDROID_BUSY' });
});
test('work-profile foreground is paused even with same granted package', async t => {
  const s = await setup(t); const a = s.bind(); const image = screen(); image.foregroundUser = 100; s.setImage(image);
  await assert.rejects(a.invoke({ action: 'observe', deviceId: s.id }), { code: 'ANDROID_PAUSED' }); assert.equal(s.actions.length, 0);
});
test('MVP scroll rejects horizontal sliders and sensitive descendants on its path', async t => {
  const s = await setup(t); const a = s.bind(); const image = screen(); image.elements.push({ text: '', className: 'android.widget.ScrollView', resourceId: 'list', bounds: [0, 0, 1000, 1000], scrollable: true, enabled: true, packageName: image.foregroundPackage });
  image.elements.push({ text: '', className: 'android.widget.Switch', resourceId: 'option', bounds: [400, 400, 600, 600], enabled: true, clickable: true, packageName: image.foregroundPackage, parentIndex: 2 }); s.setImage(image);
  let o = await a.invoke({ action: 'observe', deviceId: s.id });
  await assert.rejects(a.invoke({ action: 'swipe', deviceId: s.id, observationId: o.observationId, x: 500, y: 800, toX: 500, toY: 350 }), { code: 'ANDROID_UNSAFE' });
  o = await a.invoke({ action: 'observe', deviceId: s.id });
  await assert.rejects(a.invoke({ action: 'swipe', deviceId: s.id, observationId: o.observationId, x: 100, y: 500, toX: 800, toY: 500 }), { code: 'ANDROID_UNSAFE' });
  o = await a.invoke({ action: 'observe', deviceId: s.id });
  await a.invoke({ action: 'swipe', deviceId: s.id, observationId: o.observationId, x: 800, y: 800, toX: 800, toY: 350 }); assert.equal(s.actions.length, 1);
  image.elements[3].className = 'android.widget.Button'; image.elements[3].text = '发送'; s.setImage(image); o = await a.invoke({ action: 'observe', deviceId: s.id });
  await assert.rejects(a.invoke({ action: 'swipe', deviceId: s.id, observationId: o.observationId, x: 500, y: 800, toX: 500, toY: 350 }), { code: 'ANDROID_UNSAFE' }); assert.equal(s.actions.length, 1);
});
test('Stop from another profile fences shared serial owner and waits for physical drain', async t => {
  const s = await setup(t); const a = s.bind(); const entered = defer(), drained = defer();
  s.driver.observe = async () => { entered.resolve(); await drained.promise; return screen(); };
  const observing = a.invoke({ action: 'observe', deviceId: s.id }); await entered.promise;
  const second = createAndroidDeviceHost({ statePath: path.join(path.dirname(s.statePath), 'stop-profile.json'), lockRoot: s.lockRoot, driver: s.driver });
  const otherId = (await second.list()).devices[0].id;
  assert.equal((await second.stop({ deviceId: otherId })).draining, true);
  await second.grant({ deviceId: otherId, botId: 'b', packages: ['com.sankuai.meituan'] });
  const b = second.bindTurn({ botId: 'b', runId: 'competing', guard: () => true }); t.after(() => b.close());
  await assert.rejects(b.invoke({ action: 'observe', deviceId: otherId }), { code: 'ANDROID_BUSY' });
  drained.resolve(); await assert.rejects(observing, { code: 'ANDROID_STOPPED' });
  await assert.rejects(a.invoke({ action: 'home', deviceId: s.id }), { code: 'ANDROID_STOPPED' }); assert.equal(s.actions.length, 0);
  await b.close();
});
test('persisted grants can be revoked offline without any discovery or live Bot', async t => {
  const s = await setup(t);
  s.setDevices([]); await s.host.list();
  s.driver.discover = async () => { throw new Error('adb unavailable'); };
  const second = createAndroidDeviceHost({ statePath: s.statePath, lockRoot: s.lockRoot, driver: s.driver, botExists: () => false });
  const result = await second.grant({ deviceId: s.id, botId: 'a', enabled: false }); assert.deepEqual(result.grants, []);
  const persisted = JSON.parse(fs.readFileSync(s.statePath, 'utf8')); assert.deepEqual(persisted.devices[s.id].grants, []);
});
test('observation never discloses ungranted, locked, foreign-overlay pixels or tree', async t => {
  const s = await setup(t); const a = s.bind();
  for (const override of [{ foregroundPackage: 'com.private.mail' }, { locked: true }, { overlay: true }]) {
    s.setImage({ ...screen(), ...override });
    await assert.rejects(a.invoke({ action: 'observe', deviceId: s.id }), e => {
      assert.equal(e.code, 'ANDROID_PAUSED'); assert.equal(e.dataUrl, undefined); assert.equal(e.elements, undefined); assert.equal(JSON.stringify(e).includes('ZmFrZQ'), false); return true;
    });
  }
  const checkout = screen(); checkout.elements[1].text = '确认订单'; s.setImage(checkout);
  const o = await a.invoke({ action: 'observe', deviceId: s.id }); assert.ok(o.dataUrl && o.elements && o.paused);
});
test('stable tap/type targets survive unrelated dynamic siblings but reject target movement or new risky content', async t => {
  const s = await setup(t); const a = s.bind(); let o = await a.invoke({ action: 'observe', deviceId: s.id });
  const changedAd = screen(); changedAd.elements[0].text = '动态广告计数 42'; s.setImage(changedAd);
  await a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }); assert.equal(s.actions.length, 1);
  s.setImage(screen()); o = await a.invoke({ action: 'observe', deviceId: s.id });
  const moved = screen(); moved.elements[1].bounds = [10, 310, 300, 410]; s.setImage(moved);
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), { code: 'ANDROID_STALE' });
  s.setImage(screen()); o = await a.invoke({ action: 'observe', deviceId: s.id });
  const risky = screen(); risky.elements.push({ text: '提交', description: '', resourceId: 'action', packageName: risky.foregroundPackage, className: 'android.widget.TextView', bounds: [20, 220, 200, 270], parentIndex: 1 }); s.setImage(risky);
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), { code: 'ANDROID_UNSAFE' }); assert.equal(s.actions.length, 1);
  s.setImage(screen()); o = await a.invoke({ action: 'observe', deviceId: s.id });
  const changedSibling = screen(); changedSibling.elements[1].text = '动态内容 43'; s.setImage(changedSibling);
  await a.invoke({ action: 'type', deviceId: s.id, observationId: o.observationId, elementId: o.elements[0].id, text: '屏幕' }); assert.equal(s.actions.length, 2);
});
test('coordinate tap requires same exact safe target in fresh tree and rejects duplicates', async t => {
  const s = await setup(t); const a = s.bind(); let o = await a.invoke({ action: 'observe', deviceId: s.id });
  const image = screen(); image.elements[0].text = '动态变化'; s.setImage(image);
  await a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, x: 100, y: 250 }); assert.equal(s.actions.length, 1);
  s.setImage(screen()); o = await a.invoke({ action: 'observe', deviceId: s.id });
  const duplicate = screen(); duplicate.elements.push({ ...duplicate.elements[1] }); s.setImage(duplicate);
  await assert.rejects(a.invoke({ action: 'tap', deviceId: s.id, observationId: o.observationId, elementId: o.elements[1].id }), { code: 'ANDROID_STALE' }); assert.equal(s.actions.length, 1);
});
