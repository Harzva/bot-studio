'use strict';
const path = require('node:path');
const {readJson, writeJson, validBotId} = require('./persistence');
const {collaborationView} = require('./botbar-state');
const {TASK_ACTIONS} = require('./human-team-collaboration');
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
    this.section = this.readCollaboration ? 'people' : 'agents'; this.panel = '';
    this.collaborationEpoch = 0; this.collaboration = collaborationView({connection: 'loading'});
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
    handle('section', value => {
      if (!['people', 'agents'].includes(value)) throw failure('无效的伙伴分类');
      this.section = value; this.applyLayout(); return this.view();
    });
    handle('panel', value => {
      if (!['', 'inbox'].includes(value)) throw failure('无效的协作入口');
      return this.setExpanded(!!value, value);
    });
    handle('collaboration-refresh', () => this.updateCollaboration());
    handle('task', async request => {
      if (!request || Object.keys(request).some(k => !['taskId', 'accountId'].includes(k)) || !this.readCollaborationTask ||
        !request.accountId || request.accountId !== this.collaboration.account?.id || !this.collaboration.tasks.some(t => t.id === request.taskId)) throw failure('任务已不可访问，请刷新后重试');
      const epoch = this.collaborationEpoch;
      const result = await this.readCollaborationTask(request.taskId, request.accountId);
      this.assertAvailable();
      if (epoch !== this.collaborationEpoch || this.collaboration.account?.id !== request.accountId) throw failure('团队账号已改变');
      const index = this.collaboration.tasks.findIndex(t => t.id === request.taskId);
      if (index < 0 || result?.task?.id !== request.taskId || result.task.details !== true || result.task.revision < this.collaboration.tasks[index].revision) throw failure('任务已更新，请刷新后重试');
      const projected = collaborationView({...this.collaboration,
        teams: [...new Set(this.collaboration.rooms.map(r => r.teamId))].map(id => ({id})),
        members: [], tasks:[result.task]});
      if (projected.tasks.length !== 1) throw failure('任务资料无效');
      this.collaboration.tasks[index] = projected.tasks[0]; this.refresh(); return this.view();
    });
    handle('collaborate', async request => {
      if (!request || Object.keys(request).some(k => !['action', 'input', 'accountId'].includes(k)) || !TASK_ACTIONS.includes(request.action) || !this.runCollaboration) throw failure('无效的团队任务操作');
      await this.updateCollaboration(); this.assertAvailable();
      if (!request.accountId || request.accountId !== this.collaboration.account?.id || this.collaboration.taskProtocol !== 1) throw failure('团队账号或任务服务已改变，请重新打开协作入口');
      const result = await this.runCollaboration(request.action, request.input, request.accountId);
      this.assertAvailable(); await this.updateCollaboration(); return {ok: true, result, view: this.view()};
    });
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
  count() { return this.section === 'people' ? this.collaboration.people.length : this.projection().bots.length; }
  invalidateCollaboration() {
    this.collaborationEpoch++; this.collaborationPending = null; this.collaborationAt = 0;
    this.collaboration = collaborationView({connection: 'loading'}); this.refresh();
  }
  async updateCollaboration() {
    if (!this.readCollaboration || !this.window || this.window.isDestroyed()) return this.view();
    if (this.collaborationPending) return this.collaborationPending;
    const epoch = this.collaborationEpoch;
    this.collaborationPending = (async () => {
      try {
        const snapshot = await this.readCollaboration();
        if (epoch !== this.collaborationEpoch || this.disposed || !this.window) return this.view();
        this.assertAvailable();
        const next = collaborationView(snapshot);
        if (next.account?.id === this.collaboration.account?.id) next.tasks = next.tasks.map(task => {
          const cached = this.collaboration.tasks.find(t => t.id === task.id && t.revision === task.revision && t.details);
          return cached ? {...task, details:true, description:cached.description, result:cached.result, history:cached.history, handoffMemberIds:cached.handoffMemberIds} : task;
        });
        this.collaboration = next;
      } catch {
        if (epoch === this.collaborationEpoch) this.collaboration = collaborationView({connection: 'unavailable'});
      } finally {
        if (epoch === this.collaborationEpoch) { this.collaborationPending = null; this.collaborationAt = Date.now(); this.applyLayout(); }
      }
      return this.view();
    })();
    return this.collaborationPending;
  }
  status() { return {visible: !!this.window && !this.window.isDestroyed(), name: this.settings.name,
    motion: this.settings.motion, edge: this.settings.placement.edge, botCount: this.projection().total}; }
  view() {
    const projection = this.projection(), placed = geometry.layout(this.settings.placement, this.displays(), this.count(), this.panel || this.expanded);
    return {...projection, section: this.section, collaboration: this.collaboration, settings: {name: this.settings.name, motion: this.settings.motion},
      layout: {edge: placed.edge, orientation: placed.orientation, capacity: placed.capacity, expanded: this.expanded, panel: this.panel, dragging: !!this.drag}, warning: this.warning || ''};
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
    const placed = geometry.layout(this.settings.placement, this.displays(), this.count(), this.panel || this.expanded);
    if (this.window && !this.window.isDestroyed() && !sameBounds(this.window.getBounds(), placed.bounds)) this.window.setBounds(placed.bounds);
    this.refresh(); return placed;
  }
  dock(edge) {
    if (!geometry.EDGES.includes(edge)) throw failure('无效的停靠方向');
    if (this.drag) this.endDrag(true);
    this.commit({...this.settings, placement: {...this.settings.placement, edge}}); return this.view();
  }
  setExpanded(value, panel = '') {
    if (typeof value !== 'boolean') throw failure('无效的展开状态');
    if (this.drag) this.endDrag(true);
    const previous = this.expanded, previousPanel = this.panel;
    this.expanded = value; this.panel = panel;
    try { this.applyLayout(); } catch (error) { this.expanded = previous; this.panel = previousPanel; throw error; }
    return this.view();
  }
  startDrag(point) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw failure('无效的拖动位置');
    if (this.drag) throw failure('BotBar 正在拖动');
    this.expanded = false; this.panel = '';
    const placed = this.applyLayout(), b = placed.bounds, isVertical = geometry.vertical(placed.edge);
    this.drag = {before: {...this.settings.placement}, edge: placed.edge,
      grabFraction: Math.max(0, Math.min(1, isVertical ? (point.y - b.y) / b.height : (point.x - b.x) / b.width))};
    this.dragTimer = setTimeout(() => { if (this.drag) this.endDrag(true); }, 30000); this.dragTimer.unref?.();
    this.refresh(); return this.view();
  }
  moveDrag(point) {
    if (!this.drag) return this.view();
    const next = geometry.pointPlacement(point, this.displays(), this.count(), this.drag);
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
    if (id && typeof id === 'object') return this.openPerson(id);
    if (id !== null && (!validBotId(id) || !this.projection().bots.some(bot => bot.id === id))) throw failure('这个 BOT 已不存在，请选择其他伙伴');
    this.openMain(id); return {opened: true};
  }
  async openPerson(target) {
    if (Object.keys(target).some(k => !['kind', 'id', 'accountId'].includes(k)) || !['person', 'digital', 'room', 'team'].includes(target.kind) || !this.openCollaboration) throw failure('无效的团队入口');
    if (target.kind === 'team') { this.openCollaboration({}); return {opened: true}; }
    await this.updateCollaboration(); this.assertAvailable();
    const data = this.collaboration;
    if (!target.accountId || data.account?.id !== target.accountId) throw failure('团队账号已改变，请重新选择');
    const person = data.people.find(p => p.id === target.id);
    const roomId = target.kind === 'room' ? target.id : target.kind === 'digital' ? person?.digitalRoomId : person?.roomIds[0];
    const room = data.rooms.find(r => r.id === roomId);
    if (!room || target.kind !== 'room' && !person) throw failure('暂时没有可访问的共同群聊');
    this.openCollaboration({teamId: room.teamId, roomId, accountId: data.account.id,
      ...(target.kind === 'digital' ? {memberId: person.id, digital: true} : {})});
    return {opened: true};
  }
  show() {
    this.assertAvailable();
    if (this.disposed) throw failure('BotBar 已关闭');
    if (this.window && !this.window.isDestroyed()) { this.window.showInactive(); return this.status(); }
    this.expanded = false; this.panel = ''; this.signature = '';
    const placed = geometry.layout(this.settings.placement, this.displays(), this.count());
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
      try { this.assertAvailable(); this.applyLayout(); if (Date.now() - (this.collaborationAt || 0) > 6000) void this.updateCollaboration(); } catch { this.hide(); }
    }, 750); this.timer.unref?.();
    void this.updateCollaboration();
    return this.status();
  }
  refresh() {
    if (!this.window || this.window.isDestroyed()) return;
    const view = this.view(), key = JSON.stringify(view);
    if (key === this.signature) return;
    this.signature = key; this.window.setTitle?.(this.settings.name); this.window.webContents.send('botbar:update', view);
  }
  hide() {
    this.invalidateCollaboration();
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
