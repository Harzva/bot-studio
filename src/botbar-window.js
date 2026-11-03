'use strict';
const path = require('node:path');
const {readJson, writeJson, validBotId} = require('./persistence');
const geometry = require('./botbar-layout');
const sameBounds = (a, b) => a && b && ['x', 'y', 'width', 'height'].every(k => a[k] === b[k]);
const failure = message => Object.assign(new Error(message), {code: 'BOTBAR_UNAVAILABLE'});
function settings(value = {}) {
  return {name: typeof value.name === 'string' && value.name.trim() && value.name.length <= 40 && !/[\u0000-\u001f\u007f]/.test(value.name) ? value.name.trim() : 'BotBar',
    motion: value.motion !== false, placement: geometry.normalizePlacement(value.placement)};
}
class BotBarWindow {
  constructor(options) {
    Object.assign(this, options);
    this.file = path.join(this.dir, 'botbar.json');
    const saved = readJson(this.file, {}, v => v && typeof v === 'object' && !Array.isArray(v));
    this.settings = settings(saved.value); this.warning = saved.warning;
    this.window = null; this.expanded = false; this.drag = null; this.channels = []; this.disposed = false;
    const handle = (name, fn) => {
      const channel = 'botbar:' + name; this.channels.push(channel);
      this.ipcMain.handle(channel, (event, ...args) => {
        if (!this.window || this.window.isDestroyed() || event.sender !== this.window.webContents ||
          event.senderFrame && event.senderFrame !== this.window.webContents.mainFrame) throw failure('拒绝非 BotBar 窗口的请求');
        this.assertAvailable(); return fn(...args);
      });
    };
    handle('state', () => this.view());
    handle('open', id => this.open(id));
    handle('hide', () => { this.hide(); return {hidden: true}; });
    handle('configure', input => this.configure(input));
    handle('expand', value => this.setExpanded(value));
    handle('dock', edge => this.dock(edge));
    handle('drag-start', point => this.startDrag(point));
    handle('drag-move', point => this.moveDrag(point));
    handle('drag-end', cancel => this.endDrag(cancel));
    this.displayChanged = () => {
      if (this.drag) this.endDrag(true);
      this.applyLayout();
    };
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) this.screen.on?.(event, this.displayChanged);
  }
  displays() { return this.screen.getAllDisplays(); }
  projection() { return this.getView(); }
  status() { return {visible: !!this.window && !this.window.isDestroyed(), name: this.settings.name,
    motion: this.settings.motion, edge: this.settings.placement.edge, botCount: this.projection().total}; }
  view() {
    const projection = this.projection(), placed = geometry.layout(this.settings.placement, this.displays(), projection.bots.length, this.expanded);
    return {...projection, settings: {name: this.settings.name, motion: this.settings.motion},
      layout: {edge: placed.edge, orientation: placed.orientation, capacity: placed.capacity, expanded: this.expanded, dragging: !!this.drag}, warning: this.warning || ''};
  }
  persist() { writeJson(this.file, this.settings); }
  commit(next) {
    const previous = this.settings;
    this.settings = next;
    try { this.persist(); } catch (error) { this.settings = previous; throw error; }
    try { this.applyLayout(); }
    catch (error) {
      this.settings = previous;
      try { this.persist(); } catch { this.warning = 'BotBar settings rollback could not be saved'; }
      throw error;
    }
    this.warning = ''; return this.status();
  }
  configure(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['name', 'motion'].includes(k))) throw failure('无效的 BotBar 设置');
    // Configuration may also arrive through a plugin action while the pointer
    // is held. Never persist a transient drag placement with those preferences.
    if (this.drag) this.endDrag(true);
    const next = {...this.settings};
    if (Object.hasOwn(input, 'name')) {
      if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 40 || /[\u0000-\u001f\u007f]/.test(input.name)) throw failure('名称需要 1–40 个字符');
      next.name = input.name.trim();
    }
    if (Object.hasOwn(input, 'motion')) {
      if (typeof input.motion !== 'boolean') throw failure('动态效果开关必须是布尔值');
      next.motion = input.motion;
    }
    this.commit(next); return this.view();
  }
  applyLayout() {
    const placed = geometry.layout(this.settings.placement, this.displays(), this.projection().bots.length, this.expanded);
    if (this.window && !this.window.isDestroyed() && !sameBounds(this.window.getBounds(), placed.bounds)) this.window.setBounds(placed.bounds);
    this.refresh(); return placed;
  }
  dock(edge) {
    if (!geometry.EDGES.includes(edge)) throw failure('无效的停靠方向');
    if (this.drag) this.endDrag(true);
    this.commit({...this.settings, placement: {...this.settings.placement, edge}}); return this.view();
  }
  setExpanded(value) {
    if (typeof value !== 'boolean') throw failure('无效的展开状态');
    if (this.drag) this.endDrag(true);
    const previous = this.expanded;
    this.expanded = value;
    try { this.applyLayout(); } catch (error) { this.expanded = previous; throw error; }
    return this.view();
  }
  startDrag(point) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw failure('无效的拖动位置');
    if (this.drag) throw failure('BotBar 正在拖动');
    this.expanded = false;
    const placed = this.applyLayout(), b = placed.bounds, isVertical = geometry.vertical(placed.edge);
    this.drag = {before: {...this.settings.placement}, edge: placed.edge,
      grabFraction: Math.max(0, Math.min(1, isVertical ? (point.y - b.y) / b.height : (point.x - b.x) / b.width))};
    this.dragTimer = setTimeout(() => { if (this.drag) this.endDrag(true); }, 30000); this.dragTimer.unref?.();
    this.refresh(); return this.view();
  }
  moveDrag(point) {
    if (!this.drag) return this.view();
    const next = geometry.pointPlacement(point, this.displays(), this.projection().bots.length, this.drag);
    this.drag.edge = next.edge; this.settings = {...this.settings, placement: next}; this.applyLayout(); return this.view();
  }
  endDrag(cancel = false) {
    if (typeof cancel !== 'boolean') throw failure('无效的拖动结束状态');
    if (!this.drag) return this.view();
    const prior = this.drag.before; this.drag = null; clearTimeout(this.dragTimer);
    if (cancel) this.settings = {...this.settings, placement: prior};
    else {
      try { this.persist(); this.warning = ''; }
      catch (error) { this.settings = {...this.settings, placement: prior}; this.applyLayout(); throw error; }
    }
    this.applyLayout(); return this.view();
  }
  open(id) {
    if (id !== null && (!validBotId(id) || !this.projection().bots.some(bot => bot.id === id))) throw failure('这个 BOT 已不存在，请选择其他伙伴');
    this.openMain(id); return {opened: true};
  }
  show() {
    this.assertAvailable();
    if (this.disposed) throw failure('BotBar 已关闭');
    if (this.window && !this.window.isDestroyed()) { this.window.showInactive(); return this.status(); }
    this.expanded = false; this.signature = '';
    const placed = geometry.layout(this.settings.placement, this.displays(), this.projection().bots.length);
    const w = new this.BrowserWindow({...placed.bounds, title: this.settings.name,
      frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: false,
      maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false,
      webPreferences: {preload: path.join(this.root, 'src', 'botbar-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'openbot-botbar'}});
    this.window = w;
    w.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    w.webContents.on('will-navigate', event => event.preventDefault());
    w.once('ready-to-show', () => { if (this.window === w && !w.isDestroyed()) w.showInactive(); });
    w.webContents.on('did-finish-load', () => this.refresh());
    w.on('blur', () => { if (this.drag) this.endDrag(true); });
    w.on('closed', () => {
      if (this.window !== w) return;
      this.window = null; clearInterval(this.timer); clearTimeout(this.dragTimer); this.drag = null;
    });
    w.loadFile(path.join(this.root, 'renderer', 'botbar.html'), {query: {uiLanguage: this.language === 'en' ? 'en' : 'zh-CN'}});
    this.timer = setInterval(() => {
      try { this.assertAvailable(); this.applyLayout(); } catch { this.hide(); }
    }, 750); this.timer.unref?.();
    return this.status();
  }
  refresh() {
    if (!this.window || this.window.isDestroyed()) return;
    const view = this.view(), key = JSON.stringify(view);
    if (key === this.signature) return;
    this.signature = key; this.window.setTitle?.(this.settings.name); this.window.webContents.send('botbar:update', view);
  }
  hide() {
    if (this.drag) this.endDrag(true);
    clearInterval(this.timer); clearTimeout(this.dragTimer); this.expanded = false;
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
  }
  dispose() {
    this.hide(); this.disposed = true;
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) this.screen.removeListener?.(event, this.displayChanged);
    for (const channel of this.channels) this.ipcMain.removeHandler(channel);
  }
}
module.exports = {BotBarWindow, settings};
