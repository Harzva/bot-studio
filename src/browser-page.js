'use strict';

// Bounded browser operations on the page already owned by ScreenManager. This
// module never launches a browser, accepts page JavaScript, or owns authority.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicBrowserURL: publicURL } = require('./browser-url');
const { redactText } = require('./protocol-sanitizer');
const MAX_FILES = 40, MAX_BYTES = 25 * 1024 * 1024, MAX_TABS = 8, MAX_NODES = 300;
const failure = (code, message) => Object.assign(new Error(message), { code });
const webURL = value => { try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch (_) { return false; } };
const token = prefix => prefix + crypto.randomBytes(12).toString('hex');
function clean(value, length = 400) {
  return redactText(value, {
    replacement: '[redacted]',
    minSkLength: 16,
    stripBearerOnToken: true,
    preserveBearerPrefix: false,
    tokensOnly: true,
    includeBroadAuth: true,
  }).slice(0, length);
}
function active(options = {}) {
  if (options.signal && options.signal.aborted) throw failure('ABORTED', '浏览器操作已取消');
  if (typeof options.assertActive === 'function') options.assertActive();
}
async function checked(promise, options) {
  if (typeof options?.trackDependency === 'function') options.trackDependency(promise);
  const result = await promise; active(options); return result;
}
function dispatch(options, action) {
  active(options);
  if (typeof options.beforeDispatch !== 'function') throw failure('BROWSER_AUTHORITY_REQUIRED', '浏览器输入缺少宿主授权');
  const result = options.beforeDispatch(action);
  if (result && typeof result.then === 'function') throw failure('ACTION_AUTHORITY_INVALID', '浏览器授权必须同步完成');
  active(options);
}
function directory(target) {
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('BROWSER_FILES_UNSAFE', '浏览器附件目录不安全');
  fs.chmodSync(target, 0o700); return fs.realpathSync(target);
}
class Artifacts {
  constructor(dir) {
    this.dir = dir ? directory(path.resolve(dir)) : null; this.records = new Map();
    if (!this.dir) return;
    const manifest = path.join(this.dir, 'artifacts.json');
    let records;
    try {
      const stat = fs.lstatSync(manifest);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw failure('BROWSER_FILES_UNSAFE', '浏览器附件索引不安全');
      records = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    } catch (cause) { if (cause.code === 'ENOENT') return; throw cause; }
    if (!Array.isArray(records) || records.length > MAX_FILES) throw failure('BROWSER_FILES_UNSAFE', '浏览器附件索引无效');
    for (const record of records) {
      if (!record || !/^artifact_[a-f0-9]{24}$/.test(record.artifactId) || !['upload', 'download'].includes(record.direction) ||
          !['ready', 'failed', 'pending'].includes(record.status) || typeof record.name !== 'string' || record.name.length > 160 ||
          !Number.isSafeInteger(record.bytes) || record.bytes < 0 || record.bytes > MAX_BYTES ||
          (record.createdAt !== undefined && (!Number.isSafeInteger(record.createdAt) || record.createdAt < 0)) ||
          (record.status === 'ready' && !/^[a-f0-9]{64}$/.test(record.sha))) throw failure('BROWSER_FILES_UNSAFE', '浏览器附件索引无效');
      this.records.set(record.artifactId, { ...record, file: path.join(this.dir, record.artifactId),
        ...(record.status === 'pending' ? { status: 'failed', message: '上次下载被中断，未自动重试' } : {}) });
    }
  }
  persist() {
    if (!this.dir) return;
    const temp = path.join(this.dir, '.artifacts-' + crypto.randomBytes(8).toString('hex'));
    try {
      fs.writeFileSync(temp, JSON.stringify([...this.records.values()].map(({ file, ...record }) => record)), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, path.join(this.dir, 'artifacts.json'));
    } finally { try { fs.unlinkSync(temp); } catch (_) {} }
  }
  metadata(record) { return { artifactId: record.artifactId, fileId: record.artifactId, name: record.name, bytes: record.bytes, direction: record.direction, status: record.status,
    ...(record.createdAt !== undefined ? { createdAt: record.createdAt } : {}), ...(record.message ? { message: record.message } : {}) }; }
  list() { return [...this.records.values()].map(record => this.metadata(record)); }
  reserve(name, direction) {
    if (!this.dir) throw failure('BROWSER_FILES_UNAVAILABLE', '浏览器附件目录尚未配置');
    if (this.records.size >= MAX_FILES) throw failure('BROWSER_FILES_LIMIT', '本会话浏览器附件已达上限');
    const artifactId = token('artifact_');
    const record = { artifactId, name: clean(path.basename(String(name || 'download')), 160), bytes: 0, direction, status: 'pending', createdAt: Date.now(), file: path.join(this.dir, artifactId) };
    this.records.set(artifactId, record); this.persist(); return record;
  }
  register(filePath, metadata = {}) {
    const source = path.resolve(filePath), stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw failure('BROWSER_UPLOAD_INVALID', '上传附件必须是25MiB以内的普通文件');
    const record = this.reserve(metadata.name || path.basename(source), 'upload');
    const input = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(input);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw failure('BROWSER_UPLOAD_CHANGED', '上传附件在登记期间变化');
      const bytes = fs.readFileSync(input);
      if (bytes.length > MAX_BYTES) throw failure('BROWSER_UPLOAD_INVALID', '上传附件超过大小限制');
      fs.writeFileSync(record.file, bytes, { flag: 'wx', mode: 0o600 });
      record.bytes = bytes.length; record.sha = crypto.createHash('sha256').update(bytes).digest('hex'); record.status = 'ready'; this.persist();
      return this.metadata(record);
    } catch (error) { this.records.delete(record.artifactId); this.persist(); try { fs.unlinkSync(record.file); } catch (_) {} throw error; }
    finally { fs.closeSync(input); }
  }
  get(id, direction) {
    const record = this.records.get(id);
    if (!record || record.direction !== direction || record.status !== 'ready') throw failure('BROWSER_ARTIFACT_DENIED', '附件不属于当前浏览器会话或尚未就绪');
    const stat = fs.lstatSync(record.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== record.bytes || stat.size > MAX_BYTES) throw failure('BROWSER_ARTIFACT_CHANGED', '浏览器附件已变化');
    const bytes = fs.readFileSync(record.file);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== record.sha) throw failure('BROWSER_ARTIFACT_CHANGED', '浏览器附件已变化');
    return record;
  }
  finish(record) {
    const stat = fs.lstatSync(record.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw failure('BROWSER_DOWNLOAD_LIMIT', '下载附件超过25MiB或不是普通文件');
    fs.chmodSync(record.file, 0o600); record.bytes = stat.size;
    record.sha = crypto.createHash('sha256').update(fs.readFileSync(record.file)).digest('hex'); record.status = 'ready'; this.persist();
  }
  reject(record, message) { record.status = 'failed'; record.message = clean(message); this.persist(); try { fs.unlinkSync(record.file); } catch (_) {} }
}

