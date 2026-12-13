'use strict';

const { EventEmitter } = require('events');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('node:url');
const { clean, publicURL } = require('./browser-page');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const allowed = url => {
  try { const u = new URL(url); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; }
  catch (_) { return false; }
};

// One view per tab. The active view moves into the workbench on takeover;
// its WebContents, document and storage partition are never recreated.
function createElectronBrowserWindow(botId, { dir, viewport = { width: 1280, height: 820 } } = {}) {
  const { BrowserWindow, WebContentsView } = require('electron');
  const wrapper = new EventEmitter(), events = new EventEmitter(), debuggerEvents = new EventEmitter();
  const preferences = { partition: 'persist:grokbot-screen-' + botId,
    contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false };
  const host = new BrowserWindow({ show: false, width: viewport.width, height: viewport.height,
    useContentSize: true, title: 'Bot Studio 浏览器',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const tabs = new Map();
  let current, parent = host, bounds = { x: 0, y: 0, ...viewport }, closing = false, finished = false, backend;
  let presentationRevision = 0, recordingControls = null;
  const controlHeight = 48;
  const controlFile = path.join(__dirname, '../renderer/browser-recording-controls.html');
  const controlURL = pathToFileURL(controlFile).href;
  // This WebContents belongs only to the local toolbar. Remote pages live in
  // separate WebContentsViews and never receive its stop capability.
  host.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  host.webContents.on('will-navigate', (event, legacyURL) => {
    event.preventDefault();
    const controls = recordingControls;
    if (!controls || (event.url || legacyURL) !== controlURL + '?stopControlId=' + controls.id ||
        controls.actor !== 'human' || controls.revision !== presentationRevision || controls.pending) return;
    controls.pending = true;
    Promise.resolve().then(() => controls.onStop?.()).catch(() => {
      if (recordingControls === controls) {
        controls.pending = false;
        renderRecordingControls(controls, 'error').catch(() => {});
      }
    });
  });
  const renderRecordingControls = async (controls, phase) => {
    if (recordingControls !== controls || host.isDestroyed()) return;
    if (!['starting', 'recording', 'stopping', 'error'].includes(phase)) fail('BAD_RECORDING_STATE', '录制状态无效');
    const appearance = controls.appearance || {};
    await host.loadFile(controlFile, { query: {
      phase, controlId: controls.id, lang: appearance.language === 'en' ? 'en' : 'zh',
      audioMode: controls.audioMode === 'system-and-microphone' ? 'system-and-microphone' : 'system',
      theme: appearance.theme === 'light' ? 'light' : 'dark'
    } });
  };
  const endRecordingPresentation = () => {
    presentationRevision++;
    recordingControls = null;
    if (!host.isDestroyed()) { host.setIgnoreMouseEvents(false); host.setFocusable(true); }
  };
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const live = () => {
    if (closing || !current || current.wc.isDestroyed()) fail('SCREEN_CLOSED', '浏览器已关闭');
    return current.wc;
  };
  const remove = tab => {
    try { if (tab.parent && !tab.parent.isDestroyed()) tab.parent.contentView.removeChildView(tab.view); } catch (_) {}
    tab.parent = null;
  };
  const mount = (tab, target, area, visible = true) => {
    if (target.isDestroyed()) fail('BROWSER_EMBED_UNAVAILABLE', '工作台窗口已关闭');
    if (tab.parent !== target) { remove(tab); target.contentView.addChildView(tab.view); tab.parent = target; }
    tab.view.setBounds(area); tab.view.setVisible(visible);
  };
  const changed = () => {
    events.emit('browser-page-changed', {}, current.wc.getURL());
    events.emit('page-title-updated', {}, current.wc.getTitle());
  };
  const select = tab => {
    if (closing || !tabs.has(tab.id) || tab.wc.isDestroyed()) fail('BROWSER_TAB_DENIED', '标签页不属于当前会话');
    if (current && current !== tab && !current.wc.isDestroyed()) mount(current, host, { x: 0, y: 0, ...viewport }, false);
    current = tab; mount(tab, parent, bounds); changed();
  };
  const finish = () => {
    if (!closing || tabs.size || finished) return;
    finished = true;
    backend?.dispose();
    if (!host.isDestroyed()) host.destroy();
    wrapper.emit('closed'); resolveClosed();
  };
  const createTab = (adopted, selectNew = true) => {
    if (closing || tabs.size >= 8) fail('BROWSER_TABS_LIMIT', '浏览器最多保留8个标签页');
    const view = new WebContentsView(adopted ? { webContents: adopted, webPreferences: preferences } : { webPreferences: preferences });
    const tab = { id: 'page_' + crypto.randomBytes(12).toString('hex'), view, wc: view.webContents, parent: null, dialog: null };
    tabs.set(tab.id, tab);
    const wc = tab.wc;
    const denyNavigation = (event, legacyURL) => {
      const url = event.url || legacyURL;
      if (allowed(url)) return;
      event.preventDefault?.();
    };
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) wc.on(event, denyNavigation);
    for (const name of ['did-start-navigation', 'did-navigate', 'did-navigate-in-page', 'did-frame-navigate', 'page-title-updated',
      'did-start-loading', 'did-stop-loading', 'did-finish-load', 'did-fail-load', 'render-process-gone']) {
      wc.on(name, (...args) => { if (current === tab) events.emit(name, ...args); });
    }
    wc.debugger.on('message', (_event, method, params, sessionId) => {
      if (method === 'Page.javascriptDialogOpening') tab.dialog = { type: params.type, message: params.message };
      if (method === 'Page.javascriptDialogClosed') tab.dialog = null;
      if (current === tab) debuggerEvents.emit('message', _event, method, params, sessionId);
    });
    wc.setWindowOpenHandler(details => {
      if (closing || tabs.size >= 8 || !(allowed(details.url) || details.url === 'about:blank')) return { action: 'deny' };
      return { action: 'allow', overrideBrowserWindowOptions: { show: false, webPreferences: preferences },
        createWindow: options => {
          const child = createTab(options.webContents, details.disposition !== 'background-tab');
          if (details.disposition === 'background-tab') child.wc.loadURL(details.url).catch(() => {});
          return child.wc;
        } };
    });
    wc.once('destroyed', () => {
      remove(tab); tabs.delete(tab.id);
      if (!closing && current === tab) {
        const replacement = tabs.values().next().value;
        if (replacement) select(replacement);
        else { closing = true; finish(); }
      } else finish();
    });
    // CDP stays inside the main process; no debugging port is opened.
    wc.debugger.attach('1.3');
    wc.debugger.sendCommand('Page.enable').catch(() => {});
    if (!current || selectNew) select(tab);
    else mount(tab, host, { x: 0, y: 0, ...viewport }, false);
    return tab;
  };
  for (const name of ['isAttached', 'attach', 'detach', 'sendCommand']) debuggerEvents[name] = (...args) => live().debugger[name](...args);
  const wc = wrapper.webContents = new Proxy(events, {
    get(target, key) {
      if (key === 'debugger') return debuggerEvents;
      if (Reflect.has(target, key)) { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
      const native = live(), value = native[key];
      return typeof value === 'function' ? value.bind(native) : value;
    }
  });
  events.isDestroyed = () => closing && tabs.size === 0;
  events.setWindowOpenHandler = () => {};
  events.invalidate = () => {
    if (closing) return;
    const tab = current;
    tab.wc.capturePage().then(image => {
      if (!closing && current === tab && !tab.wc.isDestroyed()) events.emit('paint', {}, {}, image);
    }).catch(() => {});
  };
  wrapper.loadURL = url => live().loadURL(url);
  wrapper.isDestroyed = () => closing && tabs.size === 0;
  wrapper.whenClosed = () => closed;
  wrapper.embed = (target, area) => { live(); endRecordingPresentation(); host.hide(); parent = target; bounds = area; mount(current, parent, bounds); return { embedded: true }; };
  wrapper.hide = () => {
    if (closing) return;
    endRecordingPresentation();
    parent = host; bounds = { x: 0, y: 0, ...viewport }; mount(current, parent, bounds); host.hide();
  };
  wrapper.show = () => { wrapper.hide(); host.show(); };
  // Trusted main-process seam. An agent may present its page for recording,
  // but the visible window stays noninteractive until explicit human takeover.
  // This is separate from show(), which remains a human-control operation.
  wrapper.beginRecordingPresentation = async (actor, controlsOptions = {}) => {
    if (!['agent', 'human'].includes(actor)) fail('BAD_ACTOR', '录制操作者无效');
    live(); wrapper.hide();
    const tab = current, revision = presentationRevision;
    const controls = recordingControls = { revision, actor, id: crypto.randomBytes(16).toString('hex'), appearance: controlsOptions.appearance, audioMode: controlsOptions.audioMode,
      onStop: controlsOptions.onStop, pending: false };
    // Only explicit human takeover enables both page input and the local stop
    // toolbar. Agent presentations retain the existing noninteractive boundary.
    if (actor === 'human') {
      try {
        await renderRecordingControls(controls, 'starting');
        bounds = { x: 0, y: controlHeight, width: viewport.width, height: Math.max(1, viewport.height - controlHeight) };
        mount(tab, host, bounds);
      } catch (error) { wrapper.hide(); throw error; }
    }
    if (actor === 'agent') { host.setIgnoreMouseEvents(true, { forward: true }); host.setFocusable(false); host.showInactive(); }
    else host.show();
    const mediaId = host.getMediaSourceId();
    let released = false;
    const validate = () => {
      if (released || closing || presentationRevision !== revision || current !== tab || tab.parent !== host || parent !== host ||
          tab.wc.isDestroyed() || host.isDestroyed() || !host.isVisible() || host.isMinimized() || host.getMediaSourceId() !== mediaId)
        fail('BROWSER_RECORDING_TARGET_CHANGED', '录制的浏览器窗口或标签页已变化');
    };
    try { validate(); } catch (error) { wrapper.hide(); throw error; }
    return Object.freeze({ window: host, pageId: tab.id, validate,
      setControlPhase: phase => actor === 'human' ? renderRecordingControls(controls, phase) : Promise.resolve(),
      release: () => {
        if (released) return; released = true;
        // Never hide or remount a window that a newer control operation owns.
        if (!closing && presentationRevision === revision) wrapper.hide();
      }
    });
  };
  wrapper.close = () => {
    if (!closing) {
      closing = true;
      for (const tab of [...tabs.values()]) {
        remove(tab);
        if (!tab.wc.isDestroyed()) tab.wc.close({ waitForBeforeUnload: false });
        else tabs.delete(tab.id);
      }
      finish();
    }
    return closed;
  };
  wrapper.destroy = wrapper.close;
  host.on('close', event => { if (!closing) { event.preventDefault(); endRecordingPresentation(); host.hide(); wrapper.emit('hidden'); } });
  Object.defineProperty(wrapper, 'browserView', { get: () => current?.view });
  try {
    createTab();
    events.session = current.wc.session;
    backend = require('./browser-page').installBrowserPage(wc, { mode: 'electron',
      dir: path.join(dir || process.cwd(), 'spaces', botId, 'browser-files'),
      ownsWebContents: sender => [...tabs.values()].some(tab => tab.wc === sender),
      getPageId: () => current.id,
      getDialog: () => current.dialog,
      handleDialog: action => live().debugger.sendCommand('Page.handleJavaScriptDialog',
        { accept: action.accept, promptText: action.promptText || '' }),
      tabMetadata: () => ({
        tabs: [...tabs.values()].map(tab => ({ pageId: tab.id, tabId: tab.id,
          url: publicURL(tab.wc.getURL()), title: clean(tab.wc.getTitle()), active: tab === current })),
        activeTabId: current.id
      }),
      tabAction: async action => {
        const target = action.pageId ? tabs.get(action.pageId) : current;
        if (action.command !== 'new' && !target) fail('BROWSER_TAB_DENIED', '标签页不属于当前会话');
        if (action.command === 'new') {
          const tab = createTab();
          // A fresh WebContents has no document until navigation commits.
          // Initialise blank tabs too, so CDP observation cannot wait forever.
          await tab.wc.loadURL(action.url || 'about:blank');
        } else if (action.command === 'select') {
          select(target);
          if (action.url) await target.wc.loadURL(action.url);
        }
        else if (action.command === 'close') {
          if (tabs.size === 1) fail('BROWSER_LAST_TAB', '请保留至少一个标签页');
          if (current === target) select([...tabs.values()].find(tab => tab !== target));
          await new Promise(resolve => { target.wc.once('destroyed', resolve); target.wc.close({ waitForBeforeUnload: false }); });
        }
        return { ok: true };
      }
    });
  } catch (error) { wrapper.close(); throw error; }
  return wrapper;
}
module.exports = { createElectronBrowserWindow };
