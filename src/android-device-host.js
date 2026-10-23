'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { createAndroidDeviceDriver } = require('./android-device-driver');
const fail = (code, message) => { throw Object.assign(new Error(message), { code: 'ANDROID_' + code }); };
const check = (v, code, message) => { if (!v) fail(code, message); };
const uid = () => crypto.randomUUID();
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const PACKAGES = new Set(['com.android.settings', 'com.sankuai.meituan', 'com.sankuai.meituan.takeoutnew']);
// These boundaries are intentionally conservative in the first phone connector.
const RISK = /支付|付款|结算|下单|订单|提交|发送|删除|登录|登入|授权|权限|验证码|密码|购买|确认|允许|同意|安装|卸载|清除|重置|恢复出厂|关闭|停用|禁用|开启|启用|开关|切换|pay|checkout|order|submit|send|delete|log.?in|sign.?in|authoriz|permission|password|purchase|confirm|allow|agree|install|uninstall|reset|clear.?data|toggle|switch|disable|enable/i;
const CHECKOUT = /确认订单|提交订单|立即支付|确认支付|收银台|订单结算|支付方式|checkout|place.?order|payment.?method/i;
const label = e => [e.text, e.description, e.resourceId, e.className].join(' ');
const targetIdentity = e => hash([e.resourceId, e.className, e.packageName, e.bounds, e.text || '', e.description || '']);
const screenIdentity = o => hash([o.dimensions, o.rotation, o.foregroundPackage, o.foregroundUser]);
const digest = o => hash({ dimensions: o.dimensions, rotation: o.rotation, foregroundPackage: o.foregroundPackage, foregroundUser: o.foregroundUser, locked: o.locked, overlay: o.overlay, elements: o.elements });