// Constant host-owned functions. Only serializable values are passed as CDP
// arguments. Never concatenate model/page text into executable source.
function inspectElement(element) {
  const node = element || this;
  if (!node || node.nodeType !== 1 || !node.isConnected || typeof node.getBoundingClientRect !== 'function') return { connected: false };
  const r = node.getBoundingClientRect(), w = node.ownerDocument.defaultView, s = w.getComputedStyle(node);
  const hit = node.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { connected: true, tag: node.localName, type: node.type || '', editable: node.isContentEditable,
    visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none',
    occluded: !hit || (hit !== node && !node.contains(hit)),
    values: node.localName === 'select' ? Array.from(node.options).filter(o => !o.disabled).map(o => o.value) : null,
    disabled: !!node.disabled || node.getAttribute('aria-disabled') === 'true' };
}
function snapshotValue(element) {
  const node = element || this;
  if (!node || !['input', 'textarea', 'select'].includes(node.localName)) return null;
  const identity = [node.type, node.name, node.id, node.autocomplete, node.getAttribute('aria-label'), ...Array.from(node.labels || [], label => label.textContent)].join(' ');
  if (/password|hidden|file|secret|token|auth|otp|one.time|credential|验证码|密码|口令|密钥/i.test(identity)) return null;
  return String(node.value || '').slice(0, 2000);
}
function mutateElement(action) {
  if (!this.isConnected) throw new Error('BROWSER_REF_STALE');
  const w = this.ownerDocument.defaultView;
  if (action.type === 'click') { this.click(); return true; }
  if (action.type === 'fill') {
    if (this.localName === 'input' && /^(password|hidden|file)$/i.test(this.type)) throw new Error('BROWSER_FIELD_REQUIRES_HUMAN');
    this.focus();
    if (this.isContentEditable) this.textContent = action.value;
    else { const p = this.localName === 'textarea' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p, 'value').set.call(this, action.value); }
    this.dispatchEvent(new w.Event('input', { bubbles: true })); this.dispatchEvent(new w.Event('change', { bubbles: true })); return true;
  }
  if (action.type === 'select') {
    if (this.localName !== 'select' || ![...this.options].some(o => o.value === action.value && !o.disabled)) throw new Error('BROWSER_SELECT_INVALID');
    this.value = action.value; this.dispatchEvent(new w.Event('input', { bubbles: true })); this.dispatchEvent(new w.Event('change', { bubbles: true })); return true;
  }
  throw new Error('BROWSER_ACTION_INVALID');
}

class BrowserPageBackend {
  constructor(wc, options = {}) {
    this.wc = wc; this.options = options; this.mode = options.mode || 'electron'; this.disposed = false;
    this.artifacts = new Artifacts(options.dir); this.refs = new Map(); this.snapshotId = '';
    this.pageIds = new WeakMap(); this.epochs = new WeakMap(); this.pages = new Map(); this.dialogs = new Map();
    this.dialogWaiters = new Set();
    this.nativeEpoch = 0; this.nativePageId = token('page_'); this.nativeLoader = ''; this._attached = false;
    this.handlesDownloads = !!options.dir;
    this.onNativeNavigation = () => { this.nativeEpoch++; this.refs.clear(); };
    wc.on?.('did-navigate', this.onNativeNavigation); wc.on?.('did-frame-navigate', this.onNativeNavigation);
    this.onNativeMessage = (_event, method, params) => {
      if (method === 'Page.javascriptDialogOpening') { this.nativeDialog = { type: clean(params.type, 40), message: clean(params.message) }; for (const waiter of this.dialogWaiters) waiter(); }
      if (method === 'Page.javascriptDialogClosed') this.nativeDialog = null;
    };
    if (this.mode === 'electron') wc.debugger?.on('message', this.onNativeMessage);
    if (this.mode === 'electron' && this.handlesDownloads && wc.session?.on) {
      this.nativeDownload = (event, item, sender) => {
        if (sender !== wc && !options.ownsWebContents?.(sender)) return;
        let record;
        try {
          if (Number(item.getTotalBytes?.() || 0) > MAX_BYTES) throw failure('BROWSER_DOWNLOAD_LIMIT', '下载超过大小限制');
          record = this.artifacts.reserve(item.getFilename(), 'download'); item.setSavePath(record.file);
          item.on('updated', () => { if (item.getReceivedBytes() > MAX_BYTES) item.cancel(); });
          item.once('done', (_event, state) => { try { if (state !== 'completed') throw new Error('下载未完成'); this.artifacts.finish(record); } catch (cause) { this.artifacts.reject(record, cause.message); } });
        } catch (_) { event.preventDefault?.(); item.cancel?.(); }
      };
      wc.session.on('will-download', this.nativeDownload);
    }
  }
  assert(options) { if (this.disposed) throw failure('SCREEN_CLOSED', '浏览器已关闭'); active(options); }
  async page(options) { this.assert(options); const page = await checked(Promise.resolve(this.options.getPage()), options); this.bindPage(page); return page; }
  bindPage(page) {
    if (this.pageIds.has(page)) return this.pageIds.get(page);
    const id = token('page_'); this.pageIds.set(page, id); this.pages.set(id, page); this.epochs.set(page, 0);
    page.on('framenavigated', () => { this.epochs.set(page, (this.epochs.get(page) || 0) + 1); this.refs.clear(); });
    page.on('close', () => { this.pages.delete(id); this.dialogs.delete(id); this.refs.clear(); });
    page.on('dialog', dialog => { this.dialogs.set(id, { dialog, type: dialog.type(), message: clean(dialog.message()), defaultValue: '' }); for (const waiter of this.dialogWaiters) waiter(); });
    page.on('download', item => { this.download(item); });
    return id;
  }
  async download(item) {
    let record;
    try { record = this.artifacts.reserve(item.suggestedFilename(), 'download'); await item.saveAs(record.file); this.artifacts.finish(record); }
    catch (cause) { try { await item.cancel(); } catch (_) {} if (record) this.artifacts.reject(record, cause.message); }
  }
  async cdp(options) {
    this.assert(options);
    if (this.mode === 'playwright') return checked(Promise.resolve(this.options.getCDP()), options);
    const debuggerAPI = this.wc.debugger;
    if (!debuggerAPI) throw failure('BROWSER_DOM_UNAVAILABLE', '浏览器未提供页面调试接口');
    if (!debuggerAPI.isAttached()) { debuggerAPI.attach('1.3'); this._attached = true; await checked(debuggerAPI.sendCommand('Page.enable'), options); }
    return { send: (method, params) => debuggerAPI.sendCommand(method, params) };
  }
  async send(method, params, options) { const cdp = await this.cdp(options); active(options); return checked(cdp.send(method, params), options); }
  async nativeIdentity(options) {
    const pageId = this.options.getPageId?.() || this.nativePageId;
    if (this.dialogMetadata() && this.nativeLoader) return { pageId, documentId: this.nativeLoader + ':' + this.nativeEpoch, url: publicURL(this.wc.getURL?.()) };
    const result = await this.send('Page.getFrameTree', {}, options);
    const frame = result.frameTree.frame;
    const loader = frame.id + ':' + frame.loaderId;
    if (loader !== this.nativeLoader) { this.nativeLoader = loader; this.nativeEpoch++; this.refs.clear(); }
    return { pageId, documentId: loader + ':' + this.nativeEpoch, url: publicURL(frame.url) };
  }
  async identity(options) {
    if (this.mode !== 'playwright') return this.nativeIdentity(options);
    const page = await this.page(options);
    return { pageId: this.pageIds.get(page), documentId: this.pageIds.get(page) + ':' + this.epochs.get(page), url: publicURL(page.url()), page };
  }
  async snapshot(options = {}) {
    this.assert(options); const identity = await this.identity(options);
    this.refs.clear(); this.snapshotId = token('snapshot_'); const nodes = [];
    if ((identity.page && this.dialogs.has(identity.pageId)) || (!identity.page && this.dialogMetadata())) return { ok: true, snapshotId: this.snapshotId, ...identity, page: undefined, nodes, text: '[网页对话框待处理]', dialog: identity.page ? this.dialogMetadata(identity.pageId) : this.dialogMetadata(), observationSource: 'browser-dom' };
    if (identity.page) {
      for (const frame of identity.page.frames()) {
        this.assert(options); if (nodes.length >= MAX_NODES) break;
        let tree;
        try { tree = await checked(frame.locator('body').ariaSnapshot({ mode: 'ai', depth: 8, timeout: 3000 }), options); }
        catch (cause) { this.assert(options); if (frame === identity.page.mainFrame()) throw failure('BROWSER_DOM_UNAVAILABLE', '页面结构暂不可读取，请观察同一浏览器截图'); else continue; }
        for (const line of tree.split('\n')) {
          const m = line.match(/^\s*-\s+([\w-]+)(?:\s+("(?:[^"\\]|\\.)*"))?.*?\[ref=([^\]]+)\]/);
          if (!m || nodes.length >= MAX_NODES) {
            const staticText = line.match(/^\s*-\s+text:\s*(.+)$/);
            if (staticText && nodes.length < MAX_NODES) nodes.push({ role: 'text', name: clean(staticText[1]) });
            continue;
          }
          let name = ''; try { if (m[2]) name = JSON.parse(m[2]); } catch (_) {}
          const ref = token('ref_'), node = { ref, role: m[1], name: clean(name), frameUrl: publicURL(frame.url()) };
          this.refs.set(ref, { kind: 'playwright', sourceRef: m[3], frame, documentId: identity.documentId, pageId: identity.pageId, snapshotId: this.snapshotId }); nodes.push(node);
          const tail = line.slice(m[0].length).replace(/^(?:\s*\[[^\]]+\])*\s*:\s*/, '');
          if (tail && !['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(node.role)) node.text = clean(tail);
          if (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(node.role)) {
            try { const value = await checked(frame.locator('aria-ref=' + m[3]).evaluate(snapshotValue), options); if (value !== null) node.value = clean(value, 2000); }
            catch (_) { this.assert(options); }
          }
        }
      }
    } else {
      const tree = await this.send('Accessibility.getFullAXTree', {}, options);
      for (const node of tree.nodes || []) {
        if (nodes.length >= MAX_NODES) break;
        if (node.ignored || !node.backendDOMNodeId || !node.role?.value || ['RootWebArea', 'InlineTextBox', 'generic', 'none'].includes(node.role.value)) continue;
        if (node.role.value === 'StaticText') { nodes.push({ role: 'text', name: clean(node.name?.value) }); continue; }
        const ref = token('ref_');
        this.refs.set(ref, { kind: 'cdp', backendNodeId: node.backendDOMNodeId, documentId: identity.documentId, pageId: identity.pageId, snapshotId: this.snapshotId });
        const output = { ref, role: clean(node.role.value, 80), name: clean(node.name?.value) };
        if (['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(output.role)) {
          let objectId;
          try { objectId = (await this.send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId }, options)).object?.objectId; if (objectId) { const value = await this.call(objectId, snapshotValue, [], options); if (value !== null) output.value = clean(value, 2000); } }
          catch (_) { this.assert(options); }
          finally { await this.releaseObject(objectId); }
        }
        nodes.push(output);
      }
    }
    const after = await this.identity(options);
    if (after.documentId !== identity.documentId || after.pageId !== identity.pageId) { this.refs.clear(); throw failure('BROWSER_REF_STALE', '读取时页面变化，请重新读取'); }
    return { ok: true, snapshotId: this.snapshotId, pageId: identity.pageId, documentId: identity.documentId, url: identity.url,
      nodes, text: nodes.map(n => n.role + ' ' + JSON.stringify(n.name) + (n.ref ? ' [' + n.ref + ']' : '') + (n.value !== undefined ? ' = ' + JSON.stringify(n.value) : '') + (n.text ? ': ' + n.text : '')).join('\n'), truncated: nodes.length >= MAX_NODES, observationSource: 'browser-dom' };
  }
  async ref(action, options) {
    const record = this.refs.get(action.ref);
    const identity = await this.identity(options);
    if (!record || record.snapshotId !== this.snapshotId || (action.snapshotId && record.snapshotId !== action.snapshotId) || record.documentId !== identity.documentId || record.pageId !== identity.pageId) throw failure('BROWSER_REF_STALE', '网页元素引用已失效，请重新读取页面');
    if (record.kind === 'playwright') {
      const locator = record.frame.locator('aria-ref=' + record.sourceRef);
      if (await checked(locator.count(), options) !== 1) throw failure('BROWSER_REF_STALE', '网页元素已变化');
      return { record, locator, identity };
    }
    const result = await this.send('DOM.resolveNode', { backendNodeId: record.backendNodeId }, options);
    if (!result.object?.objectId) throw failure('BROWSER_REF_STALE', '网页元素已变化');
    return { record, objectId: result.object.objectId, identity };
  }
  async call(objectId, fn, args, options) {
    const response = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: fn.toString(), arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true }, options);
    if (response.exceptionDetails) throw failure('BROWSER_ELEMENT_ERROR', clean(response.exceptionDetails.exception?.description || response.exceptionDetails.text));
    return response.result?.value;
  }
  async releaseObject(objectId) { if (objectId) try { const cdp = await this.cdp({}); await cdp.send('Runtime.releaseObject', { objectId }); } catch (_) {} }
  async mutation(promise, options, pageId) {
    let notify;
    const dialogOpened = new Promise(resolve => { notify = () => { if (this.dialogMetadata(pageId)) resolve({ dialogOpened: true }); }; this.dialogWaiters.add(notify); notify(); });
    try {
      // A JavaScript dialog pauses the renderer and its input acknowledgement.
      // Report the visible dialog so a subsequent guarded dialog action can
      // release it. Keep tracking the real acknowledgement for cancellation.
      await checked(Promise.race([promise, dialogOpened]), options);
    } finally { this.dialogWaiters.delete(notify); }
  }
  async action(action, options = {}) {
    this.assert(options);
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw failure('BAD_BROWSER_ACTION', '浏览器操作无效');
    action = { ...action };
    if (action.type === 'history') action = { ...action, type: 'tab', command: action.direction };
    if (action.type === 'reload') action = { ...action, type: 'tab', command: 'reload' };
    if (action.type === 'tab') { action.command = action.command || action.operation; action.pageId = action.pageId || action.tabId; }
    if (action.type === 'dialog' && action.promptText === undefined) action.promptText = action.text;
    if (action.type === 'upload') action.artifactId = action.artifactId || action.fileId;
    if (action.type === 'tab') return this.tab(action, options);
    if (action.type === 'dialog') return this.dialog(action, options);
    if (action.type === 'wait') return this.wait(action, options);
    if (!['click', 'fill', 'select', 'upload'].includes(action.type)) throw failure('BAD_BROWSER_ACTION', '不支持的浏览器操作');
    if (['fill', 'select'].includes(action.type) && (typeof action.value !== 'string' || action.value.length > 2000)) throw failure('BAD_BROWSER_ACTION', '填写内容必须是不超过2000字的文字');
    let target;
    try {
      target = await this.ref(action, options);
      if (target.locator) {
        const state = await checked(target.locator.evaluate(inspectElement), options);
        if (!state.connected || !state.visible || state.disabled) throw failure('BROWSER_ELEMENT_UNAVAILABLE', '元素不可见、已停用或已移除');
        if (action.type === 'fill' && (['password', 'hidden', 'file'].includes(state.type) || (!['input', 'textarea'].includes(state.tag) && !state.editable))) throw failure('BROWSER_FIELD_REQUIRES_HUMAN', '该输入字段需要人工接管');
        if (action.type === 'select' && (state.tag !== 'select' || !state.values?.includes(action.value))) throw failure('BAD_BROWSER_ACTION', '目标不是有效下拉选项');
        const artifact = action.type === 'upload' ? this.artifacts.get(action.artifactId, 'upload') : null;
        if (artifact && state.type !== 'file') throw failure('BAD_BROWSER_ACTION', '目标不是文件选择框');
        dispatch(options, action);
        // These Playwright calls have a bounded timeout and are invoked once.
        // Host cancellation is checked before dispatch; already-sent effects
        // remain owned by the caller's drain barrier until this promise settles.
        const settings = { timeout: 2500, noWaitAfter: true, signal: options.signal };
        if (action.type === 'click') await this.mutation(checked(target.locator.click(settings), options), options, target.identity.pageId);
        if (action.type === 'fill') await this.mutation(checked(target.locator.fill(action.value, settings), options), options, target.identity.pageId);
        if (action.type === 'select') await this.mutation(checked(target.locator.selectOption(action.value, settings), options), options, target.identity.pageId);
        if (artifact) await this.mutation(checked(target.locator.setInputFiles(artifact.file, settings), options), options, target.identity.pageId);
      } else {
        const state = await this.call(target.objectId, inspectElement, [], options);
        if (!state.connected || !state.visible || state.disabled) throw failure('BROWSER_ELEMENT_UNAVAILABLE', '元素不可见、已停用或已移除');
        if (action.type === 'click' && state.occluded) throw failure('BROWSER_ELEMENT_OCCLUDED', '目标被其他页面元素覆盖，请重新观察');
        if (action.type === 'fill' && (['password', 'hidden', 'file'].includes(state.type) || (!['input', 'textarea'].includes(state.tag) && !state.editable))) throw failure('BROWSER_FIELD_REQUIRES_HUMAN', '该输入字段需要人工接管');
        if (action.type === 'select' && (state.tag !== 'select' || !state.values?.includes(action.value))) throw failure('BAD_BROWSER_ACTION', '目标不是有效下拉选项');
        if (action.type === 'upload') {
          const artifact = this.artifacts.get(action.artifactId, 'upload');
          if (state.type !== 'file') throw failure('BAD_BROWSER_ACTION', '目标不是文件选择框');
          dispatch(options, action);
          await this.send('DOM.setFileInputFiles', { objectId: target.objectId, files: [artifact.file] }, options);
        } else { dispatch(options, action); await this.mutation(this.call(target.objectId, mutateElement, [action], options), options, target.identity.pageId); }
      }
      this.refs.clear(); return { ok: true, type: action.type, pageId: target.identity.pageId, actionApplied: true };
    } finally { await this.releaseObject(target?.objectId); }
  }
  async wait(action, options) {
    const timeout = Math.min(15000, Math.max(1, Number(action.timeoutMs) || 5000)), deadline = Date.now() + timeout;
    if (action.text !== undefined && (typeof action.text !== 'string' || !action.text || action.text.length > 200)) throw failure('BAD_BROWSER_ACTION', '等待文字无效');
    if (!action.ref && !action.text) throw failure('BAD_BROWSER_ACTION', '等待需要元素引用或文字条件');
    for (;;) {
      this.assert(options); const identity = await this.identity(options); let matched = false;
      if (action.ref) {
        let target;
        try { target = await this.ref(action, options); const state = target.locator ? await checked(target.locator.isVisible(), options) : (await this.call(target.objectId, inspectElement, [], options)).visible; matched = action.state === 'hidden' ? !state : !!state; }
        finally { await this.releaseObject(target?.objectId); }
      } else if (identity.page) matched = await checked(identity.page.locator('body').innerText({ timeout: 1000 }), options).then(text => text.slice(0, 1000000).includes(action.text));
      else {
        const result = await this.send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText.slice(0,1000000) : ""', returnByValue: true }, options);
        matched = String(result.result?.value || '').includes(action.text);
      }
      if (matched) return { ok: true, matched: true, pageId: identity.pageId };
      if (Date.now() >= deadline) return { ok: true, matched: false, timedOut: true, pageId: identity.pageId };
      await checked(new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now()))), options);
    }
  }
  dialogMetadata(pageId) { if (this.mode === 'electron') { const d = this.options.getDialog?.() || this.nativeDialog; return d ? { type: clean(d.type, 40), message: clean(d.message) } : null; } const d = this.dialogs.get(pageId); return d ? { type: d.type, message: d.message } : null; }
  async tabs(options = {}) {
    this.assert(options);
    if (this.mode !== 'playwright') { const id = await this.identity(options); const result = this.options.tabMetadata ? await checked(Promise.resolve(this.options.tabMetadata()), options) : { tabs: [{ pageId: id.pageId, tabId: id.pageId, url: id.url, title: clean(this.wc.getTitle?.()), active: true }], activeTabId: id.pageId }; return { ...result, dialog: this.dialogMetadata() }; }
    const context = await checked(Promise.resolve(this.options.getContext()), options), current = await this.page(options), tabs = [];
    for (const page of context.pages()) { if (page.isClosed()) continue; const pageId = this.bindPage(page); tabs.push({ pageId, tabId: pageId, url: publicURL(page.url()), title: this.dialogs.has(pageId) ? '' : clean(await checked(page.title().catch(() => ''), options)), active: page === current }); }
    return { tabs, activeTabId: this.pageIds.get(current), dialog: this.dialogMetadata(this.pageIds.get(current)) };
  }
  async tab(action, options) {
    const commands = ['new', 'select', 'close', 'back', 'forward', 'reload'];
    if (!commands.includes(action.command)) throw failure('BAD_BROWSER_ACTION', '标签页操作无效');
    if (action.url !== undefined && !webURL(action.url)) throw failure('BAD_URL', '浏览器只允许http/https');
    if (this.mode !== 'playwright') {
      if (['new', 'select', 'close'].includes(action.command)) {
        if (typeof this.options.tabAction !== 'function') throw failure('BROWSER_TABS_UNAVAILABLE', '当前原生浏览器未接入标签页管理');
        dispatch(options, action); const result = await checked(this.options.tabAction(action), options); this.refs.clear(); return { ok: true, ...result };
      }
      const history = await this.send('Page.getNavigationHistory', {}, options); const delta = action.command === 'back' ? -1 : 1;
      if (action.command !== 'reload' && !history.entries[history.currentIndex + delta]) throw failure('BROWSER_HISTORY_EMPTY', '没有可返回的历史页面');
      dispatch(options, action);
      await this.send(action.command === 'reload' ? 'Page.reload' : 'Page.navigateToHistoryEntry', action.command === 'reload' ? {} : { entryId: history.entries[history.currentIndex + delta].id }, options);
      this.refs.clear(); return { ok: true };
    }
    const current = await this.page(options), context = await checked(Promise.resolve(this.options.getContext()), options);
    let target = action.pageId ? this.pages.get(action.pageId) : current;
    if (action.pageId && (!target || target.isClosed() || !context.pages().includes(target))) throw failure('BROWSER_TAB_DENIED', '标签页不属于当前会话');
    if (action.command === 'new' && context.pages().length >= MAX_TABS) throw failure('BROWSER_TABS_LIMIT', '浏览器最多保留8个标签页');
    if (action.command === 'close' && context.pages().length <= 1) throw failure('BROWSER_LAST_TAB', '请保留至少一个标签页');
    dispatch(options, action);
    if (action.command === 'new') { target = await checked(context.newPage(), options); this.bindPage(target); await checked(Promise.resolve(this.options.selectPage(target)), options); if (action.url) await checked(target.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 15000 }), options); }
    if (action.command === 'select') {
      await checked(Promise.resolve(this.options.selectPage(target)), options);
      if (action.url) await checked(target.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 15000 }), options);
    }
    if (action.command === 'close') { const replacement = context.pages().find(p => p !== target && !p.isClosed()); if (target === current) await checked(Promise.resolve(this.options.selectPage(replacement)), options); await checked(target.close({ runBeforeUnload: false }), options); }
    if (['back', 'forward', 'reload'].includes(action.command)) { const fn = { back: 'goBack', forward: 'goForward', reload: 'reload' }[action.command]; await checked(current[fn]({ waitUntil: 'domcontentloaded', timeout: 15000 }), options); }
    this.refs.clear(); return { ok: true, ...(await this.tabs(options)), actionApplied: true };
  }
  async dialog(action, options) {
    const identity = await this.identity(options);
    if (typeof action.accept !== 'boolean' || (action.promptText !== undefined && (typeof action.promptText !== 'string' || action.promptText.length > 2000))) throw failure('BAD_BROWSER_ACTION', '网页对话框操作无效');
    if (identity.page) {
      const pending = this.dialogs.get(identity.pageId);
      if (!pending) throw failure('BROWSER_DIALOG_MISSING', '当前没有待处理网页对话框');
      dispatch(options, action);
      await checked(action.accept ? pending.dialog.accept(action.promptText) : pending.dialog.dismiss(), options); this.dialogs.delete(identity.pageId);
    } else {
      if (!this.dialogMetadata()) throw failure('BROWSER_DIALOG_MISSING', '当前没有待处理网页对话框');
      dispatch(options, action);
      if (this.options.handleDialog) await checked(Promise.resolve(this.options.handleDialog(action)), options);
      else await this.send('Page.handleJavaScriptDialog', { accept: action.accept, promptText: action.promptText || '' }, options);
      this.nativeDialog = null;
    }
    this.refs.clear(); return { ok: true, actionApplied: true };
  }
  dispose() {
    this.disposed = true; this.refs.clear(); this.wc.removeListener?.('did-navigate', this.onNativeNavigation); this.wc.removeListener?.('did-frame-navigate', this.onNativeNavigation);
    this.wc.debugger?.removeListener('message', this.onNativeMessage);
    if (this.nativeDownload) this.wc.session?.removeListener('will-download', this.nativeDownload);
    if (this._attached) try { this.wc.debugger.detach(); } catch (_) {}
  }
  readDownload(fileId) {
    const record = this.artifacts.get(fileId, 'download');
    return { fileId, artifactId: fileId, name: record.name, mime: 'application/octet-stream', bytes: fs.readFileSync(record.file) };
  }
}
function installBrowserPage(wc, options = {}) {
  if (wc.browserBackend) return wc.browserBackend;
  const backend = new BrowserPageBackend(wc, options);
  wc.browserBackend = backend;
  wc.browserSnapshot = options => backend.snapshot(options);
  wc.browserAction = (action, options) => backend.action(action, options);
  wc.browserTabs = options => backend.tabs(options);
  wc.browserFiles = options => { backend.assert(options); return { files: backend.artifacts.list() }; };
  wc.registerBrowserUpload = (filePath, metadata) => backend.artifacts.register(filePath, metadata);
  wc.readBrowserFile = artifactId => { const record = backend.artifacts.get(artifactId, 'download'); return { ...backend.artifacts.metadata(record), bytes: fs.readFileSync(record.file) }; };
  return backend;
}
module.exports = { installBrowserPage, BrowserPageBackend, Artifacts, clean, publicURL };