function createAndroidDeviceHost({ statePath, lockRoot = path.join(os.userInfo().homedir, '.local', 'state', 'openbot-android-locks'), driver = createAndroidDeviceDriver(), botExists = () => true, onEvent = () => {} }) {
  check(typeof statePath === 'string' && path.isAbsolute(statePath), 'INVALID', '需要手机连接私有状态路径');
  const dir = path.dirname(statePath); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  check(st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid() && !(st.mode & 0o077), 'INVALID', '手机状态目录必须私有');
  fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const lockStat = fs.lstatSync(lockRoot);
  check(lockStat.isDirectory() && !lockStat.isSymbolicLink() && lockStat.uid === process.getuid() && !(lockStat.mode & 0o077), 'INVALID', '手机占用目录必须私有');
  const turns = new Set();
  function read() {
    if (!fs.existsSync(statePath)) return { version: 1, devices: {} };
    const fd = fs.openSync(statePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { const stat = fs.fstatSync(fd); check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size < 1048576, 'INVALID', '手机状态文件无效'); const value = JSON.parse(fs.readFileSync(fd, 'utf8')); check(value.version === 1 && value.devices && typeof value.devices === 'object', 'INVALID', '手机状态格式无效'); return value; } finally { fs.closeSync(fd); }
  }
  function write(value) {
    const tmp = statePath + '.' + uid(); fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, statePath);
  }
  // Synchronous metadata transactions are fenced across Electron instances as well.
  function transaction(fn) {
    const lock = statePath + '.metadata-lock';
    try { fs.mkdirSync(lock, { mode: 0o700 }); } catch (e) { if (e.code === 'EEXIST') fail('BUSY', '手机授权正在更新，请稍后重试'); throw e; }
    try { const data = read(); const result = fn(data); write(data); return result; } finally { fs.rmdirSync(lock); }
  }
  const lockPath = serial => path.join(lockRoot, 'android-lease-' + hash(serial).slice(0, 32));
  const notify = event => { try { onEvent(event); } catch (_) {} };
  async function discover() {
    const rows = await driver.discover();
    return transaction(data => {
      for (const row of rows) {
        check(typeof row.serial === 'string' && row.serial, 'DRIVER', '手机身份无效');
        let item = Object.values(data.devices).find(d => d.serial === row.serial);
        if (!item) { item = { id: uid(), serial: row.serial, grants: [], revision: 0 }; data.devices[item.id] = item; }
        item.name = String(row.name || 'Android').slice(0, 100); item.state = row.state;
      }
      const serials = new Set(rows.map(r => r.serial));
      for (const d of Object.values(data.devices)) if (!serials.has(d.serial)) d.state = 'disconnected';
      return Object.values(data.devices).map(d => ({ id: d.id, name: d.name, state: d.state, grants: structuredClone(d.grants), busy: fs.existsSync(lockPath(d.serial)) }));
    });
  }
  async function list() { return { devices: await discover() }; }
  async function grant({ deviceId, botId, packages = [], enabled = true }) {
    check(typeof botId === 'string' && botId && (!enabled || await botExists(botId)), 'INVALID', '请选择已有伙伴');
    check(typeof enabled === 'boolean' && Array.isArray(packages) && packages.every(p => PACKAGES.has(p)) && (!enabled || packages.length), 'INVALID', '请选择支持的手机应用');
    if (enabled) await discover();
    const result = transaction(data => {
      const d = data.devices[deviceId]; check(d && (!enabled || d.state === 'device'), 'DISCONNECTED', '手机尚未连接或未允许USB调试');
      d.grants = d.grants.filter(g => g.botId !== botId); if (enabled) d.grants.push({ botId, packages: [...new Set(packages)] }); d.revision++;
      return { ok: true, deviceId, grants: structuredClone(d.grants) };
    });
    for (const t of turns) if (t.deviceId === deviceId) t.life.abort();
    notify({ type: 'grant', deviceId, botId, enabled }); return result;
  }
  async function stop({ deviceId }) {
    const serial = transaction(data => { const d = data.devices[deviceId]; check(d, 'INVALID', '手机不存在'); d.revision++; return d.serial; });
    // The serial lease is shared by all profiles. Stop is a cooperative fence,
    // never a request to kill an arbitrary process or replay its last action.
    try { fs.writeFileSync(path.join(lockPath(serial), 'stop-requested'), '', { mode: 0o600 }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const t of turns) if (t.deviceId === deviceId) { t.life.abort(); t.observation = null; void t.close(); }
    notify({ type: 'stop', deviceId }); return { ok: true, deviceId, stopped: true, draining: fs.existsSync(lockPath(read().devices[deviceId].serial)) };
  }
  function bindTurn({ botId, runId, signal, guard }) {
    check(typeof botId === 'string' && botId && typeof runId === 'string' && runId && typeof guard === 'function', 'INVALID', '手机操作必须绑定当前伙伴回合');
    const t = { botId, runId, life: new AbortController(), closed: false, pending: null, observation: null };
    turns.add(t);
    t.life.signal.addEventListener('abort', () => {
      if (t.lock) { try { fs.writeFileSync(path.join(t.lock, 'stop-requested'), '', { mode: 0o600 }); } catch (error) { if (error.code !== 'ENOENT') notify({ type: 'stop-marker-error', deviceId: t.deviceId }); } }
    }, { once: true });
    const abort = () => { t.life.abort(); t.observation = null; void close(); };
    signal?.addEventListener('abort', abort, { once: true });
    function assertLive() {
      if (t.lock && fs.existsSync(path.join(t.lock, 'stop-requested'))) { t.life.abort(); t.observation = null; }
      check(!t.quarantined, 'UNKNOWN', '上次手机操作尚未确认结束，已保留占用，请本人核查');
      check(!signal?.aborted && !t.life.signal.aborted && !t.closed, 'STOPPED', '手机操作已停止');
      if (t.deviceId) { const d = read().devices[t.deviceId]; check(d && d.revision === t.revision && d.grants.some(g => g.botId === botId), 'REVOKED', '手机授权已变更'); }
    }
    async function live() { assertLive(); const result = await guard(); assertLive(); check(result !== false, 'STOPPED', '当前回合已结束'); }
    function release() { if (t.quarantined) return; if (t.lock) { fs.rmSync(t.lock, { recursive: true }); t.lock = null; } }
    async function close() {
      t.closed = true; t.life.abort(); t.observation = null;
      await t.pending?.catch(() => {}); release(); turns.delete(t); signal?.removeEventListener('abort', abort);
      return { ok: true };
    }
    t.close = close;
    async function acquire(deviceId) {
      check(typeof deviceId === 'string', 'INVALID', '请选择已授权手机');
      if (t.deviceId) { check(t.deviceId === deviceId, 'OWNERSHIP', '此回合已绑定另一部手机'); return; }
      await live(); const d = read().devices[deviceId];
      check(d && d.state === 'device' && d.grants.some(g => g.botId === botId), 'DENIED', '伙伴没有此手机的授权');
      const lock = lockPath(d.serial);
      try { fs.mkdirSync(lock, { mode: 0o700 }); } catch (e) { if (e.code === 'EEXIST') fail('BUSY', '手机正由其他回合使用，或上次操作尚未确认结束'); throw e; }
      t.lock = lock; t.deviceId = deviceId; t.revision = d.revision; t.serial = d.serial;
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, botId, runId }), { mode: 0o600 });
      try { await live(); } catch (e) { release(); throw e; }
    }
    function allowed(o, { launch = false, observe = false } = {}) {
      check(o.foregroundUser === undefined || o.foregroundUser === 0, 'PAUSED', '手机前台不属于主用户，请本人切回主用户应用');
      check(!o.locked, 'PAUSED', '手机处于锁屏，请先由本人解锁');
      check(!o.overlay, 'PAUSED', '手机存在其他应用遮挡，请本人处理后重新观察');
      if (!launch) {
        const d = read().devices[t.deviceId]; const g = d.grants.find(g => g.botId === botId);
        check(g?.packages.includes(o.foregroundPackage), 'PAUSED', '当前手机应用未授权，请先打开已授权应用');
        check(observe || !o.elements.some(e => CHECKOUT.test(label(e))), 'UNSAFE', '检测到下单或支付页面，手机操作已暂停');
      }
    }
    function safeTarget(o, args, editable = false) {
      const { width, height } = o.dimensions;
      let index;
      if (args.elementId) index = o.elements.findIndex(e => e.id === args.elementId);
      else {
        check(Number.isInteger(args.x) && args.x >= 0 && args.x <= 999 && Number.isInteger(args.y) && args.y >= 0 && args.y <= 999, 'INVALID', '手机坐标须为0至999');
        const x = args.x * (width - 1) / 999, y = args.y * (height - 1) / 999;
        const candidates = o.elements.map((e, i) => ({ e, i })).filter(({ e }) => e.enabled && (editable ? e.editable : e.clickable) && x >= e.bounds[0] && x <= e.bounds[2] && y >= e.bounds[1] && y <= e.bounds[3]);
        // Overlapping action targets are ambiguous; never guess a coordinate hit.
        check(candidates.length === 1, 'UNSAFE', '坐标无法唯一对应安全控件，请使用元素编号'); index = candidates[0].i;
      }
      check(index >= 0, 'STALE', '手机控件已失效');
      const target = o.elements[index];
      check(target.enabled && (editable ? target.editable : target.clickable) && !target.password && target.packageName === o.foregroundPackage, 'UNSAFE', '此手机控件不支持安全操作');
      let current = index; let steps = 0;
      while (current !== null && current !== undefined && steps++ < o.elements.length) { const e = o.elements[current]; check(e && !RISK.test(label(e)), 'UNSAFE', '此操作涉及受保护动作，请由本人处理'); current = e.parentIndex; }
      // Child label text can carry the button's dangerous meaning.
      const within = e => e.bounds[0] >= target.bounds[0] && e.bounds[1] >= target.bounds[1] && e.bounds[2] <= target.bounds[2] && e.bounds[3] <= target.bounds[3];
      check(!o.elements.some(e => within(e) && (e.password || RISK.test(label(e)))), 'UNSAFE', '控件包含受保护动作');
      return { target, index, x: Math.floor((target.bounds[0] + target.bounds[2]) / 2), y: Math.floor((target.bounds[1] + target.bounds[3]) / 2) };
    }
    async function invoke(args = {}, context = {}) {
      check(!t.pending, 'BUSY', '手机操作仍在进行');
      if (args.action === 'end') { check(!args.deviceId || args.deviceId === t.deviceId, 'OWNERSHIP', '手机回合不匹配'); return close(); }
      const cancelled = () => { t.life.abort(); t.observation = null; };
      context.signal?.addEventListener('abort', cancelled, { once: true });
      if (context.signal?.aborted) cancelled();
      const pending = (async () => {
        await live();
        if (args.action === 'list') {
          const rows = await discover(); await live();
          return { devices: rows.filter(d => d.grants.some(g => g.botId === botId)).map(d => ({ ...d, grants: undefined })) };
        }
        check(['observe', 'tap', 'type', 'swipe', 'back', 'home', 'launch'].includes(args.action), 'INVALID', '未知手机操作');
        await acquire(args.deviceId); await live();
        if (args.action === 'observe') {
          t.observation = null; const o = await driver.observe(t.serial, { signal: t.life.signal }); await live();
          // Per-app grants also scope observation; unrelated pixels/tree never reach a model.
          allowed(o, { observe: true });
          check(o && o.dataUrl && o.dimensions?.width > 0 && o.dimensions?.height > 0 && Array.isArray(o.elements), 'DRIVER', '手机观察结果不完整');
          const observationId = uid(); const elements = o.elements.map(e => ({ ...e, id: uid() }));
          t.observation = { ...o, elements, observationId, rawDigest: digest(o), at: Date.now() };
          let paused; try { allowed(o); } catch (e) { paused = e.message; }
          const visible = elements.filter(e => e.bounds[2] > 0 && e.bounds[3] > 0 && e.bounds[0] < o.dimensions.width && e.bounds[1] < o.dimensions.height && (e.clickable || e.editable || e.scrollable || e.text || e.description));
          const compact = visible.slice(0, 250).map(({ parentIndex, ...e }) => ({ ...e, text: e.text?.slice(0, 300), description: e.description?.slice(0, 300) }));
          return { dataUrl: o.dataUrl, dimensions: o.dimensions, rotation: o.rotation, foregroundPackage: o.foregroundPackage, foregroundUser: o.foregroundUser, locked: o.locked, overlay: o.overlay, elements: compact, elementsTruncated: visible.length > 250, observationId, captureId: uid(), ...(paused ? { paused } : {}) };
        }
        const observation = t.observation;
        if (!['home', 'launch'].includes(args.action)) check(observation && observation.observationId === args.observationId && Date.now() - observation.at <= 30000, 'STALE', '请先重新观察手机');
        // A fresh tree and foreground identity are checked immediately before each action.
        const fresh = await driver.observe(t.serial, { screenshot: false, signal: t.life.signal }); await live();
        allowed(fresh, { launch: ['launch', 'home'].includes(args.action) });
        if (observation && !['home', 'launch'].includes(args.action)) {
          check(screenIdentity(fresh) === screenIdentity(observation), 'STALE', '手机屏幕或前台身份已改变，请重新观察');
          if (!['tap', 'type'].includes(args.action)) check(digest(fresh) === observation.rawDigest, 'STALE', '手机界面已改变，请重新观察');
        }
        let payload = {};
        if (args.action === 'launch') {
          const d = read().devices[t.deviceId]; check(PACKAGES.has(args.packageName) && d.grants.find(g => g.botId === botId)?.packages.includes(args.packageName), 'DENIED', '应用未获手机授权'); payload.packageName = args.packageName;
        } else if (args.action === 'tap' || args.action === 'type') {
          const observedTarget = safeTarget(observation, args, args.action === 'type');
          // Dynamic sibling ads/counts do not authorize or invalidate this exact target.
          // Its current identity, ancestry and subtree must independently remain safe.
          const identity = targetIdentity(observedTarget.target);
          const matches = fresh.elements.map((e, index) => ({ e, index })).filter(({ e }) => targetIdentity(e) === identity);
          check(matches.length === 1, 'STALE', '手机目标已移动、改名或出现歧义，请重新观察');
          const current = { ...fresh, elements: fresh.elements.map((e, index) => ({ ...e, id: String(index) })) };
          const target = safeTarget(current, { elementId: String(matches[0].index) }, args.action === 'type');
          payload = { x: target.x, y: target.y };
          if (args.action === 'type') {
            check(typeof args.text === 'string' && args.text.length <= 1000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(args.text), 'INVALID', '输入文字过长或含控制字符');
            const e = target.target; payload = { ...payload, text: args.text, elementIndex: target.index, target: { 'resource-id': e.resourceId, class: e.className, package: e.packageName, bounds: `[${e.bounds[0]},${e.bounds[1]}][${e.bounds[2]},${e.bounds[3]}]`, text: e.text, 'content-desc': e.description } };
          }
        } else if (args.action === 'swipe') {
          const { width, height } = observation.dimensions;
          check(['x', 'y', 'toX', 'toY'].every(k => Number.isInteger(args[k]) && args[k] >= 0 && args[k] <= 999), 'INVALID', '滑动坐标须为0至999');
          check(args.durationMs === undefined || Number.isInteger(args.durationMs) && args.durationMs >= 100 && args.durationMs <= 1500, 'INVALID', '滑动时长无效');
          check(args.x === args.toX && Math.abs(args.y - args.toY) >= 50, 'UNSAFE', '当前仅支持垂直列表滚动，请勿拖动滑块或横向控件');
          const points = [Math.round(args.x * (width - 1) / 999), Math.round(args.y * (height - 1) / 999), Math.round(args.toX * (width - 1) / 999), Math.round(args.toY * (height - 1) / 999)];
          const containers = observation.elements.filter(e => e.scrollable && e.enabled && e.packageName === fresh.foregroundPackage && points[0] > e.bounds[0] && points[0] < e.bounds[2] && points[2] > e.bounds[0] && points[2] < e.bounds[2] && points[1] > e.bounds[1] && points[1] < e.bounds[3] && points[3] > e.bounds[1] && points[3] < e.bounds[3]);
          check(containers.length === 1 && !RISK.test(label(containers[0])), 'UNSAFE', '滑动须位于唯一已观察到的安全滚动容器内');
          const intersects = e => points[0] >= e.bounds[0] && points[0] <= e.bounds[2] && Math.max(points[1], points[3]) >= e.bounds[1] && Math.min(points[1], points[3]) <= e.bounds[3];
          const riskyControl = (e, index) => {
            if (e.password || e.editable || /SeekBar|Slider|Switch|CheckBox|RadioButton|ToggleButton|RatingBar/i.test(e.className || '')) return true;
            if (!e.clickable) return false;
            let current = index, steps = 0;
            while (current !== null && current !== undefined && steps++ < observation.elements.length) { const node = observation.elements[current]; if (!node || RISK.test(label(node))) return true; current = node.parentIndex; }
            // A button may place its action text in a nested non-clickable label.
            return observation.elements.some(child => child.bounds[0] >= e.bounds[0] && child.bounds[1] >= e.bounds[1] && child.bounds[2] <= e.bounds[2] && child.bounds[3] <= e.bounds[3] && (child.password || RISK.test(label(child))));
          };
          check(!observation.elements.some((e, index) => intersects(e) && riskyControl(e, index)), 'UNSAFE', '滚动轨迹经过敏感控件，请本人处理');
          payload = { x: points[0], y: points[1], endX: points[2], endY: points[3], durationMs: args.durationMs || 400 };
        }
        t.observation = null; await live();
        await driver.perform(t.serial, args.action, payload, { signal: t.life.signal, guard: assertLive, stopPath: path.join(t.lock, 'stop-requested') }); await live();
        notify({ type: 'action', botId, runId, deviceId: t.deviceId, action: args.action });
        return { ok: true, action: args.action, requiresObservation: true };
      })();
      t.pending = pending;
      try { return await pending; } catch (e) { t.observation = null; if (e.unknownPhysicalState) t.quarantined = true; throw e; } finally { context.signal?.removeEventListener('abort', cancelled); t.pending = null; if (t.closed || t.life.signal.aborted) release(); }
    }
    return { invoke, close };
  }
  return { list, grant, stop, bindTurn };
}
module.exports = { createAndroidDeviceHost };
